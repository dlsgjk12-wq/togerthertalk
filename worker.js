// 앙스타 수다방 — Cloudflare Worker (API) + Durable Object (채팅방 실시간)
import { DurableObject } from 'cloudflare:workers';
import { findCP, contactError, clean, CATS, ALL_CHARS } from './public/cp.js';

const DAY = 24 * 60 * 60 * 1000;
const REPORT_LIMIT = 3; // 서로 다른 사람의 신고가 이만큼 쌓이면 운영자에게 올라감

// ───────── 작은 도구들 ─────────
const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uDecode = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const fail = (msg, status = 400) => json({ error: msg }, status);

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}
// 화면에 보이는 작성자 표시용 ID. 방마다 달라서 다른 방의 같은 사람과 연결되지 않음
const authorId = (env, uid, scope) => hmac(env.SESSION_SECRET, 'aid|' + uid + '|' + scope).then(s => s.slice(0, 16));

// ───────── 로그인 (Google) ─────────
let certCache = { at: 0, keys: [] };
async function googleKeys() {
  if (Date.now() - certCache.at < 3600e3 && certCache.keys.length) return certCache.keys;
  const r = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  certCache = { at: Date.now(), keys: (await r.json()).keys };
  return certCache.keys;
}
async function verifyGoogle(token, clientId) {
  const [h, p, sig] = token.split('.');
  const header = JSON.parse(new TextDecoder().decode(b64uDecode(h)));
  const payload = JSON.parse(new TextDecoder().decode(b64uDecode(p)));
  const jwk = (await googleKeys()).find(k => k.kid === header.kid);
  if (!jwk || header.alg !== 'RS256') throw new Error('bad key');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64uDecode(sig), enc.encode(h + '.' + p));
  if (!ok) throw new Error('bad signature');
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss)) throw new Error('bad issuer');
  if (payload.aud !== clientId) throw new Error('bad audience');
  if (payload.exp * 1000 < Date.now()) throw new Error('expired');
  return payload;
}
async function makeSession(env, uid, email) {
  const body = b64u(enc.encode(JSON.stringify({ uid, email, exp: Date.now() + 30 * DAY })));
  return body + '.' + await hmac(env.SESSION_SECRET, body);
}
async function readSession(env, token) {
  if (!token) return null;
  const [body, sig] = token.split('.');
  if (!body || sig !== await hmac(env.SESSION_SECRET, body)) return null;
  const s = JSON.parse(new TextDecoder().decode(b64uDecode(body)));
  return s.exp > Date.now() ? s : null;
}
const isAdmin = (env, s) => (env.ADMIN_EMAILS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean).includes((s.email || '').toLowerCase());

// ───────── 방별 닉네임: 한 번 정해지면 고정, 같은 방 안에서 중복 없음 ─────────
const ADJ = ['반짝이는', '졸린', '두근두근', '몽글몽글', '씩씩한', '느긋한', '수줍은', '신난', '말랑한', '새벽의', '포근한', '상큼한', '빛나는', '조용한', '용감한', '산뜻한'];
const NOUN = ['별사탕', '프로듀서', '응원봉', '무대조명', '유성', '앙코르', '티켓', '은하수', '마이크', '스포트라이트', '펜라이트', '부채', '리허설', '커튼콜', '음표', '꽃다발'];
const pick = a => a[Math.random() * a.length | 0];
async function nickFor(env, roomId, uid) {
  const row = await env.DB.prepare('SELECT nick FROM room_nicks WHERE room_id=? AND uid=?').bind(roomId, uid).first();
  if (row) return row.nick;
  for (let i = 0; i < 20; i++) {
    const nick = `${pick(ADJ)} ${pick(NOUN)}${100 + (Math.random() * 900 | 0)}`;
    const r = await env.DB.prepare('INSERT OR IGNORE INTO room_nicks(room_id,uid,nick) VALUES(?,?,?)').bind(roomId, uid, nick).run();
    if (r.meta.changes) return nick;
    const again = await env.DB.prepare('SELECT nick FROM room_nicks WHERE room_id=? AND uid=?').bind(roomId, uid).first();
    if (again) return again.nick; // 동시에 다른 요청이 먼저 만든 경우
  }
  throw new Error('닉네임을 만들지 못했어요');
}

// ───────── API ─────────
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    try { return await api(req, env, url); }
    catch (e) { console.error(e); return fail('서버 오류가 났어요. 잠시 후 다시 시도해 주세요.', 500); }
  },
};

async function api(req, env, url) {
  const path = url.pathname, method = req.method;
  if (path === '/api/config') return json({ googleClientId: env.GOOGLE_CLIENT_ID });

  if (path === '/api/login' && method === 'POST') {
    const { credential } = await req.json();
    let g; try { g = await verifyGoogle(credential, env.GOOGLE_CLIENT_ID); } catch { return fail('로그인을 확인하지 못했어요.', 401); }
    const uid = 'g_' + g.sub;
    await env.DB.prepare('INSERT INTO users(uid,email,created_at) VALUES(?,?,?) ON CONFLICT(uid) DO UPDATE SET email=excluded.email').bind(uid, g.email || '', Date.now()).run();
    const user = await env.DB.prepare('SELECT banned FROM users WHERE uid=?').bind(uid).first();
    if (user?.banned) return fail('이용이 정지된 계정이에요.', 403);
    return json({ token: await makeSession(env, uid, g.email) });
  }

  const token = (req.headers.get('authorization') || '').replace(/^Bearer /, '') || url.searchParams.get('t');
  const s = await readSession(env, token);
  if (!s) return fail('로그인이 필요해요.', 401);
  const uid = s.uid, admin = isAdmin(env, s);
  const banned = await env.DB.prepare('SELECT banned FROM users WHERE uid=?').bind(uid).first();
  if (!banned || banned.banned) return fail('이용이 정지된 계정이에요.', 403);
  const body = method === 'GET' ? {} : await req.json().catch(() => ({}));
  let m;

  // 내 정보: 질문방 닉네임, 최근 참여, 차단 목록, CP 차단, 내가 신고한 글
  if (path === '/api/me') {
    const [recent, blocks, prefs, reported] = await Promise.all([
      env.DB.prepare(`SELECT r.room_id, r.at, rm.title, rm.cat, n.nick FROM recent r JOIN rooms rm ON rm.id=r.room_id
                      LEFT JOIN room_nicks n ON n.room_id=r.room_id AND n.uid=r.uid WHERE r.uid=? ORDER BY r.at DESC LIMIT 50`).bind(uid).all(),
      env.DB.prepare('SELECT aid FROM blocks WHERE uid=?').bind(uid).all(),
      env.DB.prepare('SELECT prefs FROM users WHERE uid=?').bind(uid).first(),
      env.DB.prepare('SELECT target FROM reports WHERE reporter=?').bind(uid).all(),
    ]);
    return json({ qnaNick: await nickFor(env, 'qna', uid), recent: recent.results, blocks: blocks.results.map(r => r.aid),
      prefs: JSON.parse(prefs?.prefs || '{}'), reported: reported.results.map(r => r.target), admin });
  }
  if (path === '/api/prefs' && method === 'PUT') {
    const cpBlocks = (body.cpBlocks || []).filter(b => ALL_CHARS.includes(b.l) && ALL_CHARS.includes(b.r)).slice(0, 50).map(b => ({ l: b.l, r: b.r, rev: !!b.rev }));
    await env.DB.prepare('UPDATE users SET prefs=? WHERE uid=?').bind(JSON.stringify({ cpBlocks }), uid).run();
    return json({ ok: true });
  }
  if (path === '/api/recent' && method === 'DELETE') {
    if (body.roomId) await env.DB.prepare('DELETE FROM recent WHERE uid=? AND room_id=?').bind(uid, body.roomId).run();
    else await env.DB.prepare('DELETE FROM recent WHERE uid=?').bind(uid).run();
    return json({ ok: true });
  }
  if (path === '/api/blocks') {
    if (!/^[\w-]{16}$/.test(body.aid || '')) return fail('잘못된 요청이에요.');
    if (method === 'POST') await env.DB.prepare('INSERT OR IGNORE INTO blocks(uid,aid) VALUES(?,?)').bind(uid, body.aid).run();
    if (method === 'DELETE') await env.DB.prepare('DELETE FROM blocks WHERE uid=? AND aid=?').bind(uid, body.aid).run();
    return json({ ok: true });
  }

  // 채팅방 목록 / 만들기
  if (path === '/api/rooms' && method === 'GET') {
    const r = await env.DB.prepare('SELECT id,title,cat,cp_l,cp_r,last_at FROM rooms ORDER BY last_at DESC LIMIT 200').all();
    return json(r.results);
  }
  if (path === '/api/rooms' && method === 'POST') {
    const title = String(body.title || '').trim().slice(0, 30), cat = body.cat;
    if (!title) return fail('방 제목을 적어 주세요.');
    if (!CATS.includes(cat)) return fail('카테고리를 골라 주세요.');
    const ce = contactError(title); if (ce) return fail(ce);
    let l = null, r = null;
    if (cat === 'CP') {
      l = body.l; r = body.r;
      if (!ALL_CHARS.includes(l) || !ALL_CHARS.includes(r)) return fail('CP 방은 왼·오 캐릭터를 모두 골라 주세요.');
      if (l === r) return fail('왼과 오는 서로 다른 캐릭터여야 해요.');
    } else {
      const hit = findCP(title);
      if (hit) return fail(`제목에 CP 언급(${hit})이 있어서 만들 수 없어요. CP 방은 카테고리를 #CP로 골라 주세요.`);
    }
    const recentCount = await env.DB.prepare('SELECT COUNT(*) c FROM rooms WHERE owner=? AND created_at>?').bind(uid, Date.now() - DAY).first();
    if (recentCount.c >= 10) return fail('방은 하루에 10개까지 만들 수 있어요.');
    const id = crypto.randomUUID().slice(0, 12), now = Date.now();
    await env.DB.prepare('INSERT INTO rooms(id,title,cat,cp_l,cp_r,owner,created_at,last_at) VALUES(?,?,?,?,?,?,?,?)').bind(id, clean(title), cat, l, r, uid, now, now).run();
    return json({ id, title: clean(title), cat, cp_l: l, cp_r: r, last_at: now });
  }
  // 채팅방 실시간 연결 (WebSocket) → Durable Object로 넘김
  if ((m = path.match(/^\/api\/rooms\/([\w-]+)\/ws$/))) {
    const room = await env.DB.prepare('SELECT id FROM rooms WHERE id=?').bind(m[1]).first();
    if (!room) return fail('없는 방이에요.', 404);
    const headers = new Headers(req.headers);
    headers.set('x-uid', uid); headers.set('x-nick', await nickFor(env, m[1], uid));
    headers.set('x-aid', await authorId(env, uid, m[1])); headers.set('x-room', m[1]);
    return env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(new Request(req.url, { headers }));
  }

  // 질문방 (질문·답변은 자동 삭제되지 않음)
  if (path === '/api/questions' && method === 'GET') {
    const r = await env.DB.prepare(`SELECT q.id,q.nick,q.title,q.body,q.at,q.solved,q.solved_at,q.uid=? AS mine,
      (SELECT COUNT(*) FROM answers a WHERE a.qid=q.id AND a.hidden=0) AS answers FROM questions q WHERE q.hidden=0 ORDER BY q.at DESC LIMIT 300`).bind(uid).all();
    return json(r.results);
  }
  if (path === '/api/questions' && method === 'POST') {
    const title = String(body.title || '').trim().slice(0, 40), text = String(body.body || '').trim().slice(0, 500);
    if (!title || !text) return fail('제목과 내용을 모두 적어 주세요.');
    const ce = contactError(title + ' ' + text); if (ce) return fail(ce);
    const r = await env.DB.prepare('INSERT INTO questions(uid,nick,title,body,at) VALUES(?,?,?,?,?) RETURNING id')
      .bind(uid, await nickFor(env, 'qna', uid), clean(title), clean(text), Date.now()).first();
    return json({ id: r.id });
  }
  if ((m = path.match(/^\/api\/questions\/(\d+)$/)) && method === 'GET') {
    const q = await env.DB.prepare('SELECT id,uid,nick,title,body,at,solved,solved_at FROM questions WHERE id=? AND hidden=0').bind(m[1]).first();
    if (!q) return fail('없는 질문이에요.', 404);
    const ans = await env.DB.prepare('SELECT id,uid,nick,text,at FROM answers WHERE qid=? AND hidden=0 ORDER BY at').bind(m[1]).all();
    const out = async x => ({ ...x, uid: undefined, mine: x.uid === uid, aid: await authorId(env, x.uid, 'qna') });
    return json({ ...(await out(q)), answers: await Promise.all(ans.results.map(out)) });
  }
  if ((m = path.match(/^\/api\/questions\/(\d+)\/answers$/)) && method === 'POST') {
    const text = String(body.text || '').trim().slice(0, 300);
    if (!text) return fail('답변을 적어 주세요.');
    const ce = contactError(text); if (ce) return fail(ce);
    const q = await env.DB.prepare('SELECT id FROM questions WHERE id=? AND hidden=0').bind(m[1]).first();
    if (!q) return fail('없는 질문이에요.', 404);
    await env.DB.prepare('INSERT INTO answers(qid,uid,nick,text,at) VALUES(?,?,?,?,?)').bind(m[1], uid, await nickFor(env, 'qna', uid), clean(text), Date.now()).run();
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/questions\/(\d+)\/(solve|reopen)$/)) && method === 'POST') {
    const solved = m[2] === 'solve';
    const r = await env.DB.prepare('UPDATE questions SET solved=?, solved_at=? WHERE id=? AND uid=?').bind(solved ? 1 : 0, solved ? Date.now() : null, m[1], uid).run();
    if (!r.meta.changes) return fail('질문 작성자만 바꿀 수 있어요.', 403);
    return json({ ok: true });
  }

  // 신고: 한 사람은 같은 글을 한 번만 신고할 수 있음 (target+reporter가 기본키)
  if (path === '/api/report' && method === 'POST') {
    const target = String(body.target || ''), reason = String(body.reason || '').slice(0, 30);
    let author, snapshot, place;
    if ((m = target.match(/^m:([\w-]+):(\d+)$/))) {
      const res = await env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(`https://do/msg?id=${m[2]}`);
      if (!res.ok) return fail('없는 메시지예요.', 404);
      const msg = await res.json(), room = await env.DB.prepare('SELECT title FROM rooms WHERE id=?').bind(m[1]).first();
      author = msg.uid; snapshot = `${msg.nick}: ${msg.text}`; place = '채팅 · ' + (room?.title || '');
    } else if ((m = target.match(/^q:(\d+)$/))) {
      const q = await env.DB.prepare('SELECT uid,nick,title,body FROM questions WHERE id=?').bind(m[1]).first();
      if (!q) return fail('없는 질문이에요.', 404);
      author = q.uid; snapshot = `${q.nick}: ${q.title} — ${q.body}`; place = '질문방 · 질문';
    } else if ((m = target.match(/^a:(\d+)$/))) {
      const a = await env.DB.prepare('SELECT uid,nick,text FROM answers WHERE id=?').bind(m[1]).first();
      if (!a) return fail('없는 답변이에요.', 404);
      author = a.uid; snapshot = `${a.nick}: ${a.text}`; place = '질문방 · 답변';
    } else return fail('잘못된 요청이에요.');
    if (author === uid) return fail('내 글은 신고할 수 없어요.');
    await env.DB.prepare('INSERT OR IGNORE INTO reports(target,reporter,author,reason,snapshot,place,at) VALUES(?,?,?,?,?,?,?)')
      .bind(target, uid, author, reason, snapshot, place, Date.now()).run();
    return json({ ok: true });
  }

  // 운영자
  if (path.startsWith('/api/admin/')) {
    if (!admin) return fail('운영자만 볼 수 있어요.', 403);
    if (path === '/api/admin/reports') {
      const r = await env.DB.prepare(`SELECT target, COUNT(*) AS count, MAX(snapshot) AS snapshot, MAX(place) AS place, MAX(author) AS author,
        GROUP_CONCAT(reason, '|') AS reasons FROM reports WHERE target NOT IN (SELECT target FROM mod_done) GROUP BY target ORDER BY count DESC`).all();
      const hot = r.results.filter(x => x.count >= REPORT_LIMIT);
      for (const h of hot) {
        const c = {}; (h.reasons || '').split('|').forEach(x => { c[x] = (c[x] || 0) + 1; }); h.reasons = c;
        h.authorReports = (await env.DB.prepare('SELECT COUNT(DISTINCT target) c FROM reports WHERE author=?').bind(h.author).first()).c;
        delete h.author;
      }
      return json({ hot, low: r.results.length - hot.length, limit: REPORT_LIMIT });
    }
    if (path === '/api/admin/resolve' && method === 'POST') {
      const { target, action } = body;
      if (!['hide', 'ok', 'ban'].includes(action)) return fail('잘못된 요청이에요.');
      if (action !== 'ok') {
        if ((m = target.match(/^m:([\w-]+):(\d+)$/))) await env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(`https://do/hide?id=${m[2]}`, { method: 'POST' });
        else if ((m = target.match(/^q:(\d+)$/))) await env.DB.prepare('UPDATE questions SET hidden=1 WHERE id=?').bind(m[1]).run();
        else if ((m = target.match(/^a:(\d+)$/))) await env.DB.prepare('UPDATE answers SET hidden=1 WHERE id=?').bind(m[1]).run();
      }
      if (action === 'ban') {
        const a = await env.DB.prepare('SELECT author FROM reports WHERE target=? LIMIT 1').bind(target).first();
        if (a) await env.DB.prepare('UPDATE users SET banned=1 WHERE uid=?').bind(a.author).run();
      }
      await env.DB.prepare('INSERT OR REPLACE INTO mod_done(target,action,at) VALUES(?,?,?)').bind(target, action, Date.now()).run();
      return json({ ok: true });
    }
  }
  return fail('없는 주소예요.', 404);
}

// ───────── 채팅방 하나 = Durable Object 하나 ─────────
// 메시지는 이 안의 SQLite에 저장되고, 24시간이 지나면 알람으로 지워져요.
export class ChatRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, aid TEXT, nick TEXT, text TEXT, at INTEGER, hidden INTEGER DEFAULT 0)`);
  }
  pub(r) { return { id: r.id, aid: r.aid, nick: r.nick, text: r.hidden ? '' : r.text, at: r.at, hidden: !!r.hidden }; }
  broadcast(data) { const s = JSON.stringify(data); for (const ws of this.ctx.getWebSockets()) { try { ws.send(s); } catch { } } }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/msg') {
      const r = this.sql.exec('SELECT * FROM messages WHERE id=?', Number(url.searchParams.get('id'))).toArray()[0];
      return r ? Response.json(r) : new Response('none', { status: 404 });
    }
    if (url.pathname === '/hide') {
      const id = Number(url.searchParams.get('id'));
      this.sql.exec('UPDATE messages SET hidden=1 WHERE id=?', id);
      this.broadcast({ type: 'hide', id });
      return new Response('ok');
    }
    if (req.headers.get('upgrade') !== 'websocket') return new Response('websocket only', { status: 426 });
    const me = { uid: req.headers.get('x-uid'), nick: req.headers.get('x-nick'), aid: req.headers.get('x-aid'), room: req.headers.get('x-room') };
    await this.ctx.storage.put('room', me.room);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ ...me, last: 0 });
    const msgs = this.sql.exec('SELECT * FROM messages WHERE at>? ORDER BY id DESC LIMIT 200', Date.now() - DAY).toArray().reverse();
    server.send(JSON.stringify({ type: 'init', me: { nick: me.nick, aid: me.aid }, msgs: msgs.map(r => this.pub(r)) }));
    this.broadcast({ type: 'online', n: this.ctx.getWebSockets().length });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    const me = ws.deserializeAttachment();
    let data; try { data = JSON.parse(raw); } catch { return; }
    if (data.type !== 'send') return;
    const text = String(data.text || '').trim().slice(0, 200);
    if (!text) return;
    const err = contactError(text);
    if (err) return ws.send(JSON.stringify({ type: 'error', text: err }));
    if (Date.now() - me.last < 800) return ws.send(JSON.stringify({ type: 'error', text: '조금 천천히 보내 주세요.' }));
    me.last = Date.now(); ws.serializeAttachment(me);
    const banned = await this.env.DB.prepare('SELECT banned FROM users WHERE uid=?').bind(me.uid).first();
    if (!banned || banned.banned) return ws.send(JSON.stringify({ type: 'error', text: '이용이 정지된 계정이에요.' }));
    const now = Date.now();
    const row = this.sql.exec('INSERT INTO messages(uid,aid,nick,text,at) VALUES(?,?,?,?,?) RETURNING *', me.uid, me.aid, me.nick, clean(text), now).one();
    this.broadcast({ type: 'msg', msg: this.pub(row) });
    // 채팅을 친 방만 '최근 참여'에 남김
    await this.env.DB.batch([
      this.env.DB.prepare('INSERT INTO recent(uid,room_id,at) VALUES(?,?,?) ON CONFLICT(uid,room_id) DO UPDATE SET at=excluded.at').bind(me.uid, me.room, now),
      this.env.DB.prepare('UPDATE rooms SET last_at=? WHERE id=?').bind(now, me.room),
    ]);
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(now + 3600e3);
  }
  async webSocketClose() { this.broadcast({ type: 'online', n: Math.max(0, this.ctx.getWebSockets().length - 1) }); }
  async webSocketError() { }

  // 1시간마다 24시간 지난 메시지 삭제
  async alarm() {
    this.sql.exec('DELETE FROM messages WHERE at<?', Date.now() - DAY);
    const left = this.sql.exec('SELECT COUNT(*) c FROM messages').one().c;
    if (left) await this.ctx.storage.setAlarm(Date.now() + 3600e3);
  }
}
