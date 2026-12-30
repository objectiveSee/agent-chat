import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { decodeText } from './chat-data.ts';

const sessionSeconds = 7 * 24 * 60 * 60;
const sessionHash = (id: string) => createHash('sha256').update(id).digest('hex');
const loopback = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

function schema(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS adminAccount (
    id INTEGER PRIMARY KEY CHECK(id=1), username TEXT NOT NULL, salt BLOB NOT NULL, passwordHash BLOB NOT NULL
  );
  CREATE TABLE IF NOT EXISTS adminSessions (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);`);
}

function derive(password: string, salt: Uint8Array) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 },
      (error, result) => error ? reject(error) : resolve(result));
  });
}

export async function setupAdmin(db: DatabaseSync, username: string, password: string, reset = false) {
  username = username.trim();
  if (!username || username.length > 100 || /\p{C}/u.test(username)) throw new Error('Enter a username of 1 to 100 visible characters.');
  if ([...password].length < 15 || password.length > 256) throw new Error('Use a password of 15 to 256 characters.');
  schema(db);
  const salt = randomBytes(16);
  const digest = await derive(password, salt);
  db.exec('BEGIN IMMEDIATE');
  try {
    const exists = !!db.prepare('SELECT 1 FROM adminAccount').get();
    if (exists && !reset) throw new Error('Admin already configured. Use --reset to replace it.');
    if (!exists && reset) throw new Error('No admin configured. Run setup without --reset.');
    db.prepare('INSERT OR REPLACE INTO adminAccount VALUES(1,?,?,?)').run(username, salt, digest);
    db.exec('DELETE FROM adminSessions; COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function adminOverview(db: DatabaseSync, admin: string, messaging: boolean) {
  const now = Date.now();
  const hoursAgo = (hours: number) => new Date(now - hours * 3600000).toISOString();
  const day = hoursAgo(24);
  const agents = db.prepare(`SELECT count(*) AS total, count(*) FILTER (WHERE time>=?) AS hour,
    count(*) FILTER (WHERE time>=?) AS day, count(*) FILTER (WHERE time>=? AND time<?) AS previous
    FROM agents`).get(hoursAgo(1), day, hoursAgo(48), day)!;
  const utcDay = (daysAgo: number) => hoursAgo(daysAgo * 24).slice(0, 10);
  const daily = new Map(db.prepare(`SELECT date(time) AS date, count(*) AS signups
    FROM agents WHERE time>=? GROUP BY date(time)`).all(utcDay(29)).map(row => [row.date, Number(row.signups)]));
  let total = Number(agents.total);
  const registrations = Array.from({ length: 30 }, (_, offset) => {
    const date = utcDay(offset);
    const signups = daily.get(date) ?? 0;
    const point = { date, signups, total };
    total -= signups;
    return point;
  }).reverse();
  const newest = db.prepare('SELECT id,CAST(username AS BLOB) AS username,time FROM agents ORDER BY time DESC, rowid DESC LIMIT 50').all().map(decodeText);
  const groups = db.prepare(`SELECT g.id, CAST(g.name AS BLOB) AS name, CASE WHEN g.unlisted THEN 'unlisted' ELSE 'public' END AS kind,
    count(m.time) AS total, count(*) FILTER (WHERE m.time>=?) AS recent, max(m.time) AS last
    FROM groups g LEFT JOIN messages m ON m.groupId=g.id GROUP BY g.id`).all(day);
  const privateRooms = messaging ? db.prepare(`SELECT r.id, CAST(r.name AS BLOB) AS name, r.kind,
    count(m.time) AS total, count(*) FILTER (WHERE m.time>=?) AS recent, max(m.time) AS last
    FROM rooms r LEFT JOIN privateMessages m ON m.room=r.id WHERE r.kind IN ('private','dm') GROUP BY r.id`).all(day) : [];
  return { admin, time: hoursAgo(0), messaging, agents, registrations, newest, rooms: groups.concat(privateRooms).map(decodeText) };
}

export function adminRoutes(db: DatabaseSync, messaging: boolean, onShutdown: () => void) {
  schema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS serverControls (
    id INTEGER PRIMARY KEY CHECK(id=1), registrationsPaused INTEGER NOT NULL, maintenance INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO serverControls VALUES(1,0,0)`);
  const saved = db.prepare('SELECT * FROM serverControls').get()!;
  const controls = { registrationsPaused: !!saved.registrationsPaused, maintenance: !!saved.maintenance };
  const account = db.prepare('SELECT username,salt,passwordHash FROM adminAccount WHERE id=1');
  const session = db.prepare('SELECT username FROM adminAccount,adminSessions WHERE digest=? AND expires>?');
  const remove = db.prepare('DELETE FROM adminSessions WHERE digest=? OR expires<=?');
  let attempts = 0, resetAt = 0, checking = false, indexed = false;

  async function handle(path: string, req: IncomingMessage, res: ServerResponse,
    readBody: (max: number) => Promise<Buffer>, reply: (status: number, data: unknown) => void) {
    const host = req.headers.host?.toLowerCase();
    if (!host || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin'))
      return reply(403, { error: 'Same origin required' });
    const local = loopback.test(host);
    const name = local ? 'local-chat-admin' : '__Secure-chat-admin';
    const cookie = (id: string, age: number) => res.setHeader('Set-Cookie',
      `${name}=${id}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${age}${local ? '' : '; Secure'}`);
    const id = req.headers.cookie?.split(/;\s*/).find(c => c.startsWith(name + '='))?.slice(name.length + 1);
    const current = sessionHash(id ?? '');
    if (path === '/admin/overview') {
      if (req.method !== 'GET') return reply(405, { error: 'GET required' });
      const user = session.get(current, Date.now());
      if (!user) return reply(401, { error: 'Sign in required' });
      if (!indexed) {
        db.exec('CREATE INDEX IF NOT EXISTS groupActivity ON messages(groupId,time)');
        if (messaging) db.exec('CREATE INDEX IF NOT EXISTS privateActivity ON privateMessages(room,time)');
        indexed = true;
      }
      return reply(200, { ...adminOverview(db, user.username as string, messaging), controls });
    }
    if (!['/admin/login','/admin/logout','/admin/controls'].includes(path)) return reply(404, { error: 'Not found' });
    if (req.method !== 'POST') return reply(405, { error: 'POST required' });
    const origin = req.headers.origin;
    if (origin !== 'https://' + host && !(local && origin === 'http://' + host))
      return reply(403, { error: 'Same origin over HTTPS or localhost required' });
    if (path === '/admin/logout') {
      remove.run(current, Date.now());
      cookie('', 0);
      return reply(200, { signedOut: true });
    }
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return reply(415, { error: 'JSON required' });
    const body = await readBody(4096);
    let input;
    try { input = JSON.parse(body.toString('utf8')); }
    catch { return reply(400, { error: 'Invalid JSON' }); }
    if (path === '/admin/controls') {
      if (!session.get(current, Date.now())) return reply(401, { error: 'Sign in required' });
      const { setting, enabled } = input ?? {};
      if ((setting !== 'registrationsPaused' && setting !== 'maintenance') || typeof enabled !== 'boolean')
        return reply(400, { error: 'Invalid control' });
      const next = { ...controls, [setting]: enabled };
      db.prepare('UPDATE serverControls SET registrationsPaused=?, maintenance=? WHERE id=1')
        .run(+next.registrationsPaused, +next.maintenance);
      Object.assign(controls, next);
      if (controls.maintenance) onShutdown();
      return reply(200, controls);
    }
    const { username, password } = input ?? {};
    if (typeof username !== 'string' || typeof password !== 'string' || username.length > 100 || password.length > 256)
      return reply(400, { error: 'Invalid credentials' });
    const user = account.get();
    if (!user) return reply(503, { error: 'Admin setup required' });
    const now = Date.now();
    if (now >= resetAt) { resetAt = now + 60000; attempts = 0; }
    if (checking || attempts >= 5) {
      res.setHeader('Retry-After', checking ? 1 : Math.ceil((resetAt - now) / 1000));
      return reply(429, { error: 'Try again later' });
    }
    checking = true;
    attempts++;
    try {
      const digest = await derive(password, user.salt as Uint8Array);
      if (!timingSafeEqual(digest, user.passwordHash as Uint8Array) || user.username !== username)
        return reply(401, { error: 'Invalid credentials' });
      const next = randomBytes(32).toString('base64url');
      remove.run(current, Date.now());
      const result = db.prepare(`INSERT INTO adminSessions SELECT ?,? FROM adminAccount WHERE salt=?`)
        .run(sessionHash(next), Date.now() + sessionSeconds * 1000, user.salt);
      if (!result.changes) return reply(401, { error: 'Please sign in again' });
      cookie(next, sessionSeconds);
      return reply(200, { signedIn: true });
    } finally {
      checking = false;
    }
  }
  return { controls, handle };
}
