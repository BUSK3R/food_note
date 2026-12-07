'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const E = require('../src/engine');

const pork = {
  type_id: '17-9-2', experiment: '실측', item: '돼지고기', category_no: 17,
  description: '고상, 돼지고기, PE, 밀봉, 산소포장, 냉장', reference_value: '15일',
};
const base = { basisDate: '2026-12-01', basisKind: '제조일', packageExpiry: null, storage: '냉장', wasThawed: false };

test('parseReferenceValue: 일/개월/시간/천단위', () => {
  assert.deepEqual(E.parseReferenceValue('15일'), { value: 15, unit: '일' });
  assert.deepEqual(E.parseReferenceValue('6개월'), { value: 6, unit: '개월' });
  assert.deepEqual(E.parseReferenceValue('48시간'), { value: 48, unit: '시간' });
  assert.deepEqual(E.parseReferenceValue('1,095일'), { value: 1095, unit: '일' });
  assert.equal(E.parseReferenceValue('확인 필요'), null);
});

test('AC-2: 참고값 산정은 자료 값 그대로, 출처 행 ID 포함', () => {
  const r = E.computeExpiry(base, pork);
  assert.equal(r.status, 'ok');
  assert.equal(r.expiryDate, '2026-12-16');
  assert.equal(r.source.typeId, '17-9-2');
  assert.equal(r.source.kind, 'reference');
});

test('AC-1: 포장지 기한 우선, 출처 포장지 표기', () => {
  const r = E.computeExpiry({ ...base, packageExpiry: '2026-12-10' }, pork);
  assert.equal(r.expiryDate, '2026-12-10');
  assert.equal(r.source.kind, 'package');
  assert.equal(r.source.text, '포장지 표기');
});

test('포장지 기한이 참고값보다 길면 경고', () => {
  const r = E.computeExpiry({ ...base, packageExpiry: '2027-01-30' }, pork);
  assert.equal(r.expiryDate, '2027-01-30');
  assert.ok(r.warnings.some((w) => w.includes('보다 깁니다')));
});

test('AC-3: 참고값 없음 → 확인 필요', () => {
  const r = E.computeExpiry(base, null);
  assert.equal(r.status, 'unknown');
  assert.equal(r.label, '확인 필요');
  assert.equal(r.reason, 'no_reference');
});

test('AC-4: 해동 → 규칙표에 없으면 확인 필요', () => {
  const r = E.computeExpiry({ ...base, storage: '해동' }, pork, { thawRules: [] });
  assert.equal(r.status, 'unknown');
  assert.equal(r.reason, 'thaw_unverified');
  assert.equal(r.expiryDate, null);
});

test('해동 후 재냉동 → 확인 필요, 수산물은 경고', () => {
  const r = E.computeExpiry({ ...base, storage: '냉동', wasThawed: true }, { ...pork, category_no: 20, description: '냉동' });
  assert.equal(r.reason, 'refrozen');
  assert.ok(r.warnings.some((w) => w.includes('재냉동')));
});

test('보관 조건 불일치(냉장 행 + 냉동 상태) → 확인 필요', () => {
  const r = E.computeExpiry({ ...base, storage: '냉동' }, pork);
  assert.equal(r.reason, 'storage_mismatch');
});

test('자료 보관 조건이 표기되지 않은 행은 불일치로 보지 않는다', () => {
  const r = E.computeExpiry(base, { ...pork, description: '고상, 어떤 식품' });
  assert.equal(r.status, 'ok');
});

test('AC-11: 구입일 기산이면 안내 경고', () => {
  const r = E.computeExpiry({ ...base, basisKind: '구입일' }, pork);
  assert.ok(r.warnings.some((w) => w.includes('구입일')));
});

test('개월 단위는 달력 기준, 말일 보정', () => {
  const r = E.computeExpiry({ ...base, basisDate: '2026-08-31' }, { ...pork, reference_value: '6개월' });
  assert.equal(r.expiryDate, '2027-02-28');
});

test('시간 단위는 24시간당 1일로 내림', () => {
  const r = E.computeExpiry(base, { ...pork, reference_value: '72시간' });
  assert.equal(r.expiryDate, '2026-12-04');
});

test('classify: expired/today/soon/ok/unknown', () => {
  const mk = (d) => ({ status: 'ok', expiryDate: d });
  assert.equal(E.classify(mk('2026-12-01'), '2026-12-02').level, 'expired');
  assert.equal(E.classify(mk('2026-12-02'), '2026-12-02').level, 'today');
  assert.equal(E.classify(mk('2026-12-03'), '2026-12-02').level, 'soon');    // D-1
  assert.equal(E.classify(mk('2026-12-04'), '2026-12-02').level, 'soon');    // D-2: 빨강 구간 끝
  assert.equal(E.classify(mk('2026-12-05'), '2026-12-02').level, 'caution'); // D-3: 주황 구간 시작
  assert.equal(E.classify(mk('2026-12-06'), '2026-12-02').level, 'caution'); // D-4
  assert.equal(E.classify(mk('2026-12-07'), '2026-12-02').level, 'ok');      // D-5: 초록 구간 시작
  assert.equal(E.classify({ status: 'unknown' }, '2026-12-02').level, 'unknown');
});

test('AC-8: engine.js에 LLM/네트워크/DB 의존이 없다', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/engine.js'), 'utf8');
  assert.ok(!/require\(['"](?!node:)[^'"]*(llm|baze|http|https|fetch|sqlite|db)[^'"]*['"]\)/i.test(src));
  assert.ok(!/\bfetch\s*\(|XMLHttpRequest|baze|anthropic/i.test(src));
});

test('applyWebEstimate: 근거 없음 + 웹 기간 → 코드가 날짜 계산, 출처 web', () => {
  const unk = E.computeExpiry({ basisDate: '2026-12-01', basisKind: '구입일', storage: '냉장', wasThawed: false }, null, {});
  const r = E.applyWebEstimate(unk, { days: 3, basisDate: '2026-12-01' });
  assert.equal(r.status, 'ok');
  assert.equal(r.expiryDate, '2026-12-04');
  assert.equal(r.source.kind, 'web');
});
test('applyWebEstimate: 재냉동·잘못된 기간·이미 근거 있음은 그대로', () => {
  assert.equal(E.applyWebEstimate({ status: 'unknown', reason: 'refrozen' }, { days: 3, basisDate: '2026-12-01' }).status, 'unknown');
  assert.equal(E.applyWebEstimate({ status: 'unknown', reason: 'no_reference' }, { days: 0, basisDate: '2026-12-01' }).status, 'unknown');
  assert.equal(E.applyWebEstimate({ status: 'unknown', reason: 'no_reference' }, { days: 999, basisDate: '2026-12-01' }).status, 'unknown');
  const ok = { status: 'ok', expiryDate: '2026-12-10', source: { kind: 'reference' } };
  assert.equal(E.applyWebEstimate(ok, { days: 3, basisDate: '2026-12-01' }), ok);
});

test('이름 기준 해동 규칙: 수산물 원물은 해동일+1일, 가공품·육류는 규칙 없음', () => {
  const rules = JSON.parse(require('node:fs').readFileSync(require('node:path').join(__dirname, '../data/thaw_rules.json'), 'utf8'));
  const it = { basisDate: '2026-11-20', basisKind: '구입일', storage: '해동', wasThawed: true, thawDate: '2026-12-01' };
  const r = E.computeExpiry({ ...it, name: '고등어' }, null, { thawRules: rules });
  assert.equal(r.status, 'ok');
  assert.equal(r.expiryDate, '2026-12-02');
  assert.equal(r.source.kind, 'thaw_rule');
  assert.ok(r.source.url.includes('foodsafetykorea'));
  assert.equal(E.computeExpiry({ ...it, name: '어묵' }, null, { thawRules: rules }).status, 'unknown');
  assert.equal(E.computeExpiry({ ...it, name: '훈제연어' }, null, { thawRules: rules }).status, 'unknown');
  assert.equal(E.computeExpiry({ ...it, name: '양념삼겹살' }, null, { thawRules: rules }).status, 'unknown');
  // 해동일을 모르면 적용하지 않고, 냉동 상태(재냉동 포함)에도 적용하지 않는다
  assert.equal(E.computeExpiry({ ...it, name: '고등어', thawDate: null }, null, { thawRules: rules }).status, 'unknown');
  assert.equal(E.computeExpiry({ ...it, name: '고등어', storage: '냉동' }, null, { thawRules: rules }).status, 'unknown');
  // 포장지 기한이 있으면 포장지 우선
  assert.equal(E.computeExpiry({ ...it, name: '고등어', packageExpiry: '2026-12-20' }, null, { thawRules: rules }).source.kind, 'package');
});

test('육류 해동 규칙(USDA, 해외 기준): 붉은 고기 3일, 다진 고기·닭 1일, 양념육·베이컨 제외', () => {
  const rules = JSON.parse(require('node:fs').readFileSync(require('node:path').join(__dirname, '../data/thaw_rules.json'), 'utf8'));
  const it = { basisDate: '2026-11-20', basisKind: '구입일', storage: '해동', wasThawed: true, thawDate: '2026-12-01' };
  const ex = (name) => E.computeExpiry({ ...it, name }, null, { thawRules: rules });
  assert.equal(ex('삼겹살').expiryDate, '2026-12-04');
  assert.equal(ex('소고기 등심').expiryDate, '2026-12-04');
  assert.equal(ex('다진 돼지고기').expiryDate, '2026-12-02'); // 다진 고기 규칙이 먼저
  assert.equal(ex('닭가슴살').expiryDate, '2026-12-02');
  assert.ok(ex('삼겹살').source.text.includes('해외'));
  assert.ok(ex('삼겹살').warnings.some((w) => w.includes('한국 협회 자료가 아닙니다')));
  for (const n of ['베이컨', '소시지', '양념갈비', '양념불고기', '치킨너겟']) assert.equal(ex(n).status, 'unknown', n);
});
