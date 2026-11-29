// วัดความแม่นยำขั้น "OCR → จับคู่ชื่อยา" (ไม่ใช้ AI) จากข้อความ OCR ที่อ่านไว้แล้ว (ocr.json)
// ใช้: node scripts/testdata/benchmark_matchers.mjs <โฟลเดอร์ชุดทดสอบ> <ชื่อ=URL server> [<ชื่อ=URL> ...]
//   เช่น node scripts/testdata/benchmark_matchers.mjs test-images/synthetic new=http://localhost:3000
// - "local" = ตัวจับคู่บนเครื่อง (ฟังก์ชันจาก public/js/screens/scan.jsx แบบเดียวกับตอนสแกนสด)
// - server แต่ละตัว = POST /api/ai/scan แบบไม่ใช้ AI (ต้องสมัคร/เข้าสู่ระบบอัตโนมัติด้วยบัญชีทดสอบ)
// ผลลัพธ์: <โฟลเดอร์>/benchmark_results.csv และ benchmark_summary.json
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const [dir, ...servers] = process.argv.slice(2);
if (!dir) { console.error('ใส่โฟลเดอร์ชุดทดสอบ'); process.exit(1); }

// ---------- เฉลย + ข้อความ OCR ----------
function parseCSV(text) {
  const rows = []; let row = []; let cell = ''; let q = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const head = rows.shift().map((h) => h.trim());
  return rows.filter((r) => r.some(Boolean)).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}
const truth = parseCSV(fs.readFileSync(path.join(dir, 'ground_truth.csv'), 'utf8'));
const ocr = JSON.parse(fs.readFileSync(path.join(dir, 'ocr.json'), 'utf8'));

// ---------- ตัวชี้วัด (เหมือนหน้า /eval.html) ----------
const SALTS = new Set(['hydrochloride', 'hcl', 'sodium', 'potassium', 'maleate', 'besilate', 'besylate', 'sulfate', 'sulphate', 'tartrate',
  'acetate', 'hydrobromide', 'trihydrate', 'monohydrate', 'dihydrate', 'calcium', 'magnesium', 'fumarate', 'citrate', 'mesylate',
  'succinate', 'phosphate', 'bromide', 'chloride', 'nitrate', 'anhydrous', 'bisulfate', 'tab', 'tablet', 'tablets', 'cap', 'capsule', 'mg', 'g', 'ml']);
function drugKey(name) {
  const parts = String(name || '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/\b([a-z]+)ic acid\b/g, '$1ate')
    .split(/\s*(?:\+|\/|,| and )\s*/).filter(Boolean);
  return [...new Set(parts.map((p) => {
    const w = p.split(/[^a-z0-9-]+/).filter((x) => x && !/^\d/.test(x));
    const core = w.filter((x) => !SALTS.has(x));
    return (core.length ? core : w).join(' ');
  }).filter(Boolean))].sort().join('+');
}
const allKeys = (n) => { const s = new Set([drugKey(n)]); for (const m of String(n || '').matchAll(/\(([^()]+)\)/g)) s.add(drugKey(m[1])); s.delete(''); return s; };
const sameDrug = (a, b) => Boolean(a && b) && [...allKeys(b)].some((k) => allKeys(a).has(k));
const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
function lev(a, b) {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
// CER/WER เทียบเฉพาะส่วนภาษาอังกฤษของฉลาก (ภาษาไทยบนฉลากไม่นับ เพราะ OCR ตั้งเป็นภาษาอังกฤษ)
const cer = (t, o) => { const a = norm(t); return a ? lev(a, norm(o)) / a.length : null; };
const wer = (t, o) => { const a = norm(t).split(' ').filter(Boolean); return a.length ? lev(a, norm(o).split(' ').filter(Boolean)) / a.length : null; };
const mean = (xs) => { const a = xs.filter((x) => x != null && !Number.isNaN(x)); return a.length ? a.reduce((s, x) => s + x, 0) / a.length : null; };

// ---------- ตัวจับคู่บนเครื่อง (ดึงฟังก์ชันจาก scan.jsx) ----------
const scanSrc = fs.readFileSync(path.join(ROOT, 'public/js/screens/scan.jsx'), 'utf8');
const a = scanSrc.indexOf('const NAME_SYNONYMS'); const b = scanSrc.indexOf('// ตัดเฉพาะส่วนในกรอบสแกน');
const { buildNameIndex, matchNames, ocrTokens, editDistance } = new Function(`${scanSrc.slice(a, b)}; return { buildNameIndex, matchNames, ocrTokens, editDistance };`)();
function nameInText(expected, text) {
  if (!expected) return null;
  const tokens = ocrTokens(text);
  const words = String(expected).toLowerCase().replace(/\([^)]*\)/g, ' ').split(/[^a-z]+/).filter((w) => w.length >= 4 && !SALTS.has(w));
  if (!words.length) return null;
  return words.every((w) => tokens.some((t) => t === w || (w.length >= 5 && t[0] === w[0] && editDistance(t, w, w.length >= 8 ? 2 : 1) <= (w.length >= 8 ? 2 : 1))));
}

// ---------- server ----------
async function login(base) {
  const user = `bench${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const r = await fetch(`${base}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ firstName: 'bench', lastName: 'mark', age: 70, disease: '-', email: `${user}@test.local`, username: user, password: 'bench123456' }) });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  if (!cookie) throw new Error(`สมัครบัญชีทดสอบที่ ${base} ไม่ได้ (${r.status})`);
  return cookie;
}

const sv = servers.map((s) => { const [name, url] = s.split('='); return { name, url }; });
const names = await (await fetch(`${(sv[0] || { url: 'http://localhost:3000' }).url}/api/medicines/names`)).json();
const index = buildNameIndex([...names.items, ...(names.aliases || []).map((x) => ({ id: x.id, matchName: x.name, name: x.generic }))]);
const idToName = new Map(names.items.map((n) => [n.id, n.name]));
for (const s of sv) s.cookie = await login(s.url);

const modes = ['local', ...sv.map((s) => s.name)];
const results = [];
for (const t of truth) {
  const text = ocr[t.file]?.text || '';
  const row = { ...t, ocr: text.replace(/\s+/g, ' ').trim(), cer: t.label_text ? cer(t.label_text, text) : null, wer: t.label_text ? wer(t.label_text, text) : null,
    nameInOcr: nameInText(t.drug_name, text) };
  const found = matchNames(text, index);
  row.local = found ? idToName.get(found.id) || found.name : '';
  for (const s of sv) {
    const r = await fetch(`${s.url}/api/ai/scan`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: s.cookie }, body: JSON.stringify({ ocrText: text, noAI: true }) });
    const d = await r.json();
    if (!r.ok) throw new Error(`${s.name}: server ตอบ ${r.status} ${d.error || ''} (ตั้ง API_RATE_LIMIT/AI_SCAN_LIMIT ให้สูงตอนทดสอบ)`);
    row[s.name] = d.matches?.[0]?.genericName || '';
  }
  for (const m of modes) row[`${m}_ok`] = t.drug_name ? sameDrug(t.drug_name, row[m]) : !row[m];
  results.push(row);
}

// ---------- สรุป ----------
function summarize(rows) {
  const out = { n: rows.length, cer: mean(rows.map((r) => r.cer)), wer: mean(rows.map((r) => r.wer)), nameInOcr: mean(rows.map((r) => (r.nameInOcr == null ? null : Number(r.nameInOcr)))) };
  for (const m of modes) {
    const pos = rows.filter((r) => r.drug_name); const neg = rows.filter((r) => !r.drug_name);
    const pred = rows.filter((r) => r[m]);
    out[m] = {
      accuracy: rows.filter((r) => r[`${m}_ok`]).length / rows.length,
      top1: pos.length ? pos.filter((r) => r[`${m}_ok`]).length / pos.length : null,
      precision: pred.length ? pred.filter((r) => r.drug_name && sameDrug(r.drug_name, r[m])).length / pred.length : null,
      fpr: neg.length ? neg.filter((r) => r[m]).length / neg.length : null,
    };
  }
  return out;
}
const groups = [...new Set(results.map((r) => r.group))].sort();
const summary = { ALL: summarize(results) };
for (const g of groups) summary[g] = summarize(results.filter((r) => r.group === g));
const cNotes = [...new Set(results.filter((r) => r.group === 'C').map((r) => r.note))];
for (const n of cNotes) summary[`C:${n}`] = summarize(results.filter((r) => r.group === 'C' && r.note === n));

const cols = ['file', 'group', 'note', 'drug_name', 'cer', 'wer', 'nameInOcr', ...modes.flatMap((m) => [m, `${m}_ok`]), 'ocr'];
const csvCell = (v) => { const s = v == null ? '' : typeof v === 'number' ? v.toFixed(3) : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
fs.writeFileSync(path.join(dir, 'benchmark_results.csv'), '﻿' + [cols.join(','), ...results.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n'));
fs.writeFileSync(path.join(dir, 'benchmark_summary.json'), JSON.stringify(summary, null, 1));
const pct = (x) => (x == null ? '   –  ' : `${(x * 100).toFixed(1).padStart(5)}%`);
console.log(`group            n    CER    WER  name-in-OCR | ${modes.map((m) => `${m}: acc / top1 / prec / FPR`).join(' | ')}`);
for (const [g, s] of Object.entries(summary)) {
  console.log(`${g.padEnd(16)} ${String(s.n).padStart(3)} ${s.cer?.toFixed(3) ?? '  –  '} ${s.wer?.toFixed(3) ?? '  –  '} ${pct(s.nameInOcr)} | ${modes.map((m) => `${pct(s[m].accuracy)} ${pct(s[m].top1)} ${pct(s[m].precision)} ${pct(s[m].fpr)}`).join(' | ')}`);
}