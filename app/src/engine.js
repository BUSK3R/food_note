// 소비기한 계산 엔진. 순수 함수만 둔다. LLM/네트워크/DB 호출 금지 (AC-8).
'use strict';

const UNKNOWN = '확인 필요';

// "15일", "6개월", "48시간", "1,095일" → { value, unit }
function parseReferenceValue(text) {
  const m = /^\s*([\d,]+(?:\.\d+)?)\s*(일|개월|시간)\s*$/.exec(String(text || ''));
  if (!m) return null;
  return { value: Number(m[1].replace(/,/g, '')), unit: m[2] };
}

// 'YYYY-MM-DD' 파싱/포맷 (UTC 기준으로 날짜만 다룬다)
function parseDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return null;
  return d;
}
function formatDate(d) {
  return d.toISOString().slice(0, 10);
}
function addDays(d, n) {
  const r = new Date(d.getTime());
  r.setUTCDate(r.getUTCDate() + n);
  return r;
}
function addMonths(d, n) {
  const r = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
  const last = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate();
  r.setUTCDate(Math.min(d.getUTCDate(), last));
  return r;
}
function diffDays(a, b) {
  return Math.round((a.getTime() - b.getTime()) / 86400000);
}

// 기산일 + 기간 → 기한일 (시간 단위는 24시간 단위로 내림하여 일로 환산)
function addPeriod(basis, period) {
  if (period.unit === '일') return addDays(basis, period.value);
  if (period.unit === '개월') return addMonths(basis, period.value);
  return addDays(basis, Math.floor(period.value / 24));
}

/**
 * 참고 행의 보관 조건 추출 (description 안의 실온/냉장/냉동 표기).
 * 표기가 없으면 빈 배열(미상).
 */
function extractStorage(description) {
  return ['실온', '냉장', '냉동'].filter((s) => String(description || '').includes(s));
}

/**
 * 해동 규칙표 조회. 규칙표는 데이터(JSON)로 주입한다.
 * 규칙: { type_id_prefix?: '1-', category_no?: 1, days?: number, note?: string, ... }
 * 현재는 비어 있어 항상 null.
 */
function findThawRule(rules, reference) {
  if (!Array.isArray(rules) || !reference) return null;
  return (
    rules.find(
      (r) =>
        (r.type_id && r.type_id === reference.type_id) ||
        (r.type_id_prefix && String(reference.type_id).startsWith(r.type_id_prefix)),
    ) || null
  );
}

/**
 * 이름 기준 해동 규칙. 자료 행이 없는 원물(생선 등)에도 적용하기 위한 것.
 * 규칙: { name_keywords: [...], exclude_keywords?: [...], days, hours, source: { text, url }, note }
 */
function findNameThawRule(rules, name) {
  if (!Array.isArray(rules) || !name) return null;
  const n = String(name);
  return rules.find((r) => Array.isArray(r.name_keywords) && Number.isInteger(r.days)
    && r.name_keywords.some((k) => n.includes(k))
    && !(r.exclude_keywords || []).some((k) => n.includes(k))) || null;
}

function unknown(reason, extra = {}) {
  return {
    status: 'unknown',
    label: UNKNOWN,
    expiryDate: null,
    source: null,
    reason,
    warnings: [],
    ...extra,
  };
}

/**
 * 기한 산정.
 * item: { basisDate, basisKind('제조일'|'구입일'), packageExpiry|null, storage('냉장'|'냉동'|'해동'), wasThawed }
 * reference: all_records 한 행 { type_id, experiment, item, reference_value, description, category_no } | null
 * opts: { thawRules }
 */
function computeExpiry(item, reference, opts = {}) {
  const warnings = [];
  const thawed = item.storage === '해동';

  if (item.basisKind === '구입일') {
    warnings.push('구입일 기준이라 실제 소비기한보다 길게 계산될 수 있습니다.');
  }

  // 1) 포장지 기한 우선 (P5)
  if (item.packageExpiry) {
    const pd = parseDate(item.packageExpiry);
    if (!pd) return unknown('invalid_package_date', { warnings });
    if (thawed || item.wasThawed) {
      warnings.push('포장지 기한은 냉동·해동 전 기준일 수 있습니다.');
    }
    const result = {
      status: 'ok',
      label: formatDate(pd),
      expiryDate: formatDate(pd),
      source: { kind: 'package', text: '포장지 표기' },
      reason: null,
      warnings,
    };
    if (reference) {
      const period = parseReferenceValue(reference.reference_value);
      const basis = parseDate(item.basisDate);
      if (period && basis) {
        const refDate = addPeriod(basis, period);
        if (pd.getTime() > refDate.getTime()) {
          warnings.push(`포장지 기한이 자료 참고값(${formatDate(refDate)})보다 깁니다.`);
        }
      }
    }
    return result;
  }

  // 1-2) 이름 기준 해동 규칙(공식 출처 규칙표). 해동 상태이고 해동일을 알 때만. 해동일부터 센다.
  if (thawed && item.thawDate) {
    const nr = findNameThawRule(opts.thawRules, item.name);
    const td = parseDate(item.thawDate);
    if (nr && td) {
      const d = formatDate(addDays(td, nr.days));
      return {
        status: 'ok',
        label: d,
        expiryDate: d,
        source: { kind: 'thaw_rule', text: `${nr.source.text}`, url: nr.source.url, ruleId: nr.id },
        reason: null,
        warnings: [...warnings, nr.note].filter(Boolean),
      };
    }
  }

  // 2) 참고값
  if (!reference) return unknown('no_reference', { warnings });

  // 재냉동 (P7)
  if (item.wasThawed && item.storage === '냉동') {
    warnings.push('해동한 식품은 재냉동하지 않는 것으로 안내됩니다.');
    return unknown('refrozen', { warnings });
  }

  // 해동: 규칙표에 없으면 확인 필요 (현재 규칙표는 비어 있음)
  if (thawed) {
    const rule = findThawRule(opts.thawRules, reference);
    if (!rule) return unknown('thaw_unverified', { warnings });
    // 규칙이 추가되면 여기서 해동일 기산 로직을 구현한다.
    return unknown('thaw_rule_not_implemented', { warnings });
  }

  // 보관 조건 불일치
  const refStorage = extractStorage(reference.description);
  if (refStorage.length > 0 && !refStorage.includes(item.storage)) {
    return unknown('storage_mismatch', {
      warnings,
      detail: `선택한 자료 행의 보관 조건(${refStorage.join('/')})과 현재 보관 상태(${item.storage})가 다릅니다.`,
    });
  }

  const period = parseReferenceValue(reference.reference_value);
  const basis = parseDate(item.basisDate);
  if (!period) return unknown('unparsable_reference', { warnings });
  if (!basis) return unknown('invalid_basis_date', { warnings });

  const expiry = addPeriod(basis, period);
  return {
    status: 'ok',
    label: formatDate(expiry),
    expiryDate: formatDate(expiry),
    source: {
      kind: 'reference',
      text: `자료 ${reference.type_id} (${reference.experiment})`,
      typeId: reference.type_id,
      experiment: reference.experiment,
      referenceValue: reference.reference_value,
    },
    reason: null,
    warnings,
  };
}

/**
 * 근거 자료로 기한을 못 구한 경우에 한해, 웹 검색으로 얻은 기간(일)을 참고 기한으로 적용한다.
 * 날짜 계산은 여기(코드)에서 한다. 출처가 협회 자료가 아님을 source.kind='web'으로 남긴다.
 * 재냉동·기산일 오류·포장지 기한 오류는 웹 값으로 덮지 않는다.
 */
const NO_WEB_REASONS = ['refrozen', 'invalid_basis_date', 'invalid_package_date'];
function applyWebEstimate(result, web) {
  if (!result || result.status === 'ok' || NO_WEB_REASONS.includes(result.reason)) return result;
  if (!web || !Number.isInteger(web.days) || web.days < 1 || web.days > 365) return result;
  const basis = parseDate(web.basisDate);
  if (!basis) return result;
  const d = formatDate(addDays(basis, web.days));
  return {
    status: 'ok',
    label: d,
    expiryDate: d,
    source: { kind: 'web', text: web.official ? `인터넷 검색(${web.overseas ? '해외 공식 기관' : '공식 기관'}) ${web.days}일 (협회 자료 아님)` : `인터넷 검색(비공식 출처) ${web.days}일 (협회 자료 아님)`, days: web.days, official: !!web.official, overseas: !!web.overseas },
    reason: null,
    warnings: [...(result.warnings || []), web.official
      ? (web.overseas ? '협회 자료가 아닌 해외 공식 기관 인터넷 검색 기반 참고 기한입니다. 한국 기준과 다를 수 있으니 포장지 표기를 확인하세요.' : '협회 자료가 아닌 공식 기관 인터넷 검색 기반 참고 기한입니다. 포장지 표기를 확인하세요.')
      : '협회 자료가 아닌 비공식 출처(업체·쇼핑몰·블로그 등) 기반 참고 기한입니다. 신뢰도가 낮으니 포장지 표기를 우선하세요.'],
  };
}

/** 표시용 상태: expired | today | soon(1~2일) | caution(3~4일) | ok(5일 이상) | unknown. 화면 색: ok 초록, caution 주황, soon·today·expired 빨강 */
function classify(result, todayStr) {
  if (result.status !== 'ok') return { level: 'unknown', daysLeft: null };
  const today = parseDate(todayStr);
  const exp = parseDate(result.expiryDate);
  const daysLeft = diffDays(exp, today);
  let level = 'ok';
  if (daysLeft < 0) level = 'expired';
  else if (daysLeft === 0) level = 'today';
  else if (daysLeft <= 2) level = 'soon';
  else if (daysLeft <= 4) level = 'caution';
  return { level, daysLeft };
}

const REASON_TEXT = {
  no_reference: '자료에서 매칭된 품목이 없습니다.',
  thaw_unverified: '해동 후 기한은 아직 근거 자료가 없어 확인할 수 없습니다.',
  thaw_rule_not_implemented: '해동 규칙이 등록되었지만 계산 로직이 아직 없습니다.',
  refrozen: '해동 후 재냉동한 식재료는 기한을 확인할 수 없습니다.',
  storage_mismatch: '선택한 자료의 보관 조건과 현재 보관 상태가 다릅니다.',
  unparsable_reference: '자료의 기한 값을 해석할 수 없습니다.',
  invalid_basis_date: '기산일이 올바르지 않습니다.',
  invalid_package_date: '포장지 기한 형식이 올바르지 않습니다.',
};

module.exports = {
  findNameThawRule,
  applyWebEstimate,
  UNKNOWN,
  REASON_TEXT,
  parseReferenceValue,
  parseDate,
  formatDate,
  addDays,
  addMonths,
  diffDays,
  extractStorage,
  findThawRule,
  computeExpiry,
  classify,
};
