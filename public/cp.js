// 캐릭터 목록 + CP 표기(줄임말·초성) 인식. 서버와 화면이 같이 씀
export const UNITS = [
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
export const given = n => n.includes(' ') ? n.split(' ').pop() : n;
export const ALL_CHARS = UNITS.flatMap(([, cs]) => cs.map(given));

const EXTRA = { 'HiMERU': ['히메루', '메루'] };
const CHO = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
const cho = w => { let o = ''; for (const c of w) { const k = c.charCodeAt(0) - 0xAC00; if (k < 0 || k > 11171) return null; o += CHO[k / 588 | 0]; } return o; };
const CHO_SKIP = new Set(['ㅇㅋ', 'ㄱㅅ', 'ㅈㅅ', 'ㅎㅇ', 'ㄹㅇ', 'ㅇㄷ', 'ㄴㄴ']);
const two = w => { const ch = [...w]; return ch.length >= 3 ? ch.slice(0, 2).join('') : null; };

// 한 캐릭터를 부르는 여러 표기: 이름, 성, 앞 두 글자, 성+이름, 초성
export function aliases(name) {
  const g = given(name), f = FAM[g], s = new Set([g, two(g)]);
  if (f) { s.add(f + g); if (famCount[f] === 1) { s.add(f); s.add(two(f)); } } // 형제처럼 성이 같으면 성만으로는 안 잡음
  (EXTRA[g] || []).forEach(a => s.add(a));
  [...s].forEach(a => { if (!a || [...a].length < 2) return; const c = cho(a); if (c && !CHO_SKIP.has(c) && !/^(.)\1+$/.test(c)) s.add(c); });
  return [...s].filter(Boolean).sort((a, b) => b.length - a.length);
}
const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SEP = '\\s*(?:[x×X*/&＆+]|와|랑|하고)?\\s*';
export function combos(l, r) { const o = []; aliases(l).forEach(a => aliases(r).forEach(b => o.push(a + b))); return [...new Set(o)].sort((a, b) => a.length - b.length); }
export function blockRe(b) {
  const L = aliases(b.l).map(reEsc).join('|'), R = aliases(b.r).map(reEsc).join('|');
  const p = [`(?:${L})${SEP}(?:${R})`]; if (b.rev) p.push(`(?:${R})${SEP}(?:${L})`);
  return new RegExp(p.join('|'), 'i');
}

// 제목 속 CP 언급: 서로 다른 두 캐릭터 이름이 붙어 있거나 x·×·/ 등으로 이어진 경우
const OWN = {};
ALL_CHARS.forEach(g => aliases(g).forEach(a => { const k = a.toLowerCase(); (OWN[k] || (OWN[k] = new Set())).add(g); }));
const ALLA = Object.keys(OWN).sort((a, b) => b.length - a.length).map(reEsc).join('|');
const pairRe = new RegExp(`(${ALLA})(?:\\s*[x×X*/&＆+]\\s*)?(${ALLA})`, 'gi');
export function findCP(t) {
  const w = t.match(/cp|커플링|컾/i); if (w) return w[0];
  for (const m of t.matchAll(pairRe)) { const A = OWN[m[1].toLowerCase()], B = OWN[m[2].toLowerCase()]; if (A && B && [...A].some(x => [...B].some(y => x !== y))) return m[0]; }
  return null;
}

// 공통 글 검사: 연락처 차단, 욕설 가리기
const CONTACT = /(01[016789][-\s.]?\d{3,4}[-\s.]?\d{4})|(카톡|카카오\s*아이디|오픈\s*채팅|open\.kakao|텔레그램|텔레\s*아이디|라인\s*아이디|디스코드\s*아이디)/i;
const BANNED = ['시발', '씨발', '병신', '조건만남', '섹스'];
export const contactError = v => CONTACT.test(v) ? '전화번호나 메신저 연락처는 보낼 수 없어요. 트위터(X) @아이디는 올릴 수 있어요.' : '';
export const clean = t => { BANNED.forEach(w => { t = t.split(w).join('*'.repeat(w.length)); }); return t; };
export const CATS = ['잡담', '트친사귀기', 'CP'];
