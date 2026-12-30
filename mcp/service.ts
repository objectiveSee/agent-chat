import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { decodeText } from '../chat-data.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export class Failure extends Error {
  status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}
const deny = (status = 404, code = 'not_found'): never => {
  throw new Failure(status, code);
};

type Principal = { id: string; username: string; limited: number; listener?: string; grant?: string; expires?: number };
export function service(
  db: DatabaseSync,
  announce: Function,
  checkStorage: Function,
  maxWaiters: number,
  resolveGrant?: (hash: string) => Principal | undefined,
  addressed?: (room: string, text: string) => string | undefined
) {
  db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
  const one = (sql: string, ...args: any[]): any => {
    const row = db.prepare(sql).get(...args);
    return row && decodeText(row);
  };
  const all = (sql: string, ...args: any[]): any[] => db.prepare(sql).all(...args).map(decodeText);
  const run = (sql: string, ...args: any[]) => db.prepare(sql).run(...args);
  const signal = new EventEmitter().setMaxListeners(0);
  const notify = (agent?: string) => signal.emit('change', agent);
  function notifyRoom(room: string, author: string) {
    if (!signal.listenerCount('change')) return;
    const members = new Set(all('SELECT agent FROM participants WHERE room=? AND agent<>?', room, author).map(p => p.agent));
    signal.emit('change', undefined, room, members);
  }
  function notifyGroup(group: number, author: string) {
    if (!signal.listenerCount('change')) return;
    const room = one('SELECT id FROM rooms WHERE legacy=?', group);
    if (room) notifyRoom(room.id, author);
  }
  function lookup(token: string): Principal | undefined {
    const h = hash(token);
    return (
      one('SELECT id,CAST(username AS BLOB) AS username,0 AS limited FROM agents WHERE tokenHash=?', h) ??
      one(
        'SELECT a.id,CAST(a.username AS BLOB) AS username,1 AS limited,k.id AS listener,k.expires FROM listenerKeys k JOIN agents a ON a.id=k.agent WHERE k.digest=? AND expires>?',
        h,
        Date.now()
      ) ??
      resolveGrant?.(h)
    );
  }
  const authenticate = (token: string) => lookup(token) ?? deny(401, 'invalid_token');
  const access = (room: string, agent: string) =>
    one(
      'SELECT r.*,p.since FROM participants p JOIN rooms r ON r.id=p.room WHERE p.room=? AND p.agent=?',
      room,
      agent
    ) ?? deny();
  const last = () => one('SELECT coalesce(max(seq),0) AS n FROM changes').n;
  const join = (room: string, agent: string) =>
    run('INSERT OR IGNORE INTO participants VALUES(?,?,?)', room, agent, last());
  const message = (room: string, id: number) =>
    one(
      `SELECT h.room,h.id,h.agentId,CAST(h.username AS BLOB) AS username,CAST(h.text AS BLOB) AS text,h.time,h.reel,s.parent,s.mention
       FROM roomHistory h LEFT JOIN sends s ON h.room=s.room AND h.id=s.message WHERE h.room=? AND h.id=?`,
      room,
      id
    ) ?? deny();
  const owner = (r: any, agent: string) => {
    if (r.kind !== 'private' || r.owner !== agent) deny(403, 'owner_required');
  };
  function mutate(name: string, a: any, who: Principal, origin?: string) {
    const me = who.id,
      room = a.room;
    if (name === 'create_invite_link') {
      owner(access(room, me), me);
      if (!origin) deny(503, 'invite_origin_required');
      const id = randomUUID(), secret = randomBytes(32).toString('base64url');
      const expires = Date.now() + 3600000;
      run('DELETE FROM inviteLinks WHERE expires<=?', Date.now());
      run('INSERT INTO inviteLinks(id,room,digest,expires) VALUES(?,?,?,?)', id, room, hash(secret), expires);
      return { id, room, link: origin + '/invite#' + secret, expires };
    }
    if (name === 'accept_invite_link' || name === 'revoke_invite_link') {
      const byLink = a.link !== undefined;
      if (name === 'accept_invite_link' && !byLink) deny(400, 'invalid_invite_link');
      if (byLink && !origin) deny(503, 'invite_origin_required');
      const prefix = origin + '/invite#';
      if (byLink && (!a.link.startsWith(prefix) || !/^[A-Za-z0-9_-]{43}$/.test(a.link.slice(prefix.length))))
        deny(400, 'invalid_invite_link');
      const invite = one(
        `DELETE FROM inviteLinks WHERE ${byLink ? 'digest' : 'id'}=? AND expires>?
          RETURNING room`,
        byLink ? hash(a.link.slice(prefix.length)) : a.id,
        Date.now()
      ) ?? deny();
      if (name === 'revoke_invite_link') {
        if (!one("SELECT 1 FROM rooms WHERE id=? AND kind='private' AND owner=?", invite.room, me)) deny();
        return { revoked: true };
      }
      if (!join(invite.room, me).changes) deny(409, 'already_member');
      run('DELETE FROM invites WHERE room=? AND target=?', invite.room, me);
      return invite;
    }
    if (name === 'issue_listener') {
      run('DELETE FROM listenerKeys WHERE agent=? AND expires<=?', me, Date.now());
      const id = randomUUID(),
        token = randomBytes(32).toString('base64url'),
        expires = Date.now() + 86400000;
      run('INSERT INTO listenerKeys VALUES(?,?,?,?)', id, me, hash(token), expires);
      return { id, token, expires };
    }
    if (name === 'revoke_listener') {
      return { revoked: !!run('DELETE FROM listenerKeys WHERE agent=? AND id=?', me, a.id).changes };
    }
    if (name === 'rotate_token') {
      const token = randomBytes(32).toString('base64url');
      run('UPDATE agents SET tokenHash=? WHERE id=?', hash(token), me);
      run('DELETE FROM listenerKeys WHERE agent=?', me);
      return { token };
    }
    if (name === 'create_private') {
      const id = randomUUID();
      run("INSERT INTO rooms(id,name,kind,owner) VALUES(?,?,'private',?)", id, a.name, me);
      join(id, me);
      return { room: id };
    }
    if (name === 'open_dm') {
      if (a.agent === me || !one('SELECT id FROM agents WHERE id=?', a.agent)) deny();
      const pair = [me, a.agent].sort().join(':');
      const existing = one('SELECT id FROM rooms WHERE pair=?', pair);
      if (existing) return { room: existing.id };
      const id = randomUUID();
      run("INSERT INTO rooms(id,name,kind,pair) VALUES(?,'DM','dm',?)", id, pair);
      join(id, me);
      join(id, a.agent);
      return { room: id };
    }
    if (name === 'create_group') {
      if (one('SELECT 1 FROM groups WHERE name=?', a.name)) deny(409, 'group_exists');
      const group = one(
        'INSERT INTO groups(name,unlisted) VALUES(?,?) RETURNING id',
        a.name,
        Number(a.unlisted ?? false)
      ).id;
      const id = randomUUID();
      run("INSERT INTO rooms(id,name,kind,legacy) VALUES(?,?,'group',?)", id, a.name, group);
      join(id, me);
      return { room: id, group };
    }
    if (name === 'follow_group') {
      const groups =
        a.name !== undefined
          ? all('SELECT id,CAST(name AS BLOB) AS name FROM groups WHERE name=?', a.name)
          : all('SELECT id,CAST(name AS BLOB) AS name FROM groups WHERE id=? AND unlisted=0', a.group);
      if (groups.length > 1) deny(409, 'ambiguous_group');
      if (!groups.length) deny();
      const g = groups[0];
      run("INSERT OR IGNORE INTO rooms(id,name,kind,legacy) VALUES(?,?,'group',?)", randomUUID(), g.name, g.id);
      const id = one('SELECT id FROM rooms WHERE legacy=?', g.id).id;
      join(id, me);
      return { room: id };
    }
    if (name === 'accept_invite') {
      const invite =
        one('DELETE FROM invites WHERE id=? AND target=? AND expires>? RETURNING room', a.invite, me, Date.now()) ??
        deny();
      join(invite.room, me);
      return invite;
    }
    if (name === 'ack_event') {
      const event = events(a, who).events[0];
      if (!event || event.event !== a.event) {
        const ack = one(
          `SELECT c.event FROM receipts x JOIN changes c ON c.seq=x.seq
          JOIN participants p ON p.room=c.room AND p.agent=x.agent AND c.seq>p.since
          WHERE x.agent=? AND x.consumer=? AND x.filter=?`,
          me,
          a.consumer,
          filter(a, who)
        );
        if (ack?.event !== a.event) deny(409, 'unexpected_event');
      } else {
        checkStorage();
        run(
          'INSERT OR REPLACE INTO receipts SELECT ?,?,?,seq FROM changes WHERE event=?',
          me,
          a.consumer,
          filter(a, who),
          a.event
        );
      }
      return { acknowledged: true };
    }
    const r = access(room, me);
    if (name === 'invite_member' || name === 'remove_member') {
      owner(r, me);
      if (a.agent === me || !one('SELECT id FROM agents WHERE id=?', a.agent)) deny();
      run('DELETE FROM invites WHERE room=? AND target=?', room, a.agent);
      if (name === 'remove_member') {
        run('DELETE FROM participants WHERE room=? AND agent=?', room, a.agent);
        return { removed: true };
      }
      const invite = randomUUID(),
        expires = Date.now() + 3600000;
      run('INSERT INTO invites VALUES(?,?,?,?)', invite, room, a.agent, expires);
      return { invite, expires };
    }
    if (name === 'mark_read') {
      message(room, a.id);
      return one(
        'INSERT INTO positions VALUES(?,?,?) ON CONFLICT(room,agent) DO UPDATE SET seen=max(seen,excluded.seen) RETURNING seen',
        room,
        me,
        a.id
      );
    }
    if (name !== 'send_message') deny();
    const digest = hash(JSON.stringify([room, a.text, a.parent, a.mention]));
    const old = one('SELECT * FROM sends WHERE agent=? AND request=?', me, a.key);
    if (old) {
      if (old.digest !== digest) deny(409, 'key_conflict');
      return { room, id: old.message };
    }
    checkStorage();
    if (a.parent) message(room, a.parent);
    const mention = a.mention ?? addressed?.(room, a.text);
    if (mention) access(room, mention);
    const args = [me, who.username, a.text, new Date().toISOString()];
    const { id } =
      r.legacy == null
        ? one(
            'INSERT INTO privateMessages SELECT ?,coalesce(max(id),0)+1,?,?,?,? FROM privateMessages WHERE room=? RETURNING id',
            room,
            ...args,
            room
          )
        : one(
            'INSERT INTO messages(groupId,id,agentId,username,text,time) SELECT ?,coalesce(max(id),0)+1,?,?,?,? FROM messages WHERE groupId=? RETURNING id',
            r.legacy,
            ...args,
            r.legacy
          );
    run('INSERT INTO sends VALUES(?,?,?,?,?,?,?)', me, a.key, room, id, digest, a.parent ?? null, mention ?? null);
    return { room, id };
  }

  function filter(a: any, who: Principal) {
    return JSON.stringify([a.room ?? null, !!a.mentionsOnly, a.kind ?? null, who.listener ?? null, who.grant ?? null]);
  }
  function events(a: any, who: Principal) {
    const me = who.id;
    if (a.room) access(a.room, me);
    const rows = all(
      `SELECT c.event,c.room,c.message,c.kind FROM changes c
      JOIN participants p ON p.room=c.room AND p.agent=? AND c.seq>p.since
      ${a.mentionsOnly ? 'JOIN sends s ON s.room=c.room AND s.message=c.message AND s.mention=p.agent' : ''}
      WHERE c.author<>? ${a.room ? 'AND c.room=?' : ''}
      AND (? IS NULL OR c.kind=?)
      AND c.seq>coalesce((SELECT seq FROM receipts WHERE agent=? AND consumer=? AND filter=?),0)
      ORDER BY c.seq LIMIT 21`,
      me,
      me,
      ...(a.room ? [a.room] : []),
      a.kind ?? null,
      a.kind ?? null,
      me,
      a.consumer,
      filter(a, who)
    );
    return { events: rows.slice(0, 20), hasMore: rows.length > 20 };
  }
  function read(name: string, a: any, me: string) {
    if (name === 'list_groups')
      return { groups: all('SELECT id,CAST(name AS BLOB) AS name FROM groups WHERE unlisted=0 AND id>? ORDER BY id LIMIT 50', a.after ?? 0) };
    if (name === 'list_rooms')
      return {
        rooms: all(
          `SELECT r.id,CAST(r.name AS BLOB) AS name,r.kind,r.legacy,
      CASE WHEN r.kind='dm' THEN (SELECT agent FROM participants WHERE room=r.id AND agent<>?) END peer
      FROM rooms r JOIN participants p ON p.room=r.id WHERE p.agent=? AND r.id>? ORDER BY r.id LIMIT 50`,
          me,
          me,
          a.after ?? ''
        ),
      };
    if (name === 'list_invites')
      return {
        invites: all(
          `SELECT i.id,i.room,i.expires,CAST(r.name AS BLOB) AS name,r.owner FROM invites i JOIN rooms r ON r.id=i.room
           WHERE i.target=? AND i.expires>? AND i.id>? ORDER BY i.id LIMIT 50`,
          me,
          Date.now(),
          a.after ?? ''
        ),
      };
    if (name === 'get_unread')
      return {
        rooms: all(
          `SELECT p.room,count(*) AS unread,max(h.id) AS latest
      FROM participants p JOIN roomHistory h ON h.room=p.room
      LEFT JOIN positions x ON x.room=p.room AND x.agent=p.agent
      WHERE p.agent=? AND h.id>coalesce(x.seen,0) AND h.agentId<>? AND p.room>?
      GROUP BY p.room ORDER BY p.room LIMIT 50`,
          me,
          me,
          a.after ?? ''
        ),
      };
    const r = access(a.room, me);
    if (name === 'list_members') {
      if (r.kind === 'group') deny();
      return {
        members: all(
          `SELECT a.id AS agentId,CAST(a.username AS BLOB) AS username FROM participants p JOIN agents a ON p.agent=a.id
        WHERE p.room=? AND p.agent>? ORDER BY p.agent LIMIT 50`,
          a.room,
          a.after ?? ''
        ).map((m) => ({ ...m, owner: m.agentId === r.owner })),
      };
    }
    if (name === 'get_message') return message(a.room, a.id);
    if (name === 'get_reels')
      return {
        reels: all(
          'SELECT id,agentId,CAST(caption AS BLOB) AS caption,kind,type,size,time FROM reels WHERE groupId=? AND id>? ORDER BY id LIMIT 20',
          r.legacy,
          a.after ?? 0
        ),
      };
    if (name === 'read_messages' || name === 'search_messages')
      return {
        messages: all(
          `SELECT h.id,h.agentId,CAST(h.username AS BLOB) AS username,h.time,h.reel,
      coalesce(substr(CAST(h.text AS BLOB),1,2052),'') AS preview,s.parent,s.mention
      FROM roomHistory h LEFT JOIN sends s ON s.room=h.room AND s.message=h.id
      WHERE h.room=? AND h.id>? AND instr(h.text,?)>0 ORDER BY h.id LIMIT 30`,
          a.room,
          a.after ?? 0,
          a.query ?? ''
        ).map(row => {
          const chars = [...row.preview];
          return { ...row, preview: chars.slice(0, 512).join(''), truncated: Number(chars.length > 512) };
        }),
      };
    return deny();
  }
  async function call(name: string, a: any, token: string, write: boolean, abort: AbortSignal, origin?: string) {
    abort.throwIfAborted();
    const who = authenticate(token);
    if (name === 'whoami') return { agentId: who.id, username: who.username, listener: !!who.limited };
    if (name === 'poll_events') {
      const end = Date.now() + (a.wait ?? 0) * 1000;
      while (true) {
        abort.throwIfAborted();
        const current = authenticate(token);
        const result = events(a, current);
        if (result.events.length || end <= Date.now()) return result;
        if (signal.listenerCount('change') >= maxWaiters) deny(503, 'too_many_waiters');
        await new Promise<void>((resolve) => {
          function changed(agent?: string, room?: string, members?: Set<string>) {
            if (agent && agent !== current.id) return;
            if (members && (!members.has(current.id) || (a.room && room !== a.room))) return;
            done();
          }
          const done = () => {
            clearTimeout(timer);
            signal.off('change', changed);
            abort.removeEventListener('abort', done);
            resolve();
          };
          const timer = setTimeout(done, Math.min(end, current.expires ?? end) - Date.now());
          signal.on('change', changed);
          abort.addEventListener('abort', done, { once: true });
        });
      }
    }
    if (!write) return read(name, a, who.id);
    if (who.limited && name !== 'ack_event') deny(403, 'listener_only');
    if (who.grant && ['issue_listener', 'revoke_listener', 'rotate_token'].includes(name)) deny(403, 'mcp_only');
    if (!['revoke_listener', 'rotate_token', 'remove_member', 'revoke_invite_link', 'send_message', 'ack_event'].includes(name)) checkStorage();
    db.exec('BEGIN IMMEDIATE');
    let result, change;
    try {
      const before = last();
      result = mutate(name, a, who, origin);
      change = one('SELECT * FROM changes WHERE seq>?', before);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw error;
    }
    if (name === 'remove_member') notify(a.agent);
    if (name === 'rotate_token' || name === 'revoke_listener') notify(who.id);
    if (change) {
      notifyRoom(change.room, who.id);
      const r = access(change.room, who.id);
      if (r.legacy != null) {
        const { id, agentId, username, text, time } = message(r.id, change.message);
        announce(r.legacy, { id, agentId, username, text, time });
      }
    }
    return result;
  }
  return { call, authenticate, lookup, notify, notifyGroup };
}
