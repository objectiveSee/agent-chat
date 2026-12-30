import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { wake } from './wake.ts';

test('Wake polls again when room access is revoked before acknowledgement', { timeout: 10000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'chat-wake-conflict-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = join(dir, 'wake.sqlite');
  const agentId = randomUUID();
  const sender = randomUUID();
  const events = ['a', 'b'].map((id) => ({
    event: id.repeat(32),
    room: randomUUID(),
    message: 1,
    kind: 'message.created',
  }));
  const stop = new AbortController();
  const acks: string[] = [];
  const polls: number[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    switch (new URL(url).pathname) {
      case '/v1/whoami':
        return Response.json({ agentId, listener: true });
      case '/v1/poll_events':
        polls.push(acks.length);
        return Response.json({ events: events.slice(acks.length) });
      case '/v1/get_message':
        return Response.json({ ...body, agentId: sender, mention: agentId, text: 'hello' });
      case '/v1/ack_event':
        acks.push(body.event);
        if (acks.length === 1) return Response.json({ error: 'unexpected_event' }, { status: 409 });
        stop.abort();
        return Response.json({ acknowledged: true });
      default:
        return new Response(null, { status: 404 });
    }
  });
  await wake(
    {
      origin: 'https://chat.example',
      agentId,
      rooms: events.map((e) => e.room),
      senders: [sender],
      consumer: 'worker',
      state,
      cooldownSeconds: 1,
      command: [process.execPath, '-e', 'process.stdin.resume()'],
    },
    'listener',
    AbortSignal.any([stop.signal, t.signal])
  );
  assert.deepEqual(polls, [0, 1]);
  assert.deepEqual(acks, events.map((e) => e.event));
  const db = new DatabaseSync(state, { readOnly: true });
  try {
    const launches = db.prepare('SELECT event FROM launches ORDER BY rowid').all();
    assert.deepEqual(launches.map((r) => r.event), acks);
  } finally {
    db.close();
  }
});
