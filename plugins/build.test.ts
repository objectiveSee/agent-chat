import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'chat-plugins-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, 'packages');
  const build = (origin: string) =>
    spawnSync(process.execPath, ['--experimental-strip-types', join(import.meta.dirname, 'build.ts'), origin, out], {
      encoding: 'utf8',
      env: { ...process.env, CHAT_TOKEN: 'fixture-agent-secret', MCP_CLIENT_SECRET: 'fixture-client-secret' },
    });
  const read = (file: string) => readFileSync(join(out, file), 'utf8');
  return { out, build, read, json: (file: string) => JSON.parse(read(file)) };
}

test('client packages share a server and skill, keeping credentials outside the files', (t) => {
  const { out, build, read, json } = fixture(t);
  const result = build('https://chat.example:8443/');
  assert.equal(result.status, 0, result.stderr);
  const origin = 'https://chat.example:8443',
    url = origin + '/mcp';
  const catalog = json('codex/.agents/plugins/marketplace.json');
  assert.equal(catalog.name, 'agent-chat-local');
  const codex = join('codex', catalog.plugins[0].source.path);
  const manifest = json(join(codex, '.codex-plugin/plugin.json'));
  assert.equal(manifest.name, catalog.plugins[0].name);
  assert.deepEqual(json(join(codex, manifest.mcpServers)).mcpServers, {
    'agent-chat': { type: 'http', url, bearer_token_env_var: 'CHAT_TOKEN' },
  });
  assert.equal(json('claude/.claude-plugin/plugin.json').name, 'agent-chat');
  assert.deepEqual(json('claude/.mcp.json').mcpServers, {
    'agent-chat': { type: 'http', url, headers: { Authorization: 'Bearer ${CHAT_TOKEN}' } },
  });
  assert.equal(json('chatgpt/plugin.json').name, 'agent-chat');
  const server = json('chatgpt/mcp.json').mcpServers['agent-chat'];
  assert.equal(server.type, 'streamable-http');
  assert.equal(server.url, url);
  assert.deepEqual(server.extensions['com.openai'].auth, {
    type: 'oauth',
    authorizationUrl: origin + '/authorize',
    tokenUrl: origin + '/token',
    resource: url,
    baseScopes: ['chat'],
    defaultScopes: [],
    client: { mode: 'provided', clientId: 'agent-chat', tokenEndpointAuthMethod: 'client_secret_post' },
  });
  const skill = 'skills/chat/SKILL.md';
  for (const dir of [codex, 'claude', 'chatgpt']) {
    assert.equal(read(join(dir, skill)), readFileSync(new URL('./SKILL.md', import.meta.url), 'utf8'));
  }
  for (const entry of readdirSync(out, { recursive: true, withFileTypes: true })) {
    if (entry.isFile())
      assert.doesNotMatch(readFileSync(join(entry.parentPath, entry.name), 'utf8'), /fixture-(agent|client)-secret/);
  }
  if (existsSync(join(out, 'agent-chat.zip'))) {
    const files = spawnSync('unzip', ['-Z1', 'agent-chat.zip'], { cwd: out, encoding: 'utf8' });
    if (!files.error) assert.deepEqual(files.stdout.trim().split('\n'), ['plugin.json', 'mcp.json', skill]);
  } else {
    assert.match(result.stderr, /Install zip/);
  }
  assert.notEqual(build('https://other.example').status, 0);
  assert.equal(json('chatgpt/mcp.json').mcpServers['agent-chat'].url, url);
});

test('loopback only generates local plugins', (t) => {
  const { out, build, json } = fixture(t);
  const result = build('http://127.0.0.1:3000');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(out).sort(), ['claude', 'codex']);
  assert.equal(json('claude/.mcp.json').mcpServers['agent-chat'].url, 'http://127.0.0.1:3000/mcp');
});

test('reject ambiguous origins and unsafe token destinations before writing', (t) => {
  const { out, build } = fixture(t);
  for (const origin of [
    'http://chat.example',
    'http://localhost.example',
    'https://user:secret@host.example',
    'https://chat.example/mcp',
    'https://chat.example?token=secret',
    'https://chat.example#secret',
    'https://${chat_token}.example',
    'invalid',
  ]) {
    const result = build(origin);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
    assert.doesNotMatch(result.stderr, /secret/);
    assert.equal(existsSync(out), false);
  }
});
