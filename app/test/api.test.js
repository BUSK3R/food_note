'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, loadReferenceIfEmpty } = require('../src/db');
const { createApp, todayStr } = require('../src/server');

let server, base;
let webFound = false; // 웹 검색 목: 기본은 못 찾음
test.before(async () => {
  const db = openDb(':memory:');
  assert.equal(loadReferenceIfEmpty(db), 2037);
  // AI 목: LLM 없이 고정 응답 → 후처리 경로 검증
  const ai = { ask: async () => ({ text: 'mock' }), recipe: async () => ({ text: 'mock' }), webLookup: async () => !webFound ? { found: false, days: null, text: '', sources: [] } : ({ found: true, days: 4, text: '냉장 3~5일', sources: [{ title: 't', url: 'https://example.go.kr' }] }) };
  server = createApp(db, { ai }).listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const j = async (path, method = 'GET', body) => {
  const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json() };
};

test('자료 적재 2037행, 검색', async () => {
  const { data } = await j('/api/reference/search?q=' + encodeURIComponent('돼지고기'));
  assert.ok(data.length > 0);
  assert.ok(data.some((r) => r.type_id === '17-9-2'));
});

test('AC-3/AC-10: 품목 미선택 등록 → 확인 필요', async () => {
  const { status, data } = await j('/api/foods', 'POST', { name: '삼겹살', basisDate: todayStr(), basisKind: '구입일', storage: '냉동' });
  assert.equal(status, 201);
  assert.equal(data.expiry.status, 'unknown');
  assert.ok(data.expiry.warnings.some((w) => w.includes('구입일')));
});

test('AC-2/AC-4/AC-9: 참고값 산정 → 냉동 전환 불일치 → 해동 확인 필요, 이력 기록', async () => {
  const ref = (await j('/api/reference/search?q=' + encodeURIComponent('돼지고기'))).data.find((r) => r.type_id === '17-9-2');
  const created = (await j('/api/foods', 'POST', { name: '양념돼지고기', basisDate: '2026-12-01', basisKind: '제조일', storage: '냉장', referenceId: ref.id })).data;
  assert.equal(created.expiry.expiryDate, '2026-12-16');
  assert.equal(created.expiry.source.typeId, '17-9-2');

  const frozen = (await j(`/api/foods/${created.id}/storage`, 'POST', { to: '냉동' })).data;
  assert.equal(frozen.expiry.reason, 'storage_mismatch');

  const thawed = (await j(`/api/foods/${created.id}/storage`, 'POST', { to: '냉장' })).data; // 냉동→냉장 = 해동
  assert.equal(thawed.storage, '해동');
  assert.equal(thawed.expiry.reason, 'thaw_unverified');
  assert.equal(thawed.history.length, 2);
});

test('AC-1: 포장지 기한 우선', async () => {
  const { data } = await j('/api/foods', 'POST', { name: '두부', basisDate: '2026-12-01', basisKind: '제조일', packageExpiry: '2026-12-09' });
  assert.equal(data.expiry.expiryDate, '2026-12-09');
  assert.equal(data.expiry.source.text, '포장지 표기');
});

test('입력 검증', async () => {
  assert.equal((await j('/api/foods', 'POST', { name: '', basisDate: 'x', basisKind: '기타' })).status, 400);
});

test('AC-7: 근거 없는 식재료 질문은 LLM 없이 고정 문구 (실 ai 모듈)', async () => {
  const { createAi } = require('../src/ai');
  const real = createAi({ BAZE_API_KEY: 'k', BAZE_BASE_URL: 'http://127.0.0.1:1', BAZE_MODEL: 'm' });
  const r = await real.ask('먹어도 돼?', { expiry: { status: 'unknown' }, reasonText: '자료에서 매칭된 품목이 없습니다.' }, '2026-12-02');
  assert.ok(r.text.includes('확인 필요'));
  assert.equal(r.reason, 'no_basis');
});

test('웹 검색: 근거 없는 식재료만 허용, 웹 출처 표시, 기한 있으면 409', async () => {
  webFound = true;
  const none = await j('/api/foods', 'POST', { name: '삼겹살', basisDate: todayStr(), basisKind: '구입일', storage: '냉동' });
  const w = await j(`/api/foods/${none.data.id}/web-reference`, 'POST');
  assert.equal(w.status, 200);
  assert.equal(w.data.found, true);
  assert.ok(w.data.notice.includes('협회 자료가 아닌'));
  const E = require('../src/engine');
  assert.equal(w.data.food.expiry.source.kind, 'web');
  assert.equal(w.data.food.expiry.expiryDate, E.formatDate(E.addDays(E.parseDate(todayStr()), 4)));
  assert.ok(w.data.food.expiry.warnings.some((x) => x.includes('협회 자료가 아닌')));
  const pk = await j('/api/foods', 'POST', { name: '우유', basisDate: todayStr(), basisKind: '구입일', storage: '냉장', packageExpiry: '2099-01-01' });
  assert.equal((await j(`/api/foods/${pk.data.id}/web-reference`, 'POST')).status, 409);
  assert.equal((await j('/api/foods/999999/web-reference', 'POST')).status, 404);
  webFound = false;
});

test('보관 상태 변경 시 기한을 못 구하면 새 상태 기준으로 웹 검색을 자동 실행', async () => {
  const f = await j('/api/foods', 'POST', { name: '두부', basisDate: todayStr(), basisKind: '구입일', storage: '냉장' });
  // 검색 결과 없음 → 확인 필요 유지, 검색은 시도됨
  let r = await j(`/api/foods/${f.data.id}/storage`, 'POST', { to: '냉동' });
  assert.equal(r.data.webSearched, true);
  assert.equal(r.data.expiry.status, 'unknown');
  // 검색 결과 있음 → 해동으로 바꾸면 자동 적용(해동일부터 계산), 이력 라벨도 갱신
  webFound = true;
  r = await j(`/api/foods/${f.data.id}/storage`, 'POST', { to: '해동' });
  assert.equal(r.data.webSearched, true);
  assert.equal(r.data.expiry.source.kind, 'web');
  assert.ok(r.data.history[0].reason.includes('인터넷 검색'));
  webFound = false;
  // 근거(포장지 기한)가 있으면 자동 검색하지 않는다
  const pk = await j('/api/foods', 'POST', { name: '요거트', basisDate: todayStr(), basisKind: '구입일', storage: '냉장', packageExpiry: '2099-01-01' });
  r = await j(`/api/foods/${pk.data.id}/storage`, 'POST', { to: '냉동' });
  assert.equal(r.data.webSearched, false);
});

test('해동 규칙표: 고등어 냉동→해동 시 식품공전 24시간 적용, 어묵·삼겹살은 확인 필요', async () => {
  const E = require('../src/engine');
  const mk = async (name) => (await j('/api/foods', 'POST', { name, basisDate: todayStr(), basisKind: '구입일', storage: '냉동' })).data;
  const fish = await mk('고등어');
  const r = await j(`/api/foods/${fish.id}/storage`, 'POST', { to: '해동' });
  assert.equal(r.data.expiry.source.kind, 'thaw_rule');
  assert.equal(r.data.expiry.expiryDate, E.formatDate(E.addDays(E.parseDate(todayStr()), 1)));
  assert.ok(r.data.history[0].reason.includes('식품공전'));
  assert.equal(r.data.webSearched, false); // 규칙으로 기한이 나왔으니 웹 검색 안 함
  for (const name of ['어묵', '양념삼겹살', '두부']) {
    const f = await mk(name);
    const x = await j(`/api/foods/${f.id}/storage`, 'POST', { to: '해동' });
    assert.equal(x.data.expiry.status, 'unknown', name);
  }
});

test('해동 규칙표: 같은 돼지고기도 양념육이 아니면 USDA 규칙(해외 기준)이 적용된다', async () => {
  const E = require('../src/engine');
  const ref = (await j('/api/reference/search?q=' + encodeURIComponent('돼지고기'))).data.find((r) => r.type_id === '17-9-2');
  const f = (await j('/api/foods', 'POST', { name: '돼지고기', basisDate: todayStr(), basisKind: '구입일', storage: '냉동', referenceId: ref.id })).data;
  const t = (await j(`/api/foods/${f.id}/storage`, 'POST', { to: '해동' })).data;
  assert.equal(t.expiry.source.kind, 'thaw_rule');
  assert.ok(t.expiry.source.text.includes('해외'));
  assert.equal(t.expiry.expiryDate, E.formatDate(E.addDays(E.parseDate(todayStr()), 3)));
  // 오겹살도 같은 붉은 고기 규칙
  const o = (await j('/api/foods', 'POST', { name: '오겹살', basisDate: todayStr(), basisKind: '구입일', storage: '냉동' })).data;
  const ot = (await j(`/api/foods/${o.id}/storage`, 'POST', { to: '해동' })).data;
  assert.equal(ot.expiry.source.kind, 'thaw_rule');
});

test('보관 상태 전환 규칙: 해동은 냉동에서만, 해동→냉장 불가, 재냉동은 확인 후 허용, 등록 시 해동 불가', async () => {
  const mk = async (storage) => (await j('/api/foods', 'POST', { name: '두부', basisDate: todayStr(), basisKind: '구입일', storage })).data;
  const to = (id, body) => j(`/api/foods/${id}/storage`, 'POST', body);
  // 등록 시 해동 선택 불가
  assert.equal((await j('/api/foods', 'POST', { name: '두부', basisDate: todayStr(), basisKind: '구입일', storage: '해동' })).status, 400);
  // 냉장 → 해동 불가
  const a = await mk('냉장');
  assert.equal((await to(a.id, { to: '해동' })).status, 400);
  // 냉동 → 냉장은 해동으로 변환, 해동 → 냉장 불가
  const f = await mk('냉동');
  assert.equal((await to(f.id, { to: '냉장' })).data.storage, '해동');
  assert.equal((await to(f.id, { to: '냉장' })).status, 400);
  // 해동 → 냉동: 확인 없이는 409, 확인하면 허용되고 기한은 확인 필요
  const w = await to(f.id, { to: '냉동' });
  assert.equal(w.status, 409);
  assert.equal(w.data.needsConfirm, 'refreeze');
  const ok = await to(f.id, { to: '냉동', confirmRefreeze: true });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.storage, '냉동');
  assert.equal(ok.data.expiry.status, 'unknown');
});

test('다른 사이트에서 온 요청은 403, 같은 출처는 통과', async () => {
  const cross = await fetch(base + '/api/foods', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{}' });
  assert.equal(cross.status, 403);
  const site = await fetch(base + '/api/foods', { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(site.status, 403);
  const same = await fetch(base + '/api/foods', { headers: { Origin: base, 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(same.status, 200);
});

test('허용되지 않은 Host(DNS 리바인딩)는 403', async () => {
  const { request } = require('node:http');
  const status = await new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path: '/api/foods', headers: { Host: 'evil.example:3000' } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject); req.end();
  });
  assert.equal(status, 403);
});
