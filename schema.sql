-- 앙스타 수다방 D1 데이터베이스 구조
CREATE TABLE IF NOT EXISTS users(uid TEXT PRIMARY KEY, email TEXT, created_at INTEGER, banned INTEGER DEFAULT 0, prefs TEXT DEFAULT '{}');
CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY, title TEXT, cat TEXT, cp_l TEXT, cp_r TEXT, owner TEXT, created_at INTEGER, last_at INTEGER);
CREATE INDEX IF NOT EXISTS rooms_last ON rooms(last_at);
CREATE TABLE IF NOT EXISTS room_nicks(room_id TEXT, uid TEXT, nick TEXT, PRIMARY KEY(room_id, uid), UNIQUE(room_id, nick));
CREATE TABLE IF NOT EXISTS recent(uid TEXT, room_id TEXT, at INTEGER, PRIMARY KEY(uid, room_id));
CREATE TABLE IF NOT EXISTS blocks(uid TEXT, aid TEXT, PRIMARY KEY(uid, aid));
CREATE TABLE IF NOT EXISTS questions(id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, nick TEXT, title TEXT, body TEXT, at INTEGER, solved INTEGER DEFAULT 0, solved_at INTEGER, hidden INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS answers(id INTEGER PRIMARY KEY AUTOINCREMENT, qid INTEGER, uid TEXT, nick TEXT, text TEXT, at INTEGER, hidden INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS answers_q ON answers(qid);
CREATE TABLE IF NOT EXISTS reports(target TEXT, reporter TEXT, author TEXT, reason TEXT, snapshot TEXT, place TEXT, at INTEGER, PRIMARY KEY(target, reporter));
CREATE INDEX IF NOT EXISTS reports_author ON reports(author);
CREATE TABLE IF NOT EXISTS mod_done(target TEXT PRIMARY KEY, action TEXT, at INTEGER);

-- 처음 열었을 때 보이는 기본 방
INSERT OR IGNORE INTO rooms(id,title,cat,owner,created_at,last_at) VALUES
 ('free-talk','자유 수다방','잡담','system',0,0),
 ('story-talk','스토리 감상 나눠요','잡담','system',0,0),
 ('twt-friends','같이 트친해요','트친사귀기','system',0,0);
