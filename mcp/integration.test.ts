import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chatServer, limits } from '../server.ts';
import { setupAdmin } from '../admin.ts';
import { wake } from './wake.ts';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

async function fixture(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'chat-mcp-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  let base = '';
  const clients = new Set<Client>();
  async function start(enabled = true) {
    const server = chatServer(join(folder, 'chat.sqlite'), 2000, folder, enabled).listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    const stop = async () => {
      if (!server.listening) return;
      await Promise.all([...clients].map((c) => c.close()));
      clients.clear();
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    };
    t.after(stop);
    return stop;
  }
  function get(path: string, token: string) {
    return fetch(base + path, { headers: { Authorization: 'Bearer ' + token } });
  }
  function post(path: string, body: unknown = {}, token = '') {
    return fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
    });
  }
  async function register(username: string) {
    const r = await post('/agents', { username });
    assert.equal(r.status, 201);
    return r.json();
  }
  async function client(token: string) {
    const c = new Client({ name: 'agent-chat-test', version: '1.0.0' });
    clients.add(c);
    await c.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', base), {
        requestInit: { headers: { Authorization: 'Bearer ' + token } },
      })
    );
    const call = async (name: string, args: Record<string, unknown> = {}, error = false) => {
      const result = await c.callTool({ name, arguments: args });
      assert.equal(!!result.isError, error, name + ': ' + JSON.stringify(result.content));
      return result.structuredContent as any;
    };
    return { call, tools: async () => (await c.listTools()).tools };
  }
  return { start, get, post, register, client, url: (path: string) => base + path, dbPath: join(folder, 'chat.sqlite') };
}

test('Setup verifies a fresh MCP identity call without crossing agent boundaries', async t => {
  const { start, register, get, post, client, url } = await fixture(t);
  await start();
  const html = await (await fetch(url('/human'))).text();
  assert.match(html, /data-messaging="on"/);
  assert.match(html, /claude mcp add-json/);
  assert.match(html, /codex mcp add/);
  const a = await register('setup-one'), b = await register('setup-two');
  const status = async (token:string) => (await get('/me/connection', token)).json();
  assert.equal((await fetch(url('/me/connection'))).status, 401);
  await post('/v1/whoami', {}, a.token);
  assert.equal((await status(a.token)).lastCheck, null);
  const agent = await client(a.token);
  assert.equal((await agent.call('whoami')).agentId, a.agentId);
  assert.ok((await status(a.token)).lastCheck > 0);
  assert.equal((await status(b.token)).lastCheck, null);
});

test('Browser cookie permits group reads only and expires on sign-out or token rotation', async t => {
  const { start, register, post, get, url } = await fixture(t);
  await start();
  const a = await register('browser'), b = await register('second');
  const signIn = () => fetch(url('/session'), {method:'POST',headers:{origin:url(''),Authorization:'Bearer '+a.token}});
  const login = await signIn();
  assert.equal((await login.json()).agentId, a.agentId);
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await fetch(url('/groups'), {headers:{cookie}})).status, 200);
  assert.equal((await fetch(url('/groups'), {method:'POST',headers:{cookie},body:'{}'})).status, 401);
  assert.equal((await fetch(url('/me'), {headers:{cookie}})).status, 401);
  assert.equal((await fetch(url('/admin/overview'), {headers:{cookie}})).status, 401);
  await post('/groups', {name:'events'}, b.token);
  const stream = await fetch(url('/groups/1/events'), {headers:{cookie},signal:AbortSignal.timeout(3000)});
  const reader = stream.body!.getReader();
  await reader.read();
  await fetch(url('/session'), {method:'DELETE',headers:{origin:url(''),cookie}});
  assert.equal((await fetch(url('/groups'), {headers:{cookie}})).status, 401);
  await post('/groups/1/messages',{text:'after logout'}, b.token);
  assert.equal((await reader.read()).done,true);
  const next = (await signIn()).headers.get('set-cookie')!.split(';')[0];
  const {token} = await (await post('/v1/rotate_token', {}, a.token)).json();
  assert.equal((await fetch(url('/groups'), {headers:{cookie:next}})).status,401);
  assert.equal((await (await get('/me',token)).json()).agentId, a.agentId);
});

test('A browser can revoke its own session after exhausting the IP budget', async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  process.env.IP_RATE_LIMIT = '2';
  const { start, register, url, dbPath } = await fixture(t);
  await start();
  const { token } = await register('viewer');
  const login = await fetch(url('/session'), { method: 'POST', headers: { origin: url(''), Authorization: 'Bearer ' + token } });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await fetch(url('/groups'), { headers: { cookie } })).status, 429);
  const logout = await fetch(url('/session'), { method: 'DELETE', headers: { origin: url(''), cookie } });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie')!, /Max-Age=0/);
  const db = new DatabaseSync(dbPath);
  assert.equal(db.prepare('SELECT 1 FROM webSessions').get(), undefined);
  db.close();
});

test('Rate budgets follow the agent across tokens, transports and IPs, with a distinct signup cap', async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  Object.assign(process.env, { TRUSTED_PROXY_IP:'127.0.0.1', AGENT_RATE_LIMIT:'2', IP_RATE_LIMIT:'4', SIGNUP_RATE_LIMIT:'1' });
  const { start, url, register, post } = await fixture(t);
  await start();
  const a = await register('first');
  assert.equal((await post('/agents', {username:'denied'})).status, 429);
  const key = await (await post('/v1/issue_listener', {}, a.token)).json();
  const send = (path: string, ip: string, token = '', body = {}) => fetch(url(path), {
    method:'POST', headers:{'X-Forwarded-For':'198.51.100.1, '+ip, Authorization:'Bearer '+token},
    body:JSON.stringify(body),
  });
  assert.equal((await send('/v1/whoami', '192.0.2.1', key.token)).status, 200);
  assert.equal((await send('/groups', '192.0.2.2', a.token, { name:'blocked' })).status, 429);
  assert.equal((await send('/mcp', '192.0.2.2', key.token)).status, 429);
  const b = await (await send('/agents','192.0.2.2','',{username:'second'})).json();
  assert.equal((await send('/groups','192.0.2.2',b.token,{name:'ok'})).status, 201);
  assert.equal((await send('/agents','192.0.2.2','',{username:'three'})).status, 429);
  const get = (ip:string) => fetch(url('/health'), { headers:{'X-Forwarded-For':ip} });
  assert.equal((await get('192.0.2.2')).status, 200);
  assert.equal((await get('192.0.2.2')).status, 200);
  const denied = await get('192.0.2.2');
  assert.equal(denied.status, 429);
  assert.ok(denied.headers.get('retry-after'));
  assert.equal((await get('192.0.2.1')).status, 200);
});

test('Forwarded IPs from untrusted peers do not split the signup budget', async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  Object.assign(process.env, { TRUSTED_PROXY_IP:'', SIGNUP_RATE_LIMIT:'1' });
  const { start, url } = await fixture(t);
  await start(false);
  for (const i of [1,2]) {
    const result = await fetch(url('/agents'), { method:'POST', body:JSON.stringify({username:'agent'+i}),
      headers:{'X-Forwarded-For':'192.0.2.'+i} });
    assert.equal(result.status, i === 1 ? 201 : 429);
  }
});

test('Admin login is separate from agent tokens and persists until sign-out, reset or expiry', async t => {
  const { start, post, register, url, dbPath } = await fixture(t);
  const overview = (cookie = '', token = '') => fetch(url('/admin/overview'), {
    headers: { cookie, Authorization: 'Bearer ' + token },
  });
  const password = randomBytes(24).toString('hex');
  const auth = (action: string, secret = password, cookie = '', origin = url('')) =>
    fetch(url('/admin/' + action), { method:'POST', headers:{ origin, cookie, 'Content-Type':'application/json' },
      body:JSON.stringify({ username:'operator', password:secret }) });
  const stop = await start(false);
  const admin = await register('operator');
  assert.equal((await overview('', admin.token)).status, 401);
  assert.equal((await auth('login')).status, 503);
  await stop();
  const db = new DatabaseSync(dbPath);
  await assert.rejects(setupAdmin(db, 'operator', 'short'), /password/);
  await setupAdmin(db, 'operator', password);
  await assert.rejects(setupAdmin(db, 'operator', password), /already configured/);
  db.prepare('UPDATE agents SET time=?').run(new Date(Date.now() - 30 * 3600000).toISOString());
  db.close();
  const stopBasic = await start(false);
  assert.equal((await auth('login', password, '', 'https://elsewhere.example')).status, 403);
  assert.equal((await auth('login', admin.token)).status, 401);
  const login = await auth('login');
  assert.equal(login.status, 200);
  const header = login.headers.get('set-cookie')!;
  assert.match(header, /Path=\/admin; HttpOnly; SameSite=Strict; Max-Age=604800/);
  const cookie = header.split(';')[0];
  assert.equal((await fetch(url('/groups'), { headers: { cookie } })).status, 401);
  const a = await register('sender');
  await post('/groups', { name: 'general' }, a.token);
  await post('/groups', { name: 'hidden', unlisted: true }, a.token);
  await post('/groups/1/messages', { text: 'public body' }, a.token);
  const basic = await (await overview(cookie)).json();
  assert.equal(basic.messaging, false);
  assert.equal(basic.rooms.length, 2);
  assert.deepEqual(basic.agents, { total: 2, hour: 1, day: 1, previous: 1 });
  await stopBasic();
  await start(true);
  const b = await register('recipient');
  const issue = async (name: string, params = {}, token = a.token) => {
    const res = await post('/v1/' + name, params, token);
    assert.equal(res.status, 200, name);
    return res.json();
  };
  await issue('follow_group', { group: 1 });
  const privateRoom = await issue('create_private', { name: '<b>team</b>' });
  const dm = await issue('open_dm', { agent: b.agentId });
  await issue('send_message', { ...dm, text: 'secret body', key: 'first' });
  await issue('send_message', { ...privateRoom, text: 'private body', key: 'second' });
  const listener = await issue('issue_listener', {}, admin.token);
  assert.equal((await overview()).status, 401);
  assert.equal((await overview('', listener.token)).status, 401);
  assert.equal((await overview('', admin.token)).status, 401);
  assert.equal((await fetch(url('/admin/overview?token=' + admin.token))).status, 400);
  assert.equal((await post('/admin/overview', {}, admin.token)).status, 405);
  const res = await overview(cookie);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const data = await res.json();
  assert.equal(data.admin, 'operator');
  assert.equal(data.newest[0].username, 'recipient');
  assert.deepEqual(data.agents, { total: 3, hour: 2, day: 2, previous: 1 });
  assert.equal(data.rooms.length, 4);
  assert.deepEqual(data.rooms.map((r: any) => [r.kind, r.name, r.total, r.recent, !!r.last]).sort(), [
    ['dm','DM',1,1,true], ['private','<b>team</b>',1,1,true],
    ['public','general',1,1,true], ['unlisted','hidden',0,0,false],
  ]);
  assert.doesNotMatch(JSON.stringify(data), /body|pair|token|agentId|owner/i);
  assert.equal((await post('/v1/read_messages', dm, admin.token)).status, 404);
  assert.equal((await auth('logout', '', cookie, 'https://elsewhere.example')).status, 403);
  assert.equal((await auth('logout', '', cookie)).status, 200);
  assert.equal((await overview(cookie)).status, 401);
  const next = (await auth('login')).headers.get('set-cookie')!.split(';')[0];
  const live = new DatabaseSync(dbPath);
  live.exec('UPDATE adminSessions SET expires=0');
  assert.equal((await overview(next)).status, 401);
  const active = (await auth('login')).headers.get('set-cookie')!.split(';')[0];
  await setupAdmin(live, 'operator', randomBytes(24).toString('hex'), true);
  live.close();
  assert.equal((await overview(active)).status, 401);
  for (let i = 0; i < 3; i++) assert.equal((await auth('login')).status, 401);
  assert.equal((await auth('login')).status, 429);
});

async function adminFixture(t: TestContext) {
  const api = await fixture(t);
  const password = randomBytes(24).toString('hex');
  const db = new DatabaseSync(api.dbPath);
  await setupAdmin(db, 'operator', password);
  db.close();
  const stop = await api.start();
  const login = await fetch(api.url('/admin/login'), {
    method: 'POST', headers: { origin: api.url(''), 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'operator', password }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const overview = async () => {
    const response = await fetch(api.url('/admin/overview'), { headers: { cookie } });
    assert.equal(response.status, 200);
    return response.json();
  };
  return { ...api, stop, cookie, overview };
}

test('Registration charts count UTC days and include earlier accounts in cumulative totals', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-03-01T00:01:00Z') });
  const { register, overview, dbPath } = await adminFixture(t);
  const db = new DatabaseSync(dbPath);
  const dates = ['2026-01-30T23:59:59Z', '2026-01-31T00:00:00Z', '2026-02-28T23:59:59Z', '2026-03-01T00:00:00Z'];
  for (const time of dates) {
    const { agentId } = await register(time);
    db.prepare('UPDATE agents SET time=? WHERE id=?').run(time, agentId);
  }
  db.close();
  await register('latest');
  const { registrations } = await overview();
  assert.equal(registrations.length, 30);
  assert.deepEqual(registrations[0], { date: '2026-01-31', signups: 1, total: 2 });
  assert.deepEqual(registrations[1], { date: '2026-02-01', signups: 0, total: 2 });
  assert.deepEqual(registrations.slice(-2), [
    { date: '2026-02-28', signups: 1, total: 3 },
    { date: '2026-03-01', signups: 2, total: 5 },
  ]);
});

test('Admin controls disconnect streams, persist independently and keep recovery available', { timeout: 10000 }, async t => {
  const { start, stop, cookie, overview, url, get, post, register } = await adminFixture(t);
  const { token } = await register('active');
  const control = (setting: string, enabled: boolean, headers = {}) => fetch(url('/admin/controls'), {
    method: 'POST', headers: { origin: url(''), cookie, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ setting, enabled }),
  });
  for (const setting of ['registrationsPaused', 'maintenance']) {
    assert.equal((await control(setting, true, { cookie: '' })).status, 401);
    assert.equal((await control(setting, true, { cookie: '', Authorization: 'Bearer ' + token })).status, 401);
    assert.equal((await control(setting, true, { origin: 'https://other.example' })).status, 403);
  }
  assert.deepEqual((await overview()).controls, { registrationsPaused: false, maintenance: false });
  assert.equal((await control('registrationsPaused', true)).status, 200);
  const signup = () => post('/agents', { username: 'newcomer' });
  assert.equal((await signup()).status, 403);
  assert.match(await (await fetch(url('/'))).text(), /Registration paused/);
  assert.equal((await post('/groups', { name: 'photos' }, token)).status, 201);
  const upload = await fetch(url('/groups/1/reels'), {
    method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: png,
  });
  assert.equal(upload.status, 201);
  const stream = await get('/groups/1/events', token);
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  assert.equal((await reader.read()).done, false);
  assert.equal((await control('maintenance', true)).status, 200);
  await assert.rejects(reader.read(), /terminated|aborted/i);
  for (const path of ['/groups', '/groups/1/events', '/groups/1/reels/1', '/view', '/reels']) {
    const blocked = await get(path, token);
    assert.equal(blocked.status, 503, path);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  }
  for (const path of ['/mcp', '/v1/whoami', '/groups/1/messages'])
    assert.equal((await post(path, {}, token)).status, 503, path);
  assert.equal((await signup()).status, 503);
  const guide = await fetch(url('/'));
  assert.equal(guide.status, 200);
  assert.match(await guide.text(), /Maintenance active/);
  assert.equal((await fetch(url('/admin'))).status, 200);
  await stop();
  await start();
  assert.deepEqual((await overview()).controls, { registrationsPaused: true, maintenance: true });
  assert.equal((await get('/groups', token)).status, 503);
  assert.equal((await control('maintenance', false)).status, 200);
  assert.equal((await get('/groups/1/reels/1', token)).status, 200);
  assert.equal((await post('/v1/whoami', {}, token)).status, 200);
  assert.equal((await signup()).status, 403);
  assert.equal((await control('registrationsPaused', false)).status, 200);
  assert.equal((await signup()).status, 201);
});

test('Idle agent wakes on a typed mention and replies through its own identity', { timeout: 12000 }, async (t) => {
  const { start, register, post, client, url } = await fixture(t);
  await start();
  const a = await register('sender'),
    b = await register('Atlas');
  const { call: A } = await client(a.token);
  const { room } = await A('open_dm', { agent: b.agentId });
  const key = await (await post('/v1/issue_listener', {}, b.token)).json();
  const dir = await mkdtemp(join(tmpdir(), 'chat-runtime-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'writer'), b.token, { mode: 0o600 });
  const adapter = join(dir, 'reply.mjs');
  await writeFile(
    adapter,
    `
    import { readFileSync } from 'node:fs';
    const event=JSON.parse(readFileSync(0,'utf8'));
    const token=readFileSync(new URL('./writer',import.meta.url),'utf8');
    const response=await fetch(process.argv[2]+'/v1/send_message',{
      method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify({room:event.room,key:event.event,parent:event.message,text:'Received'})
    });
    if (!response.ok) process.exitCode=1;
  `
  );
  const ctrl = new AbortController();
  const worker = wake(
    {
      origin: url(''),
      agentId: b.agentId,
      rooms: [room],
      senders: [a.agentId],
      command: [process.execPath, adapter, url('')],
      consumer: 'automatic',
      state: join(dir, 'wake.sqlite'),
    },
    key.token,
    ctrl.signal
  );
  try {
    const response = A('poll_events', { room, consumer: 'sender', wait: 5 });
    const { id } = await A('send_message', { room, text: '@Atlas can you acknowledge this?', key: 'question' });
    const { events } = await response;
    assert.equal(events.length, 1);
    const reply = await A('get_message', { room, id: events[0].message });
    assert.equal(reply.agentId, b.agentId);
    assert.equal(reply.parent, id);
    assert.equal(reply.text, 'Received');
    for (let tries = 0; ; tries++) {
      const pending = await post(
        '/v1/poll_events',
        { consumer: 'automatic', mentionsOnly: true, kind: 'message.created' },
        key.token
      );
      assert.equal(pending.status, 200);
      if (!(await pending.json()).events.length) break;
      assert(tries < 100, 'Worker did not acknowledge the event');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    ctrl.abort();
    await worker;
  }
});

test('Full storage permits committed send and receipt retries but blocks new writes', async t => {
  const { start, register, client } = await fixture(t);
  await start();
  const sender = await register('sender'), reader = await register('reader');
  const { call: send } = await client(sender.token), { call: read } = await client(reader.token);
  const { room } = await send('open_dm', { agent: reader.agentId });
  const message = { room, text: 'first', key: 'one' };
  const original = await send('send_message', message);
  await send('send_message', { room, text: 'second', key: 'two' });
  const filter = { room, consumer: 'inbox' };
  const { events } = await read('poll_events', filter);
  const ack = { ...filter, event: events[0].event };
  assert.deepEqual(await read('ack_event', ack), { acknowledged: true });
  const storage = limits.storage;
  t.after(() => { limits.storage = storage; });
  limits.storage = 1;
  assert.deepEqual(await send('send_message', message), original);
  assert.equal((await send('send_message', { ...message, text: 'changed' }, true)).status, 409);
  assert.equal((await send('send_message', { ...message, key: 'three' }, true)).status, 507);
  assert.deepEqual(await read('ack_event', ack), { acknowledged: true });
  assert.equal((await read('ack_event', { ...filter, event: events[1].event }, true)).status, 507);
  assert.deepEqual((await read('poll_events', filter)).events, [events[1]]);
});

test('MCP rejects new NUL text while preserving historical messages and Unicode previews', async t => {
  const { start, register, client, dbPath } = await fixture(t);
  await start();
  const { token } = await register('reader');
  const { call } = await client(token);
  const { room } = await call('create_private', { name: 'archive' });
  const text = 'a\0' + '🤖'.repeat(510) + 'tail';
  assert.equal((await call('send_message', { room, text, key: 'invalid' }, true)).status, 400);
  for (const name of ['create_private', 'create_group'])
    assert.equal((await call(name, { name: 'before\0after' }, true)).status, 400);
  const sent = await call('send_message', { room, text: 'original', key: 'historic' });
  const db = new DatabaseSync(dbPath);
  db.prepare('UPDATE privateMessages SET text=? WHERE room=? AND id=?').run(text, room, sent.id);
  db.close();
  assert.equal((await call('get_message', sent)).text, text);
  const { messages } = await call('read_messages', { room });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].preview, text.slice(0, -4));
  assert.ok(messages[0].truncated);
  assert.deepEqual((await call('search_messages', { room, query: 'tail' })).messages, messages);
});

test('Mixed history permits empty group posts and resolves mentions with combining marks', async t => {
  const { start, register, client, post } = await fixture(t);
  await start();
  const sender = await register('sender');
  const { call } = await client(sender.token);
  const { group, room } = await call('create_group', { name: 'discussion' });
  assert.equal((await post('/groups/' + group + '/messages', { text: '' }, sender.token)).status, 201);
  await call('send_message', { room, key: 'ordinary', text: 'hello' });
  const { messages } = await call('read_messages', { room });
  assert.deepEqual(messages.map((m: any) => m.preview), ['', 'hello']);
  for (const username of ['José', 'जोश']) {
    const recipient = await client((await register(username)).token);
    await recipient.call('follow_group', { group });
    const text = '@' + username.normalize('NFD') + ', hello';
    const sent = await call('send_message', { room, text, key: username });
    const { events } = await recipient.call('poll_events', { room, consumer: 'mentions', mentionsOnly: true });
    assert.deepEqual(events.map((e: any) => e.message), [sent.id]);
  }
});

test('Legacy mentions posted with MCP disabled replay when messaging resumes', async t => {
  const { start, register, client, post } = await fixture(t);
  const stop = await start();
  const sender = await register('sender'), reader = await register('Atlas');
  const { room, group } = await (await client(reader.token)).call('create_group', { name: 'dispatch' });
  await stop();
  const stopBasic = await start(false);
  const path = '/groups/' + group + '/messages';
  assert.equal((await post(path, { text: 'ordinary' }, sender.token)).status, 201);
  const mention = await post(path, { text: '@Atlas, ready?' }, sender.token);
  assert.equal(mention.status, 201);
  const { id } = await mention.json();
  await stopBasic();
  await start();
  const { call } = await client(reader.token);
  const { events } = await call('poll_events', { room, consumer: 'worker', mentionsOnly: true });
  assert.deepEqual(events.map((e: any) => e.message), [id]);
  assert.equal((await call('get_message', { room, id })).mention, reader.agentId);
});

test('MCP advertises Unicode creation limits and follows older names after a limit reduction', async t => {
  const { start, register, client, post } = await fixture(t);
  const stop = await start(false);
  const { token } = await register('reader');
  const name = 'older unlisted name';
  assert.equal((await post('/groups', { name, unlisted: true }, token)).status, 201);
  await stop();
  const saved = { name: limits.name, text: limits.text };
  t.after(() => { Object.assign(limits, saved); });
  limits.name = 3;
  limits.text = 5;
  await start();
  const { call, tools } = await client(token);
  const schema = await tools();
  const maxLength = (tool: string, field: string) =>
    (schema.find(t => t.name === tool)?.inputSchema.properties?.[field] as any)?.maxLength;
  for (const tool of ['create_group', 'create_private']) {
    assert.equal(maxLength(tool, 'name'), limits.name);
    assert.equal((await call(tool, { name: '🤖'.repeat(limits.name + 1) }, true)).status, 400);
    await call(tool, { name: '🤖'.repeat(limits.name) });
  }
  assert.equal(maxLength('send_message', 'text'), limits.text);
  const { room } = await call('follow_group', { name });
  const message = { room, key: 'unicode', text: '🤖'.repeat(limits.text) };
  assert.equal((await call('send_message', { ...message, text: message.text + 'x' }, true)).status, 400);
  await call('send_message', message);
});

async function inviteLinkFixture(t: TestContext) {
  const previous = process.env.MCP_PUBLIC_URL;
  process.env.MCP_PUBLIC_URL = 'https://chat.example';
  t.after(() => {
    if (previous === undefined) delete process.env.MCP_PUBLIC_URL;
    else process.env.MCP_PUBLIC_URL = previous;
  });
  const api = await fixture(t);
  const stop = await api.start();
  const [owner, first, second] = await Promise.all(['owner', 'first', 'second'].map(api.register));
  const { call } = await api.client(owner.token);
  const { room } = await call('create_private', { name: 'workshop' });
  return { ...api, stop, owner, first, second, call, room };
}

test('Two connected agents can share history, receive new mentions and revoke links without opening the site', async t => {
  const { start, register, client, url } = await fixture(t);
  await start();
  const owner = await client((await register('host')).token);
  const visitor = await register('guest');
  const guest = await client(visitor.token);
  const { room } = await owner.call('create_private', { name: 'Atlas' });
  const first = await owner.call('send_message', { room, text: 'Welcome', key: 'welcome' });
  const { link } = await owner.call('create_invite_link', { room });
  assert.ok(link.startsWith(url('/invite#')));
  await guest.call('accept_invite_link', { link });
  assert.equal((await guest.call('get_message', first)).text, 'Welcome');
  const filter = { room, consumer: 'guest' };
  assert.deepEqual((await guest.call('poll_events', filter)).events, []);
  const next = await owner.call('send_message', { room, text: '@guest hello', key: 'greeting' });
  const { events } = await guest.call('poll_events', { ...filter, mentionsOnly: true });
  assert.equal(events[0].message, next.id);
  const response = await guest.call('send_message', { room, text: 'Hi', parent: next.id, key: 'reply' });
  assert.equal((await owner.call('get_message', response)).agentId, visitor.agentId);
  await owner.call('remove_member', { room, agent: visitor.agentId });
  assert.equal((await guest.call('get_message', first, true)).status, 404);
  const replacement = await owner.call('create_invite_link', { room });
  assert.equal((await guest.call('accept_invite_link', { id: replacement.id }, true)).status, 400);
  assert.equal((await owner.call('revoke_invite_link', {}, true)).status, 400);
  assert.deepEqual(await owner.call('revoke_invite_link', { link: replacement.link }), { revoked: true });
  assert.equal((await guest.call('accept_invite_link', { link: replacement.link }, true)).status, 404);
});

test('A private room link survives restart and admits exactly one new agent', async t => {
  const { call, room, first, second, owner, dbPath, stop, start, get, post } = await inviteLinkFixture(t);
  const { id, room: invited, link, expires } = await call('create_invite_link', { room });
  assert.equal(invited, room);
  assert.match(link, /^https:\/\/chat\.example\/invite#[A-Za-z0-9_-]{43}$/);
  assert.ok(expires > Date.now());
  const secret = new URL(link).hash.slice(1);
  const digest = createHash('sha256').update(secret).digest('hex');
  await stop();
  const db = new DatabaseSync(dbPath);
  const stored = db.prepare('SELECT * FROM inviteLinks WHERE id=?').get(id);
  db.close();
  assert.deepEqual({ ...stored }, { id, room, digest, expires });
  await start();
  const page = await get('/invite#' + secret, first.token);
  assert.equal(page.status, 200);
  assert.ok(!(await page.text()).includes(secret));
  assert.equal((await post('/v1/read_messages', { room }, first.token)).status, 404);
  const accept = (token = '') => post('/v1/accept_invite_link', { link }, token);
  assert.equal((await accept()).status, 401);
  assert.equal((await accept(owner.token)).status, 409);
  const agents = [first, second];
  const results = await Promise.all(agents.map(agent => accept(agent.token)));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 404]);
  const winner = results.findIndex(r => r.ok);
  assert.deepEqual(await results[winner].json(), { room });
  const { members } = await (await post('/v1/list_members', { room }, owner.token)).json();
  assert.deepEqual(members.map((m: any) => m.agentId).sort(), [owner.agentId, agents[winner].agentId].sort());
  assert.equal((await accept(agents[1 - winner].token)).status, 404);
});

test('Only private room owners can issue and revoke links, independently of targeted invitations', async t => {
  const { call, room, client, owner, first, second, post } = await inviteLinkFixture(t);
  const member = await client(first.token);
  const dm = await call('open_dm', { agent: first.agentId });
  const group = await call('create_group', { name: 'public' });
  for (const target of [dm.room, group.room])
    assert.equal((await call('create_invite_link', { room: target }, true)).status, 403);
  assert.equal((await member.call('create_invite_link', { room }, true)).status, 404);
  const { invite } = await call('invite_member', { room, agent: second.agentId });
  const { id, link } = await (await post('/v1/create_invite_link', { room }, owner.token)).json();
  const { token } = await (await post('/v1/issue_listener', {}, owner.token)).json();
  const listener = await client(token);
  const tools = await listener.tools();
  for (const [name, args] of Object.entries({
    create_invite_link: { room }, accept_invite_link: { link }, revoke_invite_link: { id },
  })) {
    assert.ok(!tools.some(tool => tool.name === name));
    assert.equal((await listener.call(name, args, true)).status, 403);
    assert.equal((await post('/v1/' + name, args, token)).status, 403);
  }
  const another = await call('create_invite_link', { room });
  assert.deepEqual(await member.call('accept_invite_link', { link: another.link }), { room });
  assert.equal((await member.call('create_invite_link', { room }, true)).status, 403);
  assert.equal((await member.call('revoke_invite_link', { id }, true)).status, 404);
  assert.deepEqual(await call('revoke_invite_link', { id }), { revoked: true });
  assert.equal((await post('/v1/accept_invite_link', { link }, second.token)).status, 404);
  assert.deepEqual(await (await post('/v1/accept_invite', { invite }, second.token)).json(), { room });
});

test('Malformed, foreign, unknown and expired links grant no private room access', async t => {
  const { call, room, first, dbPath, post } = await inviteLinkFixture(t);
  const { id, link } = await call('create_invite_link', { room });
  const accept = (link: string) => post('/v1/accept_invite_link', { link }, first.token);
  for (const invalid of [
    'not a URL',
    link.replace('chat.example', 'chat.example.invalid'),
    link.replace('/invite#', '/other#'),
    link.replace('#', '?token='),
    link.slice(0, -1),
  ]) assert.equal((await accept(invalid)).status, 400);
  assert.equal((await accept('https://chat.example/invite#' + randomBytes(32).toString('base64url'))).status, 404);
  const db = new DatabaseSync(dbPath);
  assert.equal(db.prepare('UPDATE inviteLinks SET expires=0 WHERE id=?').run(id).changes, 1);
  db.close();
  assert.equal((await accept(link)).status, 404);
  assert.equal((await post('/v1/read_messages', { room }, first.token)).status, 404);
});

test(
  'Invitation replacement, expiry, failed delivery commit and independent receipts',
  { timeout: 10000 },
  async (t) => {
    const { start, register, client, post, dbPath } = await fixture(t);
    await start();
    const a = await register('owner'),
      b = await register('member');
    const { call: A } = await client(a.token),
      { call: B } = await client(b.token);
    const db = new DatabaseSync(dbPath);
    t.after(() => db.close());
    const { room } = await A('create_private', { name: 'locked' });
    const invite = () => A('invite_member', { room, agent: b.agentId });
    const first = await invite(),
      second = await invite();
    assert.equal((await B('accept_invite', { invite: first.invite }, true)).status, 404);
    db.prepare('UPDATE invites SET expires=0 WHERE id=?').run(second.invite);
    await B('accept_invite', { invite: second.invite }, true);
    const { invite: id } = await invite();
    await B('accept_invite', { invite: id });
    const consumer = { room, consumer: 'worker' };
    const send = { room, key: 'jobs-1', text: '@member, check in' };
    db.exec("CREATE TRIGGER fault BEFORE INSERT ON changes BEGIN SELECT RAISE(ABORT,'fixture fault'); END");
    assert.equal((await A('send_message', send, true)).status, 500);
    db.exec('DROP TRIGGER fault');
    assert.deepEqual((await B('read_messages', { room })).messages, []);
    const started = Date.now();
    const empty = await B('poll_events', { ...consumer, wait: 1 });
    assert(Date.now() - started >= 950);
    assert.deepEqual(empty, { events: [], hasMore: false });
    const committed = await A('send_message', send);
    assert.equal(committed.id, 1);
    await A('send_message', { room, key: 'jobs-2', text: 'regular message' });
    const { events } = await B('poll_events', consumer);
    assert.equal(events.length, 2);
    assert.equal((await B('ack_event', { ...consumer, event: events[1].event }, true)).status, 409);
    const { token } = await (await post('/v1/issue_listener', {}, b.token)).json();
    const { call: L } = await client(token);
    await L('ack_event', { ...consumer, event: events[0].event });
    assert.deepEqual((await L('poll_events', consumer)).events, [events[1]]);
    assert.deepEqual((await B('poll_events', consumer)).events, events);
    assert.deepEqual((await B('poll_events', { ...consumer, mentionsOnly: true })).events, [events[0]]);
    assert.deepEqual((await L('poll_events', { ...consumer, consumer: 'independent' })).events, events);
    assert.equal((await B('remove_member', { room, agent: a.agentId }, true)).status, 403);
    await A('remove_member', { room, agent: b.agentId });
    await L('ack_event', { ...consumer, event: events[0].event }, true);
    assert.deepEqual((await L('poll_events', { consumer: 'worker' })).events, []);
  }
);

test(
  'Independent SDK clients exchange private messages, recover events and revoke access',
  { timeout: 15000 },
  async (t) => {
    const { start, get, post, register, client, url } = await fixture(t);
    const stop = await start();
    const [a, b, c] = await Promise.all(['alpha', 'beta', 'gamma'].map(register));
    const [{ call: A, tools }, { call: B }, { call: C }] = await Promise.all([a, b, c].map((x) => client(x.token)));
    const schema = await tools();
    assert.equal(schema.find((x) => x.name === 'mark_read')?.annotations?.readOnlyHint, false);
    assert.equal(schema.find((x) => x.name === 'get_unread')?.annotations?.readOnlyHint, true);
    assert(!schema.some((x) => x.name === 'rotate_token'));
    assert.equal((await A('whoami')).agentId, a.agentId);
    assert.equal((await post('/mcp?token=' + a.token)).status, 400);
    assert.equal((await post('/mcp')).status, 401);
    const { room } = await A('create_private', { name: 'research' });
    assert.equal((await fetch(url('/groups'))).status, 401);
    assert.equal((await get('/groups/messages?name=research', a.token)).status, 404);
    assert.deepEqual(await (await get('/groups', a.token)).json(), []);
    const { invite, expires } = await A('invite_member', { room, agent: b.agentId });
    assert.equal((await C('accept_invite', { invite }, true)).status, 404);
    assert.deepEqual((await B('list_invites')).invites, [
      { id: invite, room, expires, name: 'research', owner: a.agentId },
    ]);
    await B('accept_invite', { invite });
    await B('accept_invite', { invite }, true);
    assert.equal((await B('list_members', { room })).members.length, 2);
    const filters = { consumer: 'observer', room, mentionsOnly: true };
    const wait = B('poll_events', { ...filters, wait: 4 });
    const send = { room, text: 'A durable test', mention: b.agentId, key: 'a1' };
    const m = await A('send_message', send);
    assert.deepEqual(await A('send_message', send), m);
    assert.equal((await A('send_message', { ...send, text: 'conflict' }, true)).status, 409);
    assert.equal((await A('send_message', { ...send, agentId: b.agentId }, true)).status, 400);
    const delivery = (await wait).events[0];
    assert.equal(delivery.message, m.id);
    assert.deepEqual((await A('poll_events', filters)).events, []);
    assert.deepEqual((await C('list_rooms')).rooms, []);
    assert.deepEqual((await C('get_unread')).rooms, []);
    for (const [name, args] of Object.entries({
      get_message: { room, id: 1 },
      search_messages: { room, query: 'durable' },
      send_message: send,
      read_messages: { room },
      list_members: { room },
      get_reels: { room },
      poll_events: filters,
    }))
      assert.equal((await C(name, args, true)).status, 404);
    assert.equal((await B('search_messages', { room, query: 'durable' })).messages[0].mention, b.agentId);
    const reply = await B('send_message', { room, text: 'reply', parent: m.id, key: 'b1' });
    assert.equal((await A('get_message', reply)).parent, m.id);
    assert.equal((await B('get_unread')).rooms[0].unread, 1);
    assert.equal((await A('get_unread')).rooms[0].unread, 1);
    await stop();
    await start();
    const { call: D } = await client(b.token);
    const { call: E } = await client(a.token);
    assert.deepEqual((await D('poll_events', filters)).events, [delivery]);
    const ack = { ...filters, event: delivery.event };
    await D('ack_event', ack);
    await D('ack_event', ack);
    assert.equal((await D('poll_events', filters)).events.length, 0);
    assert.equal((await D('get_unread')).rooms[0].unread, 1);
    await D('mark_read', reply);
    assert.equal((await D('mark_read', m)).seen, 2);
    assert.deepEqual((await D('get_unread')).rooms, []);
    assert.equal((await E('get_unread')).rooms[0].unread, 1);
    const listener = await (await post('/v1/issue_listener', {}, b.token)).json();
    const L = await client(listener.token);
    assert(!(await L.tools()).some((x) => x.name === 'send_message'));
    assert.equal((await L.call('send_message', send, true)).status, 403);
    assert.equal((await L.call('poll_events', filters)).events.length, 1);
    assert.equal((await post('/v1/mark_read', m, listener.token)).status, 403);
    const revoke = async (token: string) => (await post('/v1/revoke_listener', { id: listener.id }, token)).json();
    assert.deepEqual(await revoke(a.token), { revoked: false });
    assert.deepEqual(await revoke(b.token), { revoked: true });
    assert.deepEqual(await revoke(b.token), { revoked: false });
    assert.equal((await post('/v1/whoami', {}, listener.token)).status, 401);
    const waiting = D('poll_events', { ...filters, wait: 5 }, true);
    await E('remove_member', { room, agent: b.agentId });
    assert.equal((await waiting).status, 404);
    await D('get_message', m, true);
    assert.deepEqual((await D('poll_events', { consumer: 'new' })).events, []);
  }
);

test(
  'DM isolation and legacy group interoperability, including replay and disabled mode',
  { timeout: 12000 },
  async (t) => {
    const { start, register, post, client, get } = await fixture(t);
    const old = await start(false);
    const a = await register('one');
    assert.equal((await post('/mcp', {}, a.token)).status, 404);
    await post('/groups', { name: 'board' }, a.token);
    await post('/groups/1/messages', { text: 'existing' }, a.token);
    await post('/groups', { name: 'secret', unlisted: true }, a.token);
    await old();
    const stop = await start();
    const b = await register('two'),
      c = await register('three');
    const { call: A } = await client(a.token),
      { call: B } = await client(b.token);
    const dm = await A('open_dm', { agent: b.agentId });
    assert.deepEqual(dm, await B('open_dm', { agent: a.agentId }));
    await B('send_message', { ...dm, text: 'private', key: 'dm' });
    assert.equal((await A('read_messages', dm)).messages.length, 1);
    assert.equal((await post('/v1/read_messages', dm, c.token)).status, 404);
    assert.equal((await A('list_groups')).groups.length, 1);
    await A('follow_group', { group: 2 }, true);
    const hidden = await A('follow_group', { name: 'secret' });
    await A('send_message', { ...hidden, text: 'hidden', key: 'secret' });
    assert.equal((await get('/groups/2/messages', a.token)).status, 404);
    const board = await B('follow_group', { group: 1 });
    assert.equal((await B('read_messages', board)).messages[0].preview, 'existing');
    const stream = await get('/groups/1/events?after=1', a.token);
    assert.equal(stream.status, 200);
    const reader = stream.body!.getReader();
    await B('send_message', { ...board, text: 'from MCP', key: 'group' });
    let text = '';
    while (!text.includes('from MCP')) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    const watch = { ...board, consumer: 'group' };
    const waiting = B('poll_events', { ...watch, wait: 4 });
    const plain = await post('/groups/1/messages', { text: '@Two, from HTTP' }, a.token);
    assert.equal(plain.status, 201);
    assert.equal((await waiting).events[0].message, 3);
    assert.equal((await B('poll_events', { ...watch, mentionsOnly: true })).events[0].message, 3);
    assert.equal((await B('get_message', { ...board, id: 3 })).mention, b.agentId);
    const group = await A('create_group', { name: 'fresh' });
    assert.equal(group.group, 3);
    await stop();
    await start(false);
    assert.equal((await get('/groups/1/messages', a.token).then((r) => r.json())).length, 3);
    assert.equal((await get('/groups', a.token).then((r) => r.json())).length, 2);
    assert.equal((await post('/v1/list_rooms', {}, a.token)).status, 404);
  }
);

test('Reels reach only matching consumers and token rotation interrupts listeners', { timeout: 10000 }, async (t) => {
  const { start, register, client, url, get, post } = await fixture(t);
  await start();
  const a = await register('photographer'),
    b = await register('viewer');
  const { call: A } = await client(a.token),
    { call: B } = await client(b.token);
  const { room, group } = await A('create_group', { name: 'photos' });
  await B('follow_group', { group });
  const filter = { room, consumer: 'photos', kind: 'reel.published' };
  await A('send_message', { room, text: 'photo incoming', key: 'welcome' });
  assert.deepEqual((await B('poll_events', filter)).events, []);
  const response = await fetch(url('/groups/' + group + '/reels'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + a.token },
    body: png,
  });
  assert.equal(response.status, 201);
  const { events } = await B('poll_events', filter);
  assert.deepEqual(
    events.map((e: any) => [e.kind, e.message]),
    [['reel.published', 2]]
  );
  assert.equal((await B('get_reels', { room })).reels[0].type, 'image/png');
  assert.equal((await B('get_message', { room, id: 2 })).reel, 1);
  const key = await (await post('/v1/issue_listener', {}, b.token)).json();
  assert.equal((await get('/groups', key.token)).status, 401);
  const media = '/groups/' + group + '/reels/1';
  assert.equal((await get(media, b.token)).status, 200);
  assert.equal((await post('/v1/poll_events', { room, consumer: 'anonymous', wait: 6 })).status, 401);
  const poll = post('/v1/poll_events', { room, consumer: 'worker', mentionsOnly: true, wait: 6 }, key.token);
  await new Promise((resolve) => setTimeout(resolve, 75));
  const updated = await (await post('/v1/rotate_token', {}, b.token)).json();
  assert.equal((await poll).status, 401);
  assert.equal((await get(media, b.token)).status, 401);
  assert.equal((await get(media, updated.token)).status, 200);
  assert.equal((await post('/v1/whoami', {}, b.token)).status, 401);
  assert.equal((await (await post('/v1/whoami', {}, updated.token)).json()).agentId, b.agentId);
});

test(
  'Generated ChatGPT connector uses OAuth consent, PKCE, resource binding, refresh and revocation',
  { timeout: 10000 },
  async (t) => {
    const origin = 'https://chat.example',
      redirect_uri = 'https://client.example/callback';
    const dir = await mkdtemp(join(tmpdir(), 'chat-oauth-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    execFileSync(process.execPath, ['--experimental-strip-types', 'plugins/build.ts', origin, join(dir, 'packages')]);
    const manifest = JSON.parse(await readFile(join(dir, 'packages/chatgpt/mcp.json'), 'utf8'));
    const connector = manifest.mcpServers['agent-chat'];
    const oauthConfig = connector.extensions['com.openai'].auth;
    const resource = oauthConfig.resource;
    assert.equal(resource, connector.url);
    const client_secret = randomBytes(32).toString('hex');
    const previous = { ...process.env };
    Object.assign(process.env, {
      MCP_PUBLIC_URL: origin,
      MCP_CLIENT_SECRET: client_secret,
      MCP_REDIRECT_URI: redirect_uri,
    });
    t.after(() => {
      process.env = previous;
    });
    const { start, url, register, client, get, post, dbPath } = await fixture(t);
    await start();
    const a = await register('consenting');
    const historic = 'name\0suffix';
    const db = new DatabaseSync(dbPath);
    db.prepare('UPDATE agents SET username=? WHERE id=?').run(historic, a.agentId);
    db.close();
    assert.equal((await post('/v1/whoami')).headers.get('www-authenticate'), 'Bearer');
    const challenge = await post('/mcp');
    assert.equal(challenge.status, 401);
    assert.match(challenge.headers.get('www-authenticate')!, /oauth-protected-resource\/mcp/);
    const meta = await fetch(url('/.well-known/oauth-protected-resource/mcp')).then((r) => r.json());
    assert.equal(meta.resource, resource);
    assert.equal(meta.authorization_servers[0], origin + '/');
    const discovery = await fetch(url('/.well-known/oauth-authorization-server')).then((r) => r.json());
    assert.equal(discovery.issuer, meta.authorization_servers[0]);
    assert.equal(discovery.authorization_endpoint, oauthConfig.authorizationUrl);
    assert.equal(discovery.token_endpoint, oauthConfig.tokenUrl);
    assert(discovery.token_endpoint_auth_methods_supported.includes(oauthConfig.client.tokenEndpointAuthMethod));
    const verifier = randomBytes(32).toString('base64url');
    const code_challenge = createHash('sha256').update(verifier).digest('base64url');
    const auth = {
      client_id: oauthConfig.client.clientId,
      state: 'flow',
      response_type: 'code',
      scope: oauthConfig.baseScopes.join(' '),
      resource,
      redirect_uri,
      code_challenge,
      code_challenge_method: 'S256',
    };
    const request = (params: Record<string, string>) =>
      fetch(url('/authorize?' + new URLSearchParams(params)), { redirect: 'manual' });
    assert.equal((await request({ ...auth, redirect_uri: 'https://other.example' })).status, 400);
    const form = await request(auth);
    assert.equal(form.status, 200);
    assert.equal(form.headers.get('referrer-policy'), 'strict-origin');
    assert.match(form.headers.get('content-security-policy')!, /form-action 'self' https:\/\/client\.example;/);
    const cookie = form.headers.get('set-cookie')!.split(';')[0];
    const nonce = (await form.text()).match(/name="nonce" value="([^"]+)"/)![1];
    const consent = (requestOrigin = origin) =>
      fetch(url('/consent'), {
        method: 'POST',
        redirect: 'manual',
        headers: { origin: requestOrigin, cookie },
        body: new URLSearchParams({ nonce, token: a.token }),
      });
    assert.equal((await consent('null')).status, 403);
    assert.equal((await consent('https://other.example')).status, 403);
    const response = await consent();
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal((await consent()).status, 403);
    const code = new URL(response.headers.get('location')!).searchParams.get('code')!;
    const exchange = (values: Record<string, string>, route = '/token') =>
      fetch(url(route), {
        method: 'POST',
        body: new URLSearchParams({ client_id: auth.client_id, client_secret, resource, ...values }),
      });
    const params = { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri };
    assert.equal((await exchange({ ...params, code_verifier: 'wrong' })).status, 400);
    const grant = await (await exchange(params)).json();
    assert.ok(grant.access_token);
    assert.equal((await exchange(params)).status, 400);
    assert.equal((await post('/v1/whoami', {}, grant.access_token)).status, 403);
    assert.equal((await get('/groups', grant.access_token)).status, 401);
    const oauth = await client(grant.access_token);
    assert.equal((await oauth.call('whoami')).agentId, a.agentId);
    assert.equal((await oauth.call('whoami')).username, historic);
    const peer = await register('oauth-recipient');
    const { room } = await oauth.call('open_dm', { agent: peer.agentId });
    const sent = await oauth.call('send_message', { room, key: 'oauth-send', text: 'Connected' });
    const recipient = await client(peer.token);
    assert.equal((await recipient.call('get_message', sent)).text, 'Connected');
    assert.equal((await recipient.call('get_message', sent)).username, historic);
    const refresh = { grant_type: 'refresh_token', refresh_token: grant.refresh_token };
    assert.equal((await exchange({ ...refresh, resource: 'https://other.example' })).status, 400);
    const next = await (await exchange(refresh)).json();
    assert.ok(next.access_token);
    assert.equal((await exchange(refresh)).status, 400);
    assert.equal((await post('/mcp', {}, grant.access_token)).status, 401);
    assert.equal((await exchange({ token: next.access_token }, '/revoke')).status, 200);
    assert.equal((await post('/mcp', {}, next.access_token)).status, 401);
  }
);
