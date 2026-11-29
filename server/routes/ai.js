// เภสัชกร AI (แชท) และอ่านฉลากยาจากภาพ
// ถ้าตั้ง GROQ_API_KEY หรือ GEMINI_API_KEY ใน .env จะใช้ AI (ดู server/llm.js); ถ้าไม่ตั้งจะใช้คำตอบสำเร็จรูป/จับคู่ชื่อยาจากฐานข้อมูล
// API key อยู่ฝั่งเซิร์ฟเวอร์เท่านั้น ไม่ถูกส่งไปที่เบราว์เซอร์
const express = require('express');
const { db } = require('../db');
const { HttpError, str, parseJSON, allergyMatches } = require('../util');
const { toMedicine } = require('./medicines');
const { rateLimit } = require('../rateLimit');

const { resolveThaiName } = require('../thaiDrugNames');
const ref = require('../refdata');
const { allergyHits } = ref;
const router = express.Router();
// จำกัดการใช้ AI ต่อผู้ใช้ (กันค่าใช้จ่าย API บานปลาย)
const chatLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: Number(process.env.AI_CHAT_LIMIT) || 30, key: (req) => `u${req.userId}`, message: 'ถามบ่อยเกินไป' });
const scanLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: Number(process.env.AI_SCAN_LIMIT) || 20, key: (req) => `u${req.userId}`, message: 'สแกนบ่อยเกินไป' });
const { callAI, hasAI, aiInfo, hasSecondModel, keyFormatProblem } = require('../llm');

// โหมดทดสอบความแม่นยำ (หน้า /eval.html): ตั้ง EVAL_MODE=1 ตอนรันบนเครื่องตัวเอง เพื่อไม่ให้ติดจำกัดจำนวนครั้ง
// ห้ามตั้งบน Railway — การจำกัดจำนวนครั้งช่วยกันโควตา AI หมด
const evalMode = () => process.env.EVAL_MODE === '1' && process.env.NODE_ENV !== 'production';
const unlessEval = (limiter) => (req, res, next) => (evalMode() ? next() : limiter(req, res, next));

// เก็บผลสรุปข้อมูลยาจาก AI ไว้ (ยาตัวเดียวกันถามครั้งเดียว ประหยัดโควตา และเปิดเร็วขึ้น)
db.exec(`
  CREATE TABLE IF NOT EXISTS medicine_ai_info (
    cache_key TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);
const infoLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 40, key: (req) => `u${req.userId}`, message: 'ขอข้อมูลยาบ่อยเกินไป' });

const DISCLAIMER = 'ข้อมูลนี้เป็นคำแนะนำทั่วไป ไม่ใช่การวินิจฉัย หากอาการรุนแรงหรือไม่แน่ใจ โปรดปรึกษาแพทย์หรือเภสัชกร';

// ข้อมูลสุขภาพของผู้ใช้ ให้ AI ตอบได้ตรงตัวมากขึ้น
function userContext(userId) {
  const u = db.prepare('SELECT age, chronic_diseases FROM users WHERE id = ?').get(userId) || {};
  const allergies = db.prepare('SELECT drug_name, symptom FROM allergies WHERE user_id = ?').all(userId);
  const meds = db.prepare('SELECT name, dosage, time_note FROM my_meds WHERE user_id = ?').all(userId);
  return [
    u.age ? `อายุ ${u.age} ปี` : null,
    `โรคประจำตัว: ${parseJSON(u.chronic_diseases, []).join(', ') || 'ไม่มี/ไม่ระบุ'}`,
    `ประวัติแพ้ยา: ${allergies.map((a) => `${a.drug_name}${a.symptom ? ` (${a.symptom})` : ''}`).join(', ') || 'ไม่มี/ไม่ระบุ'}`,
    `ยาที่ใช้ประจำ: ${meds.map((m) => [m.name, m.dosage, m.time_note].filter(Boolean).join(' ')).join('; ') || 'ไม่มี/ไม่ระบุ'}`,
  ].filter(Boolean).join('\n');
}

function ruleBasedReply(text) {
  const q = text.toLowerCase();
  if (/ปวดหัว|ไข้|พารา|paracetamol/.test(q)) {
    return 'สำหรับผู้ใหญ่ที่ปวดหัวหรือมีไข้ ยาพาราเซตามอล 500 มก. ทานครั้งละ 1-2 เม็ด ห่างกันอย่างน้อย 4-6 ชั่วโมงเมื่อมีอาการ และไม่เกิน 8 เม็ด (4 กรัม) ต่อวัน ผู้ที่เป็นโรคตับหรือดื่มแอลกอฮอล์เป็นประจำควรปรึกษาเภสัชกรก่อน หากไข้ไม่ลงใน 3 วันควรพบแพทย์ครับ';
  }
  if (/แพ้|ผื่น|บวม|หายใจ/.test(q)) {
    return 'หากสงสัยว่าแพ้ยา เช่น ผื่นคัน ปากหรือตาบวม ให้หยุดยาทันที ถ้าหายใจลำบาก แน่นหน้าอก หรือหน้ามืด ให้โทร 1669 หรือไปโรงพยาบาลทันที และบันทึกชื่อยาไว้ในเมนู "ประวัติแพ้ยา" เพื่อแสดงแพทย์ครั้งต่อไปครับ';
  }
  if (/ลืม(ทาน|กิน)ยา/.test(q)) {
    return 'ถ้าลืมทานยา ให้ทานทันทีที่นึกได้ แต่ถ้าใกล้เวลามื้อถัดไปแล้ว ให้ข้ามมื้อที่ลืมไปและทานมื้อถัดไปตามปกติ ห้ามเพิ่มยาเป็น 2 เท่า ยาบางชนิด เช่น ยาคุมกำเนิดหรือยาต้านไวรัส มีวิธีเฉพาะ ควรถามเภสัชกรครับ';
  }
  if (/ก่อนอาหาร|หลังอาหาร/.test(q)) {
    return 'ยาก่อนอาหาร ควรทานก่อนอาหารประมาณ 30 นาที - 1 ชั่วโมง ส่วนยาหลังอาหาร ทานหลังอาหารทันทีจนถึง 15-30 นาที ถ้าฉลากเขียนต่างจากนี้ให้ทำตามฉลากครับ';
  }
  if (/เก็บยา|หมดอายุ/.test(q)) {
    return 'ควรเก็บยาในที่แห้ง พ้นแสงแดด อุณหภูมิไม่เกิน 30 องศา ไม่เก็บในรถหรือห้องน้ำ ยาน้ำที่เปิดแล้วส่วนใหญ่ใช้ได้ประมาณ 1 เดือน และยาที่สี กลิ่น หรือลักษณะเปลี่ยนไปไม่ควรใช้ต่อครับ';
  }
  return 'ขอบคุณสำหรับคำถามครับ ตอนนี้ระบบตอบได้เฉพาะคำถามพื้นฐาน (เช่น ปวดหัว/ไข้, แพ้ยา, ลืมทานยา, ก่อน/หลังอาหาร, การเก็บยา) หากต้องการคำแนะนำเฉพาะตัว แนะนำให้ปรึกษาเภสัชกรประจำร้านยาครับ';
}

// POST /api/ai/chat  { messages: [{ sender: 'user'|'bot', text }] }
router.post('/chat', chatLimit, async (req, res) => {
  const messages = Array.isArray(req.body?.messages) ? req.body.messages.slice(-12) : [];
  const last = messages.filter((m) => m.sender === 'user').pop();
  const lastText = str(last?.text, 2000);
  if (!lastText) throw new HttpError(400, 'กรุณาพิมพ์คำถาม');

  if (!hasAI()) {
    return res.json({ reply: ruleBasedReply(lastText), mode: 'basic' });
  }

  const system = `คุณคือ "เภสัชกร AI" ของแอปเป๋ายา ตอบเป็นภาษาไทย สุภาพ กระชับ เข้าใจง่ายสำหรับคนทั่วไปและผู้สูงอายุ
- ให้ข้อมูลทั่วไปเรื่องยา วิธีใช้ ผลข้างเคียง การเก็บรักษา และเมื่อไรควรพบแพทย์
- ห้ามวินิจฉัยโรค ห้ามแนะนำให้หยุดหรือเปลี่ยนยาที่แพทย์สั่งเอง
- ถ้าเป็นอาการฉุกเฉิน (หายใจลำบาก เจ็บหน้าอก หมดสติ แพ้ยารุนแรง) ให้แนะนำโทร 1669 ทันที
- ถ้ายาที่ถามตรงกับประวัติแพ้ยาของผู้ใช้ ต้องเตือนชัดเจน
- ลงท้ายด้วยการแนะนำให้ยืนยันกับเภสัชกร/แพทย์เมื่อเป็นเรื่องเฉพาะบุคคล

ข้อมูลผู้ใช้:
${userContext(req.userId)}`;

  const contents = messages
    .map((m) => ({ role: m.sender === 'user' ? 'user' : 'model', parts: [{ text: str(m.text, 2000) }] }))
    .filter((m) => m.parts[0].text);
  while (contents.length && contents[0].role !== 'user') contents.shift();

  const reply = await callAI({ system, contents });
  res.json({ reply: reply.trim() || ruleBasedReply(lastText), mode: 'ai' });
});

// จับคู่ข้อความกับชื่อยาในฐานข้อมูล
// ชื่อเรียกอื่นของยา (ชื่อ US/ชื่อเก่า → ชื่อที่ใช้ในบัญชียาหลัก)
const NAME_SYNONYMS = {
  acetaminophen: 'paracetamol', albuterol: 'salbutamol', amoxycillin: 'amoxicillin', frusemide: 'furosemide',
  adrenaline: 'epinephrine', noradrenaline: 'norepinephrine', chlorphenamine: 'chlorpheniramine', lignocaine: 'lidocaine',
  cephalexin: 'cefalexin', acetylsalicylic: 'aspirin', glyburide: 'glibenclamide', cyclosporin: 'ciclosporin', rifampin: 'rifampicin',
};
const COMMON_FIRST_WORDS = new Set(['fresh', 'dried', 'liquid', 'cream', 'oral', 'sodium', 'potassium', 'calcium', 'magnesium', 'water', 'aluminium', 'zinc', 'ferrous',
  'human', 'normal', 'dextrose', 'glucose', 'vitamin', 'compound', 'concentrated', 'sterile', 'purified', 'activated']);
// แก้ตัวเลขที่ OCR อ่านสลับกับตัวอักษร (เหมือนฝั่งเครื่อง): "AMLODIP1NE" → amlodipine, "PARACETAM0L" → paracetamol
const OCR_FIX = { 0: 'o', 1: 'l', 5: 's', 8: 'b', 6: 'g' };
const fixOcrWord = (w) => ((w.match(/[a-z]/g) || []).length >= 3 && /\d/.test(w) && !/^\d/.test(w) ? w.replace(/[01568]/g, (d) => OCR_FIX[d]) : w);
const nameWords = (s) => [...new Set(String(s).toLowerCase().split(/[^a-z0-9-]+/).map(fixOcrWord)
  .filter((w) => w.length >= 4 && !/\d/.test(w)).map((w) => NAME_SYNONYMS[w] || w))];

// ระยะแก้ไข (Levenshtein) แบบหยุดเมื่อเกินเกณฑ์
function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
// คำในชื่อยาตรงกับคำในข้อความไหม: ตรงเป๊ะ = 1, สะกดผิดเล็กน้อย = 0.7, ไม่ตรง = 0
function wordHit(word, tokens) {
  if (tokens.has(word)) return 1;
  if (word.length < 6) return 0;
  const max = word.length >= 9 ? 2 : 1;
  for (const t of tokens) if (t[0] === word[0] && editDistance(t, word, max) <= max) return 0.7;
  return 0;
}

// คำในชื่อยาทุกตัว (คำนวณครั้งเดียว ใช้ซ้ำทุกการสแกน)
let wordIndex = null;
function medicineWordIndex() {
  const count = db.prepare('SELECT COUNT(*) AS n FROM medicines').get().n;
  if (!wordIndex || wordIndex.count !== count) {
    const rows = db.prepare('SELECT MIN(id) AS id, generic_name FROM medicines GROUP BY generic_name').all();
    // coreWords = คำนอกวงเล็บ (ชื่อในวงเล็บเป็นชื่อพ้อง ไม่บังคับว่าต้องเจอ)
    wordIndex = { count, items: rows.map((r) => ({ id: r.id, words: nameWords(r.generic_name), coreWords: nameWords(r.generic_name.replace(/\([^)]*\)/g, ' ')) })) };
  }
  return wordIndex.items;
}

// หายาในบัญชียาหลักจากข้อความ: ต้องเจอคำแรกของชื่อยาครบทั้งคำ แล้วเรียงตามจำนวนคำที่ตรง
// เช่น "Amoxicillin 500 mg" → Amoxicillin ธรรมดาก่อน Amoxicillin + Clavulanate
function findMedicinesInText(text, limit = 5) {
  // ชื่อการค้า/ชื่อพ้องจากแหล่งทางการ (เช่น "TYLENOL", "ซาร่า", "Acetaminophen") มาก่อน
  const viaAlias = ref.findAliasesInText(text, limit);
  const tokens = new Set(nameWords(text));
  if (!tokens.size && !viaAlias.length) return [];
  const scored = [];
  for (const n of medicineWordIndex()) {
    const { words, coreWords } = n;
    const core = coreWords.length;
    if (!words.length) continue;
    const first = wordHit(words[0], tokens);
    if (!first) continue;
    const hits = words.map((w) => wordHit(w, tokens));
    const hit = hits.reduce((a, b) => a + b, 0);
    const full = hits.filter(Boolean).length;
    const coreFull = coreWords.filter((w) => wordHit(w, tokens)).length;
    if (COMMON_FIRST_WORDS.has(words[0]) && (core < 2 || coreFull < core)) continue; // เช่น เจอแค่ "sodium" ไม่นับ ต้องเจอครบทุกคำ (นอกวงเล็บ)
    if (core >= 3 && coreFull < Math.ceil(core / 2)) continue; // ชื่อยาว (นอกวงเล็บ) ต้องเจออย่างน้อยครึ่งหนึ่ง
    // คำที่ไม่เจอหักแรงขึ้น: ชื่อยาวที่บังเอิญมีคำซ้ำกับฉลากไม่ชนะชื่อที่ตรงครบ
    scored.push({ id: n.id, score: hit * 10 - (words.length - full) * 4 });
  }
  scored.sort((x, y) => y.score - x.score);
  const ids = [...new Set([...viaAlias.map((a) => a.id), ...scored.map((h) => h.id)])].slice(0, limit);
  return ids.map((id) => {
    const m = toMedicine(db.prepare('SELECT * FROM medicines WHERE id = ?').get(id));
    const a = viaAlias.find((x) => x.id === id);
    return a ? { ...m, matchedAlias: a.alias, matchedVia: a.source } : m;
  });
}

// POST /api/ai/scan  { image: 'base64 jpeg (ไม่มี prefix)', ocrText: 'ข้อความที่ OCR อ่านได้' }
// ---------- อ่านฉลากยาด้วย AI ----------
// ทำให้แม่นขึ้นด้วย 4 ชั้น:
//   1) ส่ง "รายชื่อยาที่น่าจะเป็น" จาก OCR + ฐานข้อมูลไปให้ AI ด้วย (AI เลือกจากรายการได้ สะกดถูกเสมอ)
//   2) prompt แบบเป็นขั้นตอน: อ่านข้อความทั้งหมดก่อน → หาตัวยาสำคัญ → แยกชื่อการค้า/ชื่อสามัญ → ระบุหลักฐาน
//   3) ตรวจคำตอบ: ชื่อยาต้องอยู่ในฐานข้อมูล และต้องมีหลักฐานในข้อความบนฉลาก ไม่อย่างนั้นลดความมั่นใจ
//   4) ไม่แน่ใจ → ขอความเห็นที่สองจากโมเดลอีกตัว ตอบตรงกัน = มั่นใจขึ้น, ตอบต่างกัน = ให้ผู้ใช้เลือก
const CONF_LEVEL = { low: 0, medium: 1, high: 2 };
const LEVEL_CONF = ['low', 'medium', 'high'];
const sameMed = (a, b) => Boolean(a && b) && ref.genericKey(a.genericName) === ref.genericKey(b.genericName);

function scanPrompts(ocrText, candidates, age) {
  const candList = candidates.length
    ? candidates.map((m) => `- ${m.genericName}${m.matchedAlias ? ` (บนฉลากอาจเขียนว่า "${m.matchedAlias}")` : ''}`).join('\n')
    : '(ไม่มี)';
  const system = `คุณคือเภสัชกรไทยที่อ่านฉลากยาเก่งมาก ดูภาพยา (ฉลาก กล่อง ขวด แผงยา ซองยาโรงพยาบาล ซึ่งอาจเอียง กลับหัว สะท้อนแสง หรือเห็นแค่บางส่วน) แล้วระบุว่าเป็นยาอะไร
ตอบเป็น JSON เท่านั้น ข้อความอธิบายเป็นภาษาไทย ชื่อยาเป็นภาษาอังกฤษ

ทำตามขั้นตอนนี้:
1. อ่านข้อความทั้งหมดที่เห็นในภาพก่อน ทั้งภาษาไทยและอังกฤษ ใส่ใน extractedText (คัดตามที่เห็น ไม่แก้คำ)
2. หา "ตัวยาสำคัญ" (active ingredient) มักอยู่ใต้ชื่อการค้า หรือหลังคำว่า "each tablet contains", "ประกอบด้วย", "ตัวยาสำคัญ", "สารสำคัญ" หรือเป็นชื่อที่ตามด้วยความแรง เช่น "500 mg"
3. แยกชื่อการค้า (brandName เช่น SARA, TYLENOL, NORVASC) ออกจากชื่อสามัญ (drugName เช่น Paracetamol, Amlodipine) ถ้าเห็นแค่ชื่อการค้า ให้บอกชื่อสามัญของยี่ห้อนั้นเฉพาะเมื่อมั่นใจ
4. ยาสูตรผสม ใส่ตัวยาสำคัญทุกตัวใน activeIngredients และ drugName ให้คั่นด้วย " + "
5. evidence = คำบนฉลากที่ใช้ยืนยันชื่อยา คัดมาตรงตามที่เห็นในภาพ
6. ถ้าชื่อยาตรงกับรายชื่อใน "รายชื่อยาที่น่าจะเป็น" ให้ใช้ชื่อตามรายการนั้น (สะกดตามนั้น) ถ้าไม่ตรงเลย ให้ตอบชื่อที่เห็นจริงในภาพ ห้ามเลือกจากรายการถ้าภาพไม่ได้เขียนแบบนั้น

กติกา:
- ระบุยาจากข้อความที่เห็นจริงในภาพเท่านั้น ถ้าอ่านชื่อยาไม่ได้ ให้ drugName เป็น "" และ confidence เป็น "low" ห้ามเดาจากสี รูปร่าง หรือรูปเม็ดยา
- confidence: "high" = เห็นชื่อยาชัดเจนครบ, "medium" = เห็นบางส่วนหรือเบลอแต่ค่อนข้างแน่ใจ, "low" = ไม่แน่ใจ
- ถ้าไม่ใช่ยา (เช่น ขนม อาหาร เครื่องสำอาง) ให้ isMedicine เป็น false และ drugName เป็น ""
- labelInstruction: ใส่เฉพาะวิธีใช้ที่พิมพ์อยู่บนบรรจุภัณฑ์หรือซองยาในภาพ ถ้าไม่มี ให้ใส่ ""
- usedFor / howToUse / sideEffects / cautions: ข้อมูลทั่วไปของยานี้ตามเอกสารกำกับยามาตรฐาน สำหรับผู้ใหญ่ เขียนสั้น เข้าใจง่ายสำหรับผู้สูงอายุ
- howToUse: ขนาดยาปกติสำหรับผู้ใหญ่ตามความแรงที่เห็น ถ้าเป็นยาที่แพทย์ต้องปรับขนาดเฉพาะคน (เช่น ยาความดัน เบาหวาน ยาฆ่าเชื้อ ยาจิตเวช) ให้เขียนว่า "ใช้ตามที่แพทย์สั่ง" พร้อมข้อปฏิบัติทั่วไป
- เด็ก หญิงตั้งครรภ์/ให้นมบุตร ผู้ป่วยโรคตับหรือไต ให้แนะนำปรึกษาเภสัชกร/แพทย์ก่อนใช้ ห้ามระบุขนาดยาเด็กเอง${age ? `\n- ผู้ใช้อายุ ${age} ปี` : ''}`;
  const prompt = `ข้อความที่ระบบอ่านตัวหนังสือ (OCR) อ่านได้เบื้องต้น (อาจผิด ใช้ประกอบเท่านั้น): "${ocrText || '-'}"

รายชื่อยาที่น่าจะเป็น (จากฐานข้อมูลบัญชียาหลัก เทียบกับข้อความ OCR):
${candList}

ตอบ JSON รูปแบบนี้:
{"extractedText":"ข้อความทั้งหมดที่อ่านได้จากภาพ","isMedicine":true,"activeIngredients":["ชื่อสามัญของตัวยาสำคัญแต่ละตัว"],"drugName":"ชื่อสามัญทางยา","brandName":"ชื่อการค้า","strength":"ความแรง เช่น 10 mg","dosageForm":"รูปแบบยา เช่น ยาเม็ด","evidence":"คำบนฉลากที่ยืนยันชื่อยา","confidence":"high|medium|low","usedFor":"ใช้รักษาอะไร","howToUse":"วิธีใช้ทั่วไป","labelInstruction":"วิธีใช้ที่พิมพ์บนฉลาก","sideEffects":"ผลข้างเคียงที่พบบ่อย","cautions":"ข้อควรระวัง"}`;
  return { system, prompt };
}

function parseScanAnswer(text) {
  const raw = parseJSON(text, null) || parseJSON((String(text).match(/\{[\s\S]*\}/) || [''])[0], null);
  if (!raw || typeof raw !== 'object') return null;
  const field = (k, max = 600) => str(Array.isArray(raw[k]) ? raw[k].join(', ') : raw[k], max);
  const ingredients = (Array.isArray(raw.activeIngredients) ? raw.activeIngredients : [])
    .map((x) => str(x, 120)).filter(Boolean).slice(0, 6);
  const isMedicine = raw.isMedicine !== false;
  return {
    isMedicine,
    drugName: isMedicine ? field('drugName', 200) : '',
    brandName: field('brandName', 200),
    activeIngredients: ingredients,
    strength: field('strength', 100),
    dosageForm: field('dosageForm', 100),
    usedFor: field('usedFor'),
    howToUse: field('howToUse'),
    labelInstruction: field('labelInstruction'),
    sideEffects: field('sideEffects'),
    cautions: field('cautions'),
    evidence: field('evidence', 300),
    extractedText: field('extractedText', 1500),
    confidence: ['high', 'medium', 'low'].includes(raw.confidence) ? raw.confidence : 'low',
  };
}

// ชื่อที่ AI ตอบ → ยาในบัญชียาหลัก (ลองชื่อสามัญ → ตัวยาสำคัญ → ชื่อการค้า)
function matchAnswer(result) {
  const tries = [result.drugName, result.activeIngredients.join(' + '), result.brandName].filter(Boolean);
  for (const t of tries) {
    const viaRef = ref.resolveName(t);
    const found = findMedicinesInText(t);
    if (viaRef && !found.some((m) => m.id === viaRef.id)) {
      found.unshift(toMedicine(db.prepare('SELECT * FROM medicines WHERE id = ?').get(viaRef.id)));
    }
    if (found.length) return found;
  }
  return [];
}

// ชื่อยามีหลักฐานในข้อความบนฉลากไหม (กัน AI ตอบชื่อยาที่ไม่ได้เขียนไว้ในภาพ)
function hasEvidence(result, med, ocrText) {
  const tokens = new Set(nameWords(`${result.extractedText} ${result.evidence} ${ocrText}`));
  if (!tokens.size) return false;
  const names = [result.drugName, result.brandName, ...result.activeIngredients, med?.genericName, med?.matchedAlias].filter(Boolean);
  return names.some((n) => {
    const words = nameWords(n).filter((w) => !COMMON_FIRST_WORDS.has(w));
    return words.length > 0 && wordHit(words[0], tokens) > 0;
  });
}

async function askVision({ image, ocrText, candidates, age, excludeModels = [] }) {
  const { system, prompt } = scanPrompts(ocrText, candidates, age);
  const out = await callAI({
    system,
    json: true,
    temperature: 0.1,
    maxTokens: 1800,
    excludeModels,
    withMeta: true,
    contents: [{ role: 'user', parts: [{ text: prompt }, { inline_data: { mime_type: 'image/jpeg', data: image } }] }],
  });
  const result = parseScanAnswer(out.text);
  if (!result) return null;
  const matches = result.drugName || result.brandName ? matchAnswer(result) : [];
  return { result, matches, model: out.model };
}

router.post('/scan', unlessEval(scanLimit), async (req, res) => {
  const ocrText = str(req.body?.ocrText, 3000);
  const image = typeof req.body?.image === 'string' ? req.body.image.replace(/^data:image\/\w+;base64,/, '') : '';
  const quick = req.body?.quick === true; // สแกนสดอัตโนมัติ: ไม่ขอความเห็นที่สอง (ประหยัดโควตา)

  // noAI: ใช้แค่ข้อความจาก OCR จับคู่กับฐานข้อมูล (หน้าทดสอบใช้เทียบผล "ไม่มี AI" กับ "มี AI")
  if (!hasAI() || !image || req.body?.noAI === true) {
    const matches = findMedicinesInText(ocrText);
    return res.json({
      mode: 'ocr',
      result: {
        extractedText: ocrText,
        drugName: matches[0]?.genericName || '',
        confidence: matches.length ? 'medium' : 'low',
        aiAdvice: matches.length
          ? 'พบชื่อยาที่ตรงกับบัญชียาหลัก ดูรายละเอียดเพิ่มเติมได้ด้านล่าง (เปิดใช้ AI เพื่อให้บอกวิธีใช้ด้วย)'
          : 'ยังอ่านชื่อยาไม่ได้ ลองถ่ายให้ชัดขึ้น หรือเปิดใช้ AI (ใส่ GEMINI_API_KEY) เพื่อให้อ่านภาพได้แม่นขึ้น',
      },
      matches,
      allergyWarnings: [],
      disclaimer: DISCLAIMER,
    });
  }

  const u = db.prepare('SELECT age FROM users WHERE id = ?').get(req.userId) || {};
  // 1) รายชื่อยาที่น่าจะเป็นจากข้อความ OCR (ชื่อสามัญ + ชื่อการค้า/ชื่อพ้อง สะกดผิดเล็กน้อยก็เจอ)
  const candidates = ocrText ? findMedicinesInText(ocrText, 8) : [];

  const first = await askVision({ image, ocrText, candidates, age: u.age });
  if (!first) throw new HttpError(502, 'AI อ่านฉลากไม่สำเร็จ กรุณาลองใหม่');
  let { result, matches } = first;
  const verification = { ocrAgree: false, evidence: false, secondOpinion: null, models: [first.model] };

  // 3) ตรวจคำตอบ
  const top = matches[0];
  verification.ocrAgree = Boolean(top && candidates.length && sameMed(top, candidates[0]));
  verification.evidence = result.drugName ? hasEvidence(result, top, ocrText) : false;
  let level = CONF_LEVEL[result.confidence];
  if (result.drugName) {
    if (verification.ocrAgree) level = Math.max(level, 1) + (level >= 1 ? 1 : 0); // OCR กับ AI ตอบตรงกัน
    else if (!verification.evidence) level -= 1; // ไม่เจอชื่อยาในข้อความบนฉลากเลย
    if (!top) level = Math.min(level, 1); // ไม่อยู่ในบัญชียาหลัก/ชื่อการค้าที่รู้จัก
  }
  level = Math.max(0, Math.min(2, level));

  // 4) ไม่แน่ใจ → ถามโมเดลอีกตัว
  let alternatives = [];
  if (!quick && result.isMedicine && level < 2 && hasSecondModel()) {
    try {
      const second = await askVision({ image, ocrText, candidates, age: u.age, excludeModels: [first.model] });
      if (second) {
        verification.models.push(second.model);
        const a = matches[0];
        const b = second.matches[0];
        if (a && b && sameMed(a, b)) {
          verification.secondOpinion = 'agree';
          level = Math.min(2, level + 1);
        } else if (!result.drugName && second.result.drugName && CONF_LEVEL[second.result.confidence] >= 1 && b) {
          // ตัวแรกอ่านไม่ออก แต่ตัวที่สองอ่านได้ → ใช้คำตอบตัวที่สอง (ความมั่นใจปานกลาง)
          verification.secondOpinion = 'filled';
          ({ result, matches } = second);
          verification.evidence = hasEvidence(second.result, b, ocrText);
          level = verification.evidence ? 1 : 0;
        } else if (a || b) {
          verification.secondOpinion = 'disagree';
          verification.otherName = second.result.drugName || second.result.brandName || '';
          level = 0;
          const seen = new Set();
          alternatives = [...matches.slice(0, 2), ...second.matches.slice(0, 2)].filter((m) => {
            const k = ref.genericKey(m.genericName);
            return seen.has(k) ? false : seen.add(k);
          });
        }
      }
    } catch { /* โมเดลที่สองใช้ไม่ได้ (เช่น โควตา): ใช้คำตอบแรกตามเดิม */ }
  }
  result.confidence = LEVEL_CONF[level];

  // ความมั่นใจต่ำ = ไม่แสดงวิธีใช้ กันผู้ใช้ทำตามข้อมูลของยาผิดตัว
  if (!result.drugName || result.confidence === 'low') {
    result.usedFor = ''; result.howToUse = ''; result.sideEffects = ''; result.cautions = '';
  }
  // ตอบต่างกัน: แสดงตัวเลือกทั้งหมดให้ผู้ใช้เลือกเอง
  if (alternatives.length) matches = alternatives;
  else if (!matches.length && result.drugName) matches = findMedicinesInText(`${result.drugName} ${ocrText}`);

  const allergies = db.prepare('SELECT * FROM allergies WHERE user_id = ?').all(req.userId);
  const names = [result.drugName, ...matches.map((m) => m.genericName)].filter(Boolean);
  const seenAllergy = new Set();
  const allergyWarnings = names.flatMap((n) => allergyHits(allergies, n))
    .filter((a) => (seenAllergy.has(a.id) ? false : seenAllergy.add(a.id)))
    .map((a) => ({ drugName: a.drug_name, symptom: a.symptom, severity: a.severity }));
  res.json({ mode: 'ai', result, matches, verification, allergyWarnings, disclaimer: DISCLAIMER });
});

// ชื่อที่คนทั่วไปเรียก สำหรับรายการยาประจำ: GET /api/ai/common-names?names=Paracetamol|Cetirizine
// - หายาในบัญชียาหลักที่ตรงกับชื่อที่ผู้ใช้พิมพ์ (ไว้กดไปหน้ารายละเอียดยา)
// - ดึงชื่อเรียกทั่วไปจากข้อมูล AI ที่เคยสรุปเก็บไว้แล้วเท่านั้น (ไม่เรียก AI ใหม่ ไม่เปลืองโควตา)
router.get('/common-names', (req, res) => {
  const names = String(req.query.names || '').split('|').map((n) => n.trim()).filter(Boolean).slice(0, 50);
  const items = {};
  for (const name of names) {
    // ชื่อไทยที่คนทั่วไปเรียก (เช่น "ยาพารา") → แปลงเป็นชื่อสามัญก่อนค้นในบัญชียาหลัก
    const thai = resolveThaiName(name);
    const lookup = thai ? thai.name : name;
    const exact = db.prepare('SELECT id, generic_name FROM medicines WHERE lower(generic_name) = lower(?) ORDER BY id LIMIT 1').get(lookup);
    const viaRef = !exact && ref.resolveName(lookup); // ชื่อการค้า/ชื่อพ้อง เช่น "Tylenol" → Paracetamol
    const med = exact || (viaRef && { id: viaRef.id, generic_name: viaRef.generic })
      || (() => { const m = findMedicinesInText(lookup, 1)[0]; return m && { id: m.id, generic_name: m.genericName }; })();
    if (!med) { items[name] = { medicineId: null, commonName: '', genericName: '' }; continue; }
    const prefix = `${med.generic_name.toLowerCase()}|`;
    const rows = db.prepare("SELECT data FROM medicine_ai_info WHERE substr(cache_key, 1, ?) = ? AND cache_key LIKE '%|v3%'").all(prefix.length, prefix);
    let info = null;
    for (const r of rows) { const d = parseJSON(r.data, null); if (d?.commonName) { info = d; break; } }
    items[name] = { medicineId: med.id, genericName: med.generic_name, commonName: info?.commonName || info?.thaiName || (thai ? thai.label.split(' (')[0] : ''), thaiName: info?.thaiName || '' };
  }
  res.json({ items });
});

// ---------- ข้อมูลยาสำหรับหน้ารายละเอียดยา ----------
// ลำดับความน่าเชื่อถือของแต่ละหัวข้อ:
//   1) เอกสารกำกับยาสำหรับประชาชนของ อย. (ภาษาไทย) — แสดงข้อความจากเอกสารตรง ๆ ไม่ผ่าน AI
//   2) เอกสารกำกับยา FDA สหรัฐฯ (openFDA) — ให้ AI แปล/สรุปเป็นภาษาไทยจากเอกสารนี้เท่านั้น
//   3) ไม่มีเอกสาร — AI สรุปจากความรู้ทั่วไป (ติดป้าย "สรุปโดย AI")
// info.fieldSources บอกที่มาของแต่ละหัวข้อ: 'fda_pil' | 'openfda' | 'ai'
const DOC_FIELDS = ['indications', 'howToUse', 'contraindications', 'cautions', 'sideEffects', 'interactions', 'pregnancy', 'storage', 'missedDose', 'overdose'];
const DOC_LABELS = {
  boxedWarning: 'Boxed warning', indications: 'Indications', howToUse: 'Dosage and administration', contraindications: 'Contraindications',
  cautions: 'Warnings and precautions', sideEffects: 'Adverse reactions', interactions: 'Drug interactions', pregnancy: 'Pregnancy',
  storage: 'Storage', overdose: 'Overdosage', missedDose: 'Missed dose', composition: 'Composition',
};
const crypto = require('node:crypto');

function docSections(doc) {
  const s = { ...doc.sections };
  if (s.boxedWarning) s.cautions = `[คำเตือนสำคัญ] ${s.boxedWarning}\n${s.cautions || ''}`.trim();
  return s;
}

// ชื่อการค้าจากแหล่งทางการ (ยี่ห้อที่ขายในไทยก่อน)
function officialBrandNames(reference) {
  const trade = reference.names.trade || [];
  const thai = trade.filter((t) => t.region !== 'US');
  const list = (thai.length ? thai : trade).slice(0, 8).map((t) => t.name);
  if (!list.length) return null;
  return { text: list.join(', ') + (thai.length ? '' : ' (ชื่อการค้าในสหรัฐฯ)'), sources: [...new Set((thai.length ? thai : trade).slice(0, 8).flatMap((t) => t.sources))] };
}

// ใส่ข้อมูลจากเอกสาร อย. ทับผลจาก AI + บอกที่มาของทุกหัวข้อ
function applyOfficial(info, reference, aiFieldSource) {
  const out = { ...info, fieldSources: {} };
  for (const f of DOC_FIELDS) if (out[f]) out.fieldSources[f] = aiFieldSource(f);
  for (const f of ['properties', 'tips', 'scientificName', 'drugClass']) if (out[f]) out.fieldSources[f] = 'ai';
  const thaiDoc = reference.docs.find((d) => d.source.id === 'fda_pil');
  if (thaiDoc) {
    const s = docSections(thaiDoc);
    for (const f of DOC_FIELDS) if (s[f]) { out[f] = s[f]; out.fieldSources[f] = 'fda_pil'; }
  }
  const brands = officialBrandNames(reference);
  if (brands) { out.brandNames = brands.text; out.fieldSources.brandNames = brands.sources.join(','); } else if (out.brandNames) out.fieldSources.brandNames = 'ai';
  out.usedFor = out.indications;
  out.basis = {
    type: reference.docs.length ? 'docs' : 'ai',
    docs: reference.docs.map((d) => ({ source: d.source, title: d.title, url: d.url, publishedAt: d.publishedAt, lang: d.lang })),
  };
  return out;
}

// GET /api/ai/medicine-info/:id
router.get('/medicine-info/:id', unlessEval(infoLimit), async (req, res) => {
  const row = db.prepare('SELECT * FROM medicines WHERE id = ?').get(Number(req.params.id));
  if (!row) throw new HttpError(404, 'ไม่พบข้อมูลยา');
  const reference = ref.referenceFor(row.generic_name);
  const enDoc = reference.docs.find((d) => d.lang === 'en');
  const thaiDoc = reference.docs.find((d) => d.source.id === 'fda_pil');
  const groundDocs = [thaiDoc, enDoc].filter(Boolean);
  // v3 = รูปแบบข้อมูลปัจจุบัน; ถ้ามีเอกสารอ้างอิง key จะผูกกับเวอร์ชันเอกสาร (เอกสารอัปเดต → สรุปใหม่)
  const docSig = groundDocs.map((d) => `${d.source.id}:${d.publishedAt}:${JSON.stringify(d.sections).length}`).join(',');
  const key = `${row.generic_name.toLowerCase()}|${String(row.dosage_form || '').toLowerCase()}|v3`
    + (docSig ? `|d${crypto.createHash('md5').update(docSig).digest('hex').slice(0, 8)}` : '');
  const aiFieldSource = (f) => (enDoc && docSections(enDoc)[f] ? 'openfda' : thaiDoc && docSections(thaiDoc)[f] ? 'fda_pil' : 'ai');
  const finish = (info, cached) => res.json({ info: info && applyOfficial(info, reference, aiFieldSource), cached, disclaimer: DISCLAIMER });

  const cached = db.prepare('SELECT data FROM medicine_ai_info WHERE cache_key = ?').get(key);
  if (cached) return finish(parseJSON(cached.data, null), true);
  if (!hasAI()) {
    // ไม่มี AI แต่มีเอกสาร อย. ภาษาไทย → แสดงจากเอกสารได้เลย
    if (thaiDoc) return finish({ known: true, commonName: '', oneLine: '' }, false);
    return res.json({ info: null, enabled: false, reference: { docs: reference.docs.length } });
  }

  const docText = groundDocs.map((d) => {
    const s = docSections(d);
    const body = Object.entries(s).filter(([k]) => k !== 'boxedWarning').map(([k, v]) => `## ${DOC_LABELS[k] || k}\n${String(v).slice(0, 1500)}`).join('\n');
    return `### ${d.title} (${d.source.label}${d.publishedAt ? `, ${d.publishedAt}` : ''})\n${body}`;
  }).join('\n\n').slice(0, 9000);

  const system = `คุณคือเภสัชกรไทย ให้ข้อมูลยาทั่วไปตามเอกสารกำกับยามาตรฐาน ตอบเป็น JSON ภาษาไทยเท่านั้น (ยกเว้นชื่อยาภาษาอังกฤษ) เขียนสั้น ชัด เข้าใจง่ายสำหรับผู้สูงอายุ
กติกา:
- ถ้าไม่รู้จักยานี้หรือไม่แน่ใจ ให้ "known": false และเว้นช่องอื่นว่าง ห้ามเดา
- ช่องไหนไม่แน่ใจ ให้เว้นว่าง "" ดีกว่าเดา โดยเฉพาะ scientificName และ brandNames
- howToUse: ขนาดยาทั่วไปสำหรับผู้ใหญ่ตามรูปแบบยา ถ้าเป็นยาที่แพทย์ต้องปรับขนาดเฉพาะคน (เช่น ยาความดัน เบาหวาน ยาฆ่าเชื้อ ยาจิตเวช ยาฉีด ยาเคมีบำบัด) ให้เขียน "ใช้ตามขนาดที่แพทย์สั่ง" พร้อมข้อปฏิบัติทั่วไป
- ห้ามระบุขนาดยาเด็ก ให้แนะนำปรึกษาแพทย์/เภสัชกร
- ช่องที่เป็นรายการ ให้คั่นแต่ละข้อด้วยการขึ้นบรรทัดใหม่ (\\n) ไม่เกิน 5 ข้อ ข้อละไม่เกิน 1 ประโยค
- ช่องอื่นไม่เกิน 3 ประโยค${docText ? `
- มี "เอกสารอ้างอิงทางการ" แนบมา: ช่อง indications, howToUse, contraindications, cautions, sideEffects, interactions, pregnancy, storage, missedDose, overdose
  ถ้าเอกสารมีหัวข้อนั้น ให้แปล/สรุปเป็นภาษาไทยจากเอกสารเท่านั้น ห้ามเพิ่มข้อมูลที่ไม่มีในเอกสาร
  ถ้าเอกสารไม่มีหัวข้อนั้น ตอบจากความรู้ทั่วไปได้ตามกติกาข้างบน (แอปจะติดป้ายว่า "สรุปโดย AI")
- เอกสาร FDA เป็นของสหรัฐฯ ถ้ามีข้อมูลเฉพาะสหรัฐฯ (เช่น ชื่อยี่ห้อ หน่วยออนซ์ เบอร์โทร) ให้ตัดออก` : ''}`;
  const prompt = `ยา: ${row.generic_name}
รูปแบบยา: ${row.dosage_form || '-'}${row.strength && row.strength !== 'ไม่ระบุ' ? `\nความแรง: ${row.strength}` : ''}
กลุ่มยา: ${row.subgroup || row.main_group || '-'}${docText ? `\n\nเอกสารอ้างอิงทางการ:\n${docText}\n` : ''}
ตอบ JSON:
{"known":true,
"commonName":"ชื่อที่คนไทยทั่วไปเรียกยานี้ สั้น ๆ เข้าใจง่าย เช่น ยาพารา, ยาแก้แพ้, ยาลดกรด, ยาฆ่าเชื้อ (ห้ามใช้ศัพท์แพทย์)",
"oneLine":"ประโยคเดียวสั้น ๆ ว่ายานี้ใช้ทำอะไร ภาษาชาวบ้าน เช่น ใช้ลดไข้ แก้ปวดหัว ปวดฟัน ปวดเมื่อย",
"thaiName":"ชื่อยาภาษาไทย (ทับศัพท์) เช่น พาราเซตามอล",
"scientificName":"ชื่อทางเคมี/ชื่อวิทยาศาสตร์ (IUPAC) ภาษาอังกฤษ",
"brandNames":"ชื่อการค้าที่พบบ่อยในไทย คั่นด้วยจุลภาค",
"drugClass":"กลุ่มยาแบบเข้าใจง่าย เช่น ยาแก้ปวดลดไข้",
"properties":"สรรพคุณ: ยาออกฤทธิ์อย่างไร (อธิบายง่าย ๆ)",
"indications":"ข้อบ่งใช้: ใช้รักษาโรค/อาการอะไร (รายการ)",
"howToUse":"วิธีใช้และขนาดยาทั่วไปสำหรับผู้ใหญ่",
"contraindications":"ข้อห้ามใช้: ห้ามใช้ในใคร (รายการ)",
"cautions":"ข้อควรระวัง/คำเตือน (รายการ)",
"sideEffects":"ผลข้างเคียงที่พบบ่อย และอาการที่ต้องหยุดยาแล้วไปพบแพทย์ (รายการ)",
"interactions":"ยาหรืออาหารที่ไม่ควรใช้ร่วมกัน (รายการ)",
"pregnancy":"หญิงตั้งครรภ์และให้นมบุตร",
"storage":"การเก็บรักษา",
"overdose":"ถ้าใช้ยาเกินขนาดควรทำอย่างไร",
"tips":"คำแนะนำเพิ่มเติม เช่น กินพร้อมอาหารได้ไหม ลืมกินทำอย่างไร"}`;

  const text = await callAI({ system, json: true, maxTokens: 3000, contents: [{ role: 'user', parts: [{ text: prompt }] }] });
  const raw = parseJSON(text, null) || parseJSON((text.match(/\{[\s\S]*\}/) || [''])[0], null);
  if (!raw || typeof raw !== 'object') throw new HttpError(502, 'AI สรุปข้อมูลยาไม่สำเร็จ ลองใหม่อีกครั้ง');
  const f = (k, max = 800) => str(Array.isArray(raw[k]) ? raw[k].join('\n') : raw[k], max);
  const info = {
    known: raw.known !== false || groundDocs.length > 0,
    commonName: f('commonName', 80),
    oneLine: f('oneLine', 200),
    thaiName: f('thaiName', 120),
    scientificName: f('scientificName', 300),
    brandNames: f('brandNames', 300),
    drugClass: f('drugClass', 200),
    properties: f('properties'),
    indications: f('indications'),
    howToUse: f('howToUse'),
    contraindications: f('contraindications'),
    cautions: f('cautions'),
    sideEffects: f('sideEffects'),
    interactions: f('interactions'),
    pregnancy: f('pregnancy'),
    storage: f('storage', 400),
    overdose: f('overdose', 400),
    tips: f('tips'),
  };
  if (info.known && (info.indications || info.howToUse || groundDocs.length)) {
    db.prepare('INSERT OR REPLACE INTO medicine_ai_info (cache_key, data) VALUES (?, ?)').run(key, JSON.stringify(info));
  }
  finish(info, false);
});

router.get('/status', (_req, res) => {
  const info = aiInfo();
  res.json({
    gemini: info.enabled, enabled: info.enabled, provider: info.provider, model: info.model,
    evalMode: evalMode(), // หน้าทดสอบ /eval.html ใช้ตรวจความพร้อม
    keyProblem: info.enabled ? null : keyFormatProblem(),
  });
});

module.exports = router;