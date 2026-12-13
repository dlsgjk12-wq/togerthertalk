// 앙스타 수다방 — 화면 동작
import { UNITS, given, combos, blockRe, findCP, contactError, CATS } from './cp.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ago = t => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? '방금' : m < 60 ? m + '분 전' : m < 1440 ? Math.round(m / 60) + '시간 전' : Math.round(m / 1440) + '일 전'; };
const DAY = 864e5;
const TAGC = { '잡담': ['#e8f3fc', '#2f86c4'], '트친사귀기': ['#e6f6ee', '#259a5d'], 'CP': ['#fdeaf1', '#d2557f'] };
const REASONS = ['욕설·비하', '음란·성적인 내용', '만남·조건 제안', '나이·개인정보 캐묻기', '도배·광고', '스포일러'];

// ───── 서버 통신 ─────
let token = null;
try { token = localStorage.getItem('tk'); } catch { }
async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) { showLogin(); throw new Error(data.error || '로그인이 필요해요.'); }
  if (!r.ok) throw new Error(data.error || '오류가 났어요.');
  return data;
}

// ───── 상태 ─────
let me = null, rooms = [], filter = '전체', cur = null, ws = null, wsRetry = 0, msgs = [], roomMe = null, online = 0;
let qs = [], qf = '전체', qcur = null, qdetail = null, tab = 'chat';
let cpBlocks = [], cpRes = [], blocks = new Set(), reported = new Set(), recent = [];
const rebuild = () => { cpRes = cpBlocks.map(blockRe); };
const cpText = t => cpRes.some(re => re.test(t));
const cpHit = (l, r) => cpBlocks.some(b => (b.l === l && b.r === r) || (b.rev && b.l === r && b.r === l));
const roomHidden = r => (r.cp_l && cpHit(r.cp_l, r.cp_r)) || cpText(r.title);

// ───── 로그인 ─────
function showLogin() {
  $('login').hidden = false;
  api('/api/config').then(({ googleClientId }) => {
    const init = () => {
      google.accounts.id.initialize({ client_id: googleClientId, callback: async res => {
        $('loginErr').textContent = '';
        try {
          const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ credential: res.credential }) });
          const d = await r.json();
          if (!r.ok) throw new Error(d.error);
          token = d.token; try { localStorage.setItem('tk', token); } catch { }
          $('login').hidden = true; start();
        } catch (e) { $('loginErr').textContent = e.message || '로그인하지 못했어요.'; }
      } });
      google.accounts.id.renderButton($('gbtn'), { theme: 'outline', size: 'large', shape: 'pill', text: 'signin_with', locale: 'ko' });
    };
    if (window.google?.accounts) init(); else window.addEventListener('load', init, { once: true });
  }).catch(() => { });
}
$('logout').onclick = () => { token = null; try { localStorage.removeItem('tk'); } catch { } if (ws) ws.close(); location.reload(); };

async function start() {
  try {
    me = await api('/api/me');
  } catch { return; }
  cpBlocks = me.prefs.cpBlocks || []; rebuild();
  blocks = new Set(me.blocks); reported = new Set(me.reported); recent = me.recent;
  $('tabMod').hidden = !me.admin;
  updatePill();
  await Promise.all([loadRooms(), loadQs()]);
}

// ───── 탭 ─────
function setTab(t) {
  tab = t;
  ['Chat', 'Qna', 'Mod'].forEach(n => { $('tab' + n).setAttribute('aria-selected', t === n.toLowerCase()); $('pane' + n).hidden = t !== n.toLowerCase(); });
  $('app').dataset.v = 'list'; updatePill();
  if (t === 'mod') loadReports();
  if (t === 'qna') loadQs();
}
$('tabChat').onclick = () => setTab('chat'); $('tabQna').onclick = () => setTab('qna'); $('tabMod').onclick = () => setTab('mod');
document.querySelectorAll('[data-back]').forEach(b => b.onclick = () => { $('app').dataset.v = 'list'; });
document.querySelectorAll('[data-close]').forEach(b => b.onclick = e => e.target.closest('dialog').close());
function updatePill() {
  $('mePill').classList.toggle('ok', !!me);
  if (!me) { $('nlabel').textContent = '로그인 중…'; $('nick').textContent = ''; return; }
  if (tab === 'qna') { $('nlabel').textContent = '질문방'; $('nick').textContent = me.qnaNick; return; }
  if (tab === 'chat' && cur && roomMe) { $('nlabel').textContent = '이 방'; $('nick').textContent = roomMe.nick; return; }
  $('nlabel').textContent = '방마다 닉네임이 달라요'; $('nick').textContent = '';
}

// ───── 채팅방 목록 ─────
async function loadRooms() { rooms = await api('/api/rooms'); renderRooms(); }
function renderChips() {
  $('chips').innerHTML = ['최근', '전체', ...CATS].map(c => `<button data-c="${c}" aria-pressed="${c === filter}">${c === '전체' ? c : c === '최근' ? '최근 참여' : '#' + c}</button>`).join('');
}
function renderRooms() {
  renderChips();
  const isRecent = filter === '최근';
  const byId = Object.fromEntries(rooms.map(r => [r.id, r]));
  const inCat = isRecent ? recent.map(x => ({ ...(byId[x.room_id] || { id: x.room_id, title: x.title, cat: x.cat }), _at: x.at, _nick: x.nick }))
    : rooms.filter(r => filter === '전체' || r.cat === filter);
  const list = inCat.filter(r => !roomHidden(r)), hid = inCat.length - list.length;
  const tag = r => `<span class="tag" style="background:${(TAGC[r.cat] || TAGC['잡담'])[0]};color:${(TAGC[r.cat] || TAGC['잡담'])[1]}">#${esc(r.cat)}</span>`;
  const sub = r => isRecent ? `<span class="s">내 닉네임 ${esc(r._nick || '-')} · ${ago(r._at)} 채팅</span>`
    : r.cp_l ? `<span class="s">${esc(r.cp_l)} × ${esc(r.cp_r)}</span>` : '';
  $('rooms').innerHTML = (isRecent && list.length ? '<li style="display:grid"><button class="clear" data-clear>최근 기록 전체 지우기</button></li>' : '')
    + (list.length ? list.map(r => `<li${isRecent ? ' class="rl"' : ''}><button data-r="${esc(r.id)}" aria-current="${r.id === cur}">${tag(r)}<span class="t">${esc(r.title)}</span><span class="n">${r.last_at ? ago(r.last_at) : ''}</span>${sub(r)}</button>${isRecent ? `<button class="del" data-del="${esc(r.id)}" aria-label="최근 기록에서 지우기">✕</button>` : ''}</li>`).join('')
      : `<li class="empty">${isRecent ? '아직 채팅을 친 방이 없어요. 방에서 메시지를 보내면 여기에 남아요' : '보이는 방이 없어요. 직접 만들어 보세요!'}</li>`)
    + (hid ? `<li class="empty">CP 차단으로 숨긴 방 ${hid}개</li>` : '');
  $('cpCount').textContent = cpBlocks.length || '';
}
$('chips').onclick = e => { const b = e.target.closest('[data-c]'); if (b) { filter = b.dataset.c; if (filter === '최근') refreshMe(); renderRooms(); } };
async function refreshMe() { try { const m = await api('/api/me'); recent = m.recent; renderRooms(); } catch { } }
$('rooms').onclick = async e => {
  const d = e.target.closest('[data-del]'), c = e.target.closest('[data-clear]'), b = e.target.closest('[data-r]');
  if (d) { await api('/api/recent', { method: 'DELETE', body: { roomId: d.dataset.del } }); recent = recent.filter(x => x.room_id !== d.dataset.del); renderRooms(); return; }
  if (c) { await api('/api/recent', { method: 'DELETE', body: {} }); recent = []; renderRooms(); return; }
  if (b) enter(b.dataset.r);
};

// ───── 채팅방 안 ─────
function enter(id) {
  const r = rooms.find(x => x.id === id) || recent.map(x => ({ id: x.room_id, title: x.title, cat: x.cat })).find(x => x.id === id);
  if (!r) return;
  cur = id; msgs = []; roomMe = null; online = 0; $('warn').textContent = '';
  $('app').dataset.v = 'detail';
  roomHeader(r); renderRooms(); renderMsgs(); updatePill(); connect();
}
function roomHeader(r) {
  $('rtitle').innerHTML = `${esc(r.title)}<small>#${esc(r.cat)}${r.cp_l ? ' · ' + esc(r.cp_l) + ' × ' + esc(r.cp_r) : ''} · 공개 대화 · 채팅은 24시간 뒤 삭제${online ? ' · 지금 ' + online + '명' : ''}</small>`;
}
function connect() {
  if (ws) { ws.onclose = null; ws.close(); }
  const id = cur;
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/rooms/${encodeURIComponent(id)}/ws?t=${encodeURIComponent(token)}`);
  ws.onmessage = e => {
    if (cur !== id) return;
    const d = JSON.parse(e.data);
    if (d.type === 'init') { roomMe = d.me; msgs = d.msgs; wsRetry = 0; updatePill(); renderMsgs(true); }
    if (d.type === 'msg') { msgs.push(d.msg); if (msgs.length > 300) msgs.shift(); renderMsgs(); }
    if (d.type === 'hide') { const m = msgs.find(x => x.id === d.id); if (m) { m.hidden = true; m.text = ''; renderMsgs(); } }
    if (d.type === 'error') $('warn').textContent = d.text;
    if (d.type === 'online') { online = d.n; const r = rooms.find(x => x.id === id); if (r) roomHeader(r); }
  };
  ws.onclose = () => { if (cur === id) setTimeout(() => { if (cur === id) connect(); }, Math.min(10000, 1000 * 2 ** wsRetry++)); };
}
const repBtn = (target) => reported.has(target) ? '<span style="font-size:11px;padding:0 5px">신고함</span>' : `<button data-rep="${esc(target)}">신고</button>`;
const blkBtn = (aid, nick) => blocks.has(aid) ? `<button data-unblk="${esc(aid)}" style="color:var(--main);font-weight:700">차단 취소</button>` : `<button data-blk="${esc(aid)}" data-nick="${esc(nick)}">차단</button>`;
function renderMsgs(toBottom) {
  const log = $('log'), near = toBottom || log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  if (!cur) return;
  const live = msgs.filter(m => Date.now() - m.at < DAY);
  log.innerHTML = live.length ? live.map(m => {
    const mine = roomMe && m.aid === roomMe.aid, t = `m:${cur}:${m.id}`;
    const cpx = !mine && cpText(m.text), bl = !mine && blocks.has(m.aid);
    const body = m.hidden ? '운영자가 가린 메시지예요' : cpx ? '차단한 CP 언급이 있어 가려진 메시지예요' : esc(m.text);
    return `<div class="msg${mine ? ' mine' : ''}${m.hidden || cpx ? ' hid' : ''}${bl ? ' blk' : ''}"><div class="who">${esc(m.nick)}${mine ? '' : repBtn(t) + blkBtn(m.aid, m.nick)}</div><div class="bub">${body}</div></div>`;
  }).join('') : '<div class="sys">아직 채팅이 없어요. 첫 메시지를 남겨 보세요</div>';
  if (near) log.scrollTop = log.scrollHeight;
}
setInterval(() => { if (cur) renderMsgs(); }, 60000); // 24시간 지난 메시지는 화면에서도 정리
$('f').onsubmit = e => {
  e.preventDefault(); const v = $('inp').value.trim(); $('warn').textContent = '';
  if (!v || !cur) return;
  const err = contactError(v); if (err) { $('warn').textContent = err; return; }
  if (!ws || ws.readyState !== 1) { $('warn').textContent = '연결 중이에요. 잠시 후 다시 보내 주세요.'; return; }
  ws.send(JSON.stringify({ type: 'send', text: v })); $('inp').value = '';
  setTimeout(refreshMe, 800);
};

// ───── 방 만들기 ─────
const charOpts = '<option value="">캐릭터 선택</option>' + UNITS.map(([u, cs]) => `<optgroup label="${esc(u)}">${cs.map(c => `<option>${esc(given(c))}</option>`).join('')}</optgroup>`).join('');
document.querySelectorAll('.cs').forEach(s => s.innerHTML = charOpts);
$('mc').innerHTML = CATS.map(c => `<option value="${c}">#${c}</option>`).join('');
$('mc').onchange = () => { $('mcp').hidden = $('mc').value !== 'CP'; };
$('makeBtn').onclick = () => { $('mkf').reset(); $('mcp').hidden = true; $('mkerr').textContent = ''; $('mk').showModal(); };
$('mkf').onsubmit = async e => {
  e.preventDefault();
  const title = $('mt').value.trim(), cat = $('mc').value, l = $('ml').value, r = $('mr').value;
  if (cat !== 'CP') { const hit = findCP(title); if (hit) { $('mkerr').textContent = `제목에 CP 언급(${hit})이 있어서 만들 수 없어요. CP 방은 카테고리를 #CP로 골라 주세요.`; return; } }
  try {
    const room = await api('/api/rooms', { method: 'POST', body: { title, cat, l, r } });
    rooms.unshift(room); $('mk').close(); filter = '전체'; enter(room.id);
  } catch (err) { $('mkerr').textContent = err.message; }
};

// ───── CP 차단 ─────
function renderBlocks() {
  $('blist').innerHTML = cpBlocks.map((b, i) => { const c = combos(b.l, b.r); return `<li><span>${esc(b.l)} × ${esc(b.r)}${b.rev ? ' (리버스 포함)' : ''}<small>${esc(c.slice(0, 4).join(', '))} 등 ${c.length}가지</small></span><button type="button" data-un="${i}">해제</button></li>`; }).join('') || '<li style="background:none;color:var(--mute)">아직 차단한 CP가 없어요</li>';
}
function preview() {
  const l = $('bl').value, r = $('br').value;
  if (!l || !r || l === r) { $('pv').textContent = ''; return; }
  const c = combos(l, r), rc = $('brev').checked ? combos(r, l) : [];
  $('pv').innerHTML = `같이 숨겨지는 표기 <b>${c.length + rc.length}가지</b><br>${esc(c.slice(0, 8).join(', '))} …${rc.length ? '<br>리버스: ' + esc(rc.slice(0, 6).join(', ')) + ' …' : ''}<br>띄어쓰기·x·×·/ 를 넣거나 초성으로 써도 숨겨져요`;
}
['bl', 'br', 'brev'].forEach(id => $(id).onchange = preview);
async function saveCp() { rebuild(); renderBlocks(); renderRooms(); renderMsgs(); renderQ(); renderQd(); await api('/api/prefs', { method: 'PUT', body: { cpBlocks } }).catch(() => { }); }
$('cpBtn').onclick = () => { $('cpf').reset(); $('cperr').textContent = ''; preview(); renderBlocks(); $('cp').showModal(); };
$('cpf').onsubmit = e => {
  e.preventDefault();
  const l = $('bl').value, r = $('br').value, rev = $('brev').checked;
  if (!l || !r) { $('cperr').textContent = '왼·오 캐릭터를 모두 골라 주세요.'; return; }
  if (l === r) { $('cperr').textContent = '서로 다른 캐릭터를 골라 주세요.'; return; }
  if (cpBlocks.some(b => b.l === l && b.r === r)) { $('cperr').textContent = '이미 차단한 CP예요.'; return; }
  cpBlocks.push({ l, r, rev }); $('cpf').reset(); preview(); $('cperr').textContent = ''; saveCp();
};
$('blist').onclick = e => { const b = e.target.closest('[data-un]'); if (b) { cpBlocks.splice(+b.dataset.un, 1); saveCp(); } };

// ───── 질문방 ─────
async function loadQs() { try { qs = await api('/api/questions'); renderQ(); } catch { } }
function sortedQs() {
  const open = qs.filter(q => !q.solved).sort((a, b) => b.at - a.at);
  const done = qs.filter(q => q.solved).sort((a, b) => a.solved_at - b.solved_at); // 방금 해결된 질문이 맨 아래
  return qf === '미해결' ? open : qf === '해결' ? [...done].reverse() : open.concat(done);
}
const badge = q => q.solved ? '<span class="tag" style="background:var(--greenSoft);color:var(--green)">해결</span>' : '<span class="tag" style="background:var(--orangeSoft);color:var(--orange)">미해결</span>';
function renderQ() {
  const open = qs.filter(q => !q.solved).length;
  $('openCnt').textContent = open || '';
  $('qchips').innerHTML = [['전체', qs.length], ['미해결', open], ['해결', qs.length - open]].map(([c, n]) => `<button data-q="${c}" aria-pressed="${c === qf}">${c} ${n}</button>`).join('');
  const list = sortedQs().filter(q => !cpText(q.title + ' ' + q.body));
  $('qlist').innerHTML = list.length ? list.map(q => `<li><button data-qid="${q.id}" aria-current="${q.id === qcur}" class="${q.solved ? 'done' : ''}">${badge(q)}<span class="t">${esc(q.title)}</span><span class="n">답변 ${q.answers}</span><span class="s">${esc(q.nick)}${q.mine ? ' (나)' : ''} · ${ago(q.at)}</span></button></li>`).join('') : '<li class="empty">질문이 없어요</li>';
}
async function openQ(id) { qcur = id; try { qdetail = await api('/api/questions/' + id); } catch (e) { qdetail = null; $('qwarn').textContent = e.message; } renderQ(); renderQd(); }
function renderQd() {
  const q = qdetail;
  $('ainp').disabled = $('asend').disabled = !q;
  if (!q) return;
  $('qtitle').innerHTML = `질문<small>${q.solved ? '해결된 질문이에요' : '답변을 기다리고 있어요'}</small>`;
  const qt = 'q:' + q.id;
  $('qbody').innerHTML = `<div class="q"><div class="meta">${badge(q)}<span>${esc(q.nick)}${q.mine ? ' (나)' : ''} · ${ago(q.at)}</span>${q.mine ? '' : reported.has(qt) ? '<span>신고함</span>' : `<button class="sm" data-rep="${qt}" style="min-height:24px;padding:0 6px;font-weight:500;color:var(--mute)">신고</button>`}</div><h3>${esc(q.title)}</h3><p>${esc(q.body)}</p>${q.mine ? (q.solved ? '<button class="reopen" id="reopen">해결 취소</button>' : '<button class="solve" id="solve">해결됐어요</button>') : ''}</div>
  <p class="ah">답변 ${q.answers.length}개</p>${q.answers.map(a => { const cpx = !a.mine && cpText(a.text), bl = !a.mine && blocks.has(a.aid); return `<div class="ans${cpx ? ' hid' : ''}${bl ? ' blk' : ''}"><div class="who">${esc(a.nick)}${a.mine ? ' (나)' : ''} · ${ago(a.at)}${a.mine ? '' : repBtn('a:' + a.id) + blkBtn(a.aid, a.nick)}</div><p>${cpx ? '차단한 CP 언급이 있어 가려진 답변이에요' : esc(a.text)}</p></div>`; }).join('') || '<div class="sys">아직 답변이 없어요. 첫 답변을 남겨 주세요</div>'}`;
  const s = $('solve'), ro = $('reopen');
  if (s) s.onclick = async () => { await api(`/api/questions/${q.id}/solve`, { method: 'POST', body: {} }); await loadQs(); openQ(q.id); };
  if (ro) ro.onclick = async () => { await api(`/api/questions/${q.id}/reopen`, { method: 'POST', body: {} }); await loadQs(); openQ(q.id); };
}
$('qchips').onclick = e => { const b = e.target.closest('[data-q]'); if (b) { qf = b.dataset.q; renderQ(); } };
$('qlist').onclick = e => { const b = e.target.closest('[data-qid]'); if (b) { $('qwarn').textContent = ''; $('app').dataset.v = 'detail'; openQ(+b.dataset.qid); $('qbody').scrollTop = 0; } };
$('askBtn').onclick = () => { $('askf').reset(); $('askerr').textContent = ''; $('ask').showModal(); };
$('askf').onsubmit = async e => {
  e.preventDefault();
  try {
    const { id } = await api('/api/questions', { method: 'POST', body: { title: $('qt').value, body: $('qb').value } });
    $('ask').close(); qf = '전체'; await loadQs(); $('app').dataset.v = 'detail'; openQ(id);
  } catch (err) { $('askerr').textContent = err.message; }
};
$('af').onsubmit = async e => {
  e.preventDefault(); const v = $('ainp').value.trim(); $('qwarn').textContent = '';
  if (!v || !qdetail) return;
  try { await api(`/api/questions/${qdetail.id}/answers`, { method: 'POST', body: { text: v } }); $('ainp').value = ''; await openQ(qdetail.id); loadQs(); $('qbody').scrollTop = $('qbody').scrollHeight; }
  catch (err) { $('qwarn').textContent = err.message; }
};

// ───── 신고 · 차단 (채팅과 질문방 공통) ─────
let pendRep = null, pendBlk = null;
function onAct(e) {
  const r = e.target.closest('[data-rep]'), b = e.target.closest('[data-blk]'), u = e.target.closest('[data-unblk]');
  if (u) { blocks.delete(u.dataset.unblk); reRender(); api('/api/blocks', { method: 'DELETE', body: { aid: u.dataset.unblk } }).catch(() => { }); return; }
  if (r) { pendRep = r.dataset.rep; $('reasons').innerHTML = REASONS.map((x, i) => `<label><input type="radio" name="why" value="${i}" ${i ? '' : 'checked'}> ${x}</label>`).join(''); $('rp').showModal(); }
  if (b) { pendBlk = b.dataset.blk; $('bkName').textContent = b.dataset.nick; $('bk').showModal(); }
}
const reRender = () => { if (tab === 'chat') renderMsgs(); else renderQd(); };
$('log').onclick = onAct; $('qbody').onclick = onAct;
$('bkf').onsubmit = e => { e.preventDefault(); $('bk').close(); if (!pendBlk) return; blocks.add(pendBlk); reRender(); api('/api/blocks', { method: 'POST', body: { aid: pendBlk } }).catch(() => { }); };
$('rpf').onsubmit = async e => {
  e.preventDefault(); $('rp').close();
  const why = document.querySelector('input[name=why]:checked');
  try { await api('/api/report', { method: 'POST', body: { target: pendRep, reason: REASONS[why ? +why.value : 0] } }); reported.add(pendRep); reRender(); }
  catch (err) { (tab === 'chat' ? $('warn') : $('qwarn')).textContent = err.message; }
};

// ───── 운영자 ─────
async function loadReports() {
  try {
    const { hot, low, limit } = await api('/api/admin/reports');
    $('modCnt').textContent = hot.length || '';
    $('mlist').innerHTML = hot.length ? hot.map(v => `<li><div class="meta"><span class="cnt">신고 ${v.count}건</span><span>${esc(v.place)}</span>${v.authorReports > 1 ? `<span>· 이 작성자의 신고된 글 ${v.authorReports}개</span>` : ''}</div><p><b style="font-size:12px;color:var(--mute)">신고된 내용</b><br>${esc(v.snapshot)}</p><div class="meta">신고 사유: ${Object.entries(v.reasons).map(([r, n]) => esc(r) + ' ' + n + '건').join(' · ')}</div><div class="acts2"><button class="hideb" data-mod="hide" data-t="${esc(v.target)}">글 가리기</button><button data-mod="ban" data-t="${esc(v.target)}">가리고 이용 정지</button><button data-mod="ok" data-t="${esc(v.target)}">문제 없음</button></div></li>`).join('') : '<li class="empty" style="border:0;background:none">확인할 신고가 없어요</li>';
    $('mlow').textContent = low ? `아직 기준(${limit}건) 미만인 신고 ${low}개가 있어요.` : '';
  } catch (e) { $('mlist').innerHTML = `<li class="empty">${esc(e.message)}</li>`; }
}
$('mlist').onclick = async e => {
  const b = e.target.closest('[data-mod]'); if (!b) return;
  if (b.dataset.mod === 'ban' && !confirm('이 글을 가리고 작성자의 이용을 정지할까요? 정지된 계정은 로그인과 채팅을 할 수 없어요.')) return;
  await api('/api/admin/resolve', { method: 'POST', body: { target: b.dataset.t, action: b.dataset.mod } }).catch(err => alert(err.message));
  loadReports();
};

// ───── 시작 ─────
renderChips(); updatePill();
if (token) start(); else showLogin();
