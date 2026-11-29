// ข้อมูลอ้างอิงจากแหล่งทางการ (ไม่ใช่ AI) — โหลดจาก data/ref/*.json ที่สคริปต์ใน scripts/ref/ สร้างไว้
//   aliases_tmt.json      TMT (สวรส.)                 ชื่อการค้าในไทย → ชื่อสามัญ
//   aliases_fda_th.json   อย. (รายการเอกสารกำกับยา)    ชื่อการค้าไทย/อังกฤษ → ชื่อสามัญ
//   aliases_fda_reg.json  อย. (ทะเบียนตำรับยา)         ชื่อการค้าไทย/อังกฤษ → ชื่อสามัญ
//   aliases_rxnorm.json   RxNorm (NLM)               ชื่อพ้อง/ชื่อสากล + ชื่อการค้าต่างประเทศ
//   docs_fda_pil.json     อย. เอกสารกำกับยาสำหรับประชาชน (ภาษาไทย)
//   docs_openfda.json     openFDA เอกสารกำกับยา FDA (ภาษาอังกฤษ)
// และข้อมูลในแอปเอง: ชื่อในวงเล็บของบัญชียาหลัก (เช่น Aciclovir (Acyclovir)) + พจนานุกรมชื่อไทย (thaiDrugNames.js)
// ไฟล์เปลี่ยนเมื่อไหร่ โหลดใหม่อัตโนมัติตอนเริ่ม server
const path = require('node:path');
const fs = require('node:fs');
const { db } = require('./db');
const THAI_NAMES = require('./thaiDrugNames');

const REF_DIR = path.join(__dirname, '..', 'data', 'ref');

// ---------- ทำชื่อยาให้อยู่ในรูปเดียวกัน (ต้องตรงกับ scripts/ref/common.py) ----------
const SALT_WORDS = new Set(['hydrochloride', 'dihydrochloride', 'hcl', 'sodium', 'potassium', 'maleate', 'besilate', 'besylate',
  'sulfate', 'sulphate', 'tartrate', 'acetate', 'hydrobromide', 'trihydrate', 'monohydrate', 'dihydrate',
  'calcium', 'magnesium', 'fumarate', 'citrate', 'mesylate', 'mesilate', 'succinate', 'bisulfate',
  'phosphate', 'bromide', 'chloride', 'nitrate', 'anhydrous', 'hemihydrate', 'disodium', 'dipropionate',
  'propionate', 'valerate', 'hyclate', 'pamoate', 'embonate', 'lactate', 'gluconate', 'carbonate',
  'tab', 'tablet', 'tablets', 'cap', 'capsule', 'capsules', 'mg', 'g', 'mcg', 'ml', 'syrup', 'injection',
  'oral', 'cream', 'ointment', 'solution', 'suspension', 'usp', 'bp']);

const normText = (s) => String(s || '').normalize('NFC').replace(/ํา/g, 'ำ').trim().toLowerCase().replace(/\s+/g, ' ');

function partKey(part) {
  const p = part.replace(/\([^)]*\)/g, ' ').replace(/\b([a-z]+)ic acid\b/g, '$1ate');
  const words = p.split(/[^a-z0-9฀-๿-]+/).filter((w) => w && !/^\d/.test(w));
  const core = words.filter((w) => !SALT_WORDS.has(w));
  return (core.length ? core : words).join(' ');
}
// 'Amlodipine besilate' → 'amlodipine', 'Amoxicillin trihydrate + Potassium clavulanate' → 'amoxicillin+clavulanate'
function genericKey(name) {
  const parts = normText(name).split(/\s*(?:\+|\/|;|,| and | with )\s*/).filter((p) => p.trim());
  return [...new Set(parts.map(partKey).filter(Boolean))].sort().join('+');
}

function parenSynonyms(name) {
  const out = [];
  for (const m of String(name).matchAll(/\(([^()]+)\)/g)) {
    const inner = m[1].trim();
    if (inner.length < 5 || /\d|ชนิด|factor|recombinant|inhibitor|vaccine|preservative| or /i.test(inner) || inner === inner.toUpperCase()
      || /^(as|in|with|without|for|whole|trivalent|tetravalent|quadrivalent|live|inactivated)\b/i.test(inner)) continue;
    out.push(inner);
  }
  return out;
}

db.exec(`
  CREATE TABLE IF NOT EXISTS ref_aliases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alias TEXT NOT NULL,
    alias_norm TEXT NOT NULL,
    generic TEXT NOT NULL,
    med_key TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'trade',
    lang TEXT NOT NULL DEFAULT 'en',
    source TEXT NOT NULL,
    maker TEXT NOT NULL DEFAULT '',
    ref TEXT NOT NULL DEFAULT '',
    region TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_ref_aliases_norm ON ref_aliases(alias_norm);
  CREATE INDEX IF NOT EXISTS idx_ref_aliases_key ON ref_aliases(med_key);
  CREATE TABLE IF NOT EXISTS ref_docs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    generic TEXT NOT NULL,
    med_key TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL,
    lang TEXT NOT NULL DEFAULT 'th',
    title TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT '',
    published_at TEXT NOT NULL DEFAULT '',
    form TEXT NOT NULL DEFAULT '',
    sections TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS idx_ref_docs_key ON ref_docs(med_key);
  CREATE TABLE IF NOT EXISTS ref_sources (
    source TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    url TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL,
    fetched_at TEXT NOT NULL DEFAULT '',
    count INTEGER NOT NULL DEFAULT 0,
    release TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS ref_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`);

// แหล่งที่มา (ชื่อที่แสดงในแอป) — ลำดับ = ความน่าเชื่อถือ/ความเกี่ยวข้องกับคนไทย
const SOURCE_INFO = {
  fda_pil: { short: 'อย.', priority: 1 },
  fda_th: { short: 'อย.', priority: 2 },
  fda_reg: { short: 'อย.', priority: 2 },
  tmt: { short: 'TMT', priority: 3 },
  nlem: { short: 'บัญชียาหลัก', priority: 4 },
  app: { short: 'เป๋ายา', priority: 5 },
  rxnorm: { short: 'RxNorm', priority: 6 },
  openfda: { short: 'FDA สหรัฐฯ', priority: 7 },
};
const BUILTIN_SOURCES = {
  nlem: { label: 'บัญชียาหลักแห่งชาติ (ชื่อในวงเล็บ)', url: '', kind: 'aliases' },
  app: { label: 'พจนานุกรมชื่อยาภาษาไทยของแอป', url: '', kind: 'aliases' },
};

// ---------- ดัชนีชื่อยาในบัญชียาหลัก ----------
let medIndex = null; // key → { id, generic }
function medicineIndex() {
  if (medIndex) return medIndex;
  medIndex = new Map();
  const rows = db.prepare('SELECT MIN(id) AS id, generic_name FROM medicines GROUP BY generic_name ORDER BY MIN(id)').all();
  for (const r of rows) {
    const k = genericKey(r.generic_name);
    if (k && !medIndex.has(k)) medIndex.set(k, { id: r.id, generic: r.generic_name });
  }
  for (const r of rows) {
    for (const syn of parenSynonyms(r.generic_name)) {
      const k = genericKey(syn);
      if (k && !medIndex.has(k)) medIndex.set(k, { id: r.id, generic: r.generic_name });
    }
  }
  return medIndex;
}

// ---------- โหลดไฟล์ ----------
function refFiles() {
  try {
    return fs.readdirSync(REF_DIR).filter((f) => /^(aliases|docs)_[a-z0-9_]+\.json$/.test(f)).sort();
  } catch { return []; }
}

function loadRefData({ force = false } = {}) {
  medIndex = null;
  const files = refFiles();
  const thaiSig = THAI_NAMES.length;
  const medCount = db.prepare('SELECT COUNT(*) AS n FROM medicines').get().n;
  const sig = JSON.stringify([2, medCount, thaiSig, files.map((f) => { const s = fs.statSync(path.join(REF_DIR, f)); return [f, s.size, Math.round(s.mtimeMs)]; })]);
  const old = db.prepare("SELECT v FROM ref_meta WHERE k = 'sig'").get();
  if (!force && old && old.v === sig) return { reloaded: false };

  const idx = medicineIndex();
  const insAlias = db.prepare(`INSERT INTO ref_aliases (alias, alias_norm, generic, med_key, kind, lang, source, maker, ref, region)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insDoc = db.prepare(`INSERT INTO ref_docs (generic, med_key, source, lang, title, url, published_at, form, sections)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insSource = db.prepare(`INSERT OR REPLACE INTO ref_sources (source, label, url, kind, fetched_at, count, release) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const summary = {};
  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM ref_aliases; DELETE FROM ref_docs; DELETE FROM ref_sources;');
    const seen = new Set();
    const addAlias = (a, source) => {
      const alias = String(a.alias || '').trim();
      const aliasNorm = normText(alias);
      if (aliasNorm.length < 2) return false;
      const key = genericKey(a.generic);
      const medKey = idx.has(key) ? key : '';
      const dedupe = `${aliasNorm}|${key}|${source}`;
      if (seen.has(dedupe)) return false;
      seen.add(dedupe);
      insAlias.run(alias, aliasNorm, String(a.generic), medKey, a.kind || 'trade', a.lang || 'en', source,
        String(a.maker || ''), String(a.ref || ''), String(a.region || ''));
      return true;
    };
    // ข้อมูลในแอปเอง
    let n = 0;
    for (const { generic } of idx.values()) {
      for (const syn of parenSynonyms(generic)) if (addAlias({ alias: syn, generic, kind: 'synonym', lang: 'en' }, 'nlem')) n++;
    }
    summary.nlem = n;
    n = 0;
    for (const [aliases, name, label] of THAI_NAMES) {
      for (const alias of aliases) if (addAlias({ alias, generic: name, kind: 'thai', lang: 'th' }, 'app')) n++;
      const common = String(label).split(' (')[0];
      if (common && !aliases.includes(common)) addAlias({ alias: common, generic: name, kind: 'common', lang: 'th' }, 'app');
    }
    summary.app = n;
    for (const [src, info] of Object.entries(BUILTIN_SOURCES)) insSource.run(src, info.label, info.url, info.kind, '', summary[src] || 0, '');

    // ไฟล์จากสคริปต์ดึงข้อมูล (ไฟล์ aliases ก่อน เพื่อใช้แปลงชื่อสากลในไฟล์ docs)
    const docsFiles = [];
    for (const f of files) {
      let data;
      try { data = JSON.parse(fs.readFileSync(path.join(REF_DIR, f), 'utf8')); } catch (err) {
        console.warn(`อ่าน data/ref/${f} ไม่ได้: ${err.message}`);
        continue;
      }
      const source = String(data.source || f.replace(/^(aliases|docs)_|\.json$/g, ''));
      if (data.kind === 'docs' || f.startsWith('docs_')) { docsFiles.push([f, source, data]); continue; }
      n = 0;
      for (const a of data.items || []) if (addAlias(a, source)) n++;
      summary[source] = n;
      insSource.run(source, String(data.label || source), String(data.url || ''), 'aliases', String(data.fetchedAt || ''), n, String(data.release || ''));
    }
    // ชื่อที่ยังโยงกับยาไม่ได้ (เช่น ชื่อการค้าที่อ้างชื่อสากล "acetaminophen") → ลองแปลงผ่านชื่อพ้อง
    const synKey = new Map(db.prepare("SELECT alias_norm, med_key FROM ref_aliases WHERE med_key != '' AND kind IN ('synonym', 'thai')").all()
      .map((r) => [genericKey(r.alias_norm), r.med_key]));
    const unresolved = db.prepare("SELECT id, generic FROM ref_aliases WHERE med_key = ''").all();
    const upd = db.prepare('UPDATE ref_aliases SET med_key = ? WHERE id = ?');
    for (const r of unresolved) {
      const k = synKey.get(genericKey(r.generic));
      if (k) upd.run(k, r.id);
    }
    for (const [, source, data] of docsFiles) {
      n = 0;
      for (const d of data.items || []) {
        const key = genericKey(d.generic);
        const medKey = idx.has(key) ? key : (synKey.get(key) || '');
        if (!medKey || !d.sections || !Object.keys(d.sections).length) continue;
        insDoc.run(String(d.generic), medKey, source, d.lang || 'en', String(d.title || ''), String(d.url || ''),
          String(d.publishedAt || ''), String(d.form || ''), JSON.stringify(d.sections));
        n++;
      }
      summary[source] = n;
      insSource.run(source, String(data.label || source), String(data.url || ''), 'docs', String(data.fetchedAt || ''), n, String(data.release || ''));
    }
    db.prepare("INSERT OR REPLACE INTO ref_meta (k, v) VALUES ('sig', ?)").run(sig);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  aliasCache = null;
  console.log(`โหลดข้อมูลอ้างอิงแล้ว: ${Object.entries(summary).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  return { reloaded: true, summary };
}

// ---------- ค้นหา ----------
let aliasCache = null; // alias_norm → { medKey, alias, kind, source }
function aliasMap() {
  if (aliasCache) return aliasCache;
  aliasCache = new Map();
  const rows = db.prepare("SELECT alias, alias_norm, med_key, kind, source FROM ref_aliases WHERE med_key != ''").all();
  rows.sort((a, b) => (SOURCE_INFO[a.source]?.priority || 9) - (SOURCE_INFO[b.source]?.priority || 9));
  for (const r of rows) if (!aliasCache.has(r.alias_norm)) aliasCache.set(r.alias_norm, { medKey: r.med_key, alias: r.alias, kind: r.kind, source: r.source });
  return aliasCache;
}

const medOf = (key) => medicineIndex().get(key) || null;

// ชื่อใดก็ได้ (ชื่อการค้า ชื่อไทย ชื่อพ้อง ชื่อสามัญ) → ยาในบัญชียาหลัก { id, generic, alias, kind, source }
function resolveName(text) {
  const n = normText(text);
  if (!n) return null;
  const bare = n.replace(/^ยา/, '');
  const hit = aliasMap().get(n) || aliasMap().get(bare);
  if (hit) {
    const med = medOf(hit.medKey);
    if (med) return { ...med, alias: hit.alias, kind: hit.kind, source: hit.source };
  }
  const med = medOf(genericKey(n));
  if (med) return { ...med, alias: '', kind: 'generic', source: 'nlem' };
  // ตัดความแรง/รูปแบบท้ายชื่อ เช่น "Sara 500" → "sara"
  const first = n.split(/\s+\d|\s+(?:tab|cap|mg)/)[0];
  if (first !== n) return resolveName(first);
  return null;
}

// หาชื่อการค้า/ชื่อพ้องในข้อความ (จากกล้อง/OCR/AI) → [{ id, generic, alias, kind, source }]
function findAliasesInText(text, limit = 5) {
  const words = normText(text).split(/[^a-z0-9฀-๿-]+/).filter(Boolean);
  const map = aliasMap();
  const found = new Map();
  for (let size = 3; size >= 1; size--) {
    for (let i = 0; i + size <= words.length; i++) {
      const gram = words.slice(i, i + size).join(' ');
      if (gram.length < 4 || /^\d/.test(gram)) continue;
      const hit = map.get(gram);
      if (!hit || found.has(hit.medKey)) continue;
      const med = medOf(hit.medKey);
      if (med) found.set(hit.medKey, { ...med, alias: hit.alias, kind: hit.kind, source: hit.source });
    }
  }
  return [...found.values()].slice(0, limit);
}

// ชื่อทั้งหมดของยาตัวหนึ่ง + เอกสารทางการ สำหรับหน้ารายละเอียดยา
function referenceFor(genericName) {
  const key = genericKey(genericName);
  const sources = new Map(db.prepare('SELECT * FROM ref_sources').all().map((s) => [s.source, s]));
  const srcOut = (s) => ({ id: s, short: SOURCE_INFO[s]?.short || s, label: sources.get(s)?.label || s, url: sources.get(s)?.url || '' });
  const names = {};
  const rows = db.prepare('SELECT alias, alias_norm, kind, lang, source, maker, region FROM ref_aliases WHERE med_key = ?').all(key);
  rows.sort((a, b) => (SOURCE_INFO[a.source]?.priority || 9) - (SOURCE_INFO[b.source]?.priority || 9) || a.alias.length - b.alias.length);
  const byNorm = new Map();
  for (const r of rows) {
    const k = `${r.kind}|${r.alias_norm}`;
    if (!byNorm.has(k)) {
      const item = { name: r.alias, lang: r.lang, region: r.region, sources: [] };
      byNorm.set(k, item);
      (names[r.kind] = names[r.kind] || []).push(item);
    }
    const item = byNorm.get(k);
    if (!item.sources.includes(r.source)) item.sources.push(r.source);
    if (r.region !== 'US') item.region = item.region === 'US' ? '' : item.region;
  }
  // ชื่อการค้า: ยี่ห้อที่ขายในไทยก่อน (อย./TMT) แล้วค่อยต่างประเทศ จำกัดจำนวนไม่ให้รก
  if (names.trade) {
    names.trade.sort((a, b) => (a.region === 'US') - (b.region === 'US'));
    names.tradeTotal = names.trade.length;
    names.trade = names.trade.slice(0, 30);
  }
  const docs = db.prepare('SELECT * FROM ref_docs WHERE med_key = ?').all(key)
    .sort((a, b) => (SOURCE_INFO[a.source]?.priority || 9) - (SOURCE_INFO[b.source]?.priority || 9))
    .map((d) => ({ source: srcOut(d.source), lang: d.lang, title: d.title, url: d.url, publishedAt: d.published_at, form: d.form, sections: JSON.parse(d.sections) }));
  const used = new Set([...rows.map((r) => r.source), ...docs.map((d) => d.source.id)]);
  return { names, docs, sources: [...used].map(srcOut) };
}

// รายชื่อสำหรับจับคู่ในกล้อง (ฝั่งเบราว์เซอร์): ชื่อการค้า/ชื่อพ้องภาษาอังกฤษที่โยงกับยาได้
let scanCache = null;
function scanAliases() {
  if (scanCache && scanCache.at === aliasCache) return scanCache.items;
  const items = [];
  for (const [norm, hit] of aliasMap()) {
    if (!/^[a-z][a-z0-9 -]{3,40}$/.test(norm) || hit.kind === 'thai' || hit.kind === 'common') continue;
    const med = medOf(hit.medKey);
    if (med && genericKey(norm) !== hit.medKey) items.push({ id: med.id, name: hit.alias, generic: med.generic });
  }
  scanCache = { at: aliasCache, items };
  return items;
}

// แนะนำชื่อตอนพิมพ์: ชื่อการค้า/ชื่อไทยที่ขึ้นต้นด้วยคำค้น
function suggestAliases(q, limit = 8) {
  const n = normText(q).replace(/^ยา/, '');
  if (n.length < 2) return [];
  const like = `${n.replace(/[%_\\]/g, '\\$&')}%`;
  const rows = db.prepare(`SELECT alias, med_key, kind, source FROM ref_aliases WHERE med_key != '' AND alias_norm LIKE ? ESCAPE '\\'
    ORDER BY length(alias_norm) LIMIT 60`).all(like);
  rows.sort((a, b) => (SOURCE_INFO[a.source]?.priority || 9) - (SOURCE_INFO[b.source]?.priority || 9));
  const out = [];
  const seen = new Set();
  for (const r of rows) {
    const med = medOf(r.med_key);
    const k = normText(r.alias);
    if (!med || seen.has(k)) continue;
    seen.add(k);
    out.push({ alias: r.alias, generic: med.generic, kind: r.kind, source: r.source });
    if (out.length >= limit) break;
  }
  return out;
}

// ประวัติแพ้ยา: เทียบทั้งชื่อตรง ๆ และชื่อการค้า/ชื่อไทย (เช่น บันทึกว่าแพ้ "ซาร่า" → เตือนเมื่อเปิด Paracetamol)
function allergyHits(allergies, drugName) {
  const { allergyMatches } = require('./util');
  const direct = allergyMatches(allergies, drugName);
  const target = resolveName(drugName);
  const tKey = target ? genericKey(target.generic) : genericKey(drugName);
  return allergies.filter((a) => {
    if (direct.includes(a)) return true;
    const r = resolveName(a.drug_name);
    return r && tKey && genericKey(r.generic).split('+').some((k) => tKey.split('+').includes(k));
  });
}

// สรุปแหล่งข้อมูลที่โหลดอยู่ (หน้า "ที่มาของข้อมูลยา")
function sourcesSummary() {
  return db.prepare('SELECT * FROM ref_sources').all()
    .sort((a, b) => (SOURCE_INFO[a.source]?.priority || 9) - (SOURCE_INFO[b.source]?.priority || 9))
    .map((s) => ({ id: s.source, short: SOURCE_INFO[s.source]?.short || s.source, label: s.label, url: s.url, kind: s.kind, count: s.count, fetchedAt: s.fetched_at, release: s.release }));
}

// เอกสารทางการสำหรับให้ AI สรุป (ภาษาไทยก่อน)
function docsFor(genericName) {
  return referenceFor(genericName).docs;
}

loadRefData();

module.exports = { sourcesSummary, allergyHits, loadRefData, genericKey, normText, resolveName, findAliasesInText, referenceFor, scanAliases, suggestAliases, docsFor, SOURCE_INFO };

if (require.main === module) {
  console.log(loadRefData({ force: true }));
}