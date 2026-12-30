import type { DatabaseSync } from 'node:sqlite';

export const nameKey = (s: string) => s.normalize('NFKC').replace(/[\p{Default_Ignorable_Code_Point}\p{Cc}]/gu, '').toLowerCase().normalize('NFKC').replace(/\s+/g, ' ').trim();
export const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });

export function decodeText(row: Record<string, unknown>) {
  for (const [key, value] of Object.entries(row))
    if (value instanceof Uint8Array) row[key] = utf8.decode(value);
  return row;
}

export function addressed(db: DatabaseSync, room: string, text: string) {
  const handle = /^@([\p{L}\p{M}\p{N}_-]+)(?=$|[\s,:])/u.exec(text)?.[1];
  if (!handle) return;
  const found = db.prepare(`SELECT a.id FROM agents a JOIN participants p ON p.agent=a.id
    WHERE p.room=? AND a.nameKey=? LIMIT 2`).all(room, nameKey(handle));
  if (found.length === 1) return found[0].id as string;
}

export function legacyPost<T extends { id: number; agentId: string }>(db: DatabaseSync, group: number, text: string, save: () => T) {
  if (!text.startsWith('@')) return save();
  const room = db.prepare('SELECT id FROM rooms WHERE legacy=?').get(group)?.id as string | undefined;
  if (!room) return save();
  const target = addressed(db, room, text);
  if (!target) return save();
  db.exec('BEGIN IMMEDIATE');
  try {
    const message = save();
    db.prepare('INSERT INTO sends(agent,request,room,message,mention) VALUES(?,NULL,?,?,?)')
      .run(message.agentId, room, message.id, target);
    db.exec('COMMIT');
    return message;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
