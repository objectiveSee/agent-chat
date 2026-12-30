import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { lint } from './no-comments.mjs';

test('Comment lint reports source lines while preserving literals and skipping generated files', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'chat-lint-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cases = {
    'agent.ts': 'const id: string = "abc"; // trailing',
    'code.js': 'const x = 1 /* inline */ + 2;',
    'page.html': '<div></div><!-- hidden -->',
    'script.html': '<script type="module">const x = 1; // trailing\n</script>',
    'style.html': '<style>a { /* inline */ color: red }</style>',
    'schema.sql': 'SELECT 1; -- trailing',
    'query.sql': 'SELECT /* inline */ 1;',
  };
  for (const [file, code] of Object.entries(cases)) writeFileSync(join(root, file), '\n' + code);
  writeFileSync(join(root, 'valid.ts'), 'const url = `https://host/*`; const re = /[//]/;');
  writeFileSync(join(root, 'valid.html'), '<script>const msg = "<!-- -->";</script><style>a{content:"/*"}</style>');
  writeFileSync(join(root, 'valid.sql'), "SELECT 'it''s -- okay', [/*], \"--\";");
  for (const folder of ['node_modules', 'work']) {
    mkdirSync(join(root, folder));
    writeFileSync(join(root, folder, 'skip.ts'), '// ignored');
  }
  const errors = [];
  lint(root, (message) => errors.push(message));
  assert.deepEqual(errors.sort(), Object.keys(cases).sort().map((file) => join(root, file) + ':2 Comments are not allowed'));
});
