'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { extractStorage } = require('./engine');

const CSV_PATH = path.join(__dirname, '../../doc/소비기한_참고값/all_records.csv');
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '../data/app.db');

function parseCsv(text) {
  const t = text.replace(/^﻿/, '');
  const rows = [];
  let row = [], f = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && t[i + 1] === '\n') i++;
      row.push(f); f = ''; rows.push(row); row = [];
    } else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  const header = rows[0];
  return rows.slice(1).filter((r) => r.length === header.length).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
}

function openDb(dbPath = DB_PATH) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS reference_values (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category_no INTEGER, category TEXT, section_no TEXT, section TEXT,
      type_id TEXT NOT NULL, experiment TEXT, item TEXT, description TEXT,
      storage TEXT, shelf_life_label TEXT, quality_limit TEXT,
      safety_factor TEXT, reference_value TEXT, factor_basis TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ref_type ON reference_values(type_id);
    CREATE TABLE IF NOT EXISTS foods (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      quantity TEXT,
      storage TEXT NOT NULL DEFAULT '냉장',
      was_thawed INTEGER NOT NULL DEFAULT 0,
      basis_date TEXT NOT NULL,
      basis_kind TEXT NOT NULL,
      package_expiry TEXT,
      reference_id INTEGER REFERENCES reference_values(id),
      consumed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );
    CREATE TABLE IF NOT EXISTS storage_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      food_id INTEGER NOT NULL REFERENCES foods(id) ON DELETE CASCADE,
      changed_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      from_storage TEXT, to_storage TEXT,
      result_label TEXT, reason TEXT
    );
  `);
  // 웹 검색 참고 기간 (협회 자료 아님). 기존 DB에는 컬럼만 추가한다.
  const cols = db.prepare('PRAGMA table_info(foods)').all().map((c) => c.name);
  for (const [name, type] of [['web_days', 'INTEGER'], ['web_storage', 'TEXT'], ['web_note', 'TEXT'], ['web_sources', 'TEXT']]) {
    if (!cols.includes(name)) db.exec(`ALTER TABLE foods ADD COLUMN ${name} ${type}`);
  }
  return db;
}

function loadReferenceIfEmpty(db, csvPath = CSV_PATH) {
  const n = db.prepare('SELECT COUNT(*) AS n FROM reference_values').get().n;
  if (n > 0) return n;
  const records = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  const ins = db.prepare(`INSERT INTO reference_values
    (category_no, category, section_no, section, type_id, experiment, item, description, storage,
     shelf_life_label, quality_limit, safety_factor, reference_value, factor_basis)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  db.exec('BEGIN');
  try {
    for (const r of records) {
      ins.run(
        Number(r.category_no), r.category, r.section_no, r.section, r.type_id, r.experiment,
        r.item, r.description, extractStorage(r.description).join('/'),
        r.shelf_life_label, r.quality_limit, r.safety_factor, r.reference_value, r.factor_basis,
      );
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return records.length;
}

module.exports = { openDb, loadReferenceIfEmpty, parseCsv };
