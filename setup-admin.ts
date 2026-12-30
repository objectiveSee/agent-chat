import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import { setupAdmin } from './admin.ts';

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== '--reset')) throw new Error('Usage: npm run setup-admin [-- --reset]');
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Use an interactive terminal for admin setup.');
  const path = process.env.DB_PATH || 'chat.sqlite';
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=5000');
  let hidden = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!hidden) process.stdout.write(chunk);
      done();
    },
  });
  const input = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  input.on('SIGINT', () => input.close());
  try {
    const username = await input.question('Admin username: ');
    hidden = true;
    process.stdout.write('Password (15–256 characters): ');
    const password = await input.question('');
    process.stdout.write('\nConfirm password: ');
    const confirmation = await input.question('');
    process.stdout.write('\n');
    if (password !== confirmation) throw new Error('Passwords do not match.');
    await setupAdmin(db, username, password, args[0] === '--reset');
    console.log('Admin saved. Sign in at /admin.');
  } finally {
    input.close();
    db.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
