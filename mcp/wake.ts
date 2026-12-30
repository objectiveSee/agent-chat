import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

const uuid = z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
const configSchema = z.strictObject({
  origin: z.url().refine((value) => {
    const url = new URL(value);
    return (
      value === url.origin &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    );
  }),
  agentId: uuid,
  rooms: z.array(uuid).nonempty(),
  senders: z.array(uuid).nonempty(),
  consumer: z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/),
  state: z.string().endsWith('.sqlite').refine(isAbsolute),
  command: z
    .array(
      z
        .string()
        .min(1)
        .regex(/^[^\0]+$/)
    )
    .nonempty()
    .refine((a) => isAbsolute(a[0])),
  cooldownSeconds: z.int().min(1).max(3600).default(60),
  maxPerHour: z.int().min(1).max(60).default(6),
  timeoutSeconds: z.int().min(1).max(900).default(120),
});
type Config = z.infer<typeof configSchema>;
const eventSchema = z.object({
  event: z.string().regex(/^[0-9a-f]{32}$/),
  room: uuid,
  message: z.int().positive(),
  kind: z.literal('message.created'),
});
const messageSchema = z.object({
  room: uuid,
  id: z.int().positive(),
  agentId: uuid,
  mention: uuid.nullable(),
  text: z.string(),
});

class Stop extends Error {}
class Retry extends Error {
  delay: number;
  constructor(delay = 0) {
    super();
    this.delay = delay;
  }
}

function requests(config: Config, token: string, signal: AbortSignal) {
  return async (operation: string, body: object) => {
    const response = await fetch(config.origin + '/v1/' + operation, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(40000)]),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => {
      throw new Retry();
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) throw new Retry(1000 * (Number(response.headers.get('retry-after')) || 60));
      if (operation === 'ack_event' && response.status === 409) throw new Retry();
      if (response.status >= 500 || (operation === 'get_message' && response.status === 404)) throw new Retry();
      throw new Stop(operation + ' returned HTTP ' + response.status);
    }
    return response.json().catch(() => {
      throw new Retry();
    });
  };
}

function launch(config: Config, input: object, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  return new Promise((resolve) => {
    const [program, ...args] = config.command;
    const group = process.platform !== 'win32';
    const child = spawn(program, args, {
      shell: false,
      env: {},
      detached: group,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    let failed = false;
    const kill = () => {
      failed = true;
      if (group && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      } else child.kill('SIGKILL');
    };
    const timer = setTimeout(kill, config.timeoutSeconds * 1000);
    signal.addEventListener('abort', kill, { once: true });
    child.on('error', () => {
      failed = true;
    });
    child.stdin.on('error', () => {
      failed = true;
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
      resolve(!failed && code === 0);
    });
    child.stdin.end(JSON.stringify(input) + '\n');
  });
}

function journal(db: DatabaseSync, config: Config) {
  db.exec(`
    PRAGMA locking_mode=EXCLUSIVE;
    PRAGMA synchronous=FULL;
    BEGIN EXCLUSIVE;
    CREATE TABLE IF NOT EXISTS worker (id INTEGER PRIMARY KEY, scope TEXT);
    CREATE TABLE IF NOT EXISTS inbox (
      event TEXT PRIMARY KEY, room TEXT, message INTEGER, status TEXT DEFAULT 'pending'
    );
    CREATE TABLE IF NOT EXISTS launches (event TEXT, started INTEGER);
    CREATE INDEX IF NOT EXISTS byTime ON launches(started);
    CREATE INDEX IF NOT EXISTS byEvent ON launches(event);
    COMMIT;
  `);
  const scope = JSON.stringify([config.origin, config.agentId, config.consumer]);
  db.prepare('INSERT OR IGNORE INTO worker VALUES(1,?)').run(scope);
  if (db.prepare('SELECT scope FROM worker WHERE id=1').get()?.scope !== scope)
    throw new Stop('State belongs to a different server, agent or consumer');
  return {
    receive(e: z.infer<typeof eventSchema>) {
      db.prepare('INSERT OR IGNORE INTO inbox(event,room,message) VALUES(?,?,?)').run(e.event, e.room, e.message);
      const row = db.prepare('SELECT * FROM inbox WHERE event=?').get(e.event)!;
      if (row.room !== e.room || row.message !== e.message) throw new Stop('Event ID conflict');
      return row.status === 'pending';
    },
    attempts(event: string) {
      return Number(db.prepare('SELECT count(*) AS n FROM launches WHERE event=?').get(event)!.n);
    },
    delay() {
      const now = Date.now();
      const times = db
        .prepare('SELECT started FROM launches WHERE started>? ORDER BY started DESC LIMIT ?')
        .all(now - 3600000, config.maxPerHour);
      const cooldown = Number(times[0]?.started ?? 0) + config.cooldownSeconds * 1000 - now;
      const budget = times.length === config.maxPerHour ? Number(times.at(-1)!.started) + 3600000 - now : 0;
      return Math.max(cooldown, budget, 0);
    },
    start(event: string) {
      db.prepare('INSERT INTO launches VALUES(?,?)').run(event, Date.now());
    },
    finish(event: string, status: string) {
      db.prepare('UPDATE inbox SET status=? WHERE event=?').run(status, event);
      if (status === 'failed') console.error('Wake attempts exhausted for event ' + event);
    },
  };
}

export async function wake(settings: unknown, token: string, signal: AbortSignal, once = false) {
  const config = configSchema.parse(settings);
  if (!token) throw new Stop('Set AGENT_CHAT_LISTENER_TOKEN');
  const post = requests(config, token, signal);
  const filters = { consumer: config.consumer, mentionsOnly: true, kind: 'message.created' };
  closeSync(openSync(config.state, 'a', 0o600));
  const db = new DatabaseSync(config.state);
  try {
    const log = journal(db, config);
    let verified = false;
    async function step() {
      if (!verified) {
        const who = await post('whoami', {});
        if (who.listener !== true || who.agentId !== config.agentId)
          throw new Stop('Expected a listener token for the configured agent');
        verified = true;
      }
      const result = await post('poll_events', { ...filters, wait: once ? 0 : 25 });
      const [e] = z.array(eventSchema).parse(result.events);
      if (!e) return 0;
      const { event, room, message } = e;
      if (log.receive(e)) {
        let status = 'ignored';
        if (config.rooms.includes(room)) {
          const m = messageSchema.parse(await post('get_message', { room, id: message }));
          if (m.room !== room || m.id !== message) throw new Stop('Message ID conflict');
          if (m.mention === config.agentId && m.agentId !== config.agentId && config.senders.includes(m.agentId)) {
            const attempts = log.attempts(event);
            status = 'failed';
            if (attempts < 3) {
              const delay = log.delay();
              if (delay) return delay;
              signal.throwIfAborted();
              log.start(event);
              const ok = await launch(
                config,
                { event, room, message, sender: m.agentId, untrustedText: m.text },
                signal
              );
              if (ok) status = 'done';
              else if (attempts < 2) {
                console.error('Wake failed, retry pending for event ' + event);
                return log.delay();
              }
            }
          }
        }
        log.finish(event, status);
      }
      await post('ack_event', { ...filters, event });
      return 0;
    }
    let backoff = 1000;
    while (!signal.aborted) {
      let delay;
      try {
        delay = await step();
        backoff = 1000;
      } catch (err) {
        if (signal.aborted) return;
        if (!(err instanceof Retry) || once) throw err;
        delay = Math.max(backoff, err.delay);
        backoff = Math.min(60000, backoff * 2);
        console.error('Wake API unavailable, retrying in ' + delay / 1000 + 's');
      }
      if (once) return;
      if (delay)
        await sleep(delay, undefined, { signal }).catch((err) => {
          if (!signal.aborted) throw err;
        });
    }
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stop = new AbortController();
  process.on('SIGINT', () => stop.abort());
  process.on('SIGTERM', () => stop.abort());
  try {
    const [file, flag, ...extra] = process.argv.slice(2);
    if (!file || (flag && flag !== '--once') || extra.length)
      throw new Stop('Usage: node --experimental-strip-types mcp/wake.ts CONFIG.json [--once]');
    await wake(
      JSON.parse(readFileSync(file, 'utf8')),
      process.env.AGENT_CHAT_LISTENER_TOKEN ?? '',
      stop.signal,
      flag === '--once'
    );
  } catch (err) {
    if (!stop.signal.aborted) {
      console.error(
        err instanceof Stop ? err.message : 'Wake stopped. Check configuration, API and exclusive access to state.'
      );
      process.exitCode = 1;
    }
  }
}
