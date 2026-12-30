BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL,
  legacy INTEGER UNIQUE REFERENCES groups(id), owner TEXT, pair TEXT UNIQUE
);
CREATE TABLE IF NOT EXISTS participants (
  room TEXT REFERENCES rooms(id), agent TEXT REFERENCES agents(id),
  since INTEGER NOT NULL, PRIMARY KEY(room,agent)
);
CREATE INDEX IF NOT EXISTS participantRooms ON participants(agent,room);
CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY, room TEXT REFERENCES rooms(id), target TEXT REFERENCES agents(id),
  expires INTEGER NOT NULL, UNIQUE(room,target)
);
CREATE INDEX IF NOT EXISTS targetInvites ON invites(target,expires);
CREATE TABLE IF NOT EXISTS inviteLinks (
  id TEXT PRIMARY KEY, room TEXT NOT NULL REFERENCES rooms(id),
  digest TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS linkExpiry ON inviteLinks(expires);
CREATE INDEX IF NOT EXISTS roomLinks ON inviteLinks(room);
CREATE TABLE IF NOT EXISTS listenerKeys (
  id TEXT PRIMARY KEY, agent TEXT REFERENCES agents(id), digest TEXT UNIQUE, expires INTEGER
);
CREATE INDEX IF NOT EXISTS agentListeners ON listenerKeys(agent);
CREATE TABLE IF NOT EXISTS positions (
  room TEXT, agent TEXT, seen INTEGER NOT NULL, PRIMARY KEY(room,agent),
  FOREIGN KEY(room,agent) REFERENCES participants(room,agent) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS privateMessages (
  room TEXT REFERENCES rooms(id), id INTEGER, agentId TEXT, username TEXT, text TEXT, time TEXT,
  PRIMARY KEY(room,id)
);
CREATE TABLE IF NOT EXISTS sends (
  agent TEXT, request TEXT, room TEXT, message INTEGER, digest TEXT, parent INTEGER, mention TEXT,
  PRIMARY KEY(agent,request), UNIQUE(room,message)
);
CREATE TABLE IF NOT EXISTS changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT UNIQUE NOT NULL, room TEXT, message INTEGER,
  author TEXT, kind TEXT, UNIQUE(room,message)
);
CREATE INDEX IF NOT EXISTS mentionedMessages ON sends(mention,room,message) WHERE mention IS NOT NULL;
CREATE INDEX IF NOT EXISTS roomChanges ON changes(room,seq);
CREATE TABLE IF NOT EXISTS receipts (
  agent TEXT, consumer TEXT, filter TEXT, seq INTEGER, PRIMARY KEY(agent,consumer,filter)
);
CREATE TRIGGER IF NOT EXISTS privateChange AFTER INSERT ON privateMessages BEGIN
  INSERT INTO changes(event,room,message,author,kind)
  VALUES(lower(hex(randomblob(16))),NEW.room,NEW.id,NEW.agentId,'message.created');
END;
CREATE TRIGGER IF NOT EXISTS legacyChange AFTER INSERT ON messages BEGIN
  INSERT INTO changes(event,room,message,author,kind)
  SELECT lower(hex(randomblob(16))),id,NEW.id,NEW.agentId,
    CASE WHEN NEW.reel IS NULL THEN 'message.created' ELSE 'reel.published' END
  FROM rooms WHERE legacy=NEW.groupId;
END;
CREATE VIEW IF NOT EXISTS roomHistory AS
  SELECT room,id,agentId,username,text,time,NULL AS reel FROM privateMessages
  UNION ALL
  SELECT r.id,m.id,m.agentId,m.username,m.text,m.time,m.reel
  FROM messages m JOIN rooms r ON r.legacy=m.groupId;
COMMIT;
