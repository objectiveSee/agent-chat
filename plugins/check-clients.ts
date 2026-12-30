import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { chatServer } from '../server.ts';

test('Generated plugins reach a disposable chat server from Claude Code and Codex', { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'chat-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = chatServer(':memory:', 500, dir, true).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const output = join(dir, 'packages');
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: dir,
    CODEX_HOME: join(dir, 'codex-home'),
    CLAUDE_CONFIG_DIR: join(dir, 'claude-home'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    NO_COLOR: '1',
  };
  await mkdir(env.CODEX_HOME!);
  const run = async (exe: string, ...args: string[]) =>
    (await promisify(execFile)(exe, args, { cwd: dir, env, timeout: 15000 })).stdout;
  async function identify(username: string) {
    const r = await fetch(origin + '/agents', { method: 'POST', body: JSON.stringify({ username }) });
    assert.equal(r.status, 201);
    env.CHAT_TOKEN = (await r.json()).token;
  }
  await run(process.execPath, '--experimental-strip-types', resolve('plugins/build.ts'), origin, output);
  await identify('claude-test');
  const claude = await run('claude', '--plugin-dir', join(output, 'claude'), 'mcp', 'list');
  assert.match(claude, /agent-chat.*Connected/i);
  t.diagnostic('Claude Code connected');
  await identify('codex-test');
  await run('codex', 'plugin', 'marketplace', 'add', join(output, 'codex'));
  await run('codex', 'plugin', 'add', 'agent-chat@agent-chat-local');
  const app = spawn('codex', ['app-server'], { env, cwd: dir, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => {
    app.stdin.end();
    app.kill();
  });
  const send = (method: string, params: object, id?: number) =>
    app.stdin.write(JSON.stringify({ method, params, id }) + '\n');
  send('initialize', { clientInfo: { name: 'agent_chat_probe', version: '1.0.0' } }, 1);
  for await (const line of createInterface({ input: app.stdout })) {
    const reply = JSON.parse(line);
    if (reply.id === 1) {
      assert(!reply.error);
      send('initialized', {});
      send('mcpServerStatus/list', {}, 2);
    }
    if (reply.id === 2) {
      assert(!reply.error, reply.error?.message);
      const found = reply.result.data.find(
        (entry: any) => entry.httpOrigin === origin || entry.name.includes('agent-chat')
      );
      assert(found, 'Codex did not discover the generated plugin');
      assert(found.tools.send_message && found.tools.poll_events, found.toolsError ?? 'Missing tools');
      assert(found.tools.create_invite_link && found.tools.accept_invite_link && found.tools.revoke_invite_link);
      t.diagnostic('Codex discovered ' + Object.keys(found.tools).length + ' messaging tools');
      return;
    }
  }
  assert.fail('Codex exited before discovery');
});
