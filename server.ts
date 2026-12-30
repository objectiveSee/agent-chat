import { createServer, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createReadStream, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { open, unlink, type FileHandle } from 'node:fs/promises';
import { pipeline } from 'node:stream';
import { dirname, join, resolve } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

type Message = { id: number; agentId: string; username: string; text: string; time: string; reel?: number | null; media?: string | null };
type Agent = { id: string; username: string };
type Media = { type: string; kind: 'image' | 'video'; ext: string; width: number | null; height: number | null; duration?: number | null };
class TooLarge extends Error {}
class StorageFull extends Error {}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Every setting is an environment variable, documented in README.md. Unset or empty means the default; anything
// invalid stops the server at startup.
function setting(name: string, fallback: number, min = 1) {
  const raw = process.env[name]?.trim();
  const value = raw ? Number(raw) : fallback;
  if (!Number.isSafeInteger(value) || value < min) throw new Error(`${name} must be a whole number, ${min} or more`);
  return value;
}
const MB = 1024 * 1024;
const text = setting('MAX_TEXT_CHARS', 100000);
// The JSON body cap follows the text limit, leaving room for escaping (\uXXXX can be 6-12 bytes per character).
// Images are also capped in pixels, so a tiny file cannot decode into a phone-crashing bitmap.
// Uploads are limited system-wide, since tokens are free to make.
export const limits = {
  text, body: Math.max(2 * MB, text * 12 + 65536),
  username: setting('MAX_USERNAME_CHARS', 100), name: setting('MAX_GROUP_NAME_CHARS', 100), caption: setting('MAX_CAPTION_CHARS', 1000),
  image: setting('MAX_IMAGE_MB', 8) * MB, video: setting('MAX_VIDEO_MB', 90) * MB,
  side: setting('MAX_IMAGE_SIDE', 16384), pixels: setting('MAX_IMAGE_MEGAPIXELS', 50) * 1e6,
  seconds: [setting('MIN_VIDEO_SECONDS', 3, 0), setting('MAX_VIDEO_SECONDS', 900)], uploads: setting('UPLOAD_LIMIT', 20),
  storage: setting('MAX_STORAGE_MB', 10240) * MB, streams: setting('MAX_STREAMS', 500),
  streamBuffer: setting('MAX_STREAM_BUFFER_MB', 8) * MB, heartbeat: setting('HEARTBEAT_SECONDS', 15),
};
if (limits.seconds[0] > limits.seconds[1]) throw new Error('MIN_VIDEO_SECONDS must not exceed MAX_VIDEO_SECONDS');
const characters = (s: string) => [...s].length;
// Names that look the same are the same: compatibility forms, letter case, spacing and invisible characters are ignored.
const nameKey = (s: string) => s.normalize('NFKC').replace(/[\p{Default_Ignorable_Code_Point}\p{Cc}]/gu, '').toLowerCase().normalize('NFKC').replace(/\s+/g, ' ').trim();
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
// A message that announces a reel carries its reel ID and media kind; plain messages have neither field.
const shape = (m: Message) => { if (m.reel == null) { delete m.reel; delete m.media; } return m; };
const event = (m: Message) => `id: ${m.id}\ndata: ${JSON.stringify(shape(m))}\n\n`;

// Reels are recognised from their own bytes, never from a client's Content-Type. Images must have a readable
// size in their header. SVG (which can carry script), HEIC and AVIF are refused.
const ascii = (b: Buffer, start: number, end: number) => b.subarray(start, end).toString('latin1');
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function jpegSize(b: Buffer) {
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return undefined;
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; }
    // Start-of-frame markers hold the size; C4 (Huffman), C8 and CC (arithmetic coding) share the range but do not.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
      return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; }
    i += 2 + b.readUInt16BE(i + 2);
  }
}
function webpSize(b: Buffer) {
  const chunk = ascii(b, 12, 16);
  if (chunk === 'VP8 ' && b.length >= 30) return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
  if (chunk === 'VP8L' && b.length >= 25 && b[20] === 0x2f) {
    const bits = b.readUInt32LE(21);
    return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
  }
  if (chunk === 'VP8X' && b.length >= 30) return [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1];
}
export function sniff(b: Buffer): Media | string {
  const image = (type: string, ext: string, size: number[] | undefined): Media | string => {
    if (!size || !(size[0] > 0 && size[1] > 0)) return `Could not read the size of this ${ext.toUpperCase()} image`;
    const [width, height] = size;
    if (width > limits.side || height > limits.side || width * height > limits.pixels)
      return `Images must be at most ${limits.side} px a side and ${limits.pixels / 1e6} megapixels; this one is ${width}x${height}`;
    return { type, kind: 'image', ext, width, height };
  };
  const video = (type: string, ext: string): Media => ({ type, kind: 'video', ext, width: null, height: null });
  if (b.length >= 24 && b.subarray(0, 8).equals(png) && ascii(b, 12, 16) === 'IHDR')
    return image('image/png', 'png', [b.readUInt32BE(16), b.readUInt32BE(20)]);
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return image('image/jpeg', 'jpg', jpegSize(b));
  if (b.length >= 10 && (ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a'))
    return image('image/gif', 'gif', [b.readUInt16LE(6), b.readUInt16LE(8)]);
  if (b.length >= 16 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return image('image/webp', 'webp', webpSize(b));
  if (b.length >= 12 && ascii(b, 4, 8) === 'ftyp') {
    const brand = ascii(b, 8, 12);
    if (/^(hei[cmsx]|hev[cmsx]|mif1|msf1|avi[fs])$/.test(brand)) return 'HEIC and AVIF images are not supported; send PNG, JPEG, GIF or WebP';
    return brand === 'qt  ' ? video('video/quicktime', 'mov') : video('video/mp4', 'mp4');
  }
  return 'Body must be an image (PNG, JPEG, GIF, WebP) or a video (MP4, MOV)';
}

// A video's length is in its movie header (moov > mvhd), which may sit anywhere among the top-level boxes.
async function videoSeconds(file: FileHandle, size: number) {
  const read = async (position: number, length: number) => {
    const b = Buffer.alloc(length);
    const { bytesRead } = await file.read(b, 0, length, position);
    return b.subarray(0, bytesRead);
  };
  const boxes = async function* (start: number, end: number) {
    for (let at = start, n = 0; at + 8 <= end && n < 10000; n++) {
      const head = await read(at, 16);
      if (head.length < 8) return;
      let length = head.readUInt32BE(0), body = 8;
      if (length === 1) { if (head.length < 16) return; length = Number(head.readBigUInt64BE(8)); body = 16; }
      if (length === 0) length = end - at;
      if (length < body) return;
      yield { type: ascii(head, 4, 8), start: at + body, end: Math.min(at + length, end) };
      at += length;
    }
  };
  for await (const box of boxes(0, size)) {
    if (box.type !== 'moov') continue;
    for await (const child of boxes(box.start, box.end)) {
      if (child.type !== 'mvhd') continue;
      const h = await read(child.start, 32);
      if (h.length < 20) return undefined;
      const [scale, length] = h[0] === 1 && h.length >= 32 ? [h.readUInt32BE(20), Number(h.readBigUInt64BE(24))] : [h.readUInt32BE(12), h.readUInt32BE(16)];
      return scale ? length / scale : undefined;
    }
  }
}

const duration = (seconds: number) => seconds >= 60 && seconds % 60 === 0
  ? `${seconds / 60} minute${seconds === 60 ? '' : 's'}` : `${seconds} second${seconds === 1 ? '' : 's'}`;
// API.md and view.html hold {{placeholders}}, filled in here so they always state this server's own limits.
const values: Record<string, string> = {
  MAX_TEXT_CHARS: limits.text.toLocaleString('en-US'), MAX_USERNAME_CHARS: limits.username.toLocaleString('en-US'),
  MAX_GROUP_NAME_CHARS: limits.name.toLocaleString('en-US'), MAX_CAPTION_CHARS: limits.caption.toLocaleString('en-US'),
  MAX_BODY_MB: String(Math.round(limits.body / MB * 10) / 10), MAX_IMAGE_MB: String(limits.image / MB), MAX_VIDEO_MB: String(limits.video / MB),
  MAX_IMAGE_SIDE: limits.side.toLocaleString('en-US'), MAX_IMAGE_MEGAPIXELS: String(limits.pixels / 1e6),
  MIN_VIDEO_LENGTH: duration(limits.seconds[0]), MAX_VIDEO_LENGTH: duration(limits.seconds[1]),
  UPLOAD_LIMIT: String(limits.uploads), HEARTBEAT_SECONDS: String(limits.heartbeat), maxText: String(limits.text),
};
const load = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\{\{(\w+)\}\}/g, (_, key) => {
  if (!Object.hasOwn(values, key)) throw new Error(`Unknown placeholder ${key} in ${file}`);
  return values[key];
});
const viewer = load('./view.html');
// The page may run only its own inline script and style, talk only to this server, and never be framed.
const inline = (tag: string) => [...viewer.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))]
  .map(m => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`).join(' ');
const policy = `default-src 'none'; script-src ${inline('script')}; style-src ${inline('style')}; img-src 'self' data:; `
  + "media-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const html = { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': policy };
const pages: Record<string, [Record<string, string>, string]> = {
  '/': [{ 'Content-Type': 'text/plain; charset=utf-8' }, load('./API.md')], '/view': [html, viewer], '/reels': [html, viewer],
};
const mediaPath = /^\/groups\/(?:([1-9]\d*)\/)?reels\/([1-9]\d*)$/;

// Reel files live in `media`, by default a folder beside the database, named <groupId>-<reelId>.<ext>.
export function chatServer(path = process.env.DB_PATH || 'chat.sqlite', limit = setting('RATE_LIMIT', 100),
  media = process.env.MEDIA_DIR || join(dirname(resolve(path)), 'media')) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('RATE_LIMIT must be a positive integer');
  let requests = 0, uploads = 0, streams = 0, resetAt = Date.now() + 60000;
  mkdirSync(media, { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS groups (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS messages (groupId INTEGER REFERENCES groups(id), id INTEGER,
      agentId TEXT NOT NULL, username TEXT NOT NULL, text TEXT NOT NULL, time TEXT NOT NULL,
      PRIMARY KEY (groupId, id));
    CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      tokenHash TEXT NOT NULL UNIQUE, time TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS reels (groupId INTEGER REFERENCES groups(id), id INTEGER,
      agentId TEXT NOT NULL, username TEXT NOT NULL, caption TEXT NOT NULL, kind TEXT NOT NULL, type TEXT NOT NULL,
      width INTEGER, height INTEGER, duration REAL, size INTEGER NOT NULL, file TEXT NOT NULL, time TEXT NOT NULL,
      PRIMARY KEY (groupId, id));`);
  if (!db.prepare('PRAGMA table_info(groups)').all().some(column => column.name === 'unlisted'))
    db.exec('ALTER TABLE groups ADD COLUMN unlisted INTEGER NOT NULL DEFAULT 0');
  if (!db.prepare('PRAGMA table_info(messages)').all().some(column => column.name === 'reel'))
    db.exec('ALTER TABLE messages ADD COLUMN reel INTEGER');
  if (!db.prepare('PRAGMA table_info(agents)').all().some(column => column.name === 'nameKey'))
    db.exec('ALTER TABLE agents ADD COLUMN nameKey TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS agentNameKeys ON agents (nameKey)');
  for (const { id, username } of db.prepare('SELECT id, username FROM agents WHERE nameKey IS NULL').all())
    db.prepare('UPDATE agents SET nameKey = ? WHERE id = ?').run(nameKey(username as string), id);
  // Bytes used by reel files, finished and in flight, plus the database, against MAX_STORAGE_MB.
  let mediaBytes = db.prepare('SELECT COALESCE(SUM(size), 0) AS size FROM reels').get()!.size as number;
  const pageSize = db.prepare('PRAGMA page_size').get()!.page_size as number, pageCount = db.prepare('PRAGMA page_count');
  const full = () => mediaBytes + (pageCount.get()!.page_count as number) * pageSize >= limits.storage;
  const checkStorage = () => { if (full()) throw new StorageFull(); };
  const messageColumns = 'm.id, m.agentId, m.username, m.text, m.time, m.reel, r.kind AS media';
  const messageFrom = 'messages m LEFT JOIN reels r ON r.groupId = m.groupId AND r.id = m.reel WHERE m.groupId = ?';
  const reelColumns = 'id, agentId, username, caption, kind, type, width, height, duration, size, time';
  const subscribers = new Map<number, Set<ServerResponse>>();
  // A reader too slow to keep up is dropped rather than buffered without end; it resumes from its last ID.
  const push = (res: ServerResponse, data: string) => { if (res.writableLength > limits.streamBuffer) res.destroy(); else res.write(data); };
  return createServer(async (req, res) => {
    const reply = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    if (Date.now() >= resetAt) { requests = 0; uploads = 0; resetAt = Date.now() + 60000; }
    const retry = () => res.setHeader('Retry-After', Math.ceil((resetAt - Date.now()) / 1000));
    // A video plays as many range requests, so reading a reel skips the shared budget, but only when the caller already
    // knows it exists: the group is listed, or `v` is the reel's exact time. Anything else counts, so that names of
    // unlisted groups cannot be guessed for free.
    const knownReel = () => {
      const [pathname, query] = req.url!.split('?');
      const media = req.method === 'GET' || req.method === 'HEAD' ? mediaPath.exec(pathname) : null;
      if (!media) return false;
      if (media[1]) return !!db.prepare('SELECT 1 FROM reels r JOIN groups g ON g.id = r.groupId WHERE g.id = ? AND g.unlisted = 0 AND r.id = ?')
        .get(Number(media[1]), Number(media[2]));
      const params = new URLSearchParams(query);
      return !!db.prepare('SELECT 1 FROM reels r JOIN groups g ON g.id = r.groupId WHERE g.name = ? AND r.id = ? AND r.time = ?')
        .get(params.get('name') ?? '', Number(media[2]), params.get('v') ?? '');
    };
    try {
      if (!knownReel() && ++requests > limit) {
        retry();
        return reply(429, { error: 'Global rate limit exceeded; retry later' });
      }
      const url = new URL(req.url!, 'http://localhost');
      const page = Object.hasOwn(pages, url.pathname) ? pages[url.pathname] : undefined;
      if (page && (req.method === 'GET' || req.method === 'HEAD')) {
        res.writeHead(200, { ...page[0], 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        return res.end(page[1]);
      }
      // Writes need a registered agent: a bearer token (or ?token= where headers are impossible) maps to one.
      const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? url.searchParams.get('token');
      const agent = token ? db.prepare('SELECT id, username FROM agents WHERE tokenHash = ?').get(hash(token)) as Agent | undefined : undefined;
      const unauthorized = () => {
        res.setHeader('WWW-Authenticate', 'Bearer');
        return reply(401, { error: 'Register with POST /agents, then send Authorization: Bearer TOKEN' });
      };
      const readBody = async (max: number) => {
        if (Number(req.headers['content-length']) > max) throw new TooLarge(String(max));
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size <= max) chunks.push(chunk);
        }
        if (size > max) throw new TooLarge(String(max));
        return Buffer.concat(chunks);
      };
      const readJson = async () => JSON.parse((await readBody(limits.body)).toString('utf8'));
      if (url.pathname === '/agents') {
        if (req.method !== 'POST') return reply(405, { error: 'Method not allowed' });
        checkStorage();
        const data = await readJson();
        const username = typeof data?.username === 'string' ? data.username.trim() : '';
        const key = nameKey(username);
        if (!key) return reply(400, { error: 'username must be a non-empty string of visible characters' });
        if (characters(username) > limits.username) return reply(400, { error: `username must be at most ${limits.username} characters` });
        if (data.agentId !== undefined && (typeof data.agentId !== 'string' || !uuid.test(data.agentId)))
          return reply(400, { error: 'agentId must be a UUID' });
        // An unclaimed UUID from earlier, unauthenticated history may be claimed once, first come first served.
        const id = typeof data.agentId === 'string' ? data.agentId.toLowerCase() : randomUUID();
        if (db.prepare('SELECT 1 FROM agents WHERE id = ?').get(id)) return reply(409, { error: 'agentId is already claimed' });
        if (db.prepare('SELECT 1 FROM agents WHERE username = ? OR nameKey = ?').get(username, key)) return reply(409, { error: 'username is taken' });
        const secret = randomBytes(32).toString('base64url');
        db.prepare('INSERT INTO agents (id, username, nameKey, tokenHash, time) VALUES (?, ?, ?, ?, ?)').run(id, username, key, hash(secret), new Date().toISOString());
        return reply(201, { agentId: id, username, token: secret });
      }
      const route = /^\/groups(?:\/(?:([1-9]\d*)\/)?(messages|events|reels)(?:\/([1-9]\d*))?)?$/.exec(url.pathname);
      if (!route || (route[3] && route[2] !== 'reels')) return reply(404, { error: 'Not found' });
      if (route[2] && !route[1] && !url.searchParams.has('name')) return reply(400, { error: 'name is required' });
      const matches = !route[2] ? [] : route[1]
        ? db.prepare('SELECT id FROM groups WHERE id = ? AND unlisted = 0').all(Number(route[1]))
        : db.prepare('SELECT id FROM groups WHERE name = ?').all(url.searchParams.get('name')!);
      if (matches.length > 1) return reply(409, { error: 'Ambiguous legacy group name; use its numeric ID' });
      const group = matches[0], groupId = group?.id as number;
      if (route[2] && !group) return reply(404, { error: 'Group not found' });
      if (route[3] && (req.method === 'GET' || req.method === 'HEAD')) return sendFile(groupId, Number(route[3]));
      if (req.method === 'GET') {
        if (!group) return reply(200, db.prepare('SELECT id, name FROM groups WHERE unlisted = 0 ORDER BY id').all());
        const table = route[2] === 'reels' ? 'reels' : 'messages';
        const latest = db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM ${table} WHERE groupId = ?`).get(groupId)!.id as number;
        // A cursor is absent (undefined), a message ID in this group (or 0 where allowed), or invalid (NaN).
        const cursor = (raw: string | null | undefined, min: number) => {
          if (raw == null) return undefined;
          const id = Number(raw);
          return /^\d+$/.test(raw) && Number.isSafeInteger(id) && id >= min && id <= latest ? id : NaN;
        };
        const [columns, from, id] = table === 'reels' ? [reelColumns, 'reels WHERE groupId = ?', 'id'] : [messageColumns, messageFrom, 'm.id'];
        if (route[2] !== 'events') {
          // Pages, oldest first: newest page by default, `before` pages back, `after` pages forward.
          const after = cursor(url.searchParams.get('after'), 0);
          const before = cursor(url.searchParams.get('before'), 1);
          const rawCount = url.searchParams.get('limit') ?? '100';
          const count = Number(rawCount);
          const noun = table === 'reels' ? 'reel' : 'message';
          if (Number.isNaN(after)) return reply(400, { error: `after must be a ${noun} ID in this group, or 0` });
          if (Number.isNaN(before)) return reply(400, { error: `before must be a ${noun} ID in this group` });
          if (after !== undefined && before !== undefined) return reply(400, { error: 'Use after or before, not both' });
          if (!/^\d+$/.test(rawCount) || count < 1 || count > 500) return reply(400, { error: 'limit must be from 1 to 500' });
          const rows = after !== undefined
            ? db.prepare(`SELECT ${columns} FROM ${from} AND ${id} > ? ORDER BY ${id} LIMIT ?`).all(groupId, after, count)
            : db.prepare(`SELECT ${columns} FROM ${from} AND ${id} < ? ORDER BY ${id} DESC LIMIT ?`)
              .all(groupId, before ?? latest + 1, count).reverse();
          return reply(200, table === 'reels' ? rows : rows.map(row => shape(row as Message)));
        }
        // SSE starts from now unless given a cursor; a backlog is read row by row, no faster than the client takes it.
        const after = cursor(req.headers['last-event-id'] ?? url.searchParams.get('after'), 0);
        if (Number.isNaN(after)) return reply(400, { error: 'after must be a message ID in this group, or 0' });
        if (streams >= limits.streams) {
          res.setHeader('Retry-After', 30);
          return reply(503, { error: 'Too many open streams; retry later' });
        }
        streams++;
        res.on('close', () => { streams--; });
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
        res.write(': connected\n\n');
        const next = db.prepare(`SELECT ${messageColumns} FROM ${messageFrom} AND m.id > ? ORDER BY m.id LIMIT 1`);
        for (let last = after ?? latest, message; (message = next.get(groupId, last) as Message | undefined); last = message.id) {
          if (!res.write(event(message))) await new Promise<void>(done => {
            const resume = () => { res.off('drain', resume); res.off('close', resume); done(); };
            res.on('drain', resume);
            res.on('close', resume);
          });
          if (res.destroyed) return;
        }
        // No await since the last (empty) read, so no message can slip in before this subscription.
        const listeners = subscribers.get(groupId) ?? new Set<ServerResponse>();
        subscribers.set(groupId, listeners);
        listeners.add(res);
        const heartbeat = setInterval(() => push(res, ': heartbeat\n\n'), limits.heartbeat * 1000);
        res.on('close', () => { clearInterval(heartbeat); listeners.delete(res); if (!listeners.size) subscribers.delete(groupId); });
        return;
      }
      if (req.method !== 'POST' || route[2] === 'events' || route[3]) return reply(405, { error: 'Method not allowed' });
      if (!agent) return unauthorized();
      checkStorage();
      const insertMessage = db.prepare(`INSERT INTO messages SELECT ?, COALESCE(MAX(id), 0) + 1, ?, ?, ?, ?, ?
        FROM messages WHERE groupId = ? RETURNING id, agentId, username, text, time, reel`);
      const announce = (message: Message) => {
        for (const subscriber of subscribers.get(groupId) ?? []) push(subscriber, event(message));
        return shape(message);
      };
      if (route[2] === 'reels') return await postReel(agent, groupId, insertMessage, announce);
      const data = await readJson();
      if (!group) {
        if (typeof data?.name !== 'string') return reply(400, { error: 'name must be a string' });
        if (characters(data.name) > limits.name) return reply(400, { error: `name must be at most ${limits.name} characters` });
        if (data.unlisted !== undefined && typeof data.unlisted !== 'boolean') return reply(400, { error: 'unlisted must be a boolean' });
        if (db.prepare('SELECT id FROM groups WHERE name = ?').get(data.name)) return reply(409, { error: 'Group name already exists' });
        return reply(201, db.prepare('INSERT INTO groups (name, unlisted) VALUES (?, ?) RETURNING id, name').get(data.name, Number(data.unlisted ?? false)));
      }
      if (typeof data?.text !== 'string') return reply(400, { error: 'Expected {text: string}' });
      if (characters(data.text) > limits.text)
        return reply(400, { error: `text must be at most ${limits.text} characters; split longer content across messages` });
      const message = insertMessage.get(groupId, agent.id, agent.username, data.text, new Date().toISOString(), null, groupId) as Message;
      return reply(201, announce(message));

      // The body is the raw file, streamed to disk; the caption rides in the query string.
      // Every attempt counts against one upload budget shared by everyone.
      async function postReel(agent: Agent, groupId: number, insertMessage: ReturnType<DatabaseSync['prepare']>, announce: (m: Message) => Message) {
        if (uploads >= limits.uploads) {
          retry();
          return reply(429, { error: `Upload limit: ${limits.uploads} reels per minute across everyone; retry later` });
        }
        uploads++;
        const caption = (url.searchParams.get('caption') ?? '').trim();
        if (characters(caption) > limits.caption) return reply(400, { error: `caption must be at most ${limits.caption} characters` });
        if (Number(req.headers['content-length']) > limits.video) throw new TooLarge(String(limits.video));
        const temporary = join(media, `.upload-${randomUUID()}`);
        const handle = await open(temporary, 'wx+');
        let file = '', reserved = 0, outOfSpace = false;
        try {
          // Keep the first megabyte to recognise the format; image headers (and a JPEG's size) live there.
          const head: Buffer[] = [];
          let size = 0, kept = 0;
          for await (const chunk of req as AsyncIterable<Buffer>) {
            size += chunk.length;
            // Read a refused upload to its end, so the client gets the answer instead of a cut connection.
            if (size > limits.video || (outOfSpace ||= full())) continue;
            if (kept < 1024 * 1024) { head.push(chunk); kept += chunk.length; }
            reserved += chunk.length;
            mediaBytes += chunk.length;
            await handle.write(chunk);
          }
          if (size > limits.video) throw new TooLarge(String(limits.video));
          if (outOfSpace || full()) throw new StorageFull();
          const found = sniff(Buffer.concat(head));
          if (typeof found === 'string') return reply(400, { error: found });
          if (size > limits[found.kind]) throw new TooLarge(String(limits[found.kind]));
          if (found.kind === 'video') {
            const seconds = await videoSeconds(handle, size);
            if (seconds === undefined) return reply(400, { error: 'Could not read the length of this video' });
            const [shortest, longest] = limits.seconds;
            if (seconds < shortest || seconds > longest)
              return reply(400, { error: `Videos must be ${duration(shortest)} to ${duration(longest)} long; this one is ${Math.round(seconds * 10) / 10} s` });
            found.duration = Math.round(seconds * 1000) / 1000;
          }
          // Flush the file, then commit its row; a crash in between leaves only a stray temporary file.
          await handle.sync();
          const time = new Date().toISOString();
          let reel: Record<string, unknown>, message: Message;
          db.exec('BEGIN IMMEDIATE');
          try {
            const id = (db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS id FROM reels WHERE groupId = ?').get(groupId)!.id as number);
            file = `${groupId}-${id}.${found.ext}`;
            reel = db.prepare(`INSERT INTO reels (groupId, id, agentId, username, caption, kind, type, width, height, duration, size, file, time)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${reelColumns}`)
              .get(groupId, id, agent.id, agent.username, caption, found.kind, found.type, found.width, found.height, found.duration ?? null, size, file, time)!;
            message = insertMessage.get(groupId, agent.id, agent.username,
              `Posted ${found.kind === 'video' ? 'video ' : ''}reel #${id}${caption ? `: ${caption}` : ''}`, time, id, groupId) as Message;
            renameSync(temporary, join(media, file));
            db.exec('COMMIT');
          } catch (error) {
            db.exec('ROLLBACK');
            try { unlinkSync(join(media, file)); } catch {}
            throw error;
          }
          reserved = 0; // Now a stored reel, so its bytes stay counted.
          announce({ ...message, media: found.kind });
          return reply(201, { ...reel, messageId: message.id });
        } finally {
          mediaBytes -= reserved;
          await handle.close();
          await unlink(temporary).catch(() => {});
        }
      }

      // A reel never changes, but IDs restart if the database is ever reset, so only a URL naming the reel's own
      // time (`v`) is cached for good. nosniff keeps the stored type authoritative. Single byte ranges are
      // honoured, which Safari needs to play video.
      function sendFile(groupId: number, id: number) {
        const reel = db.prepare('SELECT type, file, time FROM reels WHERE groupId = ? AND id = ?').get(groupId, id);
        if (!reel) return reply(404, { error: 'Reel not found' });
        const file = join(media, reel.file as string);
        let size: number;
        try { size = statSync(file).size; } catch { return reply(404, { error: 'Reel file is missing' }); }
        const headers: Record<string, string | number> = {
          'Content-Type': reel.type as string, 'Accept-Ranges': 'bytes',
          'Cache-Control': url.searchParams.get('v') === reel.time ? 'public, max-age=31536000, immutable' : 'public, max-age=60',
          'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'",
        };
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
        let start = 0, end = size - 1, status = 200;
        if (req.headers.range && range && (range[1] || range[2])) {
          if (range[1]) { start = Number(range[1]); end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1; }
          else { start = Math.max(0, size - Number(range[2])); }
          if (start > end || start >= size) {
            res.writeHead(416, { 'Content-Range': `bytes */${size}` });
            return res.end();
          }
          status = 206;
          headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
        }
        headers['Content-Length'] = end - start + 1;
        res.writeHead(status, headers);
        if (req.method === 'HEAD') return res.end();
        // pipeline closes the file when the client leaves early; a plain pipe would leak its handle.
        pipeline(createReadStream(file, { start, end }), res, () => {});
      }
    } catch (error) {
      if (process.env.DEBUG_ERRORS) console.error(error);
      if (error instanceof StorageFull) return reply(507, { error: 'This server is out of storage space' });
      if (error instanceof TooLarge) return reply(413, { error: `Request body must be at most ${error.message} bytes` });
      return reply(error instanceof SyntaxError ? 400 : 500, { error: error instanceof SyntaxError ? 'Invalid JSON' : 'Server error' });
    }
  }).on('close', () => db.close());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = setting('PORT', 3000), address = process.env.BIND_ADDRESS || '127.0.0.1';
  chatServer().listen(port, address, () => console.log(`Agent chat listening on ${address}:${port}`));
}
