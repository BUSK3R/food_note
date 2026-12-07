// LLM 연동 (Baze). 기한 계산에는 관여하지 않는다. 입력은 엔진이 계산한 결과만 사용.
// 주의: Baze API 사양은 공식 문서로 확인되지 않았다. OpenAI 호환 chat/completions 형태를 가정하고,
// 엔드포인트와 모델 ID는 .env로 받는다 (BAZE_BASE_URL, BAZE_MODEL).
'use strict';
const { guardResponse, FIXED_UNKNOWN } = require('./guard');
const { REASON_TEXT } = require('./engine');

// ---- 웹 검색 후보 검증 (순수 함수: 네트워크 없음)
const OFFICIAL_HOSTS = [/\.go\.kr$/, /(^|\.)usda\.gov$/, /(^|\.)fda\.gov$/, /(^|\.)foodsafety\.gov$/];
function normUrl(u) {
  try {
    const x = new URL(String(u));
    x.hash = '';
    x.searchParams.delete('utm_source');
    return x.toString().replace(/\/$/, '');
  } catch { return ''; }
}
function isOfficialUrl(u) {
  try { const h = new URL(String(u)).hostname.toLowerCase(); return OFFICIAL_HOSTS.some((re) => re.test(h)); } catch { return false; }
}
/** 출처 등급: 0 한국 공식 기관, 1 해외 공식 기관, 2 비공식 */
function sourceRank(u) {
  if (!isOfficialUrl(u)) return 2;
  return /\.go\.kr$/.test(new URL(String(u)).hostname.toLowerCase()) ? 0 : 1;
}
/**
 * 문구에 적힌 기간을 일 수로 환산한다. 기간 표현 하나(범위면 양 끝)마다 한 묶음으로 돌려준다.
 * 한글(일·주·개월·년·시간)과 영문(day·week·month·mo·year·hour) 단위를 읽는다.
 */
function durationsInQuote(quote) {
  const groups = [];
  const re = /(\d+(?:\.\d+)?)\s*(?:(?:[~\-–]|to)\s*(\d+(?:\.\d+)?))?\s*(주일|일|주|개월|달|년|시간|days?|weeks?|months?|mo|years?|yrs?|hours?|hrs?)(?![a-z])/gi;
  let m;
  while ((m = re.exec(String(quote || '')))) {
    const u = m[3].toLowerCase();
    const unit = /^(주일|주|week)/.test(u) ? 7 : /^(개월|달|month|mo)/.test(u) ? 30 : /^(년|year|yr)/.test(u) ? 365 : /^(시간|hour|hr)/.test(u) ? 1 / 24 : 1;
    const days = [m[1], m[2]].filter(Boolean).map((n) => Math.floor(Number(n) * unit)).filter((d) => d >= 1);
    if (days.length) groups.push(days);
  }
  return groups;
}
const INFERRED = /추정|가정|적용해|유추|대략|아마|찾지 못|확인되지 않|확인할 수 없/;
function pickWebCandidate(list, retrieved) {
  const none = { found: false, days: null, text: '', sources: [], official: false, overseas: false };
  if (!Array.isArray(list)) return none;
  const valid = [];
  for (const c of list) {
    if (!c || !Number.isInteger(c.days) || c.days < 1 || c.days > 365) continue;
    const quote = typeof c.quote === 'string' ? c.quote.trim() : '';
    const url = normUrl(c.url);
    if (!quote || !url || !retrieved.has(url) || INFERRED.test(quote)) continue;
    // 모델이 낸 일수가 문구에 적힌 기간과 같아야 한다. 문구에 기간이 하나(범위 포함)뿐이면 코드가 가장 짧은 값으로 바로잡는다.
    const groups = durationsInQuote(quote);
    const all = new Set(groups.flat());
    let days = c.days;
    if (!all.has(days)) {
      if (groups.length !== 1) continue;
      days = Math.min(...groups[0]);
    }
    valid.push({ days, quote, url, rank: sourceRank(url) });
  }
  if (!valid.length) return none;
  // 한국 공식 > 해외 공식 > 비공식. 가장 높은 등급이 하나라도 있으면 그 등급 안에서 가장 짧은 값을 쓴다.
  const top = Math.min(...valid.map((v) => v.rank));
  const best = valid.filter((v) => v.rank === top).sort((a, b) => a.days - b.days)[0];
  const official = best.rank < 2;
  return {
    found: true, days: best.days, text: best.quote, official, overseas: best.rank === 1,
    sources: [{ title: new URL(best.url).hostname, url: best.url, official, overseas: best.rank === 1 }],
  };
}

function createAi(env = process.env) {
  const key = env.BAZE_API_KEY;
  const base = env.BAZE_BASE_URL;
  const model = env.BAZE_MODEL;
  if (!key || !base || !model) throw new Error('BAZE_API_KEY / BAZE_BASE_URL / BAZE_MODEL 필요');

  async function chat(system, user) {
    const r = await fetch(`${base.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model, temperature: 0.3, max_tokens: 1500,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      }),
    });
    if (!r.ok) throw new Error(`Baze 응답 오류 ${r.status}`);
    const data = await r.json();
    return data.choices?.[0]?.message?.content ?? '';
  }

  // LLM에 넘기는 식재료 정보: 코드가 계산한 값과 근거 행 ID만
  function facts(f) {
    return {
      이름: f.name,
      보관상태: f.storage,
      기한: f.expiry.status === 'ok' ? f.expiry.expiryDate : '확인 필요',
      남은일수: f.daysLeft,
      출처: f.expiry.source ? f.expiry.source.text : null,
      근거행ID: f.expiry.source && f.expiry.source.typeId ? f.expiry.source.typeId : null,
      확인필요_사유: f.expiry.reason ? REASON_TEXT[f.expiry.reason] : null,
      기산일: `${f.basisKind} ${f.basisDate}`,
    };
  }

  const SYSTEM = [
    '당신은 식재료 소비기한 앱의 보조 도우미입니다.',
    '규칙: 1) 제공된 JSON의 기한·날짜·일수만 인용하고 새 숫자를 만들거나 바꾸지 않는다.',
    '2) "안전하다", "먹어도 된다" 같은 단정을 하지 않는다.',
    '3) 근거가 없거나 기한이 "확인 필요"이면 그렇게만 말하고 추정하지 않는다.',
    '4) 조리 후 보관 기한, 해동·개봉 후 기한을 말하지 않는다.',
    '5) 한국어로 간결하게 답한다.',
  ].join('\n');

  // 응답에서 첫 JSON 객체를 꺼낸다 (코드펜스/설명이 섞여도 처리)
  function parseJson(text) {
    const m = /\{[\s\S]*\}/.exec(String(text || ''));
    if (!m) return null;
    try { return JSON.parse(m[0]); } catch { return null; }
  }

  async function webLookupOnce(name, storage) {
    const webModel = env.BAZE_WEB_MODEL || 'gpt-5.4-mini';
    const r = await fetch(`${base.replace(/\/$/, '')}/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(60000),
      body: JSON.stringify({
        model: webModel,
        max_output_tokens: 3000,
        include: ['web_search_call.action.sources'],
        tools: [{ type: 'web_search', user_location: { type: 'approximate', country: 'KR' } }],
        instructions: [
          '식재료를 주어진 보관 상태로 보관할 때의 보관 가능 기간(소비기한 참고)을 웹에서 찾는다.',
          '검색어를 바꿔 3번 이상 검색한다. 먼저 식품의약품안전처·식품안전나라·농림축산식품부·농촌진흥청 등 한국 공식 기관, 다음으로 해외 공식 기관(USDA 등)을 찾는다.',
          '공식 기관 자료에 값이 없으면 식품회사, 정육업체, 쇼핑몰, 요리·식재료 정보 사이트에서도 찾는다. 비공식 출처도 후보에 넣되 출처에 실제로 적힌 문구만 쓴다.',
          '보관 상태가 해동이면 "해동 후" 보관 기간만 해당한다. 냉동 보관 기간은 해동 값이 아니다. 주어진 보관 상태와 다른 상태의 기간은 후보에 넣지 않는다. 해동하는 데 걸리는 시간(예: 냉장 해동 12시간)은 보관 기간이 아니다.',
          '식재료와 같은 식품·부위의 기간만 쓴다. 다진 것·가공품·조리식품의 값을 원물에 쓰지 않는다.',
          '찾은 후보를 최대 6개까지 모두 나열한다. quote에는 그 페이지에 적힌 기간 문구를 그대로 옮긴다(추정·요약·환산 금지). days는 quote의 기간을 일 수로 환산한 정수이며 범위면 짧은 값이다(1개월=30일). url은 검색 결과에 나온 그 페이지 주소다.',
          '출처에 적히지 않은 값을 다른 식재료(예: 돼지고기 일반)에서 가져와 적용하지 않는다. 후보가 없으면 빈 배열이다.',
          '반드시 JSON만 출력한다: {"candidates":[{"days": 정수, "quote": "출처 문구", "url": "페이지 URL"}]}',
        ].join('\n'),
        input: `식재료: ${name}\n보관 상태: ${storage}`,
      }),
    });
    if (!r.ok) throw new Error(`웹 검색 응답 오류 ${r.status}`);
    const data = await r.json();
    const msg = (data.output || []).find((o) => o.type === 'message');
    const part = msg && (msg.content || []).find((c) => c.type === 'output_text');
    const parsed = parseJson(part ? part.text : '');
    // 검색이 실제로 가져온 URL 목록(인용 + 검색 호출 소스). 모델이 적은 url이 여기에 없으면 지어낸 것으로 보고 버린다.
    const retrieved = new Set();
    for (const o of data.output || []) {
      if (o.type === 'web_search_call') for (const x of (o.action && o.action.sources) || []) if (x.url) retrieved.add(normUrl(x.url));
    }
    for (const an of (part && part.annotations) || []) if (an.type === 'url_citation' && an.url) retrieved.add(normUrl(an.url));
    return pickWebCandidate(parsed && parsed.candidates, retrieved);
  }

  return {
    /**
     * 품목 후보 추천. AI는 "자료에 있는 행의 id"만 고를 수 있고, 기한 값은 다루지 않는다.
     * search(q, limit): 보관 조건이 반영된 코드 검색. 반환 행 중 풀에 없는 id는 버린다.
     */
    async suggest(name, storage, search) {
      // 1) 코드 검색으로 후보 풀 만들기. 이름 자체 + AI가 제안한 일반 분류 키워드
      const pool = new Map();
      const add = (rows) => rows.forEach((r) => pool.size < 50 && !pool.has(r.id) && pool.set(r.id, r));
      add(search(name, 30));
      try {
        const kw = parseJson(await chat(
          '식품 소비기한 자료(식품공전 분류) 검색용 키워드를 만드는 도우미입니다. JSON만 출력합니다.',
          `식재료 이름: "${name}"\n이 식재료가 자료의 "품목" 칸에 어떤 일반 명칭으로 적혀 있을 수 있는지, 짧은 한국어 키워드 최대 4개를 {"keywords":["..."]} 형식으로 답하세요. 예: 삼겹살 → {"keywords":["돼지고기","포장육"]}`,
        ));
        for (const k of (kw && Array.isArray(kw.keywords) ? kw.keywords : []).slice(0, 4)) {
          if (typeof k === 'string' && k.trim()) add(search(k.trim(), 15));
        }
      } catch { /* 키워드 단계 실패 시 이름 검색 결과만 사용 */ }
      if (!pool.size) return [];

      // 2) 풀에서 최대 2개 선택. 숫자(기한)는 보여 주지 않는다.
      const lines = [...pool.values()].map((r) => `${r.id} | 분류:${r.category}>${r.section} | ${r.item || '(품목 없음)'} | ${r.experiment} | 보관:${r.storage || '미표기'} | ${String(r.description || '').slice(0, 60)}`).join('\n');
      const pick = parseJson(await chat(
        '식재료와 가장 가까운 자료 행을 고르는 도우미입니다. 반드시 목록에 있는 id만 고르고, JSON만 출력합니다. 확실히 비슷한 행이 없으면 빈 배열을 답합니다.',
        `식재료: "${name}" (현재 보관: ${storage})\n후보 목록(id | 분류 | 품목 | 구분 | 보관 | 설명):\n${lines}\n\n가장 가까운 행을 최대 2개 {"ids":[id, id]} 형식으로 답하세요. 선택 기준: (1) 식재료가 원료 그대로의 이름(예: 삼겹살, 우유, 두부, 사과)이면 해당 원료·기본 제품 행(예: 포장육, 우유류)을 우선하고, 이름에 명시되지 않았다면 양념육·베이컨·캔디·빵·잼·조리식품·신선편의식품 같은 가공품 행은 고르지 않습니다. (2) 같은 품목이면 구분이 "실측"인 행을 우선합니다. (3) 보관 조건이 현재 보관과 맞는 행을 우선합니다. (4) 마땅한 행이 없으면 빈 배열을 답합니다.`,
      ));
      const ids = pick && Array.isArray(pick.ids) ? pick.ids : [];
      const out = [];
      for (const id of ids) {
        const row = pool.get(Number(id));
        if (row && !out.includes(row)) out.push(row);
        if (out.length === 2) break;
      }
      return out;
    },

    /**
     * 참고용 웹 검색. 근거 자료(협회 보고서)에 기한이 없는 식재료에서만 호출한다.
     * 모델은 "출처에 적힌 문구(quote) + 일수 + URL" 후보만 돌려주고, 어떤 후보를 쓸지는 코드가 정한다.
     *  - URL이 검색이 실제로 가져온 목록에 있어야 하고, 문구에 근거 없이 추정한 표현이 없어야 하며,
     *    일수가 문구에 적힌 기간과 일치해야 한다(모델이 문구와 다른 숫자를 내면 버림).
     *  - 공식 기관 출처(.go.kr 등)가 있으면 그 중 가장 짧은 값, 없을 때만 비공식 출처 중 가장 짧은 값을 쓴다.
     * Responses API + web_search 는 OpenAI 모델에서만 동작 (Baze의 Claude 모델은 검색 도구를 무시함).
     */
    async webLookup(name, storage) {
      // 검색 결과가 호출마다 달라 한 번 비면 한 번 더 시도한다
      const first = await webLookupOnce(name, storage);
      return first.found ? first : webLookupOnce(name, storage);
    },

    async recipe(foods, today) {
      const data = foods.map(facts);
      const text = await chat(
        `${SYSTEM}\n레시피를 제안하되 기한이 임박한 식재료를 우선 사용한다. 날짜나 일수는 쓰지 않는다.`,
        `오늘: ${today}\n식재료:\n${JSON.stringify(data, null, 1)}\n위 식재료로 만들 수 있는 요리 1~2가지를 재료와 순서로 제안해 주세요.`,
      );
      const g = guardResponse(text, foods, today);
      return { text: g.text, guarded: !g.ok, reason: g.reason || null };
    },

    async ask(question, food, today) {
      // 근거 없으면 LLM을 호출하지 않고 고정 문구 (AC-7)
      if (!food || food.expiry.status !== 'ok') {
        const why = food && food.reasonText ? `\n(${food.reasonText})` : '';
        return { text: FIXED_UNKNOWN + why, guarded: true, reason: 'no_basis' };
      }
      const text = await chat(
        `${SYSTEM}\n질문에 답하되 기한은 JSON의 값만 인용한다. 섭취 가능 여부는 판단하지 않는다고 안내한다.`,
        `오늘: ${today}\n식재료 정보:\n${JSON.stringify(facts(food), null, 1)}\n질문: ${question}`,
      );
      const g = guardResponse(text, [food], today);
      return { text: g.text, guarded: !g.ok, reason: g.reason || null };
    },
  };
}

module.exports = { createAi };
