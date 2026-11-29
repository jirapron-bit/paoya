// ข้อมูลส่วนตัวของผู้ใช้แต่ละประเภท: ยาประจำ, นัดหมาย, ประวัติแพ้ยา, บันทึกสุขภาพ
// ทุกประเภทใช้รูปแบบเดียวกัน: GET / POST / PUT /:id / DELETE /:id
const express = require('express');
const { db } = require('../db');
const { HttpError, str, int, num, allergyMatches, parseJSON } = require('../util');

const { resolveThaiName } = require('../thaiDrugNames');
const ref = require('../refdata');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{2}:\d{2}$/;
const VALID_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

// เวลาเตือนกินยา: รับเป็น array เช่น ["08:00","20:00"] เก็บเป็น JSON (เรียงเวลา ไม่ซ้ำ ไม่เกิน 8 เวลา)
const parseTimes = (v) => {
  const list = Array.isArray(v) ? v : [];
  return JSON.stringify([...new Set(list.map((t) => str(t, 5)).filter((t) => VALID_TIME.test(t)))].sort().slice(0, 8));
};

// field: ชื่อคอลัมน์ในฐานข้อมูล, key: ชื่อที่ใช้ใน JSON, parse: แปลง/ตรวจค่า
const resources = {
  meds: {
    table: 'my_meds',
    order: 'id',
    fields: [
      { field: 'name', key: 'name', parse: (v) => str(v, 200) },
      { field: 'nickname', key: 'nickname', parse: (v) => str(v, 100) },
      { field: 'dosage', key: 'dosage', parse: (v) => str(v, 100) },
      { field: 'time_note', key: 'time', parse: (v) => str(v, 200) },
      { field: 'daily_dose', key: 'dailyDose', parse: (v) => num(v, { min: 0, max: 100, fallback: 1 }) },
      { field: 'total_capacity', key: 'totalCapacity', parse: (v) => int(v, { min: 1, max: 100000, fallback: 30 }) },
      { field: 'stock', key: 'stock', parse: (v) => int(v, { min: 0, max: 100000, fallback: 0 }) },
      { field: 'reminder_times', key: 'reminderTimes', parse: parseTimes, out: (v) => parseJSON(v, []) },
      { field: 'dose_amount', key: 'doseAmount', parse: (v) => num(v, { min: 0.25, max: 20, fallback: 1 }) },
    ],
    // กันเพิ่มยาซ้ำ: ดูทั้งชื่อทางการ (ตัดชื่อเกลือ เช่น hydrochloride ออก), ชื่อไทย/ชื่อที่เรียก และบอกเวลากินที่ซ้ำกัน
    // ผู้ใช้ยังเลือกเพิ่มซ้ำได้ (allowDuplicate) เช่น ยาเดียวกันคนละขนาด
    beforeCreate: (v, userId, body, toJSON) => {
      if (body?.allowDuplicate === true) return;
      const dup = findDuplicateMed(userId, v);
      if (!dup) return;
      const m = dup.row;
      const label = m.nickname && m.nickname !== m.name ? `${m.nickname} (${m.name})` : m.name;
      const times = parseJSON(m.reminder_times, []);
      const newTimes = JSON.parse(v.reminder_times);
      const sameTimes = times.filter((t) => newTimes.includes(t));
      const detail = [
        dup.reason,
        times.length ? `เวลากินเดิม ${times.join(', ')} น.` : 'ยังไม่ได้ตั้งเวลากิน',
        sameTimes.length ? `(เวลาซ้ำกัน ${sameTimes.join(', ')} น.)` : '',
      ].filter(Boolean).join(' • ');
      throw new HttpError(409, `มี ${label}${m.dosage ? ` ${m.dosage}` : ''} อยู่ในยาประจำแล้ว`, { duplicate: toJSON(m), duplicateDetail: detail });
    },
    // ไม่ส่งตัวรูปมาในรายการ (หนัก) ส่งแค่เลขเวอร์ชัน แล้วให้หน้าเว็บโหลดรูปจาก /api/meds/:id/photo?v=...
    extraOut: (row) => ({ photoVersion: row.photo ? row.photo_at || 1 : null }),
    // ถ้าตั้งเวลาเตือนไว้ ให้คำนวณ "วันละกี่เม็ด" จาก ครั้งละ x จำนวนเวลา
    finalize: (v) => {
      // พิมพ์แค่ชื่อที่เรียก (เช่น "ยาพารา") ก็ได้ ใช้เป็นชื่อยาไปเลย
      if (!v.name) v.name = v.nickname;
      // ชื่อยาเป็นภาษาไทยที่รู้จัก → เก็บชื่อสามัญเป็นชื่อยา ส่วนชื่อไทยเก็บเป็นชื่อที่เรียก (จะได้เปิดข้อมูลยาได้)
      const thai = resolveThaiName(v.name);
      if (thai) {
        if (!v.nickname) v.nickname = v.name;
        v.name = thai.name;
      } else if (v.name) {
        // ชื่อการค้า/ชื่อพ้องที่รู้จักจากแหล่งทางการ (เช่น "Sara", "ไทลินอล") → ชื่อสามัญ + เก็บชื่อเดิมเป็นชื่อที่เรียก
        const r = ref.resolveName(v.name);
        if (r && r.kind !== 'generic') {
          if (!v.nickname) v.nickname = v.name;
          v.name = r.generic.split(' (')[0];
        }
      }
      if (!v.name) throw new HttpError(400, 'กรุณากรอกชื่อยา หรือชื่อที่เรียก');
      const times = JSON.parse(v.reminder_times);
      if (times.length) v.daily_dose = v.dose_amount * times.length;
      return v;
    },
  },
  appointments: {
    table: 'appointments',
    order: 'date, time',
    fields: [
      { field: 'hospital', key: 'hospital', parse: (v) => str(v, 200), required: 'กรุณากรอกชื่อโรงพยาบาล/คลินิก' },
      { field: 'doctor', key: 'doctor', parse: (v) => str(v, 200) },
      { field: 'date', key: 'date', parse: (v) => (DATE_RE.test(str(v)) ? str(v) : ''), required: 'กรุณาเลือกวันที่' },
      { field: 'time', key: 'time', parse: (v) => (TIME_RE.test(str(v)) ? str(v) : '') },
      { field: 'note', key: 'note', parse: (v) => str(v, 500) },
    ],
  },
  allergies: {
    table: 'allergies',
    order: 'id',
    fields: [
      { field: 'drug_name', key: 'drugName', parse: (v) => str(v, 200), required: 'กรุณากรอกชื่อยาที่แพ้' },
      { field: 'symptom', key: 'symptom', parse: (v) => str(v, 300) },
      {
        field: 'severity', key: 'severity',
        parse: (v) => (['เล็กน้อย', 'รุนแรงปานกลาง', 'รุนแรงมาก'].includes(v) ? v : 'รุนแรงปานกลาง'),
      },
    ],
  },
  vitals: {
    table: 'vitals',
    order: 'date DESC, id DESC',
    fields: [
      { field: 'date', key: 'date', parse: (v) => (DATE_RE.test(str(v)) ? str(v) : ''), required: 'กรุณาเลือกวันที่' },
      { field: 'systolic', key: 'systolic', parse: (v) => int(v, { min: 40, max: 300 }) },
      { field: 'diastolic', key: 'diastolic', parse: (v) => int(v, { min: 20, max: 200 }) },
      { field: 'pulse', key: 'pulse', parse: (v) => int(v, { min: 20, max: 250 }) },
      { field: 'sugar', key: 'sugar', parse: (v) => int(v, { min: 10, max: 1000 }) },
      { field: 'note', key: 'note', parse: (v) => str(v, 500) },
    ],
  },
};

function makeRouter({ table, order, fields, finalize = (v) => v, extraOut = () => ({}), beforeCreate = () => {} }) {
  const router = express.Router();
  const toJSON = (row) => {
    const out = { id: row.id };
    for (const f of fields) out[f.key] = f.out ? f.out(row[f.field]) : row[f.field];
    return { ...out, ...extraOut(row) };
  };
  const parseBody = (body = {}) => {
    const values = {};
    for (const f of fields) {
      const v = f.parse(body[f.key]);
      if (f.required && (v === '' || v === null)) throw new HttpError(400, f.required);
      values[f.field] = v;
    }
    return finalize(values);
  };
  const getOwned = (req) => {
    const row = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND user_id = ?`).get(int(req.params.id), req.userId);
    if (!row) throw new HttpError(404, 'ไม่พบรายการนี้');
    return row;
  };

  router.get('/', (req, res) => {
    const rows = db.prepare(`SELECT * FROM ${table} WHERE user_id = ? ORDER BY ${order}`).all(req.userId);
    res.json({ items: rows.map(toJSON) });
  });

  router.post('/', (req, res) => {
    const v = parseBody(req.body);
    beforeCreate(v, req.userId, req.body, toJSON);
    const cols = Object.keys(v);
    const { lastInsertRowid } = db.prepare(
      `INSERT INTO ${table} (user_id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})`
    ).run(req.userId, ...cols.map((c) => v[c]));
    const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(lastInsertRowid);
    res.status(201).json({ item: toJSON(row), ...extraInfo(table, req.userId, row) });
  });

  router.put('/:id', (req, res) => {
    getOwned(req);
    const v = parseBody(req.body);
    const cols = Object.keys(v);
    db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND user_id = ?`)
      .run(...cols.map((c) => v[c]), int(req.params.id), req.userId);
    const row = getOwned(req);
    res.json({ item: toJSON(row), ...extraInfo(table, req.userId, row) });
  });

  router.delete('/:id', (req, res) => {
    getOwned(req);
    db.prepare(`DELETE FROM ${table} WHERE id = ? AND user_id = ?`).run(int(req.params.id), req.userId);
    res.json({ ok: true });
  });

  return { router, toJSON, getOwned };
}

// เพิ่มยาประจำที่ตรงกับยาที่แพ้ → แนบคำเตือนกลับไป
function extraInfo(table, userId, row) {
  if (table !== 'my_meds') return {};
  const allergies = db.prepare('SELECT * FROM allergies WHERE user_id = ?').all(userId);
  const hits = require('../refdata').allergyHits(allergies, row.name);
  return hits.length ? { allergyWarnings: hits.map((a) => ({ drugName: a.drug_name, symptom: a.symptom, severity: a.severity })) } : {};
}

const built = Object.fromEntries(Object.entries(resources).map(([k, cfg]) => [k, makeRouter(cfg)]));

// เติมสต็อกยาแบบเร็ว: POST /api/meds/:id/refill { amount: 10 }
built.meds.router.post('/:id/refill', (req, res) => {
  const row = built.meds.getOwned(req);
  const amount = int(req.body?.amount, { min: 1, max: 10000 });
  if (!amount) throw new HttpError(400, 'จำนวนที่เติมไม่ถูกต้อง');
  db.prepare('UPDATE my_meds SET stock = stock + ? WHERE id = ?').run(amount, row.id);
  res.json({ item: built.meds.toJSON(built.meds.getOwned(req)) });
});

// ---------- รูปยาของผู้ป่วย (ไม่บังคับ) ----------
// PUT /api/meds/:id/photo { image: "data:image/jpeg;base64,..." }  (หน้าเว็บย่อรูปเหลือ ~600px ก่อนส่ง)
// DELETE /api/meds/:id/photo   GET /api/meds/:id/photo?v=เวอร์ชัน
const MAX_PHOTO_BYTES = 400 * 1024;
built.meds.router.put('/:id/photo', (req, res) => {
  const med = built.meds.getOwned(req);
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body?.image || ''));
  if (!m) throw new HttpError(400, 'รูปไม่ถูกต้อง (ต้องเป็นไฟล์รูปภาพ)');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > MAX_PHOTO_BYTES) throw new HttpError(413, 'รูปใหญ่เกินไป');
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new HttpError(400, 'รูปไม่ถูกต้อง');
  const at = Date.now();
  db.prepare('UPDATE my_meds SET photo = ?, photo_at = ? WHERE id = ?').run(m[1], at, med.id);
  res.json({ photoVersion: at });
});
built.meds.router.delete('/:id/photo', (req, res) => {
  const med = built.meds.getOwned(req);
  db.prepare('UPDATE my_meds SET photo = NULL, photo_at = NULL WHERE id = ?').run(med.id);
  res.json({ photoVersion: null });
});
built.meds.router.get('/:id/photo', (req, res) => {
  const med = built.meds.getOwned(req);
  if (!med.photo) throw new HttpError(404, 'ยานี้ยังไม่มีรูป');
  res.set('Content-Type', 'image/jpeg');
  res.set('Cache-Control', 'private, max-age=31536000, immutable'); // URL มี ?v= เปลี่ยนเมื่อเปลี่ยนรูป
  res.send(Buffer.from(med.photo, 'base64'));
});

// ---------- ตรวจยาซ้ำ ----------
// คำที่เป็นแค่ "รูปเกลือ/รูปแบบ" ของยา ไม่ใช่ตัวยา (Cetirizine hydrochloride = Cetirizine dihydrochloride)
const SALT_WORDS = new Set(['hydrochloride', 'dihydrochloride', 'hcl', 'sodium', 'potassium', 'maleate', 'besilate', 'besylate',
  'sulfate', 'sulphate', 'tartrate', 'acetate', 'hydrobromide', 'trihydrate', 'monohydrate', 'dihydrate', 'calcium', 'magnesium',
  'fumarate', 'citrate', 'mesylate', 'mesilate', 'succinate', 'bisulfate', 'phosphate', 'bromide', 'chloride', 'nitrate',
  'tab', 'tablet', 'tablets', 'cap', 'capsule', 'capsules', 'mg', 'syrup']);
// ชื่อยา → คีย์ของตัวยา เช่น "Norethisterone 5mg" → "norethisterone", "ยาพารา" → "paracetamol"
function drugKey(name) {
  const thai = resolveThaiName(name);
  const viaRef = !thai && ref.resolveName(name); // ชื่อการค้า เช่น "Tylenol" = Paracetamol
  const n = String(thai ? thai.name : viaRef ? viaRef.generic : name || '').toLowerCase().replace(/\([^)]*\)/g, ' ');
  const words = n.split(/[^a-z0-9\u0E00-\u0E7F-]+/).filter((w) => w && !/^\d/.test(w));
  const core = words.filter((w) => !SALT_WORDS.has(w));
  return (core[0] || words[0] || '').trim();
}
const sameText = (a, b) => a && b && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
function findDuplicateMed(userId, v, exceptId = 0) {
  const key = drugKey(v.name);
  const nickKey = v.nickname ? drugKey(v.nickname) : '';
  const meds = db.prepare('SELECT * FROM my_meds WHERE user_id = ? AND id != ?').all(userId, exceptId);
  for (const m of meds) {
    const mKey = drugKey(m.name);
    if (key && key === mKey) return { row: m, reason: 'เป็นตัวยาเดียวกัน' };
    if (sameText(v.nickname, m.nickname) || sameText(v.nickname, m.name) || sameText(v.name, m.nickname)) {
      return { row: m, reason: 'ชื่อที่เรียกซ้ำกัน' };
    }
    if (nickKey && nickKey === mKey) return { row: m, reason: 'เป็นตัวยาเดียวกัน' };
  }
  return null;
}

// รายการยาที่น่าจะซ้ำกันในยาประจำที่มีอยู่แล้ว: GET /api/meds/duplicates
built.meds.router.get('/duplicates', (req, res) => {
  const meds = db.prepare('SELECT * FROM my_meds WHERE user_id = ? ORDER BY id').all(req.userId);
  const groups = new Map();
  for (const m of meds) {
    const k = drugKey(m.name);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(built.meds.toJSON(m));
  }
  res.json({ groups: [...groups.values()].filter((g) => g.length > 1) });
});

// ชื่อที่คนทั่วไปเรียก (จากข้อมูลยาที่ AI เคยสรุปเก็บไว้) ใช้แสดงในรายการเตือนกินยา
function commonNameOf(name) {
  try {
    return lookupCommonName(name);
  } catch {
    return ''; // ตารางข้อมูล AI ยังไม่ถูกสร้าง
  }
}
function lookupCommonName(name) {
  const thai = resolveThaiName(name);
  const viaRef = !thai && ref.resolveName(name);
  if (thai) name = thai.name;
  else if (viaRef) name = viaRef.generic;
  const n = String(name || '').trim().toLowerCase();
  if (!n) return '';
  // ตรงทั้งชื่อก่อน แล้วค่อยหาชื่อที่ขึ้นต้นด้วยชื่อนี้ เช่น "Paracetamol" → "Paracetamol (Acetaminophen)"
  const med = db.prepare('SELECT generic_name FROM medicines WHERE lower(generic_name) = ? LIMIT 1').get(n)
    || db.prepare("SELECT generic_name FROM medicines WHERE lower(generic_name) LIKE ? || ' %' ORDER BY length(generic_name) LIMIT 1").get(n);
  if (!med) return '';
  const prefix = `${med.generic_name.toLowerCase()}|`;
  const rows = db.prepare("SELECT data FROM medicine_ai_info WHERE substr(cache_key, 1, ?) = ? AND cache_key LIKE '%|v3%'").all(prefix.length, prefix);
  for (const r of rows) {
    const d = parseJSON(r.data, null);
    if (d?.commonName || d?.thaiName) return d.commonName || d.thaiName;
  }
  return '';
}

// ---------- เตือนกินยา ----------
const medsDoseList = (userId, date) => {
  const meds = db.prepare('SELECT * FROM my_meds WHERE user_id = ? ORDER BY id').all(userId);
  const logs = db.prepare('SELECT * FROM dose_logs WHERE user_id = ? AND date = ?').all(userId, date);
  const logOf = new Map(logs.map((l) => [`${l.med_id}|${l.time}`, l]));
  const doses = [];
  for (const m of meds) {
    for (const time of parseJSON(m.reminder_times, [])) {
      const log = logOf.get(`${m.id}|${time}`);
      doses.push({
        medId: m.id, name: m.name, commonName: m.nickname && m.nickname !== m.name ? m.nickname : commonNameOf(m.name), photoVersion: m.photo ? m.photo_at || 1 : null,
        dosage: m.dosage, note: m.time_note, time,
        amount: m.dose_amount, stock: m.stock, status: log ? log.status : 'pending',
      });
    }
  }
  return doses.sort((a, b) => a.time.localeCompare(b.time) || a.name.localeCompare(b.name));
};

const reqDate = (v) => {
  const d = str(v, 10);
  if (!DATE_RE.test(d)) throw new HttpError(400, 'วันที่ไม่ถูกต้อง');
  return d;
};

// รายการยาที่ต้องกินวันนี้: GET /api/meds/today?date=2026-11-28 (ส่งวันที่ตามเครื่องผู้ใช้)
built.meds.router.get('/today', (req, res) => {
  const date = reqDate(req.query.date);
  const doses = medsDoseList(req.userId, date);
  res.json({ date, doses, taken: doses.filter((d) => d.status === 'taken').length, total: doses.length });
});

// ประวัติการกินยา: GET /api/meds/history?days=7&today=2026-11-29&now=12:05&tz=-420
//  today/now = วันเวลาตามเครื่องผู้ใช้, tz = getTimezoneOffset() ของเครื่อง (ไว้แปลงวันที่เพิ่มยา)
// สถานะแต่ละมื้อ: taken กินแล้ว / skipped ข้าม / missed เลยเวลาแล้วไม่ได้บันทึก / upcoming ยังไม่ถึงเวลา
const MISSED_AFTER_MIN = 60; // เลยเวลาเกิน 1 ชม. แล้วยังไม่บันทึก = ไม่ได้กิน
built.meds.router.get('/history', (req, res) => {
  const days = [7, 14, 30].includes(int(req.query.days)) ? int(req.query.days) : 7;
  const today = reqDate(req.query.today);
  const now = VALID_TIME.test(str(req.query.now, 5)) ? str(req.query.now, 5) : '23:59';
  const tz = int(req.query.tz, { min: -840, max: 840, fallback: -420 });
  const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const addDays = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  // created_at เก็บเป็นเวลา UTC → แปลงเป็นวันที่ตามเครื่องผู้ใช้
  const localDateOf = (utc) => new Date(new Date(`${String(utc).replace(' ', 'T')}Z`).getTime() - tz * 60000).toISOString().slice(0, 10);

  const from = addDays(today, -(days - 1));
  const meds = db.prepare('SELECT * FROM my_meds WHERE user_id = ? ORDER BY id').all(req.userId);
  const logs = db.prepare('SELECT * FROM dose_logs WHERE user_id = ? AND date BETWEEN ? AND ?').all(req.userId, from, today);
  const logOf = new Map(logs.map((l) => [`${l.med_id}|${l.date}|${l.time}`, l]));

  const medInfo = new Map(meds.map((m) => [m.id, {
    medId: m.id, name: m.name, commonName: m.nickname && m.nickname !== m.name ? m.nickname : commonNameOf(m.name), photoVersion: m.photo ? m.photo_at || 1 : null,
    taken: 0, skipped: 0, missed: 0,
  }]));
  const result = [];
  for (let i = 0; i < days; i++) {
    const date = addDays(today, -i);
    const doses = [];
    for (const m of meds) {
      const start = localDateOf(m.created_at);
      // เวลาที่ตั้งไว้ตอนนี้ + เวลาที่เคยบันทึกไว้ในวันนั้น (กรณีเปลี่ยนเวลาเตือนภายหลัง)
      const logged = logs.filter((l) => l.med_id === m.id && l.date === date).map((l) => l.time);
      const scheduled = date >= start ? parseJSON(m.reminder_times, []) : [];
      for (const time of [...new Set([...scheduled, ...logged])].sort()) {
        const log = logOf.get(`${m.id}|${date}|${time}`);
        let status = log ? log.status : 'upcoming';
        if (!log && (date < today || toMin(now) > toMin(time) + MISSED_AFTER_MIN)) status = 'missed';
        if (status !== 'upcoming') medInfo.get(m.id)[status] += 1;
        doses.push({ medId: m.id, time, status, amount: m.dose_amount });
      }
    }
    doses.sort((a, b) => a.time.localeCompare(b.time));
    result.push({ date, doses });
  }
  const list = [...medInfo.values()].filter((m) => m.taken + m.skipped + m.missed > 0 || result.some((d) => d.doses.some((x) => x.medId === m.medId)));
  const totals = list.reduce((t, m) => ({ taken: t.taken + m.taken, skipped: t.skipped + m.skipped, missed: t.missed + m.missed }), { taken: 0, skipped: 0, missed: 0 });
  res.json({ days: result, meds: list, totals });
});

// บันทึกว่ากินแล้ว/ข้าม: POST /api/meds/:id/doses { date, time, status: 'taken' | 'skipped' }
// กินแล้ว = หักสต็อกตามจำนวนครั้งละ
built.meds.router.post('/:id/doses', (req, res) => {
  const med = built.meds.getOwned(req);
  const date = reqDate(req.body?.date);
  const time = str(req.body?.time, 5);
  const status = req.body?.status === 'skipped' ? 'skipped' : 'taken';
  if (!parseJSON(med.reminder_times, []).includes(time)) throw new HttpError(400, 'ยานี้ไม่ได้ตั้งเวลาเตือนตอนนี้');

  db.exec('BEGIN');
  try {
    const prev = db.prepare('SELECT * FROM dose_logs WHERE med_id = ? AND date = ? AND time = ?').get(med.id, date, time);
    if (prev?.status === 'taken') db.prepare('UPDATE my_meds SET stock = stock + ? WHERE id = ?').run(prev.amount, med.id);
    const amount = status === 'taken' ? med.dose_amount : 0;
    db.prepare(`INSERT INTO dose_logs (user_id, med_id, date, time, status, amount) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(med_id, date, time) DO UPDATE SET status = excluded.status, amount = excluded.amount, logged_at = CURRENT_TIMESTAMP`)
      .run(req.userId, med.id, date, time, status, amount);
    if (amount) db.prepare('UPDATE my_meds SET stock = MAX(0, stock - ?) WHERE id = ?').run(amount, med.id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  res.json({ item: built.meds.toJSON(built.meds.getOwned(req)), status });
});

// ยกเลิกการบันทึก (กดผิด): DELETE /api/meds/:id/doses { date, time } → คืนสต็อก
built.meds.router.delete('/:id/doses', (req, res) => {
  const med = built.meds.getOwned(req);
  const date = reqDate(req.body?.date);
  const time = str(req.body?.time, 5);
  const prev = db.prepare('SELECT * FROM dose_logs WHERE med_id = ? AND date = ? AND time = ?').get(med.id, date, time);
  if (prev) {
    if (prev.status === 'taken') db.prepare('UPDATE my_meds SET stock = stock + ? WHERE id = ?').run(prev.amount, med.id);
    db.prepare('DELETE FROM dose_logs WHERE id = ?').run(prev.id);
  }
  res.json({ item: built.meds.toJSON(built.meds.getOwned(req)) });
});

// ปฏิทินเตือนกินยาทุกวัน (.ics) — เพิ่มเข้าปฏิทินมือถือ ให้มือถือเตือนแม้ปิดแอป
const ICS_TIMEZONE = [
  'BEGIN:VTIMEZONE', 'TZID:Asia/Bangkok', 'BEGIN:STANDARD', 'DTSTART:19700101T000000',
  'TZOFFSETFROM:+0700', 'TZOFFSETTO:+0700', 'TZNAME:ICT', 'END:STANDARD', 'END:VTIMEZONE',
];
const icsEscape = (s) => String(s || '').replace(/[\\,;]/g, (m) => `\\${m}`).replace(/\n/g, '\\n');

built.meds.router.get('/reminders.ics', (req, res) => {
  const meds = db.prepare('SELECT * FROM my_meds WHERE user_id = ?').all(req.userId);
  const start = (str(req.query.from, 10).match(/^\d{4}-\d{2}-\d{2}$/) ? str(req.query.from, 10) : new Date().toLocaleDateString('sv-SE')).replace(/-/g, '');
  const stamp = `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`;
  const events = [];
  for (const m of meds) {
    for (const t of parseJSON(m.reminder_times, [])) {
      const hhmm = t.replace(':', '');
      const what = `กินยา ${m.name}${m.dosage ? ` ${m.dosage}` : ''} (${m.dose_amount} เม็ด)`;
      events.push(
        'BEGIN:VEVENT',
        `UID:paoya-med-${m.id}-${hhmm}@paoya`,
        `DTSTAMP:${stamp}`,
        `DTSTART;TZID=Asia/Bangkok:${start}T${hhmm}00`,
        'DURATION:PT15M',
        'RRULE:FREQ=DAILY',
        `SUMMARY:${icsEscape(`💊 ${what}`)}`,
        `DESCRIPTION:${icsEscape(`${m.time_note ? `${m.time_note}\n` : ''}บันทึกว่ากินแล้วได้ในแอปเป๋ายา`)}`,
        'BEGIN:VALARM', 'TRIGGER:PT0M', 'ACTION:DISPLAY', `DESCRIPTION:${icsEscape(what)}`, 'END:VALARM',
        'END:VEVENT'
      );
    }
  }
  if (!events.length) throw new HttpError(400, 'ยังไม่ได้ตั้งเวลาเตือนให้ยาตัวไหนเลย');
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//PAOYA//TH', 'CALSCALE:GREGORIAN', 'X-WR-CALNAME:เตือนกินยา (เป๋ายา)', ...ICS_TIMEZONE, ...events, 'END:VCALENDAR'].join('\r\n');
  res.set('Content-Type', 'text/calendar; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="paoya-reminders.ics"');
  res.send(ics);
});

// ดาวน์โหลดนัดหมายเป็นไฟล์ปฏิทิน (.ics)
built.appointments.router.get('/:id/calendar.ics', (req, res) => {
  const a = built.appointments.getOwned(req);
  const esc = (s) => String(s || '').replace(/[\\,;]/g, (m) => `\\${m}`).replace(/\n/g, '\\n');
  const [h, m] = (a.time || '09:00').split(':').map(Number);
  const d = a.date.replace(/-/g, '');
  const pad = (n) => String(n).padStart(2, '0');
  const start = `${d}T${pad(h)}${pad(m)}00`;
  const end = `${d}T${pad(Math.min(h + 1, 23))}${pad(m)}00`;
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//PAOYA//TH', 'CALSCALE:GREGORIAN',
    ...ICS_TIMEZONE,
    'BEGIN:VEVENT',
    `UID:paoya-appt-${a.id}@paoya`,
    `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`,
    `DTSTART;TZID=Asia/Bangkok:${start}`,
    `DTEND;TZID=Asia/Bangkok:${end}`,
    `SUMMARY:${esc(`นัดหมายแพทย์: ${a.hospital}${a.doctor ? ` (${a.doctor})` : ''}`)}`,
    `LOCATION:${esc(a.hospital)}`,
    `DESCRIPTION:${esc(a.note || 'บันทึกโดยแอปเป๋ายา')}`,
    'BEGIN:VALARM', 'TRIGGER:-P1D', 'ACTION:DISPLAY', 'DESCRIPTION:พรุ่งนี้มีนัดพบแพทย์', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n');
  res.set('Content-Type', 'text/calendar; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="appointment-${a.date}.ics"`);
  res.send(ics);
});

module.exports = Object.fromEntries(Object.entries(built).map(([k, v]) => [k, v.router]));