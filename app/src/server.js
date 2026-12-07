'use strict';
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { openDb, loadReferenceIfEmpty } = require('./db');
const E = require('./engine');

const THAW_RULES_PATH = path.join(__dirname, '../data/thaw_rules.json');
const STORAGES = ['냉장', '냉동', '해동'];
// 허용되는 보관 상태 전환. 냉동→냉장 요청은 핸들러에서 '해동'으로 변환된다.
const TRANSITIONS = { '냉장': ['냉동'], '냉동': ['해동'], '해동': ['냉동'] };
const BASIS_KINDS = ['제조일', '구입일'];

function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function loadThawRules() {
  try { return JSON.parse(fs.readFileSync(THAW_RULES_PATH, 'utf8')); } catch { return []; }
}

function createApp(db, { ai } = {}) {
  const app = express();
  // 다른 사이트에서 오는 요청 차단(CSRF, 유료 AI 호출 악용 방지). 헤더가 없는 요청(curl, 테스트)은 통과한다.
  // DNS 리바인딩 방지: Host가 허용 목록(localhost, 127.0.0.1, ::1, 환경변수 ALLOWED_HOSTS)에 있어야 한다.
  const allowedHosts = new Set(['localhost', '127.0.0.1', '[::1]', ...String(process.env.ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)]);
  app.use((req, res, next) => {
    const hostname = String(req.get('host') || '').toLowerCase().replace(/:\d+$/, '');
    if (!allowedHosts.has(hostname)) return res.status(403).json({ error: '허용되지 않은 호스트입니다.' });
    next();
  });
  app.use('/api', (req, res, next) => {
    const site = req.get('sec-fetch-site');
    if (site && site !== 'same-origin' && site !== 'none') return res.status(403).json({ error: '허용되지 않은 요청입니다.' });
    const origin = req.get('origin');
    if (origin) {
      let host = null;
      try { host = new URL(origin).host; } catch { /* 잘못된 Origin */ }
      if (host !== req.get('host')) return res.status(403).json({ error: '허용되지 않은 요청입니다.' });
    }
    next();
  });
  app.use(express.json());
  app.use(express.static(path.join(__dirname, '../public')));

  const getRef = db.prepare('SELECT * FROM reference_values WHERE id = ?');
  const getFood = db.prepare('SELECT * FROM foods WHERE id = ?');
  const lastThaw = db.prepare("SELECT changed_at FROM storage_history WHERE food_id = ? AND to_storage = '해동' ORDER BY id DESC LIMIT 1");

  function evaluate(food) {
    const ref = food.reference_id ? getRef.get(food.reference_id) : null;
    // 해동일: 마지막으로 '해동'으로 바꾼 날. 웹 참고 기간과 이름 기준 해동 규칙의 기산일로 쓴다.
    const thawRow = food.storage === '해동' ? lastThaw.get(food.id) : null;
    const thawDate = thawRow ? String(thawRow.changed_at).slice(0, 10) : null;
    const base = E.computeExpiry(
      {
        name: food.name, thawDate,
        basisDate: food.basis_date, basisKind: food.basis_kind, packageExpiry: food.package_expiry,
        storage: food.storage, wasThawed: !!food.was_thawed,
      },
      ref,
      { thawRules: loadThawRules() },
    );
    // 웹 참고 기간: 검색 당시 보관 상태와 현재가 같을 때만. 해동은 해동일부터, 그 외는 기산일부터 센다.
    const webBasis = food.storage === '해동' ? thawDate : food.basis_date;
    const webSources = food.web_sources ? JSON.parse(food.web_sources) : [];
    const web = food.web_days && food.web_storage === food.storage ? { days: food.web_days, basisDate: webBasis, official: webSources.some((x) => x.official), overseas: webSources.some((x) => x.overseas) } : null;
    const result = E.applyWebEstimate(base, web);
    const cls = E.classify(result, todayStr());
    return {
      id: food.id, name: food.name, quantity: food.quantity, storage: food.storage,
      wasThawed: !!food.was_thawed, basisDate: food.basis_date, basisKind: food.basis_kind,
      packageExpiry: food.package_expiry, referenceId: food.reference_id, consumed: !!food.consumed,
      expiry: result, level: cls.level, daysLeft: cls.daysLeft,
      reasonText: result.reason ? E.REASON_TEXT[result.reason] || null : null,
      reference: ref || null,
      web: food.web_days ? {
        days: food.web_days, storage: food.web_storage, note: food.web_note,
        sources: webSources, official: webSources.some((x) => x.official), overseas: webSources.some((x) => x.overseas), applied: result.source ? result.source.kind === 'web' : false,
      } : null,
    };
  }

  function validateFood(b, partial = false) {
    const errs = [];
    if (!partial || b.name !== undefined) if (!String(b.name || '').trim()) errs.push('이름을 입력하세요.');
    if (!partial || b.basisDate !== undefined) if (!E.parseDate(b.basisDate)) errs.push('기산일(YYYY-MM-DD)을 입력하세요.');
    if (!partial || b.basisKind !== undefined) if (!BASIS_KINDS.includes(b.basisKind)) errs.push('기산일 종류는 제조일 또는 구입일입니다.');
    if (b.storage !== undefined && !STORAGES.includes(b.storage)) errs.push('보관 상태는 냉장/냉동/해동 중 하나입니다.');
    if (b.packageExpiry && !E.parseDate(b.packageExpiry)) errs.push('포장지 기한 형식이 올바르지 않습니다.');
    if (b.referenceId) {
      const r = getRef.get(Number(b.referenceId));
      if (!r) errs.push('선택한 자료 행이 없습니다.');
    }
    return errs;
  }

  // ---- 참고값 검색 (F8)
  const allRefs = db.prepare('SELECT * FROM reference_values').all();

  // 코드 기반 검색: 모든 토큰이 품목/설명/분류에 포함된 행. 후보 풀 생성과 폴백에 쓴다.
  function searchReference(q, limit = 60) {
    const tokens = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return [];
    const scored = [];
    for (const r of allRefs) {
      const hay = `${r.item} ${r.description} ${r.section} ${r.category} ${r.type_id}`.toLowerCase();
      if (!tokens.every((t) => hay.includes(t))) continue;
      const item = String(r.item || '').toLowerCase();
      let score = r.experiment === '실측' ? 0.5 : 0; // 같은 품목이면 실측 행을 앞에
      const sec = String(r.section || '').toLowerCase();
      for (const t of tokens) {
        if (item === t) score += 4; else if (item.startsWith(t)) score += 3; else if (item.includes(t)) score += 2;
        if (sec === t) score += 3.5; else if (sec.includes(t)) score += 1.5; // 분류명 일치(예: 19-1 우유)
      }
      scored.push({ score, r });
    }
    scored.sort((a, b) => b.score - a.score || a.r.id - b.r.id);
    return scored.slice(0, limit).map((s) => s.r);
  }

  app.get('/api/reference/search', (req, res) => {
    res.json(searchReference(String(req.query.q || '').trim()));
  });

  // AI가 자료 행 중에서 최대 2개 후보를 추천 (F8). AI가 없거나 실패하면 코드 검색 상위 2개.
  app.get('/api/reference/suggest', async (req, res) => {
    const name = String(req.query.name || '').trim();
    const storage = STORAGES.includes(req.query.storage) ? req.query.storage : '냉장';
    if (!name) return res.json({ candidates: [], ai: false });
    // 보관 조건이 맞는(또는 미표기인) 행을 우선
    const fits = (r) => !r.storage || r.storage.split('/').includes(storage);
    const fallback = () => searchReference(name, 60).filter(fits).slice(0, 2);
    if (!ai) return res.json({ candidates: fallback(), ai: false });
    try {
      const candidates = await ai.suggest(name, storage, (q, n) => searchReference(q, n).filter(fits));
      res.json({ candidates, ai: true });
    } catch {
      res.json({ candidates: fallback(), ai: false });
    }
  });

  // 같은 품목명의 다른 보관 조건 행 (냉동 전환 시 후보 안내)
  app.get('/api/foods/:id/alternatives', (req, res) => {
    const food = getFood.get(Number(req.params.id));
    if (!food) return res.status(404).json({ error: 'not found' });
    const ref = food.reference_id ? getRef.get(food.reference_id) : null;
    if (!ref) return res.json([]);
    const rows = db.prepare('SELECT * FROM reference_values WHERE item = ? AND category_no = ? AND id != ?')
      .all(ref.item, ref.category_no, ref.id)
      .filter((r) => !r.storage || r.storage.split('/').includes(food.storage));
    res.json(rows);
  });

  // ---- 식재료 CRUD (F1, F9)
  app.get('/api/foods', (req, res) => {
    const includeConsumed = req.query.consumed === '1';
    const rows = db.prepare('SELECT * FROM foods' + (includeConsumed ? '' : ' WHERE consumed = 0')).all();
    const list = rows.map(evaluate);
    const order = { expired: 0, today: 1, soon: 2, caution: 3, ok: 4, unknown: 5 };
    list.sort((a, b) => {
      if (a.level !== b.level) return order[a.level] - order[b.level];
      return (a.daysLeft ?? 0) - (b.daysLeft ?? 0);
    });
    res.json({ today: todayStr(), foods: list });
  });

  app.get('/api/foods/:id', (req, res) => {
    const food = getFood.get(Number(req.params.id));
    if (!food) return res.status(404).json({ error: 'not found' });
    const history = db.prepare('SELECT * FROM storage_history WHERE food_id = ? ORDER BY id DESC').all(food.id);
    res.json({ ...evaluate(food), history });
  });

  app.post('/api/foods', (req, res) => {
    const b = req.body || {};
    const errs = validateFood(b);
    if (errs.length) return res.status(400).json({ errors: errs });
    const storage = b.storage || '냉장';
    // 해동은 냉동 상태에서의 전환으로만 생긴다. 기록할 때 직접 선택할 수 없다.
    if (storage === '해동') return res.status(400).json({ errors: ['해동 상태로는 기록할 수 없습니다. 냉동으로 기록한 뒤 해동하세요.'] });
    const info = db.prepare(`INSERT INTO foods (name, quantity, storage, was_thawed, basis_date, basis_kind, package_expiry, reference_id)
      VALUES (?,?,?,?,?,?,?,?)`).run(
      String(b.name).trim(), b.quantity ?? null, storage, 0,
      b.basisDate, b.basisKind, b.packageExpiry || null, b.referenceId ? Number(b.referenceId) : null,
    );
    res.status(201).json(evaluate(getFood.get(Number(info.lastInsertRowid))));
  });

  app.put('/api/foods/:id', (req, res) => {
    const food = getFood.get(Number(req.params.id));
    if (!food) return res.status(404).json({ error: 'not found' });
    const b = req.body || {};
    const errs = validateFood(b, true);
    if (errs.length) return res.status(400).json({ errors: errs });
    const next = {
      name: b.name !== undefined ? String(b.name).trim() : food.name,
      quantity: b.quantity !== undefined ? b.quantity : food.quantity,
      basis_date: b.basisDate ?? food.basis_date,
      basis_kind: b.basisKind ?? food.basis_kind,
      package_expiry: b.packageExpiry !== undefined ? b.packageExpiry || null : food.package_expiry,
      reference_id: b.referenceId !== undefined ? (b.referenceId ? Number(b.referenceId) : null) : food.reference_id,
    };
    db.prepare(`UPDATE foods SET name=?, quantity=?, basis_date=?, basis_kind=?, package_expiry=?, reference_id=? WHERE id=?`)
      .run(next.name, next.quantity, next.basis_date, next.basis_kind, next.package_expiry, next.reference_id, food.id);
    res.json(evaluate(getFood.get(food.id)));
  });

  app.delete('/api/foods/:id', (req, res) => {
    const info = db.prepare('DELETE FROM foods WHERE id = ?').run(Number(req.params.id));
    res.status(info.changes ? 200 : 404).json({ ok: !!info.changes });
  });

  app.post('/api/foods/:id/consume', (req, res) => {
    const info = db.prepare('UPDATE foods SET consumed = 1 WHERE id = ?').run(Number(req.params.id));
    res.status(info.changes ? 200 : 404).json({ ok: !!info.changes });
  });

  const NO_WEB = ['refrozen', 'invalid_basis_date', 'invalid_package_date'];
  // 웹 검색 실행·저장. 기한이 안 구해지는 식재료에만. 실패해도 예외를 던지지 않고 { found:false }로 돌려준다.
  async function runWebLookup(foodId) {
    const food = evaluate(getFood.get(foodId));
    if (!ai || !ai.webLookup || food.expiry.status === 'ok' || NO_WEB.includes(food.expiry.reason)) return { found: false, skipped: true };
    const out = await ai.webLookup(food.name, food.storage);
    if (out.found) {
      db.prepare('UPDATE foods SET web_days = ?, web_storage = ?, web_note = ?, web_sources = ? WHERE id = ?')
        .run(out.days, food.storage, out.text, JSON.stringify(out.sources), food.id);
    }
    return out;
  }

  // ---- 보관 상태 변경 (F4)
  app.post('/api/foods/:id/storage', async (req, res) => {
    const food = getFood.get(Number(req.params.id));
    if (!food) return res.status(404).json({ error: 'not found' });
    let to = req.body && req.body.to;
    if (!STORAGES.includes(to)) return res.status(400).json({ errors: ['보관 상태는 냉장/냉동/해동 중 하나입니다.'] });
    // 냉동 → 냉장 은 해동으로 간주 (PRD 5.4)
    if (food.storage === '냉동' && to === '냉장') to = '해동';
    if (to === food.storage) return res.status(400).json({ errors: ['현재와 같은 보관 상태입니다.'] });
    if (!TRANSITIONS[food.storage].includes(to)) {
      return res.status(400).json({ errors: [to === '해동'
        ? '해동은 냉동 상태의 식품에서만 할 수 있습니다.'
        : '해동한 식품은 냉장으로 되돌릴 수 없습니다. 해동 상태가 곧 냉장 보관입니다.'] });
    }
    // 재냉동은 경고 후 허용. 확인 없이 요청하면 409로 돌려보낸다.
    if (food.storage === '해동' && to === '냉동' && !(req.body && req.body.confirmRefreeze)) {
      return res.status(409).json({
        needsConfirm: 'refreeze',
        errors: ['해동한 식품을 다시 얼리면 품질과 안전을 보장할 수 없어 기한을 계산하지 않습니다. 그래도 변경할까요?'],
      });
    }
    const wasThawed = food.was_thawed || to === '해동' ? 1 : 0;
    db.prepare('UPDATE foods SET storage = ?, was_thawed = ? WHERE id = ?').run(to, wasThawed, food.id);
    const after = evaluate(getFood.get(food.id));
    const reason = after.reasonText || (after.expiry.status === 'ok' ? `${after.expiry.source.text} 기준` : null);
    const hid = db.prepare('INSERT INTO storage_history (food_id, from_storage, to_storage, result_label, reason) VALUES (?,?,?,?,?)')
      .run(food.id, food.storage, to, after.expiry.label, reason).lastInsertRowid;
    // 보관 상태가 바뀌어 기한을 못 구하면 새 상태 기준으로 웹 검색을 자동 실행 (해동일 기산을 위해 이력 기록 뒤에 수행)
    let webSearched = false;
    let final = after;
    if (after.expiry.status !== 'ok') {
      try {
        const out = await runWebLookup(food.id);
        webSearched = !out.skipped;
        final = evaluate(getFood.get(food.id));
        if (final.expiry.status === 'ok') {
          db.prepare('UPDATE storage_history SET result_label = ?, reason = ? WHERE id = ?').run(final.expiry.label, `${final.expiry.source.text} 기준`, hid);
        }
      } catch { /* 검색 실패 시 "확인 필요" 유지 */ }
    }
    const history = db.prepare('SELECT * FROM storage_history WHERE food_id = ? ORDER BY id DESC').all(food.id);
    res.json({ ...final, history, webSearched });
  });

  // ---- AI (F6, F7) — ai 모듈이 주입된 경우에만 활성화
  app.post('/api/ai/recipe', async (req, res) => {
    if (!ai) return res.status(503).json({ error: 'AI가 설정되지 않았습니다. .env의 BAZE_API_KEY를 확인하세요.' });
    try {
      const ids = (req.body && req.body.foodIds) || [];
      const foods = ids.map((id) => getFood.get(Number(id))).filter(Boolean).map(evaluate);
      if (!foods.length) return res.status(400).json({ error: '식재료를 선택하세요.' });
      res.json(await ai.recipe(foods, todayStr()));
    } catch (e) {
      res.status(502).json({ error: String(e.message || e) });
    }
  });

  // 참고용 웹 검색: 근거 자료에 기한이 없을 때만 허용. 결과는 저장·계산에 쓰지 않는다.
  app.post('/api/foods/:id/web-reference', async (req, res) => {
    if (!ai || !ai.webLookup) return res.status(503).json({ error: 'AI가 설정되지 않았습니다. .env의 BAZE_API_KEY를 확인하세요.' });
    const row = getFood.get(Number(req.params.id));
    if (!row) return res.status(404).json({ error: '식재료를 찾을 수 없습니다.' });
    const food = evaluate(row);
    if (food.expiry.status === 'ok') return res.status(409).json({ error: '근거 자료에 기한이 있어 웹 검색을 하지 않습니다.' });
    if (food.expiry.reason && ['refrozen', 'invalid_basis_date', 'invalid_package_date'].includes(food.expiry.reason)) {
      return res.status(409).json({ error: `${food.reasonText} 웹 검색 값으로 대신하지 않습니다.` });
    }
    try {
      const out = await runWebLookup(food.id);
      const after = evaluate(getFood.get(food.id));
      res.json({ ...out, food: after, notice: out.found && !out.official ? '협회 자료가 아닌 비공식 출처(업체·쇼핑몰·블로그 등) 검색 결과입니다. 이 값으로 기한을 계산했지만 신뢰도가 낮은 참고용입니다. 포장지 표기를 우선하세요.' : '협회 자료가 아닌 인터넷 검색 결과입니다. 이 값으로 기한을 계산했지만 참고용입니다. 포장지 표기를 확인하세요.' });
    } catch (e) {
      res.status(502).json({ error: String(e.message || e) });
    }
  });

  app.post('/api/ai/ask', async (req, res) => {
    if (!ai) return res.status(503).json({ error: 'AI가 설정되지 않았습니다. .env의 BAZE_API_KEY를 확인하세요.' });
    try {
      const { question, foodId } = req.body || {};
      if (!String(question || '').trim()) return res.status(400).json({ error: '질문을 입력하세요.' });
      const food = foodId ? getFood.get(Number(foodId)) : null;
      res.json(await ai.ask(String(question), food ? evaluate(food) : null, todayStr()));
    } catch (e) {
      res.status(502).json({ error: String(e.message || e) });
    }
  });

  return app;
}

module.exports = { createApp, todayStr };

if (require.main === module) {
  try { require('node:process').loadEnvFile(path.join(__dirname, '../.env')); } catch { /* .env 없음 */ }
  const db = openDb();
  const n = loadReferenceIfEmpty(db);
  let ai = null;
  try { ai = require('./ai').createAi(); } catch { ai = null; }
  const port = Number(process.env.PORT || 3000);
  // 기본은 내 컴퓨터에서만 접속(인증이 없는 앱). 다른 기기에서 쓰려면 HOST=0.0.0.0 과 ALLOWED_HOSTS=접속주소 로 열되, 네트워크를 믿을 수 있을 때만.
  const host = process.env.HOST || '127.0.0.1';
  createApp(db, { ai }).listen(port, host, () => {
    console.log(`참고값 ${n}행 적재됨. http://localhost:${port}  (AI: ${ai ? '켜짐' : '꺼짐'})`);
  });
}
