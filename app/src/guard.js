// LLM 응답 후처리: 단정 표현 차단, 입력에 없는 날짜/기간 폐기 (P1, P4, AC-5, AC-6).
'use strict';

const FIXED_UNKNOWN = '자료에서 근거를 찾지 못해 확인 필요입니다. 포장지 표기를 확인하세요.';
const DISCLAIMER = '※ 참고용 정보이며 섭취 여부의 판단을 대신하지 않습니다. 기한이 지났거나 상태가 의심되면 섭취하지 마세요.';

const ASSERTIONS = [
  /안전(합니다|해요|하다|해서|하니|함)/, /문제\s*없/, /먹어도\s*(됩니다|돼요|된다|괜찮)/, /드셔도\s*(됩니다|돼요|괜찮)/,
  /섭취\s*(해도|하셔도)\s*(됩니다|돼요|괜찮|무방)/, /상하지\s*않/, /걱정\s*(마|없)/, /괜찮(습니다|아요|다)/,
];

function containsAssertion(text) {
  return ASSERTIONS.some((re) => re.test(text));
}

// 응답에서 날짜(YYYY-MM-DD, M월 D일)와 "N일/N개월/D-N" 기간 표현 추출
function extractTemporal(text) {
  const out = [];
  for (const m of text.matchAll(/\d{4}-\d{2}-\d{2}/g)) out.push(m[0]);
  for (const m of text.matchAll(/\d{1,2}\s*월\s*\d{1,2}\s*일/g)) out.push(m[0].replace(/\s/g, ''));
  for (const m of text.matchAll(/D[-+]\d+/gi)) out.push(m[0].toUpperCase());
  const stripped = text.replace(/\d{1,2}\s*월\s*\d{1,2}\s*일/g, ' ');
  for (const m of stripped.matchAll(/(\d+)\s*(일|개월|주)/g)) out.push(`${m[1]}${m[2]}`);
  return out;
}

// 입력 데이터에서 허용되는 날짜/기간 토큰 집합
function allowedTemporal(foods) {
  const set = new Set();
  const addDate = (s) => {
    if (!s) return;
    set.add(s);
    const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(s);
    if (m) set.add(`${Number(m[1])}월${Number(m[2])}일`);
  };
  for (const f of foods) {
    addDate(f.basisDate); addDate(f.packageExpiry); addDate(f.expiry && f.expiry.expiryDate);
    if (f.daysLeft !== null && f.daysLeft !== undefined) {
      set.add(`${Math.abs(f.daysLeft)}일`);
      set.add(f.daysLeft < 0 ? `D+${-f.daysLeft}` : f.daysLeft === 0 ? 'D-DAY' : `D-${f.daysLeft}`);
    }
    const rv = f.reference && /^([\d,]+)\s*(일|개월|시간)$/.exec(f.reference.reference_value || '');
    if (rv) set.add(`${rv[1].replace(/,/g, '')}${rv[2]}`);
  }
  return set;
}

/**
 * @returns {{ok:boolean, text:string, reason?:string}}
 * ok=false 이면 text는 대체 고정 문구.
 */
function guardResponse(text, foods, todayStr) {
  const t = String(text || '').trim();
  if (!t) return { ok: false, text: FIXED_UNKNOWN, reason: 'empty' };
  if (containsAssertion(t)) {
    return { ok: false, text: `먹어도 되는지는 이 앱이 판단하지 않습니다. 화면에 표시된 기한과 근거를 확인하고, 포장지 표기와 보관 상태를 직접 확인하세요.\n${DISCLAIMER}`, reason: 'assertion' };
  }
  const allowed = allowedTemporal(foods);
  if (todayStr) { allowed.add(todayStr); }
  const bad = extractTemporal(t).filter((x) => !allowed.has(x));
  if (bad.length) {
    return { ok: false, text: `응답에 근거 데이터와 다른 날짜/기간(${[...new Set(bad)].join(', ')})이 포함되어 폐기했습니다. 화면에 표시된 기한을 확인하세요.`, reason: 'temporal_mismatch', bad };
  }
  return { ok: true, text: `${t}\n\n${DISCLAIMER}` };
}

module.exports = { FIXED_UNKNOWN, DISCLAIMER, containsAssertion, extractTemporal, allowedTemporal, guardResponse };
