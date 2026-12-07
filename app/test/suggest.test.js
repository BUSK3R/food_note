'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, loadReferenceIfEmpty } = require('../src/db');
const { createApp } = require('../src/server');
const { createAi } = require('../src/ai');

const env = { BAZE_API_KEY: 'k', BAZE_BASE_URL: 'http://x.invalid/v1', BAZE_MODEL: 'm' };
const realFetch = global.fetch;
const reply = (content) => ({ ok: true, json: async () => ({ choices: [{ message: { content } }] }) });

test.afterEach(() => { global.fetch = realFetch; });

function mkSearch(db) {
  const rows = db.prepare('SELECT * FROM reference_values').all();
  return (q, n) => rows.filter((r) => `${r.item} ${r.description}`.includes(q)).slice(0, n);
}

test('suggest: AI가 고른 id만 반환하고 최대 2개, 풀에 없는 id는 버린다', async () => {
  const db = openDb(':memory:'); loadReferenceIfEmpty(db);
  const search = mkSearch(db);
  const pork = search('돼지고기', 5);
  let call = 0;
  global.fetch = async () => reply(++call === 1
    ? '{"keywords":["돼지고기"]}'
    : `{"ids":[${pork[0].id}, 999999, ${pork[1].id}, ${pork[2].id}]}`); // 999999는 풀에 없음, 3개째는 초과
  const out = await createAi(env).suggest('삼겹살', '냉장', search);
  assert.deepEqual(out.map((r) => r.id), [pork[0].id, pork[1].id]);
});

test('suggest: 응답이 JSON이 아니면 빈 목록(임의 선택 안 함)', async () => {
  const db = openDb(':memory:'); loadReferenceIfEmpty(db);
  global.fetch = async () => reply('잘 모르겠어요');
  const out = await createAi(env).suggest('돼지고기', '냉장', mkSearch(db));
  assert.deepEqual(out, []);
});

test('suggest: 후보 풀이 비면 LLM 선택 호출 없이 빈 목록', async () => {
  const db = openDb(':memory:'); loadReferenceIfEmpty(db);
  let calls = 0;
  global.fetch = async () => { calls++; return reply('{"keywords":[]}'); };
  const out = await createAi(env).suggest('zzzz없는품목', '냉장', mkSearch(db));
  assert.deepEqual(out, []);
  assert.equal(calls, 1); // 키워드 단계만
});

test('라우트: AI 없으면 코드 검색 상위 2개로 폴백', async () => {
  const db = openDb(':memory:'); loadReferenceIfEmpty(db);
  const s = createApp(db, {}).listen(0);
  const r = await (await fetch(`http://127.0.0.1:${s.address().port}/api/reference/suggest?name=${encodeURIComponent('두부')}&storage=${encodeURIComponent('냉장')}`)).json();
  s.close();
  assert.equal(r.ai, false);
  assert.ok(r.candidates.length > 0 && r.candidates.length <= 2);
});

test('라우트: AI 오류 시에도 폴백', async () => {
  const db = openDb(':memory:'); loadReferenceIfEmpty(db);
  const s = createApp(db, { ai: { suggest: async () => { throw new Error('boom'); } } }).listen(0);
  const r = await (await fetch(`http://127.0.0.1:${s.address().port}/api/reference/suggest?name=${encodeURIComponent('두부')}`)).json();
  s.close();
  assert.equal(r.ai, false);
  assert.ok(r.candidates.length > 0);
});
