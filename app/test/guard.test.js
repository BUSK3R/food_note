'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('../src/guard');

const food = {
  basisDate: '2026-12-01', packageExpiry: null, daysLeft: 14,
  expiry: { expiryDate: '2026-12-16' }, reference: { reference_value: '15일' },
};

test('AC-6: 단정 표현 차단', () => {
  for (const s of ['충분히 안전합니다.', '먹어도 됩니다', '문제없어요', '드셔도 괜찮아요']) {
    const r = G.guardResponse(s, [food], '2026-12-02');
    assert.equal(r.ok, false, s);
    assert.equal(r.reason, 'assertion');
  }
});

test('AC-5: 입력에 없는 날짜/일수 폐기', () => {
  assert.equal(G.guardResponse('기한은 2026-12-20까지입니다.', [food], '2026-12-02').reason, 'temporal_mismatch');
  assert.equal(G.guardResponse('앞으로 20일 더 쓸 수 있어요.', [food], '2026-12-02').reason, 'temporal_mismatch');
});

test('입력과 일치하는 날짜/일수는 통과하고 고지문이 붙는다', () => {
  const r = G.guardResponse('기한은 2026-12-16이고 D-14 입니다. 참고값은 15일입니다. 12월 16일.', [food], '2026-12-02');
  assert.equal(r.ok, true);
  assert.ok(r.text.includes('섭취하지 마세요'));
});

test('날짜가 없는 일반 응답은 통과', () => {
  const r = G.guardResponse('돼지고기 김치찌개를 추천합니다. 20분 끓이세요.', [food], '2026-12-02');
  assert.equal(r.ok, true);
});

test('빈 응답은 고정 문구', () => {
  assert.equal(G.guardResponse('', [food]).text, G.FIXED_UNKNOWN);
});
