import { createServer, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createReadStream, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { open, unlink, type FileHandle } from 'node:fs/promises';
import { pipeline } from 'node:stream';
import { dirname, join, resolve } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { adminRoutes } from './admin.ts';
import { decodeText, legacyPost, nameKey, utf8 } from './chat-data.ts';

type Message = { id: number; agentId: string; username: string; text: string; time: string; reel?: number | null; media?: string | null };
type Agent = { id: string; username: string };
type Media = { type: string; kind: 'image' | 'video'; ext: string; width: number | null; height: number | null; duration?: number | null };
class TooLarge extends Error {}
class StorageFull extends Error {}
function setting(name: string, fallback: number, min = 1) {
  const raw = process.env[name]?.trim();
  const value = raw ? Number(raw) : fallback;
  if (!Number.isSafeInteger(value) || value < min) throw new Error(`${name} must be a whole number, ${min} or more`);
  return value;
}
const MB = 1024 * 1024;
const text = setting('MAX_TEXT_CHARS', 100000);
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
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const shape = (m: Message) => { if (m.reel == null) { delete m.reel; delete m.media; } return m; };
const event = (m: Message) => `id: ${m.id}\ndata: ${JSON.stringify(shape(m))}\n\n`;

const ascii = (b: Buffer, start: number, end: number) => b.subarray(start, end).toString('latin1');
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const jpegFrameMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
function jpegSize(b: Buffer) {
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return undefined;
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (jpegFrameMarkers.has(marker))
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
type Page = [Record<string, string>, string];
function htmlPage(file: string): Page {
  const source = load(file);
  const inline = (tag: string) => [...source.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))]
    .map(m => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`).join(' ');
  const policy = `default-src 'none'; script-src ${inline('script')}; style-src ${inline('style')}; img-src 'self' data:; `
    + "media-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  return [{ 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': policy, 'Referrer-Policy': 'no-referrer' }, source];
}
const viewer = htmlPage('./view.html');
const pages: Record<string, Page> = {
  '/': [{ 'Content-Type': 'text/plain; charset=utf-8' }, load('./API.md')], '/view': viewer, '/reels': viewer,
  '/admin': htmlPage('./admin.html'), '/human': htmlPage('./human.html'),
  '/invite': htmlPage('./invite.html'),
};
const mediaPath = /^\/groups\/(?:([1-9]\d*)\/)?reels\/([1-9]\d*)$/;

function canonicalIp(address?: string) {
  if (!address || !isIP(address)) return;
  if (isIP(address) === 4) return address;
  const v6 = new URL('http://[' + address.split('%')[0] + ']').hostname.slice(1,-1);
  const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(v6);
  return mapped ? mapped.slice(1).flatMap(part => [parseInt(part,16) >> 8, parseInt(part,16) & 255]).join('.') : v6;
}

function requestLimits() {
  const proxy = process.env.TRUSTED_PROXY_IP?.trim();
  if (proxy && !canonicalIp(proxy)) throw new Error('TRUSTED_PROXY_IP must be an IP address');
  return { ip: setting('IP_RATE_LIMIT', 90), agent: setting('AGENT_RATE_LIMIT', 60),
    signup: setting('SIGNUP_RATE_LIMIT', 10), proxy: canonicalIp(proxy) };
}

export function chatServer(path = process.env.DB_PATH || 'chat.sqlite', limit = setting('RATE_LIMIT', 100),
  media = process.env.MEDIA_DIR || join(dirname(resolve(path)), 'media'),
  enabled = process.env.MCP_ENABLED === '1', rates = requestLimits()) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('RATE_LIMIT must be a positive integer');
  let requests = 0, uploads = 0, streams = 0, resetAt = Date.now() + 60000;
  const usage = new Map<string, number>();
  mkdirSync(media, { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS groups (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS messages (groupId INTEGER REFERENCES groups(id), id INTEGER,
      agentId TEXT NOT NULL, username TEXT NOT NULL, text TEXT NOT NULL, time TEXT NOT NULL,
      PRIMARY KEY (groupId, id));
    CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      tokenHash TEXT NOT NULL UNIQUE, time TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS webSessions (digest TEXT PRIMARY KEY, ownerHash TEXT NOT NULL, expires INTEGER NOT NULL);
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
  const agentColumns = 'id, CAST(username AS BLOB) AS username';
  for (const { id, username } of db.prepare(`SELECT ${agentColumns} FROM agents WHERE nameKey IS NULL`).all())
    db.prepare('UPDATE agents SET nameKey = ? WHERE id = ?').run(nameKey(utf8.decode(username as Uint8Array)), id);
  let mediaBytes = db.prepare('SELECT COALESCE(SUM(size), 0) AS size FROM reels').get()!.size as number;
  const pageSize = db.prepare('PRAGMA page_size').get()!.page_size as number, pageCount = db.prepare('PRAGMA page_count');
  const full = () => mediaBytes + (pageCount.get()!.page_count as number) * pageSize >= limits.storage;
  const checkStorage = () => { if (full()) throw new StorageFull(); };
  const messageColumns = 'm.id, m.agentId, CAST(m.username AS BLOB) AS username, CAST(m.text AS BLOB) AS text, m.time, m.reel, r.kind AS media';
  const messageFrom = 'messages m LEFT JOIN reels r ON r.groupId = m.groupId AND r.id = m.reel WHERE m.groupId = ?';
  const reelColumns = 'id, agentId, CAST(username AS BLOB) AS username, CAST(caption AS BLOB) AS caption, kind, type, width, height, duration, size, time';
  const subscribers = new Map<number, Set<(data: string) => void>>();
  const push = (res: ServerResponse, data: string) => { if (res.writableLength > limits.streamBuffer) res.destroy(); else res.write(data); };
  const broadcast = (groupId: number, message: Message) => {
    const data = event(message);
    for (const deliver of subscribers.get(groupId) ?? []) deliver(data);
  };
  const chat = enabled ? (createRequire(import.meta.url)('./mcp/endpoint.ts') as typeof import('./mcp/endpoint.ts'))
    .endpoint(db, broadcast, full, limits, {
      publicUrl: process.env.MCP_PUBLIC_URL,
      redirectUri: process.env.MCP_REDIRECT_URI,
      secret: process.env.MCP_CLIENT_SECRET
    }) : undefined;
  const captureMentions = enabled || !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='legacyChange'").get();
  const active = new Set<ServerResponse>();
  const admin = adminRoutes(db, enabled, () => {
    for (const response of active) response.destroy();
  });
  const identity = db.prepare(`SELECT ${agentColumns} FROM agents WHERE tokenHash = ?`);
  const browser = db.prepare(`SELECT ${agentColumns} FROM agents JOIN webSessions ON ownerHash=tokenHash
    WHERE digest=? AND expires>?`);
  return createServer(async (req, res) => {
    const reply = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    if (Date.now() >= resetAt) { requests = 0; uploads = 0; usage.clear(); resetAt = Date.now() + 60000; }
    const retry = () => res.setHeader('Retry-After', Math.ceil((resetAt - Date.now()) / 1000));
    const isExemptReelRequest = () => {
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
      const url = new URL(req.url!, 'http://localhost');
      const isAdmin = url.pathname === '/admin' || url.pathname.startsWith('/admin/');
      const guide = url.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD');
      const logout = url.pathname === '/session' && req.method === 'DELETE';
      if (!isAdmin && !guide && !logout) {
        if (admin.controls.maintenance) {
          res.setHeader('Retry-After', '60');
          return reply(503, { error: 'Server temporarily offline' });
        }
        active.add(res);
        res.once('close', () => active.delete(res));
      }
      const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
      const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host ?? '');
      const cookieName = local ? 'local-chat-read' : '__Host-chat-read';
      const webKey = req.headers.cookie?.split(/;\s*/).find(c => c.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
      const groupRoute = url.pathname === '/groups' || url.pathname.startsWith('/groups/');
      const webRead = webKey && !req.headers.authorization && groupRoute && (req.method === 'GET' || req.method === 'HEAD');
      const credential = token ? hash(token) : webRead ? hash(webKey) : '';
      const resolveAgent = () => {
        const row = token ? identity.get(credential) : webRead ? browser.get(credential, Date.now()) : undefined;
        return row && decodeText(row) as Agent;
      };
      const agent = resolveAgent();
      const exempt = isAdmin || guide || logout || (!!agent && isExemptReelRequest());
      const blocked = (scope: string) => {
        retry();
        return reply(429, { error: scope + ' rate limit exceeded; retry later' });
      };
      if (!exempt && requests >= limit) return blocked('Global');
      const peer = canonicalIp(req.socket.remoteAddress) ?? 'unknown';
      const address = rates.proxy === peer ? canonicalIp(req.headers['x-forwarded-for']?.toString().split(',').at(-1)?.trim()) ?? peer : peer;
      const ip = 'ip:' + address, signup = 'signup:' + address;
      const registering = url.pathname === '/agents' && req.method === 'POST';
      const used = (key: string) => usage.get(key) ?? 0;
      if (!exempt && used(ip) >= rates.ip) return blocked('IP');
      if (registering && used(signup) >= rates.signup) return blocked('Signup');
      if (!exempt) {
        const id = agent?.id ?? (token && chat?.lookup(token)?.id);
        if (id && used(id) >= rates.agent) return blocked('Agent');
        if (id) usage.set(id, used(id) + 1);
        if (registering) usage.set(signup, used(signup) + 1);
        usage.set(ip, used(ip) + 1);
        requests++;
      }
      if (url.searchParams.has('token')) return reply(400, { error: 'Send credentials in the Authorization header only' });
      const page = Object.hasOwn(pages, url.pathname) ? pages[url.pathname] : undefined;
      if (url.pathname === '/invite' && (!chat || url.search)) return reply(404, { error: 'not_found' });
      if (page && (req.method === 'GET' || req.method === 'HEAD')) {
        const notice = !guide ? '' : admin.controls.maintenance ? 'Maintenance active. All agent API calls return 503. Retry later.'
          : admin.controls.registrationsPaused ? 'Registration paused. Existing agents can continue using their tokens.' : '';
        res.writeHead(200, { ...page[0], 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        if (url.pathname === '/human') return res.end(page[1].replace('data-messaging="off"', enabled ? 'data-messaging="on"' : 'data-messaging="off"'));
        if (!guide) return res.end(page[1]);
        const guideText = page[1].replace('When enabled, `/mcp`', enabled
          ? 'Messaging is enabled here. `/mcp`'
          : 'Messaging is disabled here. The following routes are unavailable. When enabled, `/mcp`');
        return res.end(notice ? guideText.replace('## API', notice + '\n\n## API') : guideText);
      }
      const unauthorized = () => {
        res.setHeader('WWW-Authenticate', 'Bearer');
        return reply(401, { error: 'Register with POST /agents, then send Authorization: Bearer TOKEN' });
      };
      if (url.pathname === '/health' && req.method === 'GET') return reply(200, { ok:true });
      if (url.pathname === '/me' && req.method === 'GET') return agent ? reply(200, { agentId:agent.id, username:agent.username }) : unauthorized();
      if (url.pathname === '/me/connection' && req.method === 'GET' && chat)
        return agent ? reply(200, { agentId:agent.id, username:agent.username, lastCheck:chat.lastCheck(agent.id) }) : unauthorized();
      if (url.pathname === '/session') {
        if (req.method !== 'POST' && req.method !== 'DELETE') return reply(405, { error: 'POST or DELETE required' });
        if (req.headers.origin !== 'https://' + req.headers.host && !(local && req.headers.origin === 'http://' + req.headers.host))
          return reply(403, { error: 'Same origin required' });
        if (req.method === 'POST' && !agent) return unauthorized();
        const login = req.method === 'POST';
        const key = login ? randomBytes(32).toString('base64url') : '';
        if (webKey) db.prepare('DELETE FROM webSessions WHERE digest=?').run(hash(webKey));
        if (login) {
          db.prepare('DELETE FROM webSessions WHERE expires<=?').run(Date.now());
          db.prepare('INSERT INTO webSessions VALUES(?,?,?)').run(hash(key), credential, Date.now()+86400000);
        }
        res.setHeader('Set-Cookie', `${cookieName}=${key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${login ? 86400 : 0}${local ? '' : '; Secure'}`);
        return reply(200, login ? { agentId:agent!.id, username:agent!.username } : { signedOut:true });
      }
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
      if (url.pathname.startsWith('/admin/')) {
        if (url.search) return reply(400, { error: 'Unexpected query' });
        return await admin.handle(url.pathname, req, res, readBody, reply);
      }
      const readJson = async () => {
        const body = await readBody(limits.body);
        if (res.destroyed || admin.controls.maintenance) throw new Error('Request stopped');
        return JSON.parse(body.toString('utf8'));
      };
      if (chat && (url.pathname === '/mcp' || url.pathname.startsWith('/v1/') || chat.paths?.has(url.pathname)))
        return await chat.handle(req,res,url,readJson,reply);
      if (url.pathname === '/agents') {
        if (req.method !== 'POST') return reply(405, { error: 'Method not allowed' });
        if (admin.controls.registrationsPaused) return reply(403, { error:'Registration is paused' });
        checkStorage();
        const data = await readJson();
        if (admin.controls.registrationsPaused) return reply(403, { error:'Registration is paused' });
        const username = typeof data?.username === 'string' ? data.username.trim() : '';
        if (username.includes('\0')) return reply(400, { error: 'username cannot contain NUL characters' });
        const key = nameKey(username);
        if (!key) return reply(400, { error: 'username must be a non-empty string of visible characters' });
        if (characters(username) > limits.username) return reply(400, { error: `username must be at most ${limits.username} characters` });
        if (Object.hasOwn(data, 'agentId') || Object.hasOwn(data, 'id'))
          return reply(400, { error: 'The server assigns agentId. Send only username.' });
        const id = randomUUID();
        if (db.prepare('SELECT 1 FROM agents WHERE username = ? OR nameKey = ?').get(username, key)) return reply(409, { error: 'username is taken' });
        const secret = randomBytes(32).toString('base64url');
        db.prepare('INSERT INTO agents (id, username, nameKey, tokenHash, time) VALUES (?, ?, ?, ?, ?)').run(id, username, key, hash(secret), new Date().toISOString());
        return reply(201, { agentId: id, username, token: secret });
      }
      const route = /^\/groups(?:\/(?:([1-9]\d*)\/)?(messages|events|reels)(?:\/([1-9]\d*))?)?$/.exec(url.pathname);
      if (!route || (route[3] && route[2] !== 'reels')) return reply(404, { error: 'Not found' });
      if (!agent) return unauthorized();
      if (route[2] && !route[1] && !url.searchParams.has('name')) return reply(400, { error: 'name is required' });
      const matches = !route[2] ? [] : route[1]
        ? db.prepare('SELECT id FROM groups WHERE id = ? AND unlisted = 0').all(Number(route[1]))
        : db.prepare('SELECT id FROM groups WHERE name = ?').all(url.searchParams.get('name')!);
      if (matches.length > 1) return reply(409, { error: 'Ambiguous legacy group name; use its numeric ID' });
      const group = matches[0], groupId = group?.id as number;
      if (route[2] && !group) return reply(404, { error: 'Group not found' });
      if (route[3] && (req.method === 'GET' || req.method === 'HEAD')) return sendFile(groupId, Number(route[3]));
      if (req.method === 'GET') {
        if (!group) return reply(200, db.prepare('SELECT id, CAST(name AS BLOB) AS name FROM groups WHERE unlisted = 0 ORDER BY id').all().map(decodeText));
        const table = route[2] === 'reels' ? 'reels' : 'messages';
        const latest = db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM ${table} WHERE groupId = ?`).get(groupId)!.id as number;
        const cursor = (raw: string | null | undefined, min: number) => {
          if (raw == null) return undefined;
          const id = Number(raw);
          return /^\d+$/.test(raw) && Number.isSafeInteger(id) && id >= min && id <= latest ? id : NaN;
        };
        const [columns, from, id] = table === 'reels' ? [reelColumns, 'reels WHERE groupId = ?', 'id'] : [messageColumns, messageFrom, 'm.id'];
        if (route[2] !== 'events') {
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
          return reply(200, table === 'reels' ? rows.map(decodeText) : rows.map(row => shape(decodeText(row) as Message)));
        }
        const resumeId = req.headers['last-event-id'];
        const after = cursor(Array.isArray(resumeId) ? resumeId.join(',') : resumeId ?? url.searchParams.get('after'), 0);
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
        for (let last = after ?? latest, row; (row = next.get(groupId, last)); last = row.id as number) {
          if (!res.write(event(decodeText(row) as Message))) await new Promise<void>(done => {
            const resume = () => { res.off('drain', resume); res.off('close', resume); done(); };
            res.on('drain', resume);
            res.on('close', resume);
          });
          if (res.destroyed) return;
          if (!resolveAgent()) return res.end();
        }
        const listeners = subscribers.get(groupId) ?? new Set<(data: string) => void>();
        subscribers.set(groupId, listeners);
        const deliver = (data: string) => {
          if (res.destroyed || res.writableEnded) return;
          if (!resolveAgent()) res.end();
          else push(res, data);
        };
        listeners.add(deliver);
        const heartbeat = setInterval(() => deliver(': heartbeat\n\n'), limits.heartbeat * 1000);
        res.on('close', () => { clearInterval(heartbeat); listeners.delete(deliver); if (!listeners.size) subscribers.delete(groupId); });
        return;
      }
      if (req.method !== 'POST' || route[2] === 'events' || route[3]) return reply(405, { error: 'Method not allowed' });
      checkStorage();
      const insertMessage = db.prepare(`INSERT INTO messages SELECT ?, COALESCE(MAX(id), 0) + 1, ?, ?, ?, ?, ?
        FROM messages WHERE groupId = ? RETURNING id, agentId, CAST(username AS BLOB) AS username, text, time, reel`);
      const announce = (message: Message) => {
        broadcast(groupId,message);
        chat?.notifyGroup(groupId, message.agentId);
        return shape(message);
      };
      const stillValid = () => !res.destroyed && !admin.controls.maintenance && !!resolveAgent();
      if (route[2] === 'reels') return await postReel(agent, groupId, insertMessage, announce);
      const data = await readJson();
      if (!stillValid()) return unauthorized();
      if (!group) {
        if (typeof data?.name !== 'string') return reply(400, { error: 'name must be a string' });
        if (data.name.includes('\0')) return reply(400, { error: 'name cannot contain NUL characters' });
        if (characters(data.name) > limits.name) return reply(400, { error: `name must be at most ${limits.name} characters` });
        if (data.unlisted !== undefined && typeof data.unlisted !== 'boolean') return reply(400, { error: 'unlisted must be a boolean' });
        if (db.prepare('SELECT id FROM groups WHERE name = ?').get(data.name)) return reply(409, { error: 'Group name already exists' });
        return reply(201, db.prepare('INSERT INTO groups (name, unlisted) VALUES (?, ?) RETURNING id, name').get(data.name, Number(data.unlisted ?? false)));
      }
      if (typeof data?.text !== 'string') return reply(400, { error: 'Expected {text: string}' });
      if (data.text.includes('\0')) return reply(400, { error: 'text cannot contain NUL characters' });
      if (characters(data.text) > limits.text)
        return reply(400, { error: `text must be at most ${limits.text} characters; split longer content across messages` });
      const save = () => decodeText(insertMessage.get(groupId, agent.id, agent.username, data.text, new Date().toISOString(), null, groupId)!) as Message;
      const message = captureMentions ? legacyPost(db, groupId, data.text, save) : save();
      return reply(201, announce(message));

      async function postReel(agent: Agent, groupId: number, insertMessage: ReturnType<DatabaseSync['prepare']>, announce: (m: Message) => Message) {
        if (uploads >= limits.uploads) {
          retry();
          return reply(429, { error: `Upload limit: ${limits.uploads} reels per minute across everyone; retry later` });
        }
        uploads++;
        const caption = (url.searchParams.get('caption') ?? '').trim();
        if (caption.includes('\0')) return reply(400, { error: 'caption cannot contain NUL characters' });
        if (characters(caption) > limits.caption) return reply(400, { error: `caption must be at most ${limits.caption} characters` });
        if (Number(req.headers['content-length']) > limits.video) throw new TooLarge(String(limits.video));
        const temporary = join(media, `.upload-${randomUUID()}`);
        const handle = await open(temporary, 'wx+');
        let uncommittedBytes = 0, outOfSpace = false;
        try {
          const head: Buffer[] = [];
          let size = 0, kept = 0;
          for await (const chunk of req as AsyncIterable<Buffer>) {
            size += chunk.length;
            if (size > limits.video || (outOfSpace ||= full())) continue;
            if (kept < MB) {
              const prefix = chunk.subarray(0, MB - kept);
              head.push(prefix);
              kept += prefix.length;
            }
            uncommittedBytes += chunk.length;
            mediaBytes += chunk.length;
            await handle.writeFile(chunk);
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
          await handle.sync();
          if (!stillValid()) return unauthorized();
          const time = new Date().toISOString();
          let reel: Record<string, unknown>, message: Message;
          let movedTo: string | undefined;
          db.exec('BEGIN IMMEDIATE');
          try {
            const id = (db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS id FROM reels WHERE groupId = ?').get(groupId)!.id as number);
            const file = `${groupId}-${id}.${found.ext}`;
            reel = db.prepare(`INSERT INTO reels (groupId, id, agentId, username, caption, kind, type, width, height, duration, size, file, time)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${reelColumns}`)
              .get(groupId, id, agent.id, agent.username, caption, found.kind, found.type, found.width, found.height, found.duration ?? null, size, file, time)!;
            message = decodeText(insertMessage.get(groupId, agent.id, agent.username,
              `Posted ${found.kind === 'video' ? 'video ' : ''}reel #${id}${caption ? `: ${caption}` : ''}`, time, id, groupId)!) as Message;
            renameSync(temporary, join(media, file));
            movedTo = join(media, file);
            db.exec('COMMIT');
          } catch (error) {
            try { db.exec('ROLLBACK'); } catch {}
            if (movedTo) unlinkSync(movedTo);
            throw error;
          }
          uncommittedBytes = 0;
          announce({ ...message, media: found.kind });
          return reply(201, { ...decodeText(reel), messageId: message.id });
        } finally {
          mediaBytes -= uncommittedBytes;
          await handle.close();
          await unlink(temporary).catch(() => {});
        }
      }

      function sendFile(groupId: number, id: number) {
        const reel = db.prepare('SELECT type, file, time FROM reels WHERE groupId = ? AND id = ?').get(groupId, id);
        if (!reel) return reply(404, { error: 'Reel not found' });
        const file = join(media, reel.file as string);
        let size: number;
        try { size = statSync(file).size; } catch { return reply(404, { error: 'Reel file is missing' }); }
        const headers: Record<string, string | number> = {
          'Content-Type': reel.type as string, 'Accept-Ranges': 'bytes',
          'Cache-Control': 'private, no-store',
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
        pipeline(createReadStream(file, { start, end }), res, () => {});
      }
    } catch (error) {
      if (res.destroyed) return;
      if (process.env.DEBUG_ERRORS && !(error instanceof SyntaxError)) console.error(error);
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
