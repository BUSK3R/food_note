'use strict';
// 모든 동적 텍스트는 textContent로만 넣는다 (XSS 방지).
const $ = (s, r = document) => r.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const k of kids) e.append(k);
  return e;
};
async function api(url, opts) {
  const r = await fetch(url, opts && opts.body ? { ...opts, headers: { 'Content-Type': 'application/json' } } : opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((data.errors && data.errors.join(' ')) || data.error || `오류 ${r.status}`);
  return data;
}
const post = (url, body, method = 'POST') => api(url, { method, body: JSON.stringify(body || {}) });

const LEVEL_TEXT = { expired: '기한 경과', today: '오늘까지', soon: '임박', caution: '주의', ok: '여유', unknown: '확인 필요' };
let state = { foods: [], today: '' };

// ---- 탭
document.querySelectorAll('nav button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
// ---- 메뉴 (왼쪽 상단 ☰)
const menu = $('#menu'), menuBtn = $('#menu-btn');
function setMenu(open) { menu.hidden = !open; menuBtn.setAttribute('aria-expanded', String(open)); }
menuBtn.addEventListener('click', (e) => { e.stopPropagation(); setMenu(menu.hidden); });
document.addEventListener('click', (e) => { if (!menu.hidden && !menu.contains(e.target)) setMenu(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menu.hidden) { setMenu(false); menuBtn.focus(); } });

function showTab(name, { keepForm = false } = {}) {
  setMenu(false);
  document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $('#tab-name').textContent = $(`nav button[data-tab="${name}"]`).textContent;
  ['list', 'add', 'recipe', 'ask'].forEach((t) => ($(`#tab-${t}`).hidden = t !== name));
  // 기록하기 탭에 들어올 때마다 폼을 비운다 (수정 모드의 id/이전 입력이 남지 않게)
  if (name === 'add' && !keepForm) resetForm();
  if (name === 'list') loadList();
  if (name === 'recipe') renderRecipePicks();
  if (name === 'ask') renderAskSelect();
}

function dday(f) {
  if (f.daysLeft === null) return '확인 필요';
  if (f.daysLeft < 0) return `D+${-f.daysLeft}`;
  return f.daysLeft === 0 ? 'D-day' : `D-${f.daysLeft}`;
}

// ---- 목록 (F3, F5)
async function loadList() {
  const data = await api('/api/foods');
  state = data;
  const alerts = $('#alerts');
  alerts.replaceChildren();
  const urgent = data.foods.filter((f) => ['expired', 'today', 'soon', 'caution'].includes(f.level));
  if (urgent.length) {
    const box = el('div', { class: 'alert' }, el('strong', {}, '기한 알림'));
    urgent.forEach((f) => box.append(el('div', {}, `${f.name} — ${dday(f)} (${LEVEL_TEXT[f.level]})`)));
    alerts.append(box);
  }
  const list = $('#food-list');
  list.replaceChildren();
  if (!data.foods.length) list.append(el('p', { class: 'hint' }, '기록된 식재료가 없습니다. "기록하기" 탭에서 추가하세요.'));
  data.foods.forEach((f) => list.append(foodCard(f)));
}

// 근거 자료에 기한이 없거나(웹 값으로 대신 계산 중 포함) 웹 검색 가능한 상태인지
function canWebSearch(f) {
  if (f.expiry.status === 'ok') return !!(f.web && f.web.applied);
  return !['refrozen', 'invalid_basis_date', 'invalid_package_date'].includes(f.expiry.reason);
}
function webButton(f, out, done) {
  const btn = el('button', { onclick: async () => {
    btn.disabled = true; out.textContent = '인터넷에서 찾는 중… (10초 안팎)';
    try {
      const w = await post(`/api/foods/${f.id}/web-reference`, {});
      if (!w.found) { out.textContent = '인터넷에서도 해당 보관 상태의 기간을 찾지 못했습니다. 확인 필요 — 포장지 표기를 확인하세요.'; btn.disabled = false; return; }
      done();
    } catch (e) { out.textContent = e.message; btn.disabled = false; }
  } }, f.web && f.web.applied ? '웹 검색 다시 하기' : '인터넷에서 기간 찾기 (협회 자료 아님)');
  return btn;
}

// 펼쳐 둔 카드는 목록을 다시 그려도 열린 채로 둔다
const openCards = new Set();
function foodCard(f) {
  const exp = f.expiry;
  const unofficial = exp.source && exp.source.kind === 'web' && !exp.source.official;
  const dateText = exp.status === 'ok' ? `${exp.expiryDate} (${dday(f)})${unofficial ? ' · 비공식 출처' : ''}` : '확인 필요';
  // 카드 본문에는 이름·상태·기한만 두고, 나머지는 접이식 "상세"에 넣는다.
  const more = el('div', { class: 'more-body' },
    el('div', { class: 'meta' }, `보관: ${f.storage} · ${f.basisKind} ${f.basisDate}` + (exp.source ? ` · 출처: ${exp.source.text}` : '')),
  );
  if (f.reasonText) more.append(el('div', { class: 'meta' }, f.reasonText));
  // 기한 값이 없는 해동 식재료: 숫자 없는 일반 안내만 표시 (기한·안전 판단 아님)
  if (exp.status !== 'ok' && (f.storage === '해동' || f.wasThawed)) more.append(el('div', { class: 'warn' }, '해동한 식품은 가급적 빨리 드시고, 다시 얼리지 마세요. (일반 안내이며 기한 값이 아닙니다)'));
  if (exp.detail) more.append(el('div', { class: 'warn' }, exp.detail));
  (exp.warnings || []).forEach((w) => more.append(el('div', { class: 'warn' }, w)));
  if (f.level === 'expired') more.append(el('div', { class: 'warn' }, '기한이 지났습니다. 섭취하지 않는 것을 권장합니다.'));
  if (f.expiry.status !== 'ok' && canWebSearch(f)) {
    const out = el('div', { class: 'hint' });
    more.append(webButton(f, out, loadList), out);
  }
  more.append(el('div', { class: 'actions' },
    el('button', { onclick: () => openDetail(f.id) }, '상세/근거'),
    ...NEXT_STORAGE[f.storage].map((s) =>
      el('button', { onclick: () => changeStorage(f, s) }, `${s}(으)로 변경`)),
    el('button', { onclick: () => startEdit(f) }, '수정'),
    el('button', { onclick: () => consume(f.id) }, '소비 완료'),
    el('button', { onclick: () => remove(f.id) }, '삭제'),
  ));
  const details = el('details', { class: 'more' }, el('summary', {}, '상세'), more);
  if (openCards.has(f.id)) details.open = true;
  details.addEventListener('toggle', () => { details.open ? openCards.add(f.id) : openCards.delete(f.id); });
  return el('div', { class: `card ${f.level}` },
    el('h3', {}, el('span', {}, f.name + (f.quantity ? ` · ${f.quantity}` : '')), el('span', { class: `badge ${f.level}` }, `${LEVEL_TEXT[f.level]} ${f.level !== 'unknown' ? dday(f) : ''}`)),
    el('div', { class: 'due' }, `기한: ${dateText}`),
    details,
  );
}

// 서버 TRANSITIONS와 같은 규칙: 해동은 냉동에서만, 해동 → 냉장은 없음(해동이 곧 냉장 보관)
const NEXT_STORAGE = { '냉장': ['냉동'], '냉동': ['해동'], '해동': ['냉동'] };
async function changeStorage(f, to) {
  const label = f.storage === '냉동' && to === '해동' ? '냉동 → 냉장 해동' : `${f.storage} → ${to}`;
  const refreeze = f.storage === '해동' && to === '냉동';
  if (refreeze && !confirm('해동한 식품은 다시 얼리지 않는 것이 원칙입니다.\n다시 얼리면 품질과 안전을 보장할 수 없어 기한을 계산하지 않고 "확인 필요"로 표시됩니다. 그래도 변경할까요?')) return;
  if (to === '해동' && !confirm(`${label}\n해동 후 기한은 규칙표에 있는 품목(수산물 원물·육류, 육류는 미국 농무부 기준)만 계산되고, 그 외는 인터넷 검색 또는 "확인 필요"로 표시됩니다. 변경할까요?`)) return;
  document.body.style.cursor = 'progress';
  try {
    const r = await post(`/api/foods/${f.id}/storage`, refreeze ? { to, confirmRefreeze: true } : { to });
    await loadList();
    if (r.webSearched) alert(r.expiry.status === 'ok' ? (r.expiry.source.official ? '근거 자료에 기한이 없어 공식 기관 인터넷 검색 값으로 계산했습니다. (협회 자료 아님, 참고용)' : '근거 자료에 기한이 없어 비공식 출처(업체·쇼핑몰 등) 검색 값으로 계산했습니다. 신뢰도가 낮으니 포장지 표기를 우선하세요.') : '근거 자료와 인터넷에서 새 보관 상태의 기간을 찾지 못했습니다. 확인 필요');
  } catch (e) { alert(e.message); } finally { document.body.style.cursor = ''; }
}
async function consume(id) { await post(`/api/foods/${id}/consume`); loadList(); }
async function remove(id) { if (confirm('삭제할까요?')) { await api(`/api/foods/${id}`, { method: 'DELETE' }); loadList(); } }

// ---- 상세 (F10)
async function openDetail(id) {
  const f = await api(`/api/foods/${id}`);
  const dlg = $('#detail');
  dlg.replaceChildren(el('h2', {}, f.name));
  dlg.append(el('p', {}, f.expiry.status === 'ok' ? `기한 ${f.expiry.expiryDate} · 출처 ${f.expiry.source.text}` : `확인 필요 — ${f.reasonText || ''}`));
  if (f.reference) {
    const r = f.reference;
    const t = el('table');
    [['유형번호', `${r.type_id} (${r.experiment})`], ['대분류', `${r.category} > ${r.section}`], ['품목', r.item], ['제품 설명', r.description],
      ['유통기한', r.shelf_life_label], ['품질안전한계기간', r.quality_limit], ['안전계수', r.safety_factor], ['소비기한 참고값', r.reference_value], ['안전계수 근거', r.factor_basis]]
      .forEach(([k, v]) => t.append(el('tr', {}, el('th', {}, k), el('td', {}, v || '-'))));
    dlg.append(el('h3', {}, '근거 자료 원문 행'), t);
  } else dlg.append(el('p', { class: 'hint' }, '선택된 자료 품목이 없습니다.'));
  if (canWebSearch(f)) {
    const out = el('div', { class: 'web-ref' });
    if (f.web && f.web.applied) {
      out.append(el('p', { class: 'hint' }, f.web.official ? (f.web.overseas ? '협회 자료가 아닌 해외 공식 기관 인터넷 검색 결과입니다. 한국 기준과 다를 수 있는 참고용 값입니다.' : '협회 자료가 아닌 공식 기관 인터넷 검색 결과입니다. 이 값으로 기한을 계산했지만 참고용입니다.') : '협회 자료가 아닌 비공식 출처(업체·쇼핑몰·블로그 등) 검색 결과입니다. 신뢰도가 낮으니 포장지 표기를 우선하세요.'), el('p', {}, f.web.note),
        ...f.web.sources.map((x) => el('a', { href: x.url, target: '_blank', rel: 'noopener noreferrer' }, x.title)));
    }
    dlg.append(el('h3', {}, '참고용 웹 검색'), webButton(f, out, () => { dlg.close(); loadList(); }), out);
  }
  dlg.append(el('h3', {}, '보관 상태 변경 이력'));
  if (!f.history.length) dlg.append(el('p', { class: 'hint' }, '이력 없음'));
  else {
    const t = el('table', {}, el('tr', {}, el('th', {}, '시각'), el('th', {}, '변경'), el('th', {}, '결과')));
    f.history.forEach((h) => t.append(el('tr', {}, el('td', {}, h.changed_at), el('td', {}, `${h.from_storage} → ${h.to_storage}`), el('td', {}, `${h.result_label}${h.reason ? ` (${h.reason})` : ''}`))));
    dlg.append(t);
  }
  const alt = await api(`/api/foods/${id}/alternatives`);
  if (alt.length) {
    dlg.append(el('h3', {}, '같은 품목의 다른 자료 행'));
    alt.forEach((r) => dlg.append(el('div', { class: 'ref', onclick: async () => { await post(`/api/foods/${id}`, { referenceId: r.id }, 'PUT'); dlg.close(); loadList(); } },
      `${r.type_id} (${r.experiment}) ${r.item} — ${r.description} → ${r.reference_value}  [이 행으로 선택]`)));
  }
  dlg.append(el('div', { class: 'actions' }, el('button', { onclick: () => dlg.close() }, '닫기')));
  dlg.showModal();
}

// ---- 기록/수정 (F1, F8)
const form = $('#food-form');
function resetForm() {
  form.reset();
  form.id.value = ''; form.referenceId.value = '';
  form.basisDate.value = state.today || new Date().toISOString().slice(0, 10);
  $('#form-title').textContent = '식재료 기록';
  $('#ref-selected').textContent = '선택된 품목 없음 → 포장지 기한이 없으면 "확인 필요"';
  $('#ref-results').replaceChildren(); $('#form-error').textContent = '';
  form.storage.disabled = false;
  suggestSeq++; lastSuggestKey = ''; // 진행 중이던 추천 응답은 무시
}
function startEdit(f) {
  showTab('add', { keepForm: true }); resetForm();
  $('#form-title').textContent = '식재료 수정';
  form.id.value = f.id; form.name.value = f.name; form.quantity.value = f.quantity || '';
  form.storage.value = f.storage === '해동' ? '냉장' : f.storage; form.storage.disabled = true; // 보관 변경은 목록의 변경 버튼 사용
  form.basisDate.value = f.basisDate; form.packageExpiry.value = f.packageExpiry || '';
  [...form.basisKind].forEach((r) => (r.checked = r.value === f.basisKind));
  form.referenceId.value = f.referenceId || '';
  if (f.reference) $('#ref-selected').textContent = `선택됨: ${f.reference.type_id} ${f.reference.item} → ${f.reference.reference_value}`;
}
$('#form-cancel').addEventListener('click', () => showTab('list'));
// AI가 자료 행 중에서 가까운 후보를 최대 2개 추천한다. 선택은 사용자가 한다.
let suggestSeq = 0;      // 늦게 도착한 이전 응답이 새 폼을 덮어쓰지 않게 하는 번호
let lastSuggestKey = '';
$('#ref-suggest').addEventListener('click', () => suggestRef(true));
form.name.addEventListener('blur', () => suggestRef(false));
function selectRef(r, box) {
  form.referenceId.value = r ? r.id : '';
  $('#ref-selected').textContent = r
    ? `선택됨: ${r.type_id} (${r.experiment}) ${r.item} → ${r.reference_value}`
    : '선택된 품목 없음 → 포장지 기한이 없으면 "확인 필요"';
  box.querySelectorAll('.ref').forEach((x) => x.classList.remove('sel'));
}
async function suggestRef(force) {
  const name = form.name.value.trim();
  const box = $('#ref-results');
  if (!name) return;
  const key = `${name}|${form.storage.value}`;
  if (!force && (key === lastSuggestKey || form.referenceId.value)) return; // 이미 추천했거나 선택했으면 자동 호출 안 함
  lastSuggestKey = key;
  const seq = ++suggestSeq;
  box.replaceChildren(el('p', { class: 'hint' }, '추천 후보를 찾는 중...'));
  let data;
  try { data = await api(`/api/reference/suggest?name=${encodeURIComponent(name)}&storage=${encodeURIComponent(form.storage.value)}`); }
  catch (e) { if (seq === suggestSeq) box.replaceChildren(el('p', { class: 'error' }, e.message)); return; }
  if (seq !== suggestSeq) return;
  box.replaceChildren();
  if (!data.candidates.length) box.append(el('p', { class: 'hint' }, '자료에서 가까운 품목을 찾지 못했습니다. 이대로 저장하면 포장지 기한이 없을 때 "확인 필요"로 표시됩니다.'));
  else box.append(el('p', { class: 'hint' }, data.ai ? 'AI 추천 후보 (유사 품목일 수 있으니 설명을 확인하세요)' : 'AI를 쓸 수 없어 이름으로 찾은 후보입니다'));
  data.candidates.forEach((r) => {
    const d = el('div', { class: 'ref' + (String(r.id) === form.referenceId.value ? ' sel' : ''), onclick: () => { selectRef(r, box); d.classList.add('sel'); } },
      `${r.type_id} (${r.experiment}) ${r.item} [${r.storage || '보관 미표기'}] — ${r.description} → ${r.reference_value}`);
    box.append(d);
  });
  if (data.candidates.length) box.append(el('div', { class: 'ref', onclick: () => selectRef(null, box) }, '해당 없음 (선택 안 함)'));
}
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = {
    name: form.name.value, quantity: form.quantity.value, basisDate: form.basisDate.value,
    basisKind: form.basisKind.value, packageExpiry: form.packageExpiry.value || null,
    referenceId: form.referenceId.value || null,
  };
  try {
    if (form.id.value) await post(`/api/foods/${form.id.value}`, body, 'PUT');
    else await post('/api/foods', { ...body, storage: form.storage.value });
    showTab('list');
  } catch (err) { $('#form-error').textContent = err.message; }
});

// ---- AI (F6, F7)
function renderRecipePicks() {
  const box = $('#recipe-picks'); box.replaceChildren();
  state.foods.forEach((f) => box.append(el('label', {}, el('input', { type: 'checkbox', value: f.id, ...(f.level === 'soon' || f.level === 'today' ? { checked: '' } : {}) }), ` ${f.name} (${f.level === 'unknown' ? '확인 필요' : dday(f)})`)));
  if (!state.foods.length) box.append(el('p', { class: 'hint' }, '기록된 식재료가 없습니다.'));
}
$('#recipe-go').addEventListener('click', async () => {
  const ids = [...document.querySelectorAll('#recipe-picks input:checked')].map((i) => Number(i.value));
  const out = $('#recipe-out'); out.textContent = '생성 중...';
  try { out.textContent = (await post('/api/ai/recipe', { foodIds: ids })).text; } catch (e) { out.textContent = e.message; }
});
function renderAskSelect() {
  const s = $('#ask-food'); s.replaceChildren(el('option', { value: '' }, '(선택 안 함)'));
  state.foods.forEach((f) => s.append(el('option', { value: f.id }, f.name)));
}
$('#ask-go').addEventListener('click', async () => {
  const out = $('#ask-out'); out.textContent = '답변 생성 중...';
  try { out.textContent = (await post('/api/ai/ask', { question: $('#ask-q').value, foodId: $('#ask-food').value || null })).text; } catch (e) { out.textContent = e.message; }
});

(async () => { await loadList(); resetForm(); })();
