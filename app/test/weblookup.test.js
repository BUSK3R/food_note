'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../src/engine');
const { createAi } = require('../src/ai');

// fetch를 가짜 /responses 응답으로 바꿔 webLookup의 후보 검증만 시험한다 (네트워크 없음)
const ai = createAi({ BAZE_API_KEY: 'k', BAZE_BASE_URL: 'http://127.0.0.1:1', BAZE_MODEL: 'm' });
async function lookup(candidates, sources) {
  const real = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ output: [
      { type: 'web_search_call', action: { sources: sources.map((url) => ({ url })) } },
      { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ candidates }), annotations: [] }] },
    ] }),
  });
  try { return await ai.webLookup('삼겹살', '냉동'); } finally { global.fetch = real; }
}
const OFF = 'https://www.mfds.go.kr/brd/m_1256/view.do?seq=1';
const SHOP = 'https://www.ssg.com/item/itemView.ssg?itemId=1';
const BLOG = 'https://blog.example.com/pork';
const USDA = 'https://www.foodsafety.gov/food-safety-charts/cold-food-storage-charts';

test('공식 출처가 있으면 비공식보다 우선하고, 공식 중 가장 짧은 값을 쓴다', async () => {
  const r = await lookup([
    { days: 60, quote: '냉동 2개월', url: SHOP },
    { days: 90, quote: '냉동 3개월 이내', url: OFF },
    { days: 120, quote: '냉동 4개월', url: OFF + '&x=1' },
  ], [OFF, OFF + '&x=1', SHOP]);
  assert.equal(r.found, true);
  assert.equal(r.official, true);
  assert.equal(r.days, 90);
  assert.equal(r.sources[0].official, true);
});

test('한국 공식 > 해외 공식 > 비공식 순서로 쓴다', async () => {
  const kr = await lookup([{ days: 120, quote: '냉동 4개월', url: USDA }, { days: 240, quote: '냉동 8개월', url: OFF }], [USDA, OFF]);
  assert.equal(kr.days, 240); assert.equal(kr.overseas, false);
  const us = await lookup([{ days: 120, quote: 'freezer 4 months', url: USDA }, { days: 30, quote: '냉동 30일', url: SHOP }], [USDA, SHOP]);
  assert.equal(us.days, 120); assert.equal(us.official, true); assert.equal(us.overseas, true);
});

test('공식 값이 없을 때만 비공식 출처의 가장 짧은 값을 쓰고 비공식으로 표시', async () => {
  const r = await lookup([
    { days: 180, quote: '냉동 6개월', url: SHOP },
    { days: 60, quote: '냉동 2~4개월', url: BLOG },
  ], [SHOP, BLOG]);
  assert.equal(r.found, true);
  assert.equal(r.official, false);
  assert.equal(r.days, 60);
  assert.equal(r.sources[0].official, false);
});

test('검색이 가져오지 않은 URL, 문구와 안 맞는 일수, 추정 문구, 범위 밖 값은 버린다', async () => {
  const r = await lookup([
    { days: 30, quote: '냉동 30일', url: 'https://made-up.example.com/a' },      // 검색 결과에 없음
    { days: 14, quote: '냉장 3일, 냉동 2개월', url: BLOG },                       // 기간이 둘이고 일수가 둘 다와 다름
    { days: 14, quote: '돼지고기 냉동 보관 기준을 적용해 2주', url: OFF },         // 추정
    { days: 400, quote: '냉동 400일', url: SHOP },                               // 범위 밖
    { days: 7, quote: '', url: SHOP },                                          // 문구 없음
    { days: 30, quote: '냉동 상태로 오래 보관할 수 있습니다', url: SHOP },          // 기간 없음
  ], [BLOG, OFF, SHOP]);
  assert.equal(r.found, false);
});

test('문구에 기간이 하나(범위 포함)뿐이면 모델이 긴 쪽을 내도 코드가 가장 짧은 값으로 바로잡는다', async () => {
  const r = await lookup([{ days: 365, quote: 'Fresh pork | Chops | 4 to 12 months', url: OFF }], [OFF]);
  assert.equal(r.found, true);
  assert.equal(r.days, 120);
  const k = await lookup([{ days: 180, quote: '냉동 2~4개월', url: BLOG }], [BLOG]);
  assert.equal(k.days, 60);
});

test('영문 단위를 읽는다 (mo, weeks, days)', async () => {
  assert.equal((await lookup([{ days: 240, quote: 'Frozen pork | 8 to 10 mo |', url: OFF }], [OFF])).days, 240);
  assert.equal((await lookup([{ days: 14, quote: 'up to 2 weeks', url: OFF }], [OFF])).days, 14);
});

test('후보가 배열이 아니거나 비어 있으면 못 찾음', async () => {
  assert.equal((await lookup([], [OFF])).found, false);
  assert.equal((await lookup(undefined, [OFF])).found, false);
});

test('applyWebEstimate: 비공식 출처는 출처 문구와 경고로 구분된다', () => {
  const unk = E.computeExpiry({ basisDate: '2026-12-01', basisKind: '구입일', storage: '냉동', wasThawed: false }, null, {});
  const off = E.applyWebEstimate(unk, { days: 90, basisDate: '2026-12-01', official: true });
  const non = E.applyWebEstimate(unk, { days: 90, basisDate: '2026-12-01', official: false });
  assert.ok(off.source.text.includes('공식 기관'));
  assert.ok(non.source.text.includes('비공식'));
  assert.equal(non.source.official, false);
  assert.ok(non.warnings.some((w) => w.includes('비공식 출처')));
});
