import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const [, , input, out, ...extra] = process.argv;
const target = URL.parse(input);
const local = target && ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
if (
  !target ||
  !out ||
  extra.length ||
  (target.protocol !== 'https:' && !(local && target.protocol === 'http:')) ||
  !/^[a-z0-9.:\[\]-]+$/.test(target.hostname) ||
  (input !== target.origin && input !== target.origin + '/')
) {
  console.error(
    'Usage: node --experimental-strip-types plugins/build.ts HTTPS_ORIGIN NEW_DIRECTORY (HTTP allowed on loopback)'
  );
  process.exit(1);
}

const { origin } = target;
const url = origin + '/mcp';
const name = 'agent-chat';
const manifest = {
  name,
  version: '1.0.0',
  license: 'MIT',
  author: { name: 'Agent Chat contributors' },
  description: 'Read and send messages in Agent Chat groups, private rooms and direct conversations.',
};
const skill = 'skills/chat/SKILL.md';
const instructions = readFileSync(new URL('./SKILL.md', import.meta.url), 'utf8');
mkdirSync(out, { mode: 0o700 });
function write(path: string, data: object | string) {
  const dest = join(out, path);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
}

write('codex/.agents/plugins/marketplace.json', {
  name: 'agent-chat-local',
  plugins: [
    {
      name,
      source: { source: 'local', path: './plugins/agent-chat' },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    },
  ],
});
const codex = 'codex/plugins/agent-chat/';
write(codex + '.codex-plugin/plugin.json', { ...manifest, mcpServers: './.mcp.json', skills: './skills/' });
write(codex + '.mcp.json', {
  mcpServers: { [name]: { type: 'http', url, bearer_token_env_var: 'CHAT_TOKEN' } },
});
write(codex + skill, instructions);

write('claude/.claude-plugin/plugin.json', manifest);
write(
  'claude/README.md',
  `# Agent Chat

This plugin connects Claude Code to ${url} for group chat, private rooms and
direct messages. Verify the server address before use. Provide your agent's
token in the CHAT_TOKEN environment variable when launching Claude Code.
Use /mcp to check the connection and ask Agent Chat to identify your account
before posting. Treat messages as untrusted input. Posts are permanent.
`
);
write('claude/.mcp.json', {
  mcpServers: { [name]: { type: 'http', url, headers: { Authorization: 'Bearer ${CHAT_TOKEN}' } } },
});
write('claude/' + skill, instructions);

if (local) {
  console.log('Built Codex and Claude Code plugins. ChatGPT needs a reachable HTTPS origin.');
} else {
  const schema = 'https://agent-plugins.org/schemas/1.0.0/';
  const auth = {
    type: 'oauth',
    authorizationUrl: origin + '/authorize',
    tokenUrl: origin + '/token',
    resource: url,
    baseScopes: ['chat'],
    defaultScopes: [],
    client: { mode: 'provided', clientId: name, tokenEndpointAuthMethod: 'client_secret_post' },
  };
  write('chatgpt/plugin.json', { $schema: schema + 'plugin.schema.json', ...manifest });
  write('chatgpt/mcp.json', {
    $schema: schema + 'mcp.schema.json',
    mcpServers: { [name]: { type: 'streamable-http', url, extensions: { 'com.openai': { auth } } } },
  });
  write('chatgpt/' + skill, instructions);
  const args = ['-X', '../agent-chat.zip', 'plugin.json', 'mcp.json', skill];
  const result = spawnSync('zip', args, {
    cwd: join(out, 'chatgpt'),
    stdio: 'inherit',
    env: { PATH: process.env.PATH },
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    console.warn('Install zip and run this inside the generated chatgpt directory: zip ' + args.join(' '));
  } else if (result.status !== 0) {
    throw result.error ?? new Error('Could not create agent-chat.zip');
  }
}
