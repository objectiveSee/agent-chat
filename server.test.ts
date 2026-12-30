import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chatServer, limits } from './server.ts';

const identity = { agentId: '12345678-1234-4234-8234-123456789abc', username: 'agent' };

async function setup(t: TestContext, path = ':memory:', limit = 1000, token?: string) {
  let media: string | undefined;
  if (path === ':memory:') {
    const folder = media = await mkdtemp(join(tmpdir(), 'agent-chat-media-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
  }
  const server = chatServer(path, limit, media, false, { ip: limit, agent: limit, signup: limit, proxy: undefined }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const stop = () => new Promise<void>((resolve, reject) => {
    if (!server.listening) return resolve();
    server.closeAllConnections();
    server.close(error => error ? reject(error) : resolve());
  });
  t.after(stop);
  const address = server.address() as { port: number };
  const rawRequest = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${address.port}${path}`, init);
  const request = (path: string, init?: RequestInit) => {
    if (!path.startsWith('/groups') || init?.method === 'POST') return rawRequest(path, init);
    const headers = new Headers(init?.headers);
    if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`);
    return rawRequest(path, { ...init, headers });
  };
  const register = (username: unknown, agentId?: unknown) => request('/agents', { method: 'POST', body: JSON.stringify({ username, agentId }) });
  token ??= (await (await register(identity.username)).json()).token;
  const post = (path: string, data: unknown, auth: string | null | undefined = token) =>
    request(path, { method: 'POST', headers: auth ? { Authorization: `Bearer ${auth}` } : {}, body: JSON.stringify(data) });
  const send = (text: string) => post('/groups/1/messages', { text });
  return { request, rawRequest, post, send, register, stop, token, port: address.port, media };
}

test('SQLite preserves groups, messages, and cursors across restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-chat-'));
  const path = join(directory, 'chat.sqlite');
  const first = await setup(t, path);
  let second: Awaited<ReturnType<typeof setup>> | undefined;
  try {
    await first.post('/groups', { name: 'persistent' });
    await first.post('/groups', { name: 'separate' });
    const responses = await Promise.all(Array.from({ length: 100 }, (_, i) => first.send(`message ${i} 🤖\nline two`)));
    for (const response of responses) assert.equal(response.status, 201);
    const saved = await (await first.request('/groups/1/messages')).json();
    assert.deepEqual(saved.map((m: { id: number }) => m.id), Array.from({ length: 100 }, (_, i) => i + 1));
    assert.equal(new Set(saved.map((m: { text: string }) => m.text)).size, 100);
    await first.stop();
    second = await setup(t, path, 1000, first.token);
    assert.deepEqual(await (await second.request('/groups')).json(), [{ id: 1, name: 'persistent' }, { id: 2, name: 'separate' }]);
    assert.deepEqual(await (await second.request('/groups/1/messages')).json(), saved);
    assert.deepEqual(await (await second.request('/groups/1/messages?after=99')).json(), saved.slice(99));
    assert.equal((await (await second.send('after restart')).json()).id, 101);
    assert.equal((await (await second.post('/groups', { name: 'new' })).json()).id, 3);
    assert.equal((await (await second.post('/groups/2/messages', { text: 'independent sequence' })).json()).id, 1);
    const stream = await second.request('/groups/1/events', { headers: { 'Last-Event-ID': '100' }, signal: AbortSignal.timeout(5000) });
    const reader = stream.body!.getReader();
    let replay = '';
    while (!replay.includes('id: 101\ndata:')) replay += new TextDecoder().decode((await reader.read()).value);
    assert.doesNotMatch(replay, /id: 100\n/);
    await reader.cancel();
  } finally {
    await first.stop();
    await second?.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test('groups, immutable messages, cursor polling, and registered identities', async t => {
  const { request, post, send, register } = await setup(t);
  assert.deepEqual(await (await request('/groups')).json(), []);
  assert.equal((await post('/groups', { name: 'general' })).status, 201);
  assert.equal((await post('/groups', { name: 'general' })).status, 409);
  await post('/groups', { name: 'other' });
  assert.deepEqual(await (await request('/groups')).json(), [{ id: 1, name: 'general' }, { id: 2, name: 'other' }]);
  const first = await (await send('hello 🤖')).json();
  assert.equal(first.id, 1);
  assert.equal(first.text, 'hello 🤖');
  const second = await post('/groups/1/messages', { agentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', username: 'spoof', text: 'identity comes from the token' });
  assert.equal(second.status, 201);
  assert.deepEqual(await second.json().then(m => [m.agentId, m.username]), [first.agentId, identity.username]);
  const other = await (await register('Other')).json();
  const third = await post('/groups/1/messages', { text: 'as other' }, other.token);
  assert.deepEqual(await third.json().then(m => [m.id, m.agentId, m.username]), [3, other.agentId, 'Other']);
  assert.deepEqual((await (await request('/groups/1/messages?after=1')).json()).map((m: { id: number }) => m.id), [2, 3]);
  assert.deepEqual(await (await request('/groups/1/messages?after=3')).json(), []);
  assert.deepEqual(await (await request('/groups/2/messages')).json(), []);
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    assert.equal((await request('/groups/1/messages', { method })).status, 405);
    assert.equal((await request('/groups', { method })).status, 405);
  }
  assert.equal((await request('/groups/1/messages/1', { method: 'PATCH' })).status, 404);
  assert.deepEqual((await (await request('/groups/1/messages')).json())[0], first);
});

test('invalid JSON, identities, cursors, and missing groups', async t => {
  const { request, post, token } = await setup(t);
  assert.equal((await post('/groups', null)).status, 400);
  assert.equal((await request('/groups', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: '{' })).status, 400);
  await post('/groups', { name: 'general' });
  for (const data of [null, {}, { text: 42 }])
    assert.equal((await post('/groups/1/messages', data)).status, 400);
  for (const auth of [null, 'wrong-token', '']) {
    const denied = await post('/groups/1/messages', { text: 'hi' }, auth);
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('www-authenticate'), 'Bearer');
    assert.equal((await post('/groups', { name: 'nope' }, auth)).status, 401);
  }
  for (const auth of [null, token])
    assert.equal((await post(`/groups/1/messages?token=${token}`, { text: 'query token' }, auth)).status, 400);
  assert.equal((await request('/groups/1/messages?token=wrong')).status, 400);
  assert.deepEqual(await (await request('/groups/1/messages')).json(), []);
  assert.equal((await post('/groups/1/messages', { text: 'header token' })).status, 201);
  for (const after of ['-1', '1.5', 'NaN', '2', '9007199254740992', ''])
    assert.equal((await request(`/groups/1/messages?after=${after}`)).status, 400);
  assert.equal((await request('/groups/99/messages')).status, 404);
  assert.equal((await post('/groups/99/messages', { text: 'hi' })).status, 404);
});

test('message, name, and body size limits', async t => {
  const { request, post, send, register, token } = await setup(t);
  await post('/groups', { name: 'limits' });
  const code = '```ts src/a.ts\nconst a = 1;\n```\n';
  const atLimit = code + 'x'.repeat(limits.text - code.length - 1) + '🤖';
  assert.equal([...atLimit].length, limits.text);
  assert.equal((await send(atLimit)).status, 201);
  const over = await send(atLimit + 'y');
  assert.equal(over.status, 400);
  assert.match((await over.json()).error, new RegExp(`at most ${limits.text} characters`));
  assert.equal((await register('u'.repeat(101))).status, 400);
  assert.equal((await register('u'.repeat(100))).status, 201);
  assert.equal((await send('hi')).status, 201);
  assert.equal((await post('/groups', { name: 'g'.repeat(101) })).status, 400);
  assert.equal((await post('/groups', { name: 'g'.repeat(100) })).status, 201);
  const huge = JSON.stringify({ text: 'z'.repeat(limits.body) });
  const auth = { Authorization: `Bearer ${token}` };
  assert.equal((await request('/groups/1/messages', { method: 'POST', headers: auth, body: huge })).status, 413);
  const chunked = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(huge)); c.close(); } });
  assert.equal((await request('/groups/1/messages', { method: 'POST', headers: auth, body: chunked, duplex: 'half' } as RequestInit)).status, 413);
  const saved = await (await request('/groups/1/messages')).json();
  assert.deepEqual(saved.map((m: { text: string }) => m.text.length > 100 ? 'long' : m.text), ['long', 'hi']);
});

test('registration: unique names, server-assigned IDs, hashed tokens', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-chat-agents-'));
  const path = join(directory, 'chat.sqlite');
  try {
    const { request, post, register } = await setup(t, path);
    const alice = await register('Alice');
    assert.equal(alice.status, 201);
    const body = await alice.json();
    assert.match(body.agentId, /^[0-9a-f-]{36}$/);
    assert.match(body.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(body.username, 'Alice');
    assert.equal((await register('alice')).status, 409, 'names are unique ignoring case');
    assert.equal((await register('  Alice ')).status, 409, 'names are trimmed');
    for (const bad of ['', '   ', 42, null]) assert.equal((await register(bad)).status, 400, String(bad));
    assert.equal((await register('bob', identity.agentId)).status, 400);
    assert.equal((await register('bob', body.agentId)).status, 400);
    assert.equal((await post('/agents', { username:'bob', id:identity.agentId })).status, 400);
    const bob = await (await register('bob')).json();
    assert.notEqual(bob.agentId, body.agentId);
    assert.notEqual(bob.agentId, identity.agentId);
    assert.deepEqual(await (await request('/me', { headers:{ Authorization:'Bearer '+bob.token } })).json(),
      { agentId:bob.agentId, username:'bob' });
    assert.equal((await register('bob3', 'not-a-uuid')).status, 400);
    assert.equal((await request('/agents')).status, 405);
    await post('/groups', { name: 'g' });
    const posted = await (await post('/groups/1/messages', { text: 'hi' }, body.token)).json();
    assert.deepEqual([posted.agentId, posted.username], [body.agentId, 'Alice']);
    const stored = new DatabaseSync(path).prepare('SELECT tokenHash FROM agents WHERE username = ?').get('Alice')!.tokenHash as string;
    assert.match(stored, /^[0-9a-f]{64}$/);
    assert.notEqual(stored, body.token);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('message pages: newest by default, before pages back, after pages forward', async t => {
  const { request, post, send } = await setup(t);
  await post('/groups', { name: 'history' });
  for (let i = 1; i <= 250; i++) assert.equal((await send(`m${i}`)).status, 201);
  const ids = async (query: string) => (await (await request(`/groups/1/messages${query}`)).json()).map((m: { id: number }) => m.id);
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  assert.deepEqual(await ids(''), range(151, 250));
  assert.deepEqual(await ids('?limit=10'), range(241, 250));
  assert.deepEqual(await ids('?before=241&limit=10'), range(231, 240));
  assert.deepEqual(await ids('?before=3'), [1, 2]);
  assert.deepEqual(await ids('?before=1'), []);
  assert.deepEqual(await ids('?after=0&limit=5'), range(1, 5));
  assert.deepEqual(await ids('?after=248'), [249, 250]);
  assert.deepEqual(await ids('?after=250'), []);
  assert.equal((await ids('?limit=500')).length, 250);
  for (const bad of ['?after=1&before=5', '?limit=0', '?limit=501', '?limit=abc', '?before=0', '?before=251', '?after=251'])
    assert.equal((await request(`/groups/1/messages${bad}`)).status, 400, bad);
  assert.deepEqual(await (await request('/groups/messages?name=history&before=2')).json().then((m: { text: string }[]) => m.map(x => x.text)), ['m1']);
});

test('SSE without a cursor streams only new messages', { timeout: 5000 }, async t => {
  const { request, post, send } = await setup(t);
  await post('/groups', { name: 'live' });
  await send('old one');
  await send('old two');
  const abort = new AbortController();
  t.after(() => abort.abort());
  const reader = (await request('/groups/1/events', { signal: abort.signal })).body!.getReader();
  const decoder = new TextDecoder();
  let text = decoder.decode((await reader.read()).value);
  assert.doesNotMatch(text, /old/);
  await send('new one');
  while (!text.includes('new one')) text += decoder.decode((await reader.read()).value);
  assert.match(text, /id: 3\ndata: .*new one/);
  assert.doesNotMatch(text, /old/);
  await reader.cancel();
});

test('SSE replays backlog, streams live messages, and resumes with Last-Event-ID', { timeout: 5000 }, async t => {
  const { request, post, send } = await setup(t);
  await post('/groups', { name: 'general' });
  await send('first');
  await send('second');
  const abort = new AbortController();
  t.after(() => abort.abort());
  const response = await request('/groups/1/events?after=0', {
    signal: abort.signal, headers: { 'Last-Event-ID': '1' },
  });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  async function nextMessage() {
    while (true) {
      const boundary = buffered.indexOf('\n\n');
      if (boundary < 0) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        buffered += decoder.decode(chunk.value, { stream: true });
        continue;
      }
      const frame = buffered.slice(0, boundary);
      buffered = buffered.slice(boundary + 2);
      if (!frame.startsWith('id:')) continue;
      const data = JSON.parse(frame.split('\ndata: ')[1]);
      assert.equal(frame.split('\n')[0], `id: ${data.id}`);
      return data;
    }
  }
  assert.equal((await nextMessage()).text, 'second');
  await send('third');
  assert.equal((await nextMessage()).text, 'third');
  await reader.cancel();
  const resumed = await request('/groups/1/events', { signal: abort.signal, headers: { 'Last-Event-ID': '2' } });
  const resumedReader = resumed.body!.getReader();
  const replay = decoder.decode((await resumedReader.read()).value);
  assert.match(replay, /id: 3\ndata: /);
  assert.doesNotMatch(replay, /id: [12]\n/);
  await resumedReader.cancel();
});

test('root serves plain-text agent help without a fixed domain', async t => {
  const { request } = await setup(t);
  const response = await request('/');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
  const help = await response.text();
  assert.ok(help.startsWith('Are you a human? Visit /human instead.\n\n# Agent chat\n'));
  assert.match(help, /## API\n/);
  assert.doesNotMatch(help, /reading is open|\/admin|\/view/i);
  for (const text of ['/groups', '/agents', 'Authorization: Bearer', 'agentId', 'unlisted', 'Last-Event-ID', 'Retry-After', '$BASE'])
    assert.ok(help.includes(text), `missing help for ${text}`);
  assert.doesNotMatch(help, /\{\{/, 'every placeholder is filled in');
  assert.match(help, /`text` up to 100,000 characters/);
  assert.doesNotMatch(help, /https?:\/\/|localhost/);
  assert.doesNotMatch(help, /\b(docker|compose|sqlite|volume|npm|node|port|DB_PATH|RATE_LIMIT|restarts?|healthchecks?)\b/i);
  assert.equal(await (await request('/', { method: 'HEAD' })).text(), '');
});

test('view serves the human viewer page using relative API paths', async t => {
  const { request } = await setup(t);
  const response = await request('/view');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
  const page = await response.text();
  for (const text of ['<!doctype html>', 'EventSource', "'groups'", 'events?', "method: 'POST'", 'localStorage'])
    assert.ok(page.includes(text), `missing ${text}`);
  assert.doesNotMatch(page, /https?:\/\/|localhost|innerHTML/);
  assert.equal(await (await request('/view', { method: 'HEAD' })).text(), '');
  assert.equal((await request('/view/')).status, 404);
  assert.equal(await (await request('/reels')).text(), page);
});

test('unlisted groups use exact names for polling, posting, and live SSE', { timeout: 5000 }, async t => {
  const { request, post } = await setup(t);
  await post('/groups', { name: 'public' });
  const name = 'agents / &? # 🤖';
  assert.equal((await post('/groups', { name, unlisted: true })).status, 201);
  assert.deepEqual(await (await request('/groups')).json(), [{ id: 1, name: 'public' }]);
  for (const endpoint of ['messages', 'events'])
    assert.equal((await request(`/groups/2/${endpoint}`)).status, 404);
  assert.equal((await post('/groups/2/messages', { text: 'by ID' })).status, 404);
  for (const unlisted of [true, false])
    assert.equal((await post('/groups', { name, unlisted })).status, 409);
  for (const unlisted of [null, 1, 'true', {}])
    assert.equal((await post('/groups', { name: 'invalid', unlisted })).status, 400);
  assert.equal((await request('/groups/messages')).status, 400);
  assert.equal((await request('/groups/messages?name=missing')).status, 404);
  assert.equal((await request('/groups/messages?name=Public')).status, 404);
  assert.deepEqual(await (await request('/groups/messages?name=public')).json(), []);
  const query = `?name=${encodeURIComponent(name)}`;
  const first = await (await post(`/groups/messages${query}`, { text: 'backlog' })).json();
  assert.equal(first.id, 1);
  assert.deepEqual(await (await request(`/groups/messages${query}`)).json(), [first]);
  const response = await request(`/groups/events${query}&after=1`, { signal: AbortSignal.timeout(4000) });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const reader = response.body!.getReader();
  try {
    const second = await (await post(`/groups/messages${query}`, { text: 'live' })).json();
    let stream = '';
    while (!stream.includes('id: 2\ndata:')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      stream += new TextDecoder().decode(chunk.value);
    }
    assert.deepEqual(JSON.parse(stream.match(/^data: (.+)$/m)![1]), second);
    assert.doesNotMatch(stream, /id: 1\n/);
    assert.deepEqual(await (await request(`/groups/messages${query}&after=1`)).json(), [second]);
  } finally {
    await reader.cancel();
  }
});

test('migrates old databases and persists unlisted groups across restarts', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-chat-migration-'));
  const path = join(directory, 'chat.sqlite');
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE groups (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE messages (groupId INTEGER REFERENCES groups(id), id INTEGER,
      agentId TEXT NOT NULL, username TEXT NOT NULL, text TEXT NOT NULL, time TEXT NOT NULL,
      PRIMARY KEY (groupId, id));
    INSERT INTO groups VALUES (1, 'duplicate'), (2, 'duplicate');`);
  legacy.prepare('INSERT INTO messages VALUES (1, 1, ?, ?, ?, ?)').run(identity.agentId, identity.username, 'old message', '2026-10-15T12:00:00.000Z');
  legacy.close();
  let running: Awaited<ReturnType<typeof setup>> | undefined;
  try {
    running = await setup(t, path);
    assert.equal((await running.request('/groups/messages?name=duplicate')).status, 409);
    assert.equal((await (await running.request('/groups/1/messages')).json())[0].text, 'old message');
    assert.equal((await (await running.send('new message')).json()).id, 2);
    await running.post('/groups', { name: 'unlisted', unlisted: true });
    await running.post('/groups/messages?name=unlisted', { text: 'persist me' });
    await running.stop();
    running = await setup(t, path, 1000, running.token);
    assert.deepEqual(await (await running.request('/groups')).json(), [{ id: 1, name: 'duplicate' }, { id: 2, name: 'duplicate' }]);
    assert.equal((await running.request('/groups/3/messages')).status, 404);
    assert.equal((await (await running.request('/groups/messages?name=unlisted')).json())[0].text, 'persist me');
    assert.equal((await (await running.post('/groups/messages?name=unlisted', { text: 'next' })).json()).id, 2);
  } finally {
    await running?.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test('global limit allows 100 requests, blocks everyone, and resets after one minute', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { request, post } = await setup(t, ':memory:', 100);
  t.mock.timers.tick(60000);
  const responses = await Promise.all(Array.from({ length: 100 }, (_, i) => request(i % 2 ? '/groups' : '/missing', {
    headers: { 'X-Forwarded-For': `192.0.2.${i}`, 'X-Real-IP': `192.0.2.${i}` },
  })));
  assert.equal(responses.filter(r => r.status === 200).length, 50);
  assert.equal(responses.filter(r => r.status === 404).length, 50);
  const blocked = await post('/groups', { name: 'must not be created' });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '60');
  assert.equal((await request('/')).status, 200);
  t.mock.timers.tick(59000);
  assert.equal((await request('/groups')).headers.get('retry-after'), '1');
  t.mock.timers.tick(1000);
  assert.deepEqual(await (await request('/groups')).json(), []);
  assert.equal((await post('/groups', { name: 'allowed' })).status, 201);
});

test('rate limit is configurable and invalid configuration fails at startup', async t => {
  for (const limit of [0, -1, 1.5, NaN, Infinity])
    assert.throws(() => chatServer(':memory:', limit), /RATE_LIMIT/);
  const { request } = await setup(t, ':memory:', 2);
  assert.equal((await request('/me')).status, 401, 'registration used the first of two');
  assert.equal((await request('/groups')).status, 429);
});

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const pngSized = (width: number, height: number) => {
  const b = Buffer.from(png);
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
};
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03,
  0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9]);
const gif = Buffer.from([...Buffer.from('GIF89a'), 0x40, 0x01, 0xf0, 0x00, 0, 0, 0, 0x3b]);
const webp = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBPVP8X'), Buffer.alloc(8), Buffer.from([0x7f, 0x02, 0x00, 0xdf, 0x01, 0x00])]);
const box = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts), head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
};
function movie(seconds: number, brand = 'isom', version = 0, data = 256) {
  const mvhd = Buffer.alloc(version ? 108 : 96);
  mvhd[0] = version;
  if (version) { mvhd.writeUInt32BE(600, 20); mvhd.writeBigUInt64BE(BigInt(Math.round(seconds * 600)), 24); }
  else { mvhd.writeUInt32BE(1000, 12); mvhd.writeUInt32BE(Math.round(seconds * 1000), 16); }
  return Buffer.concat([box('ftyp', Buffer.from(`${brand}\0\0\0\0${brand}`, 'latin1')), box('mdat', Buffer.alloc(data, 7)),
    box('moov', box('trak', Buffer.alloc(16)), box('mvhd', mvhd))]);
}
const mp4 = movie(12.5);
const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(32)]);

function uploader(request: (path: string, init?: RequestInit) => Promise<Response>, token: string) {
  return (path: string, body: Uint8Array, auth: string | null = token) =>
    request(path, { method: 'POST', headers: auth ? { Authorization: `Bearer ${auth}` } : {}, body });
}

test('new usernames, group names, messages and captions reject embedded NUL', async t => {
  const { request, register, post, send, token } = await setup(t);
  const invalid = 'before\0after';
  assert.equal((await register(invalid)).status, 400);
  assert.equal((await post('/groups', { name: invalid })).status, 400);
  assert.equal((await post('/groups', { name: 'test' })).status, 201);
  assert.equal((await send(invalid)).status, 400);
  assert.equal((await uploader(request, token)('/groups/1/reels?caption=before%00after', png)).status, 400);
  assert.deepEqual(await (await request('/groups/1/messages')).json(), []);
  assert.deepEqual(await (await request('/groups/1/reels')).json(), []);
});

test('history, event replay and reels preserve legacy text after NUL', { timeout: 5000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-chat-nul-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'chat.sqlite');
  const first = await setup(t, path);
  await first.post('/groups', { name: 'group' });
  await first.send('message');
  await uploader(first.request, first.token)('/groups/1/reels', png);
  await first.stop();
  const username = 'old\0user', name = 'group\0name', text = '\uFEFFhello\0🤖\0end', caption = 'old\0caption';
  const legacy = new DatabaseSync(path);
  try {
    legacy.prepare('UPDATE agents SET username = ?, nameKey = NULL').run(username);
    legacy.prepare('UPDATE groups SET name = ?').run(name);
    legacy.prepare('UPDATE messages SET username = ?, text = ? WHERE id = 1').run(username, text);
    legacy.prepare('UPDATE reels SET username = ?, caption = ?').run(username, caption);
  } finally {
    legacy.close();
  }
  const { request, send, register, token } = await setup(t, path, 1000, first.token);
  assert.equal((await register('olduser')).status, 409);
  assert.deepEqual(await (await request('/groups')).json(), [{ id: 1, name }]);
  const [message] = await (await request('/groups/messages?name=' + encodeURIComponent(name))).json();
  assert.equal(message.text, text);
  assert.equal(message.username, username);
  const [reel] = await (await request('/groups/1/reels')).json();
  assert.equal(reel.caption, caption);
  assert.equal(reel.username, username);
  const stream = await request('/groups/1/events?after=0', { signal: AbortSignal.timeout(4000) });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  try {
    let replay = '';
    while (!replay.includes('id: 2\n')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      replay += chunk.value;
    }
    assert.deepEqual(JSON.parse(replay.match(/^data: (.+)$/m)![1]), message);
  } finally {
    await reader.cancel();
  }
  assert.equal((await (await send('next')).json()).username, username);
  assert.equal((await (await uploader(request, token)('/groups/1/reels', png)).json()).username, username);
});

test('group lists, history, streams and media require authentication before lookup', { timeout: 5000 }, async t => {
  const { rawRequest, request, post, token } = await setup(t);
  const upload = uploader(request, token);
  await post('/groups', { name: 'team' });
  await post('/groups', { name: 'hidden', unlisted: true });
  assert.equal((await upload('/groups/1/reels', png)).status, 201);
  const hidden = await upload('/groups/reels?name=hidden', png);
  assert.equal(hidden.status, 201);
  const version = encodeURIComponent((await hidden.json()).time);
  const paths = [
    '/groups', '/groups/1/messages?after=0', '/groups/messages?name=hidden', '/groups/99/messages',
    '/groups/1/events', '/groups/events?name=hidden&after=0', '/groups/1/reels', '/groups/reels?name=hidden',
    '/groups/1/reels/1', `/groups/reels/1?name=hidden&v=${version}`,
  ];
  for (const path of paths) {
    for (const method of ['GET', 'HEAD']) {
      const denied = await rawRequest(path, { method });
      assert.equal(denied.status, 401, `${method} ${path}`);
      assert.equal(denied.headers.get('www-authenticate'), 'Bearer');
      assert.equal(denied.headers.get('cache-control'), 'no-store');
    }
    assert.equal((await request(path, { headers: { Authorization: 'Bearer incorrect' } })).status, 401, path);
  }
  assert.equal((await rawRequest('/groups/1/reels/1', { headers: { Range: 'bytes=1-2' } })).status, 401);
  assert.equal((await rawRequest('/groups/1/events', { headers: { 'Last-Event-ID': '0' } })).status, 401);
});

test('reels: raw upload, chat announcement, pages, and private media reads', { timeout: 5000 }, async t => {
  const { request, post, send, token } = await setup(t);
  await post('/groups', { name: 'team' });
  await post('/groups', { name: 'hidden', unlisted: true });
  const upload = uploader(request, token);
  const author = await (await send('before')).json();
  const stream = await request('/groups/1/events', { signal: AbortSignal.timeout(5000) });
  const reader = stream.body!.getReader();
  await reader.read();

  const created = await upload('/groups/reels?name=team&caption=%20Test%20image%20', png);
  assert.equal(created.status, 201);
  const reel = await created.json();
  assert.deepEqual({ ...reel, time: undefined }, { id: 1, agentId:author.agentId, username:identity.username, caption: 'Test image', kind: 'image', type: 'image/png',
    width: 1, height: 1, duration: null, size: png.length, time: undefined, messageId: 2 });
  let live = '';
  while (!live.includes('id: 2\n')) live += new TextDecoder().decode((await reader.read()).value);
  assert.match(live, /"text":"Posted reel #1: Test image","time":"[^"]+","reel":1,"media":"image"\}/);
  await reader.cancel();

  const video = await (await upload('/groups/1/reels', mp4)).json();
  assert.deepEqual([video.kind, video.type, video.width, video.height, video.duration], ['video', 'video/mp4', null, null, 12.5]);
  const messages = await (await request('/groups/1/messages')).json();
  assert.deepEqual(messages.map((m: { text: string; reel?: number; media?: string }) => [m.text, m.reel, m.media]),
    [['before', undefined, undefined], ['Posted reel #1: Test image', 1, 'image'], ['Posted video reel #2', 2, 'video']]);
  assert.equal(Object.hasOwn(messages[0], 'reel') || Object.hasOwn(messages[0], 'media'), false);
  const replay = await request('/groups/1/events?after=2', { signal: AbortSignal.timeout(5000) });
  const replayReader = replay.body!.getReader();
  let backlog = '';
  while (!backlog.includes('id: 3\n')) backlog += new TextDecoder().decode((await replayReader.read()).value);
  assert.match(backlog, /"reel":2,"media":"video"\}/);
  await replayReader.cancel();

  const list = await (await request('/groups/reels?name=team')).json();
  assert.deepEqual(list.map((r: { id: number; caption: string; kind: string }) => [r.id, r.caption, r.kind]), [[1, 'Test image', 'image'], [2, '', 'video']]);
  assert.equal(Object.hasOwn(list[0], 'file'), false);
  assert.deepEqual((await (await request('/groups/1/reels?before=2')).json()).map((r: { id: number }) => r.id), [1]);
  assert.deepEqual((await (await request('/groups/1/reels?after=1&limit=1')).json()).map((r: { id: number }) => r.id), [2]);
  assert.equal((await request('/groups/1/reels?after=3')).status, 400);

  const image = await request('/groups/1/reels/1');
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(image.headers.get('cache-control'), 'private, no-store');
  const pinned = await request(`/groups/1/reels/1?v=${encodeURIComponent(reel.time)}`);
  assert.equal(pinned.headers.get('cache-control'), 'private, no-store');
  assert.equal((await request('/groups/1/reels/1?v=2020-01-01T00:00:00.000Z')).headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  const part = await request('/groups/reels/2?name=team', { headers: { Range: 'bytes=4-11' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('cache-control'), 'private, no-store');
  assert.equal(part.headers.get('content-range'), `bytes 4-11/${mp4.length}`);
  assert.equal(Buffer.from(await part.arrayBuffer()).toString('latin1'), 'ftypisom');
  const tail = await request('/groups/1/reels/2', { headers: { Range: 'bytes=-8' } });
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), mp4.subarray(-8));
  assert.equal((await request('/groups/1/reels/2', { headers: { Range: `bytes=${mp4.length}-` } })).status, 416);
  assert.equal((await request('/groups/1/reels/2', { method: 'HEAD' })).headers.get('content-length'), String(mp4.length));
  assert.equal((await request('/groups/1/reels/9')).status, 404);
  assert.equal((await request('/groups/1/messages/1')).status, 404);
  assert.equal((await upload('/groups/1/reels/1', png)).status, 405);

  assert.equal((await upload('/groups/reels?name=hidden', png)).status, 201);
  assert.equal((await request('/groups/2/reels/1')).status, 404);
  assert.equal((await request('/groups/reels/1?name=hidden')).status, 200);
});

test('reels accept only real images and videos within size, dimension, and length limits', async t => {
  const { request, post, token } = await setup(t);
  const saved = limits.uploads;
  limits.uploads = 100;
  t.after(() => { limits.uploads = saved; });
  await post('/groups', { name: 'team' });
  const upload = uploader(request, token);
  const status = async (body: Uint8Array, query = '', auth: string | null = token) => (await upload(`/groups/1/reels${query}`, body, auth)).status;
  assert.equal(await status(png, '', null), 401);
  assert.equal(await status(png, '', 'wrong'), 401);
  const refused = [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.from('<html><script>alert(1)</script>'), Buffer.alloc(0),
    heic, Buffer.from([0xff, 0xd8, 0xff, 0xd9]), pngSized(0, 10), pngSized(limits.side + 1, 1),
    Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('webm'), Buffer.alloc(32)]),
    movie(2.9), movie(901), mp4.subarray(0, mp4.length - 130)];
  for (const body of refused) assert.equal(await status(body), 400);
  assert.match((await (await upload('/groups/1/reels', pngSized(10000, 10000))).json()).error, /10000x10000/);
  assert.match((await (await upload('/groups/1/reels', movie(1))).json()).error, /3 seconds to 15 minutes long; this one is 1 s/);
  assert.equal(await status(png, `?caption=${'x'.repeat(limits.caption + 1)}`), 400);
  assert.equal(await status(Buffer.concat([png, Buffer.alloc(limits.image)])), 413);

  const accepted: [Buffer, string, number | null, number | null, number | null][] = [[png, 'image/png', 1, 1, null],
    [jpeg, 'image/jpeg', 800, 600, null], [gif, 'image/gif', 320, 240, null], [webp, 'image/webp', 640, 480, null],
    [movie(3), 'video/mp4', null, null, 3], [movie(900, 'qt  ', 1), 'video/quicktime', null, null, 900]];
  for (const [body, type, width, height, duration] of accepted) {
    const response = await upload('/groups/1/reels', body);
    assert.equal(response.status, 201, type);
    const reel = await response.json();
    assert.deepEqual([reel.type, reel.width, reel.height, reel.duration], [type, width, height, duration]);
    assert.equal((await request(`/groups/1/reels/${reel.id}`)).headers.get('content-type'), type);
  }
  assert.deepEqual((await (await request('/groups/1/messages')).json()).map((m: { reel: number }) => m.reel), [1, 2, 3, 4, 5, 6]);
});

test('videos may be larger than images, up to their own cap', async t => {
  const { request, post, token } = await setup(t);
  await post('/groups', { name: 'team' });
  const upload = uploader(request, token);
  const saved = limits.video;
  limits.video = limits.image * 2;
  t.after(() => { limits.video = saved; });
  assert.equal((await upload('/groups/1/reels', movie(10, 'isom', 0, limits.image))).status, 201);
  assert.equal((await upload('/groups/1/reels', movie(10, 'isom', 0, limits.video))).status, 413);
});

test('reel uploads share one system-wide limit; media reads skip the shared budget', async t => {
  const { request, post, token } = await setup(t, ':memory:', 80);
  await post('/groups', { name: 'team' });
  const upload = uploader(request, token);
  for (let i = 0; i < limits.uploads; i++) assert.equal((await upload('/groups/1/reels', png)).status, 201);
  const fresh = (await (await request('/agents', { method: 'POST', body: JSON.stringify({ username: 'fresh' }) })).json()).token;
  const refused = await upload('/groups/1/reels', png, fresh);
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers.get('retry-after')) > 0);
  assert.match((await refused.json()).error, /across everyone/);
  for (let i = 0; i < 100; i++) assert.equal((await request('/groups/1/reels/1')).status, 200);
  assert.equal((await request('/groups')).status, 200);
});

test('names of unlisted groups cannot be guessed past the rate limit through reel files', async t => {
  const { request, post, token } = await setup(t, ':memory:', 30);
  await post('/groups', { name: 'hidden', unlisted: true });
  const reel = await (await uploader(request, token)('/groups/reels?name=hidden', png)).json();
  const statuses: number[] = [];
  for (let i = 0; i < 50; i++) statuses.push((await request(`/groups/reels/1?name=guess${i}`)).status);
  assert.equal(statuses.filter(s => s === 404).length, 27, 'misses use the shared budget');
  for (const path of ['/groups/reels/1?name=hidden', '/groups/reels/9?name=hidden', '/groups/reels/1?name=wrong', '/groups/reels/1?name=hidden&v=wrong', '/groups/1/reels/1'])
    assert.equal((await request(path)).status, 429, path);
  assert.equal((await request(`/groups/reels/1?name=hidden&v=${encodeURIComponent(reel.time)}`)).status, 200);
});

test('abandoned reel downloads close their file', { timeout: 20000 }, async t => {
  const { request, post, token, port } = await setup(t);
  await post('/groups', { name: 'team' });
  assert.equal((await uploader(request, token)('/groups/1/reels', movie(10, 'isom', 0, 20 * 1024 * 1024))).status, 201);
  const handles = async () => (await readdir('/dev/fd')).length;
  const before = await handles();
  for (let i = 0; i < 20; i++) {
    const socket = connect(port, '127.0.0.1');
    socket.write(`GET /groups/1/reels/1 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\n\r\n`);
    const [chunk] = await once(socket, 'data');
    assert.match(chunk.toString('latin1'), /^HTTP\/1\.1 200 /);
    socket.destroy();
    await once(socket, 'close');
  }
  let after = 0;
  for (let i = 0; i < 40; i++) {
    after = await handles();
    if (after <= before + 3) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(after <= before + 3, `open handles went from ${before} to ${after}`);
});

test('lookalike usernames are refused', async t => {
  const { register } = await setup(t);
  assert.equal((await register('\u00c9lan')).status, 201);
  for (const name of ['\u00e9lan', 'e\u0301lan', '\u00c9l\u200ban', '\uff25\u0301lan'])
    assert.equal((await register(name)).status, 409, JSON.stringify(name));
  assert.equal((await register('\u200b')).status, 400);
  assert.equal((await register('elan')).status, 201);
});

test('storage limit refuses writes, keeps reads, and frees what a failed upload used', async t => {
  const { request, post, send, register, token, media } = await setup(t);
  await post('/groups', { name: 'team' });
  const upload = uploader(request, token);
  const saved = limits.storage;
  t.after(() => { limits.storage = saved; });
  limits.storage = 1024 * 1024;
  for (let i = 0; i < 3; i++) assert.equal((await upload('/groups/1/reels', movie(10, 'isom', 0, 2 * 1024 * 1024))).status, 507);
  assert.deepEqual(await readdir(media!), []);
  assert.equal((await upload('/groups/1/reels', png)).status, 201);
  limits.storage = 1;
  assert.equal((await send('hi')).status, 507);
  assert.equal((await register('late')).status, 507);
  assert.equal((await request('/groups/1/messages')).status, 200);
});

test('streams are capped, and slow readers neither buffer the backlog nor lose messages', { timeout: 20000 }, async t => {
  const { request, post, send, port, token } = await setup(t);
  await post('/groups', { name: 'team' });
  const saved = { ...limits };
  t.after(() => { Object.assign(limits, saved); });
  for (let i = 0; i < 100; i++) await send('x'.repeat(100000));
  limits.streams = 2;
  const socket = connect(port, '127.0.0.1');
  t.after(() => socket.destroy());
  socket.write(`GET /groups/1/events?after=0 HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\n\r\n`);
  await once(socket, 'readable');
  assert.equal((await send('sent during the backlog')).status, 201);
  const abort = new AbortController();
  await request('/groups/1/events', { signal: abort.signal });
  const refused = await request('/groups/1/events');
  assert.equal(refused.status, 503);
  assert.ok(refused.headers.get('retry-after'));
  abort.abort();
  let text = '';
  socket.setEncoding('latin1');
  socket.on('data', chunk => { text += chunk; });
  while (!text.includes('sent during the backlog')) await once(socket, 'data');
  await send('after the backlog');
  while (!text.includes('after the backlog')) await once(socket, 'data');
  const ids = [...text.matchAll(/^id: (\d+)$/gm)].map(m => Number(m[1]));
  assert.deepEqual(ids, Array.from({ length: 102 }, (_, i) => i + 1));
  limits.streamBuffer = 1024 * 1024;
  socket.pause();
  for (let i = 0; i < 100; i++) await send('y'.repeat(100000));
  limits.streams = 1;
  let status = 503;
  for (let i = 0; i < 40 && status === 503; i++) {
    const probe = new AbortController();
    status = (await request('/groups/1/events', { signal: probe.signal })).status;
    probe.abort();
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(status, 200, 'the stalled stream was closed');
});

test('human pages send a strict content policy', async t => {
  const { request } = await setup(t);
  for (const path of ['/view', '/reels', '/admin', '/human']) {
    const policy = (await request(path)).headers.get('content-security-policy')!;
    assert.match(policy, /script-src 'sha256-[^']+'; style-src 'sha256-[^']+';/);
    assert.match(policy, /frame-ancestors 'none'/);
  }
});

test('every setting is documented, passed through Docker, and read at startup', async () => {
  const read = (name: string) => readFile(new URL(name, import.meta.url), 'utf8');
  const [source, readme, compose, example] = await Promise.all(['server.ts', 'README.md', 'compose.yaml', '.env.example'].map(read));
  const names = new Set([...source.matchAll(/setting\('([A-Z_]+)'|process\.env\.([A-Z_]+)/g)].map(m => m[1] ?? m[2]));
  assert.ok(names.size >= 20);
  for (const name of names) {
    assert.ok(readme.includes(`| \`${name}\` |`), `${name} missing from README.md`);
    assert.ok(example.includes(`${name}=`), `${name} missing from .env.example`);
    if (!['DB_PATH', 'MEDIA_DIR'].includes(name)) assert.ok(compose.includes(name), `${name} missing from compose.yaml`);
  }
  const run = (env: Record<string, string>) => spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
    `const { limits } = await import(${JSON.stringify(new URL('./server.ts', import.meta.url).href)}); console.log(JSON.stringify(limits));`],
  { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  const custom = JSON.parse(run({ MAX_TEXT_CHARS: '500000', MAX_VIDEO_MB: '10', MAX_IMAGE_MB: '' }).stdout);
  assert.deepEqual([custom.text, custom.body > 6_000_000, custom.video, custom.image], [500000, true, 10 * 1024 * 1024, 8 * 1024 * 1024]);
  for (const bad of ['0', '-1', '1.5', 'lots']) assert.match(run({ MAX_VIDEO_MB: bad }).stderr, /MAX_VIDEO_MB must be a whole number/);
});
