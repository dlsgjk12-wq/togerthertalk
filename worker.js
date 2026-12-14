// 앙스타 수다방 — Cloudflare Worker (API) + Durable Object (채팅방 실시간)
// 화면은 index.html, 설정은 wrangler.toml
/* D1 데이터베이스 구조 (이미 만들어져 있어요. 새로 만들 때만 D1 Console에 붙여넣기)
-- 앙스타 수다방 D1 데이터베이스 구조
CREATE TABLE IF NOT EXISTS users(uid TEXT PRIMARY KEY, email TEXT, created_at INTEGER, banned INTEGER DEFAULT 0, prefs TEXT DEFAULT '{}');
CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY, title TEXT, cat TEXT, cp_l TEXT, cp_r TEXT, owner TEXT, created_at INTEGER, last_at INTEGER, owner_ip TEXT, pinned INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS rooms_last ON rooms(last_at);
CREATE TABLE IF NOT EXISTS room_nicks(room_id TEXT, uid TEXT, nick TEXT, PRIMARY KEY(room_id, uid), UNIQUE(room_id, nick));
CREATE TABLE IF NOT EXISTS recent(uid TEXT, room_id TEXT, at INTEGER, PRIMARY KEY(uid, room_id));
CREATE TABLE IF NOT EXISTS blocks(uid TEXT, aid TEXT, PRIMARY KEY(uid, aid));
CREATE TABLE IF NOT EXISTS questions(id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, nick TEXT, title TEXT, body TEXT, at INTEGER, solved INTEGER DEFAULT 0, solved_at INTEGER, hidden INTEGER DEFAULT 0, admin INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS answers(id INTEGER PRIMARY KEY AUTOINCREMENT, qid INTEGER, uid TEXT, nick TEXT, text TEXT, at INTEGER, hidden INTEGER DEFAULT 0, admin INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS answers_q ON answers(qid);
CREATE TABLE IF NOT EXISTS reports(target TEXT, reporter TEXT, author TEXT, reason TEXT, snapshot TEXT, place TEXT, at INTEGER, PRIMARY KEY(target, reporter));
CREATE INDEX IF NOT EXISTS reports_author ON reports(author);
CREATE TABLE IF NOT EXISTS mod_done(target TEXT PRIMARY KEY, action TEXT, at INTEGER);

-- 처음 열었을 때 보이는 기본 방
INSERT OR IGNORE INTO rooms(id,title,cat,owner,created_at,last_at) VALUES
 ('free-talk','자유 수다방','잡담','system',0,0),
 ('story-talk','스토리 감상 나눠요','잡담','system',0,0),
 ('twt-friends','같이 트친해요','트친사귀기','system',0,0);
CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT);
-- 읽기를 줄이는 목차(인덱스)
CREATE INDEX IF NOT EXISTS reports_reporter ON reports(reporter);
CREATE INDEX IF NOT EXISTS rooms_owner ON rooms(owner);
CREATE INDEX IF NOT EXISTS rooms_pinned ON rooms(pinned);
CREATE INDEX IF NOT EXISTS recent_room ON recent(room_id);
CREATE INDEX IF NOT EXISTS questions_uid ON questions(uid);
CREATE INDEX IF NOT EXISTS questions_at ON questions(at);
*/
import { DurableObject } from 'cloudflare:workers';

// ───── 캐릭터 목록 · CP 인식 (index.html에도 같은 코드가 있어요) ─────
// 캐릭터 목록 + CP 표기(줄임말·초성) 인식. 서버와 화면이 같이 씀
const UNITS = [
 ['fine',['텐쇼인 에이치','히비키 와타루','히메미야 토리','후시미 유즈루']],
 ['Trickstar',['히다카 호쿠토','아케호시 스바루','유우키 마코토','이사라 마오']],
 ['유성대',['모리사와 치아키','신카이 카나타','나구모 테토라','타카미네 미도리','센고쿠 시노부']],
 ['ALKALOID',['아마기 히이로','시라토리 아이라','아야세 마요이','카제하야 타츠미']],
 ['Eden',['란 나기사','토모에 히요리','사에구사 이바라','사자나미 쥰']],
 ['Valkyrie',['이츠키 슈','카게히라 미카']],
 ['2wink',['아오이 히나타','아오이 유우타']],
 ['Crazy:B',['아마기 린네','HiMERU','오우카와 코하쿠','시이나 니키']],
 ['UNDEAD',['사쿠마 레이','하카제 카오루','오가미 코가','오토가리 아도니스']],
 ['Ra*bits',['니토 나즈나','마시로 토모야','텐마 미츠루','시노 하지메']],
 ['홍월',['하스미 케이토','키류 쿠로','칸자키 소마','타키 이부키']],
 ['Knights',['츠키나가 레오','스오우 츠카사','세나 이즈미','사쿠마 리츠','나루카미 아라시']],
 ['Switch',['사카사키 나츠메','아오바 츠무기','하루카와 소라']],
 ['MaM',['미케지마 마다라']],
 ['Special for Princess!',['에스','칸나','유메','라이카']],
 ['MELLOW DEAR US',['코지카 쥬이스','마도카 노조미','쿠온 마슈','츠즈라 치토세']],
 ['J&A',['사가미 진','쿠누기 아키오미']],
 ['그 외 NPC',['안즈','세이야','게이트키퍼','나이스']],
];
const FAM = {}, famCount = {};
UNITS.forEach(([, cs]) => cs.forEach(c => { const p = c.split(' '); if (p.length > 1) { FAM[p[1]] = p[0]; famCount[p[0]] = (famCount[p[0]] || 0) + 1; } }));
const given = n => n.includes(' ') ? n.split(' ').pop() : n;
const ALL_CHARS = UNITS.flatMap(([, cs]) => cs.map(given));

const EXTRA = { 'HiMERU': ['히메루', '메루'] };
const CHO = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
const cho = w => { let o = ''; for (const c of w) { const k = c.charCodeAt(0) - 0xAC00; if (k < 0 || k > 11171) return null; o += CHO[k / 588 | 0]; } return o; };
const CHO_SKIP = new Set(['ㅇㅋ', 'ㄱㅅ', 'ㅈㅅ', 'ㅎㅇ', 'ㄹㅇ', 'ㅇㄷ', 'ㄴㄴ']);
const two = w => { const ch = [...w]; return ch.length >= 3 ? ch.slice(0, 2).join('') : null; };

// 한 캐릭터를 부르는 여러 표기: 이름, 성, 앞 두 글자, 성+이름, 초성
function aliases(name) {
  const g = given(name), f = FAM[g], s = new Set([g, two(g)]);
  if (f) { s.add(f + g); if (famCount[f] === 1) { s.add(f); s.add(two(f)); } } // 형제처럼 성이 같으면 성만으로는 안 잡음
  (EXTRA[g] || []).forEach(a => s.add(a));
  [...s].forEach(a => { if (!a || [...a].length < 2) return; const c = cho(a); if (c && !CHO_SKIP.has(c) && !/^(.)\1+$/.test(c)) s.add(c); });
  return [...s].filter(Boolean).sort((a, b) => b.length - a.length);
}
const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SEP = '\\s*(?:[x×X*/&＆+]|와|랑|하고)?\\s*';
function combos(l, r) { const o = []; aliases(l).forEach(a => aliases(r).forEach(b => o.push(a + b))); return [...new Set(o)].sort((a, b) => a.length - b.length); }
function blockRe(b) {
  const L = aliases(b.l).map(reEsc).join('|'), R = aliases(b.r).map(reEsc).join('|');
  const p = [`(?:${L})${SEP}(?:${R})`]; if (b.rev) p.push(`(?:${R})${SEP}(?:${L})`);
  return new RegExp(p.join('|'), 'i');
}

// 제목 속 CP 언급: 서로 다른 두 캐릭터 이름이 붙어 있거나 x·×·/ 등으로 이어진 경우
const OWN = {};
ALL_CHARS.forEach(g => aliases(g).forEach(a => { const k = a.toLowerCase(); (OWN[k] || (OWN[k] = new Set())).add(g); }));
const ALLA = Object.keys(OWN).sort((a, b) => b.length - a.length).map(reEsc).join('|');
const pairRe = new RegExp(`(${ALLA})(?:\\s*[x×X*/&＆+]\\s*)?(${ALLA})`, 'gi');
function findCP(t) {
  const w = t.match(/cp|커플링|컾/i); if (w) return w[0];
  for (const m of t.matchAll(pairRe)) { const A = OWN[m[1].toLowerCase()], B = OWN[m[2].toLowerCase()]; if (A && B && [...A].some(x => [...B].some(y => x !== y))) return m[0]; }
  return null;
}

// 공통 글 검사: 연락처 차단, 욕설 가리기
const CONTACT = /(01[016789][-\s.]?\d{3,4}[-\s.]?\d{4})|(카톡|카카오\s*아이디|오픈\s*채팅|open\.kakao|텔레그램|텔레\s*아이디|라인\s*아이디|디스코드\s*아이디)/i;
const BANNED = ['시발', '씨발', '병신', '조건만남', '섹스'];
const contactError = v => CONTACT.test(v) ? '전화번호나 메신저 연락처는 보낼 수 없어요. 트위터(X) @아이디는 올릴 수 있어요.' : '';
const clean = t => { BANNED.forEach(w => { t = t.split(w).join('*'.repeat(w.length)); }); return t; };
const CATS = ['잡담', '트친사귀기', 'CP'];


const DAY = 24 * 60 * 60 * 1000;
// 방 목록·질문 목록을 30초 동안 서버에 저장해 두고 같이 씀 → 데이터베이스 읽기를 크게 줄임
const LIST_TTL = 30 * 1000;
const listCache = { rooms: { at: 0, data: null }, qs: { at: 0, data: null } };
const dropCache = k => { listCache[k].at = 0; };
// 운영자가 쓴 글은 닉네임 대신 '운영자'로 표시돼요
const ADMIN_NICK = '운영자', ADMIN_AID = 'operator-admin01';
const internalReqs = new WeakSet();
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

// ───────── 익명 로그인 (토큰은 브라우저에 저장) ─────────
async function makeSession(env, uid, admin = false) {
  const body = b64u(enc.encode(JSON.stringify({ uid, admin, exp: Date.now() + 365 * DAY })));
  return body + '.' + await hmac(env.SESSION_SECRET, body);
}
async function readSession(env, token) {
  if (!token) return null;
  const [body, sig] = token.split('.');
  if (!body || sig !== await hmac(env.SESSION_SECRET, body)) return null;
  const s = JSON.parse(new TextDecoder().decode(b64uDecode(body)));
  return s.exp > Date.now() ? s : null;
}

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
  // 1시간마다: 12시간 동안 채팅이 없는 방 정리 (운영자 방·기본 방은 남김). 채팅 24시간 삭제는 그대로
  async scheduled(event, env) {
    const old = (await env.DB.prepare("SELECT id FROM rooms WHERE pinned=0 AND owner<>'system' AND last_at<? ORDER BY last_at LIMIT 200").bind(Date.now() - 12 * 3600e3).all()).results;
    for (const { id } of old) {
      await env.DB.batch([env.DB.prepare('DELETE FROM rooms WHERE id=?').bind(id), env.DB.prepare('DELETE FROM recent WHERE room_id=?').bind(id), env.DB.prepare('DELETE FROM room_nicks WHERE room_id=?').bind(id)]);
      await env.ROOMS.get(env.ROOMS.idFromName(id)).fetch('https://do/wipe?by=auto', { method: 'POST' }); // 방에 남아 있던 사람에게 안내
    }
    if (old.length) dropCache('rooms');
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req); // index.html은 정적 파일로 (무료·요청 수에 안 들어감)
    try {
      const res = await api(req, env, url);
      // 브라우저 저장소가 지워져도 같은 사람으로 이어지게, 토큰을 쿠키에도 1년간 저장
      const tk = res.headers.get('x-set-token');
      if (tk) { const r = new Response(res.body, res); r.headers.delete('x-set-token'); r.headers.append('set-cookie', `tk=${tk}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`); return r; }
      return res;
    }
    catch (e) { console.error(e); return fail('서버 오류가 났어요. 잠시 후 다시 시도해 주세요.', 500); }
  },
};

async function api(req, env, url) {
  const path = url.pathname, method = req.method;
  const cookieTk = ((req.headers.get('cookie') || '').match(/(?:^|;\s*)tk=([^;]+)/) || [])[1];
  if (path === '/api/guest' && method === 'POST') {
    // 쿠키에 예전 토큰이 남아 있으면 새로 만들지 않고 그대로 돌려줌 → 닉네임 유지
    if (cookieTk && await readSession(env, cookieTk)) return json({ token: cookieTk });
    const uid = 'u_' + crypto.randomUUID().replace(/-/g, '');
    await env.DB.prepare('INSERT INTO users(uid,email,created_at) VALUES(?,?,?)').bind(uid, '', Date.now()).run();
    const t = await makeSession(env, uid);
    const r = json({ token: t }); r.headers.set('x-set-token', t); return r;
  }

  const token = (req.headers.get('authorization') || '').replace(/^Bearer /, '') || url.searchParams.get('t') || cookieTk;
  const s = await readSession(env, token);
  if (!s) return fail('로그인이 필요해요.', 401);
  const uid = s.uid, admin = s.admin === true;
  if (!internalReqs.has(req)) { // 첫 화면(init) 안의 내부 요청은 이미 확인했으니 건너뜀
    const banned = await env.DB.prepare('SELECT banned FROM users WHERE uid=?').bind(uid).first();
    if (!banned || banned.banned) return fail('이용이 정지된 계정이에요.', 403);
  }
  const body = method === 'GET' ? {} : await req.json().catch(() => ({}));
  // 글이 바뀌는 요청이면 저장해 둔 목록을 버리고 새로 읽게 함
  if (method !== 'GET' && path.startsWith('/api/questions')) dropCache('qs');
  if (method !== 'GET' && path.startsWith('/api/admin/')) { dropCache('qs'); dropCache('rooms'); }
  let m;

  // 처음 열 때 필요한 정보(내 정보·방 목록·질문 목록)를 요청 한 번에
  if (path === '/api/init') {
    const sub = p => { const u = new URL(p, url), r = new Request(u, { headers: req.headers }); internalReqs.add(r); return api(r, env, u); };
    const [meR, roomsR, qsR] = await Promise.all([sub('/api/me'), sub('/api/rooms'), sub('/api/questions')]);
    const out = json({ me: await meR.json(), rooms: await roomsR.json(), questions: await qsR.json() });
    const tk = meR.headers.get('x-set-token'); if (tk) out.headers.set('x-set-token', tk);
    return out;
  }
  // 운영자 코드 확인 → 운영자 표시가 붙은 토큰을 새로 줌
  if (path === '/api/admin-login' && method === 'POST') {
    const row = await env.DB.prepare("SELECT v FROM settings WHERE k='admin_code'").first();
    if (!row || String(body.code || '') !== row.v) return fail('코드가 맞지 않아요.', 403);
    return json({ token: await makeSession(env, uid, true) });
  }
  // 내 정보: 질문방 닉네임, 최근 참여, 차단 목록, CP 차단, 내가 신고한 글
  if (path === '/api/me') {
    const [recent, blocks, prefs, reported] = await Promise.all([
      env.DB.prepare(`SELECT r.room_id, r.at, rm.title, rm.cat, n.nick FROM recent r JOIN rooms rm ON rm.id=r.room_id
                      LEFT JOIN room_nicks n ON n.room_id=r.room_id AND n.uid=r.uid WHERE r.uid=? ORDER BY r.at DESC LIMIT 50`).bind(uid).all(),
      env.DB.prepare('SELECT aid FROM blocks WHERE uid=?').bind(uid).all(),
      env.DB.prepare('SELECT prefs FROM users WHERE uid=?').bind(uid).first(),
      env.DB.prepare('SELECT target FROM reports WHERE reporter=?').bind(uid).all(),
    ]);
    const meRes = json({ qnaNick: admin ? ADMIN_NICK : await nickFor(env, 'qna', uid), recent: recent.results, blocks: blocks.results.map(r => r.aid),
      prefs: JSON.parse(prefs?.prefs || '{}'), reported: reported.results.map(r => r.target), admin });
    if (cookieTk !== token) meRes.headers.set('x-set-token', token); // 기존 사용자도 쿠키에 저장
    return meRes;
  }
  if (path === '/api/prefs' && method === 'PUT') {
    const cpBlocks = (body.cpBlocks || []).filter(b => ALL_CHARS.includes(b.l) && ALL_CHARS.includes(b.r)).slice(0, 50).map(b => ({ l: b.l, r: b.r, rev: !!b.rev }));
    // 개인 단어 차단: 최대 50개, 한 단어 20자까지
    const words = [...new Set((body.words || []).map(w => String(w).trim().slice(0, 20)).filter(Boolean))].slice(0, 50);
    await env.DB.prepare('UPDATE users SET prefs=? WHERE uid=?').bind(JSON.stringify({ cpBlocks, words }), uid).run();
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
    const c = listCache.rooms;
    if (!c.data || Date.now() - c.at > LIST_TTL) {
      // 목차(인덱스)를 타서 최근 200개 + 운영자 고정 방만 읽음
      const [top, pins] = await Promise.all([
        env.DB.prepare('SELECT id,title,cat,cp_l,cp_r,last_at,created_at,pinned FROM rooms ORDER BY last_at DESC LIMIT 200').all(),
        env.DB.prepare('SELECT id,title,cat,cp_l,cp_r,last_at,created_at,pinned FROM rooms WHERE pinned=1').all(),
      ]);
      const seen = new Set(); c.data = [...pins.results, ...top.results].filter(r => !seen.has(r.id) && seen.add(r.id)); c.at = Date.now();
    }
    const mine = new Set((await env.DB.prepare('SELECT id FROM rooms WHERE owner=?').bind(uid).all()).results.map(r => r.id));
    return json(c.data.map(r => ({ ...r, mine: mine.has(r.id) ? 1 : 0 })));
  }
  if (path === '/api/rooms' && method === 'POST') {
    const title = String(body.title || '').trim().slice(0, 30), cat = body.cat;
    if (!title) return fail('방 제목을 적어 주세요.');
    if (!CATS.includes(cat)) return fail('카테고리를 골라 주세요.');
    const ce = contactError(title); if (ce) return fail(ce);
    let l = null, r = null;
    // #CP 방은 CP 필수, #트친사귀기 방은 CP 선택 (CP 트친 구하기). CP를 고른 방은 CP 차단한 사람에게 숨겨짐
    const withCp = cat === 'CP' || (cat === '트친사귀기' && (body.l || body.r));
    if (withCp) {
      l = body.l; r = body.r;
      if (!ALL_CHARS.includes(l) || !ALL_CHARS.includes(r)) return fail('왼·오 캐릭터를 모두 골라 주세요.');
      if (l === r) return fail('왼과 오는 서로 다른 캐릭터여야 해요.');
    } else {
      const hit = findCP(title);
      if (hit) return fail(`제목에 CP 언급(${hit})이 있어서 만들 수 없어요. CP 방은 #CP로, CP 트친은 #트친사귀기에서 CP를 골라 주세요.`);
    }
    // 도배 방지: 한 사람은 3분에 방 하나 (휴대폰은 여러 사람이 같은 인터넷 주소를 쓰는 경우가 많아서 주소로는 막지 않음)
    const ip = req.headers.get('cf-connecting-ip') || '';
    const last = await env.DB.prepare('SELECT MAX(created_at) t FROM rooms WHERE owner=?').bind(uid).first();
    const wait = Math.ceil(((last?.t || 0) + 180000 - Date.now()) / 1000);
    if (wait > 0 && !admin) return fail(`방은 3분에 하나만 만들 수 있어요. ${wait >= 60 ? Math.floor(wait / 60) + '분 ' : ''}${wait % 60 ? (wait % 60) + '초 ' : ''}뒤에 다시 만들어 주세요.`);
    const recentCount = await env.DB.prepare('SELECT COUNT(*) c FROM rooms WHERE owner=? AND created_at>?').bind(uid, Date.now() - DAY).first();
    if (recentCount.c >= 10 && !admin) return fail('방은 하루에 10개까지 만들 수 있어요.');
    const id = crypto.randomUUID().slice(0, 12), now = Date.now();
    await env.DB.prepare('INSERT INTO rooms(id,title,cat,cp_l,cp_r,owner,created_at,last_at,owner_ip,pinned) VALUES(?,?,?,?,?,?,?,?,?,?)').bind(id, clean(title), cat, l, r, uid, now, now, ip, admin ? 1 : 0).run();
    dropCache('rooms');
    return json({ id, title: clean(title), cat, cp_l: l, cp_r: r, last_at: now, created_at: now, pinned: admin ? 1 : 0, mine: 1 });
  }
  // 방 만든 사람이 자기 방 지우기
  if ((m = path.match(/^\/api\/rooms\/([\w-]+)$/)) && method === 'DELETE') {
    const room = await env.DB.prepare('SELECT owner FROM rooms WHERE id=?').bind(m[1]).first();
    if (!room) return fail('없는 방이에요.', 404);
    if (room.owner !== uid) return fail('방을 만든 사람만 지울 수 있어요.', 403);
    await env.DB.batch([env.DB.prepare('DELETE FROM rooms WHERE id=?').bind(m[1]), env.DB.prepare('DELETE FROM recent WHERE room_id=?').bind(m[1]), env.DB.prepare('DELETE FROM room_nicks WHERE room_id=?').bind(m[1])]); dropCache('rooms');
    await env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch('https://do/wipe?by=owner', { method: 'POST' });
    return json({ ok: true });
  }
  // 채팅방 실시간 연결 (WebSocket) → Durable Object로 넘김
  if ((m = path.match(/^\/api\/rooms\/([\w-]+)\/ws$/))) {
    const room = await env.DB.prepare('SELECT id FROM rooms WHERE id=?').bind(m[1]).first();
    if (!room) return fail('없는 방이에요.', 404);
    const headers = new Headers(req.headers);
    headers.set('x-uid', uid); headers.set('x-nick', admin ? ADMIN_NICK : await nickFor(env, m[1], uid));
    headers.set('x-aid', admin ? ADMIN_AID : await authorId(env, uid, m[1])); headers.set('x-room', m[1]);
    return env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(new Request(req.url, { headers }));
  }

  // 질문방 (질문·답변은 자동 삭제되지 않음)
  if (path === '/api/questions' && method === 'GET') {
    const c = listCache.qs;
    if (!c.data || Date.now() - c.at > LIST_TTL) {
      c.data = (await env.DB.prepare(`SELECT q.id,q.nick,q.title,q.body,q.at,q.solved,q.solved_at,q.admin,
        (SELECT COUNT(*) FROM answers a WHERE a.qid=q.id AND a.hidden=0) AS answers FROM questions q WHERE q.hidden=0 ORDER BY q.at DESC LIMIT 300`).all()).results;
      c.at = Date.now();
    }
    const mine = new Set((await env.DB.prepare('SELECT id FROM questions WHERE uid=?').bind(uid).all()).results.map(r => r.id));
    return json(c.data.map(q => ({ ...q, mine: mine.has(q.id) ? 1 : 0 })));
  }
  if (path === '/api/questions' && method === 'POST') {
    const title = String(body.title || '').trim().slice(0, 40), text = String(body.body || '').trim().slice(0, 500);
    if (!title || !text) return fail('제목과 내용을 모두 적어 주세요.');
    const ce = contactError(title + ' ' + text); if (ce) return fail(ce);
    const r = await env.DB.prepare('INSERT INTO questions(uid,nick,title,body,at,admin) VALUES(?,?,?,?,?,?) RETURNING id')
      .bind(uid, admin ? ADMIN_NICK : await nickFor(env, 'qna', uid), clean(title), clean(text), Date.now(), admin ? 1 : 0).first();
    return json({ id: r.id });
  }
  if ((m = path.match(/^\/api\/questions\/(\d+)$/)) && method === 'GET') {
    const q = await env.DB.prepare('SELECT id,uid,nick,title,body,at,solved,solved_at,admin FROM questions WHERE id=? AND hidden=0').bind(m[1]).first();
    if (!q) return fail('없는 질문이에요.', 404);
    const ans = await env.DB.prepare('SELECT id,uid,nick,text,at,admin FROM answers WHERE qid=? AND hidden=0 ORDER BY at').bind(m[1]).all();
    const out = async x => ({ ...x, uid: undefined, mine: x.uid === uid, aid: x.admin ? ADMIN_AID : await authorId(env, x.uid, 'qna') });
    return json({ ...(await out(q)), answers: await Promise.all(ans.results.map(out)) });
  }
  if ((m = path.match(/^\/api\/questions\/(\d+)\/answers$/)) && method === 'POST') {
    const text = String(body.text || '').trim().slice(0, 300);
    if (!text) return fail('답변을 적어 주세요.');
    const ce = contactError(text); if (ce) return fail(ce);
    const q = await env.DB.prepare('SELECT id FROM questions WHERE id=? AND hidden=0').bind(m[1]).first();
    if (!q) return fail('없는 질문이에요.', 404);
    await env.DB.prepare('INSERT INTO answers(qid,uid,nick,text,at,admin) VALUES(?,?,?,?,?,?)').bind(m[1], uid, admin ? ADMIN_NICK : await nickFor(env, 'qna', uid), clean(text), Date.now(), admin ? 1 : 0).run();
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
    // 운영자 삭제: 채팅(m:방:번호), 질문(q:번호), 답변(a:번호), 방(r:방ID)
    if (path === '/api/admin/delete' && method === 'POST') {
      const t = String(body.target || '');
      if ((m = t.match(/^m:([\w-]+):(\d+)$/))) await env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(`https://do/delete?id=${m[2]}`, { method: 'POST' });
      else if ((m = t.match(/^q:(\d+)$/))) await env.DB.batch([env.DB.prepare('DELETE FROM answers WHERE qid=?').bind(m[1]), env.DB.prepare('DELETE FROM questions WHERE id=?').bind(m[1])]);
      else if ((m = t.match(/^a:(\d+)$/))) await env.DB.prepare('DELETE FROM answers WHERE id=?').bind(m[1]).run();
      else if ((m = t.match(/^r:([\w-]+)$/))) {
        await env.DB.batch([env.DB.prepare('DELETE FROM rooms WHERE id=?').bind(m[1]), env.DB.prepare('DELETE FROM recent WHERE room_id=?').bind(m[1]), env.DB.prepare('DELETE FROM room_nicks WHERE room_id=?').bind(m[1])]); dropCache('rooms');
        await env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch('https://do/wipe?reason=' + encodeURIComponent(String(body.reason || '').trim().slice(0, 100)), { method: 'POST' });
      } else return fail('잘못된 요청이에요.');
      return json({ ok: true });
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
    if (url.pathname === '/delete') {
      const id = Number(url.searchParams.get('id'));
      this.sql.exec('DELETE FROM messages WHERE id=?', id);
      this.broadcast({ type: 'del', id });
      return new Response('ok');
    }
    if (url.pathname === '/wipe') { // 방 삭제: 메시지 전부 지우고 접속자에게 알림
      this.sql.exec('DELETE FROM messages');
      this.broadcast({ type: 'gone', reason: url.searchParams.get('reason') || '', by: url.searchParams.get('by') || 'admin' });
      for (const ws of this.ctx.getWebSockets()) { try { ws.close(1000, 'room deleted'); } catch { } }
      return new Response('ok');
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
    // 최근 24시간 채팅 + 운영자 글(시간이 지나도 남음)
    const recentMsgs = this.sql.exec('SELECT * FROM messages WHERE at>? ORDER BY id DESC LIMIT 200', Date.now() - DAY).toArray();
    const adminMsgs = this.sql.exec('SELECT * FROM messages WHERE aid=? ORDER BY id DESC LIMIT 50', ADMIN_AID).toArray();
    const seen = new Set(), msgs = [...recentMsgs, ...adminMsgs].filter(r => !seen.has(r.id) && seen.add(r.id)).sort((a, b) => a.id - b.id);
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
    const now = Date.now();
    me.last = now;
    // 정지 여부는 5분에 한 번만 데이터베이스에서 확인
    if (now - (me.bannedAt || 0) > 5 * 60e3) {
      const banned = await this.env.DB.prepare('SELECT banned FROM users WHERE uid=?').bind(me.uid).first();
      if (!banned || banned.banned) { ws.serializeAttachment(me); return ws.send(JSON.stringify({ type: 'error', text: '이용이 정지된 계정이에요.' })); }
      me.bannedAt = now;
    }
    const row = this.sql.exec('INSERT INTO messages(uid,aid,nick,text,at) VALUES(?,?,?,?,?) RETURNING *', me.uid, me.aid, me.nick, clean(text), now).one();
    this.broadcast({ type: 'msg', msg: this.pub(row) });
    // 데이터베이스 쓰기 줄이기: '최근 참여'는 한 사람당 10분에 한 번, '방 마지막 채팅 시간'은 방마다 5분에 한 번만 저장
    const writes = [];
    if (now - (me.recentAt || 0) > 10 * 60e3) { writes.push(this.env.DB.prepare('INSERT INTO recent(uid,room_id,at) VALUES(?,?,?) ON CONFLICT(uid,room_id) DO UPDATE SET at=excluded.at').bind(me.uid, me.room, now)); me.recentAt = now; }
    if (now - (this.roomAt || 0) > 5 * 60e3) { writes.push(this.env.DB.prepare('UPDATE rooms SET last_at=? WHERE id=?').bind(now, me.room)); this.roomAt = now; }
    ws.serializeAttachment(me);
    if (writes.length) await this.env.DB.batch(writes);
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(now + 3600e3);
  }
  async webSocketClose() { this.broadcast({ type: 'online', n: Math.max(0, this.ctx.getWebSockets().length - 1) }); }
  async webSocketError() { }

  // 1시간마다 24시간 지난 메시지 삭제
  async alarm() {
    // 운영자 글은 지우지 않아요
    this.sql.exec('DELETE FROM messages WHERE at<? AND aid<>?', Date.now() - DAY, ADMIN_AID);
    const left = this.sql.exec('SELECT COUNT(*) c FROM messages WHERE aid<>?', ADMIN_AID).one().c;
    if (left) await this.ctx.storage.setAlarm(Date.now() + 3600e3);
  }
}
