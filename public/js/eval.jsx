// หน้าทดสอบความแม่นยำ (/eval.html) — สำหรับผู้พัฒนา/ผู้วิจัย ไม่แสดงในแอป
// 1) ทดสอบการสแกน: ส่งรูปทดสอบผ่านขั้นตอนเดียวกับแอป แล้วเทียบกับเฉลย
//    - OCR (Tesseract บนเครื่อง)        → CER, WER, อ่านชื่อยาเจอไหม
//    - จับคู่บนเครื่อง (แบบสแกนสด)        → Accuracy / Precision / Recall / False positive
//    - server ไม่ใช้ AI (OCR + ฐานข้อมูล) → เหมือนข้างบน
//    - server + AI (แบบเลือกรูปจากคลัง)   → เหมือนข้างบน + ความแม่นยำแยกตามความมั่นใจของ AI
// 2) ประเมินคำตอบ AI: ให้เภสัชกรให้คะแนนข้อมูลยาที่แอปแสดง (ถูกต้อง/ครบถ้วน/เข้าใจง่าย/มีข้อมูลแต่งขึ้นไหม)
// ใช้ฟังก์ชันจาก scan.jsx (loadTesseract, canvasFrom, buildNameIndex, matchNames, ocrTokens, editDistance)

const GROUPS = {
  A: 'ฉลากชัด',
  B: 'เบลอ/ตัวเล็ก',
  C: 'สะกดต่าง/ชื่อการค้า',
  D: 'ข้อมูลไม่ครบ',
  E: 'ไม่ใช่ยา',
};
const MODES = [
  { id: 'local', label: 'OCR + จับคู่บนเครื่อง', short: 'บนเครื่อง' },
  { id: 'server', label: 'OCR + ฐานข้อมูล (ไม่ใช้ AI)', short: 'ไม่ใช้ AI' },
  { id: 'ai', label: 'OCR + AI อ่านภาพ', short: 'มี AI' },
];

// ขนาดรูปที่ส่งให้ AI (เท่ากับในแอป) — ถ้าวางไฟล์ scan.jsx รุ่นเก่า จะใช้ 1600 แทน
const HAS_NEW_SCAN = typeof SCAN_UPLOAD_SIZE !== 'undefined';
const UPLOAD_SIZE = HAS_NEW_SCAN ? SCAN_UPLOAD_SIZE : 1600;
function Check({ ok, warn, text }) {
  return <li className={ok ? 'text-green-700' : warn ? 'text-orange-600' : 'text-red-600'}>{ok ? '✓' : warn ? '!' : '✗'} {text}</li>;
}

// ---------- ตัวช่วย ----------
const SALTS = new Set(['hydrochloride', 'hcl', 'sodium', 'potassium', 'maleate', 'besilate', 'besylate', 'sulfate', 'sulphate', 'tartrate',
  'acetate', 'hydrobromide', 'trihydrate', 'monohydrate', 'dihydrate', 'calcium', 'magnesium', 'fumarate', 'citrate', 'mesylate',
  'succinate', 'phosphate', 'bromide', 'chloride', 'nitrate', 'anhydrous', 'tab', 'tablet', 'tablets', 'cap', 'capsule', 'mg', 'g', 'ml']);
function drugKey(name) {
  const parts = String(name || '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/\b([a-z]+)ic acid\b/g, '$1ate')
    .split(/\s*(?:\+|\/|,| and )\s*/).filter(Boolean);
  const keys = parts.map((p) => {
    const words = p.split(/[^a-z0-9฀-๿-]+/).filter((w) => w && !/^\d/.test(w));
    const core = words.filter((w) => !SALTS.has(w));
    return (core.length ? core : words).join(' ');
  }).filter(Boolean);
  return [...new Set(keys)].sort().join('+');
}
// ชื่อในวงเล็บนับเป็นชื่อเดียวกัน เช่น "Paracetamol (Acetaminophen)"
function allKeys(name) {
  const out = new Set([drugKey(name)]);
  for (const m of String(name || '').matchAll(/\(([^()]+)\)/g)) out.add(drugKey(m[1]));
  out.delete('');
  return out;
}
function sameDrug(expected, predicted) {
  if (!expected || !predicted) return false;
  const a = allKeys(expected);
  return [...allKeys(predicted)].some((k) => a.has(k));
}

const normOCR = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9฀-๿]+/g, ' ').trim();
function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
// CER/WER: ระยะแก้ไข ÷ ความยาวเฉลย (ยิ่งต่ำยิ่งดี)
function cer(truth, ocr) {
  const t = normOCR(truth); const o = normOCR(ocr);
  return t ? levenshtein(t, o) / t.length : null;
}
function wer(truth, ocr) {
  const t = normOCR(truth).split(' ').filter(Boolean); const o = normOCR(ocr).split(' ').filter(Boolean);
  return t.length ? levenshtein(t, o) / t.length : null;
}
// ชื่อยาที่เฉลยไว้ อยู่ในข้อความ OCR ไหม (ยอมให้ผิดได้ 1-2 ตัวอักษร)
function nameInText(expected, text) {
  if (!expected) return null;
  const tokens = ocrTokens(text);
  const words = String(expected).toLowerCase().replace(/\([^)]*\)/g, ' ').split(/[^a-z]+/).filter((w) => w.length >= 4 && !SALTS.has(w));
  if (!words.length) return null;
  return words.every((w) => tokens.some((t) => t === w || (w.length >= 5 && t[0] === w[0] && editDistance(t, w, w.length >= 8 ? 2 : 1) <= (w.length >= 8 ? 2 : 1))));
}

function parseCSV(text) {
  const rows = [];
  let row = []; let cell = ''; let q = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const head = (rows.shift() || []).map((h) => h.trim().toLowerCase());
  return rows.filter((r) => r.some((c) => c.trim())).map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] || '').trim()])));
}
const csvCell = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
function downloadText(name, text, type = 'text/csv') {
  const blob = new Blob(['﻿' + text], { type: `${type};charset=utf-8` });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const pct = (v) => (v == null || Number.isNaN(v) ? '–' : `${(v * 100).toFixed(1)}%`);
const num = (v, d = 3) => (v == null || Number.isNaN(v) ? '–' : v.toFixed(d));
const mean = (arr) => { const a = arr.filter((x) => x != null && !Number.isNaN(x)); return a.length ? a.reduce((s, x) => s + x, 0) / a.length : null; };

// ---------- คำนวณตัวชี้วัด ----------
function metricsFor(cases, mode) {
  const done = cases.filter((c) => c.res && c.res[mode] && !c.res[mode].error); // ไม่นับรูปที่วิธีนั้นพัง
  const pos = done.filter((c) => c.drug);
  const neg = done.filter((c) => !c.drug);
  const predicted = done.filter((c) => c.res[mode].pred);
  const correctPos = pos.filter((c) => sameDrug(c.drug, c.res[mode].pred));
  const correctNeg = neg.filter((c) => !c.res[mode].pred);
  return {
    n: done.length,
    accuracy: done.length ? (correctPos.length + correctNeg.length) / done.length : null,
    top1: pos.length ? correctPos.length / pos.length : null, // = Recall เมื่อเฉลยมียา
    precision: predicted.length ? predicted.filter((c) => c.drug && sameDrug(c.drug, c.res[mode].pred)).length / predicted.length : null,
    fpr: neg.length ? neg.filter((c) => c.res[mode].pred).length / neg.length : null,
    ms: mean(done.map((c) => c.res[mode].ms)),
  };
}
function ocrMetrics(cases) {
  const done = cases.filter((c) => c.res && c.res.ocr);
  return {
    n: done.length,
    cer: mean(done.map((c) => (c.label ? cer(c.label, c.res.ocr.text) : null))),
    wer: mean(done.map((c) => (c.label ? wer(c.label, c.res.ocr.text) : null))),
    nameFound: mean(done.map((c) => { const v = nameInText(c.drug, c.res.ocr.text); return v == null ? null : Number(v); })),
    ms: mean(done.map((c) => c.res.ocr.ms)),
  };
}

// ---------- หน้าจอหลัก ----------
function EvalApp() {
  const [tab, setTab] = useState('scan');
  const [me, setMe] = useState(undefined);
  useEffect(() => { api.get('/me').then((d) => setMe(d.user || d)).catch(() => setMe(null)); }, []);
  if (me === undefined) return <p className="p-6 text-gray-400">กำลังโหลด...</p>;
  if (!me) {
    return (
      <div className="max-w-xl mx-auto p-8 text-center">
        <h1 className="text-xl font-bold mb-2">ทดสอบความแม่นยำ</h1>
        <p className="text-gray-600 mb-4">ต้องเข้าสู่ระบบในแอปก่อน (ใช้บัญชีทดสอบได้) แล้วกลับมาหน้านี้</p>
        <a href="/" className="inline-block bg-green-700 text-white px-4 py-2 rounded-lg">ไปหน้าเข้าสู่ระบบ</a>
      </div>
    );
  }
  return (
    <div className="max-w-6xl mx-auto p-4 md:p-6">
      <header className="flex flex-wrap items-center gap-3 mb-4">
        <img src="icons/icon-192.png" alt="" width="36" height="36" style={{ borderRadius: '50%' }} />
        <h1 className="text-xl font-bold">เป๋ายา: ทดสอบความแม่นยำ</h1>
        <nav className="flex gap-1 ml-auto">
          {[['scan', 'ทดสอบการสแกน'], ['llm', 'ประเมินคำตอบ AI'], ['help', 'วิธีใช้']].map(([id, label]) => (
            <button key={id} onClick={() => setTab(id)}
              className={`px-3 py-1.5 rounded-lg text-sm font-semibold ${tab === id ? 'bg-green-700 text-white' : 'bg-white border text-gray-700'}`}>{label}</button>
          ))}
        </nav>
      </header>
      <div style={{ display: tab === 'scan' ? 'block' : 'none' }}><ScanEval /></div>
      <div style={{ display: tab === 'llm' ? 'block' : 'none' }}><LLMEval /></div>
      {tab === 'help' && <Help />}
    </div>
  );
}

function Card({ title, children, right }) {
  return (
    <section className="bg-white rounded-xl border p-4 mb-4">
      {title && <div className="flex items-center mb-3"><h2 className="font-bold">{title}</h2><div className="ml-auto">{right}</div></div>}
      {children}
    </section>
  );
}

// ---------- 1) ทดสอบการสแกน ----------
function ScanEval() {
  const [cases, setCases] = useState([]);
  const [modes, setModes] = useState({ local: true, server: true, ai: true });
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState('');
  const [names, setNames] = useState(null);
  const [aiEnabled, setAiEnabled] = useState(null);
  const [status, setStatus] = useState(null);
  const [aiDelay, setAiDelay] = useState(2);
  const [detail, setDetail] = useState(null);
  const stopRef = useRef(false);

  useEffect(() => {
    api.get('/medicines/names').then(setNames).catch(() => setNames({ items: [], aliases: [] }));
    api.get('/ai/status').then((d) => { setAiEnabled(!!d.enabled); setStatus(d); }).catch(() => setAiEnabled(false));
  }, []);
  // ดัชนีชื่อยาแบบเดียวกับหน้าสแกน (ชื่อสามัญ + ชื่อการค้า/ชื่อพ้องจากแหล่งทางการ)
  const nameIndex = useMemo(() => buildNameIndex([
    ...((names && names.items) || []),
    ...((names && names.aliases) || []).map((a) => ({ id: a.id, matchName: a.name, name: a.generic })),
  ]), [names]);
  const idToName = useMemo(() => new Map(((names && names.items) || []).map((n) => [n.id, n.name])), [names]);

  const addImages = (files) => {
    const list = [...files].filter((f) => window.PaoyaImage.maybeImage(f));
    setCases((old) => {
      const have = new Set(old.map((c) => c.file));
      const add = list.filter((f) => !have.has(f.name)).map((f) => {
        const g = (f.name.match(/^([A-Ea-e])[\d_-]/) || [])[1];
        return { file: f.name, blob: f, thumb: URL.createObjectURL(f), group: g ? g.toUpperCase() : '', drug: '', label: '', res: null };
      });
      return [...old, ...add].sort((a, b) => a.file.localeCompare(b.file, undefined, { numeric: true }));
    });
  };
  const loadTruth = async (file) => {
    const rows = parseCSV(await file.text());
    const byFile = new Map(rows.map((r) => [r.file || r.filename || r['ไฟล์'], r]));
    let hit = 0;
    setCases((old) => old.map((c) => {
      const r = byFile.get(c.file);
      if (!r) return c;
      hit++;
      return Object.assign({}, c, {
        group: (r.group || r['กลุ่ม'] || c.group || '').toUpperCase(),
        drug: r.drug_name || r.drug || r['ชื่อยา'] || '',
        label: r.label_text || r.label || r['ข้อความบนฉลาก'] || '',
      });
    }));
    setTimeout(() => alert(`ใส่เฉลยแล้ว ${hit} จาก ${rows.length} แถว${hit < rows.length ? ' (ชื่อไฟล์ในเฉลยต้องตรงกับไฟล์รูปที่เลือก)' : ''}`), 50);
  };
  const update = (i, patch) => setCases((old) => old.map((c, j) => (j === i ? Object.assign({}, c, patch) : c)));

  // ส่งรูปให้ AI: ถ้าติดโควตา (429) รอแล้วลองใหม่ สูงสุด 3 ครั้ง
  const scanWithAI = async (img, ocrText, onWait) => {
    const image = canvasFrom(img, UPLOAD_SIZE).toDataURL('image/jpeg', 0.9).split(',')[1]; // เหมือนในแอป
    for (let attempt = 0; ; attempt++) {
      try {
        return await api.post('/ai/scan', { image, ocrText });
      } catch (err) {
        if (err.status !== 429 || attempt >= 3 || stopRef.current) throw err;
        const wait = 20 * (attempt + 1);
        onWait(`ติดจำกัดจำนวนครั้ง รอ ${wait} วินาทีแล้วลองใหม่ (${err.message})`);
        await new Promise((r) => setTimeout(r, wait * 1000));
      }
    }
  };
  const toAiResult = (r, ms) => {
    if (r.mode !== 'ai') return { error: 'AI ไม่ได้ทำงาน (server ตอบแบบโหมดพื้นฐาน) — ตรวจ GROQ_API_KEY ใน .env', ms };
    return {
      pred: (r.matches && r.matches[0] && r.matches[0].genericName) || '',
      aiName: (r.result && r.result.drugName) || '',
      confidence: (r.result && r.result.confidence) || '',
      verify: r.verification ? [r.verification.ocrAgree ? 'ocr' : '', r.verification.evidence ? 'evidence' : '', r.verification.secondOpinion || ''].filter(Boolean).join('+') : '',
      mode: r.mode,
      ms,
    };
  };

  const run = async (onlyMissing) => {
    stopRef.current = false;
    setRunning(true);
    let worker = null;
    try {
      setProgress('กำลังโหลดระบบอ่านตัวหนังสือ...');
      const T = await loadTesseract();
      worker = await T.createWorker('eng');
      const list = cases.map((c, i) => [c, i]).filter(([c]) => !onlyMissing || !c.res || (modes.ai && c.res.ai && c.res.ai.error));
      for (let k = 0; k < list.length; k++) {
        if (stopRef.current) break;
        const [c, i] = list[k];
        const label = `${k + 1}/${list.length}: ${c.file}`;
        setProgress(label);
        const res = Object.assign({}, c.res || {});
        let opened = null;
        try {
          opened = await window.PaoyaImage.open(c.blob);
          // OCR แบบเดียวกับตอนเลือกรูปจากคลังในแอป
          let t0 = performance.now();
          const { data } = await worker.recognize(canvasFrom(opened.img));
          res.ocr = { text: data.text || '', ms: performance.now() - t0, conf: data.confidence };
          delete res.error;
        } catch (err) {
          res.error = `เปิดรูป/OCR ไม่ได้: ${err.message}`;
          update(i, { res });
          continue;
        }
        // แต่ละวิธีแยกกัน: วิธีหนึ่งพัง ผลของวิธีอื่นยังอยู่
        if (modes.local) {
          const t0 = performance.now();
          const found = matchNames(res.ocr.text, nameIndex);
          res.local = { pred: found ? (idToName.get(found.id) || found.name) : '', via: found && found.matchName ? found.matchName : '', ms: performance.now() - t0 };
        }
        if (modes.server) {
          const t0 = performance.now();
          try {
            const r = await api.post('/ai/scan', { ocrText: res.ocr.text, noAI: true });
            res.server = { pred: (r.matches && r.matches[0] && r.matches[0].genericName) || '', via: (r.matches && r.matches[0] && r.matches[0].matchedAlias) || '', ms: performance.now() - t0 };
          } catch (err) { res.server = { error: err.message, ms: 0 }; }
        }
        if (modes.ai) {
          const t0 = performance.now();
          try {
            const r = await scanWithAI(opened.img, res.ocr.text, (msg) => setProgress(`${label} · ${msg}`));
            res.ai = toAiResult(r, performance.now() - t0);
          } catch (err) { res.ai = { error: err.message, ms: performance.now() - t0 }; }
          if (aiDelay > 0 && k < list.length - 1) await new Promise((r) => setTimeout(r, aiDelay * 1000));
        }
        URL.revokeObjectURL(opened.url);
        update(i, { res });
      }
    } catch (err) {
      alert(err.message);
    } finally {
      if (worker) worker.terminate();
      setRunning(false);
      setProgress('');
    }
  };

  // ลองส่ง 1 รูปให้ AI ก่อน เพื่อดูว่าตั้งค่าครบ
  const [probe, setProbe] = useState(null);
  const testOne = async () => {
    const c = cases[0];
    if (!c) { setProbe({ ok: false, text: 'เลือกรูปก่อน' }); return; }
    setProbe({ busy: true, text: `กำลังส่ง ${c.file} ให้ AI...` });
    try {
      const { url, img } = await window.PaoyaImage.open(c.blob);
      const r = await api.post('/ai/scan', { image: canvasFrom(img, UPLOAD_SIZE).toDataURL('image/jpeg', 0.9).split(',')[1], ocrText: '' });
      URL.revokeObjectURL(url);
      const a = toAiResult(r, 0);
      setProbe(a.error ? { ok: false, text: a.error } : { ok: true, text: `AI ตอบแล้ว: ${a.aiName || '(อ่านชื่อยาไม่ได้)'} · ความมั่นใจ ${a.confidence || '-'}${a.pred ? ` · จับคู่ได้ ${a.pred}` : ''}` });
    } catch (err) {
      setProbe({ ok: false, text: `${err.status ? `(${err.status}) ` : ''}${err.message}` });
    }
  };

  const activeModes = MODES.filter((m) => modes[m.id]);
  const aiErrors = cases.filter((c) => c.res && c.res.ai && c.res.ai.error).length;
  const groupsPresent = Object.keys(GROUPS).filter((g) => cases.some((c) => c.group === g));
  const done = cases.filter((c) => c.res);
  const ocrAll = ocrMetrics(cases);
  const aiByConf = ['high', 'medium', 'low'].map((lv) => {
    const sub = cases.filter((c) => c.res && c.res.ai && c.res.ai.confidence === lv && c.drug);
    return [lv, sub.length, sub.length ? sub.filter((c) => sameDrug(c.drug, c.res.ai.pred)).length / sub.length : null];
  });

  const exportResults = () => {
    const head = ['file', 'group', 'expected', 'label_text', 'ocr_text', 'cer', 'wer', 'name_in_ocr',
      ...activeModes.flatMap((m) => [`${m.id}_pred`, `${m.id}_correct`, `${m.id}_ms`]), 'ai_name', 'ai_confidence', 'ai_verification', 'error'];
    const lines = cases.map((c) => {
      const r = c.res || {};
      const ok = (m) => (r[m] ? (c.drug ? sameDrug(c.drug, r[m].pred) : !r[m].pred) : '');
      return [c.file, c.group, c.drug, c.label, r.ocr ? r.ocr.text.replace(/\s+/g, ' ') : '',
        r.ocr && c.label ? num(cer(c.label, r.ocr.text)) : '', r.ocr && c.label ? num(wer(c.label, r.ocr.text)) : '',
        r.ocr ? nameInText(c.drug, r.ocr.text) : '',
        ...activeModes.flatMap((m) => [r[m.id] ? r[m.id].pred : '', ok(m.id), r[m.id] ? Math.round(r[m.id].ms) : '']),
        r.ai ? r.ai.aiName : '', r.ai ? r.ai.confidence : '', r.ai ? r.ai.verify : '', r.error || ''].map(csvCell).join(',');
    });
    downloadText(`paoya-scan-results-${new Date().toISOString().slice(0, 10)}.csv`, [head.join(','), ...lines].join('\n'));
  };
  const exportSummary = () => {
    const rows = [['group', 'n', 'cer', 'wer', 'name_in_ocr', ...activeModes.flatMap((m) => [`${m.id}_accuracy`, `${m.id}_top1`, `${m.id}_precision`, `${m.id}_fpr`])]];
    for (const g of ['ALL', ...groupsPresent]) {
      const sub = g === 'ALL' ? cases : cases.filter((c) => c.group === g);
      const o = ocrMetrics(sub);
      rows.push([g, o.n, num(o.cer), num(o.wer), num(o.nameFound), ...activeModes.flatMap((m) => { const x = metricsFor(sub, m.id); return [num(x.accuracy), num(x.top1), num(x.precision), num(x.fpr)]; })]);
    }
    downloadText(`paoya-scan-summary-${new Date().toISOString().slice(0, 10)}.csv`, rows.map((r) => r.map(csvCell).join(',')).join('\n'));
  };
  const template = () => downloadText('ground_truth.csv', 'file,group,drug_name,label_text\nA01.jpg,A,Paracetamol,PARACETAMOL 500 mg TABLETS\nC01.jpg,C,Paracetamol,TYLENOL 500\nE01.jpg,E,,\n');

  return (
    <div>
      <Card title="1. เลือกรูปทดสอบและเฉลย" right={<button onClick={template} className="text-sm text-green-700 underline">ดาวน์โหลดแบบฟอร์มเฉลย (CSV)</button>}>
        <div className="flex flex-wrap gap-3 items-center text-sm">
          <label className="bg-green-700 text-white px-3 py-2 rounded-lg cursor-pointer">
            เลือกรูป (หลายไฟล์)
            <input type="file" multiple accept={window.PaoyaImage.ACCEPT} className="hidden" onChange={(e) => { addImages(e.target.files); e.target.value = ''; }} />
          </label>
          <label className="bg-white border px-3 py-2 rounded-lg cursor-pointer">
            เลือกทั้งโฟลเดอร์
            <input type="file" webkitdirectory="" directory="" className="hidden" onChange={(e) => { addImages(e.target.files); e.target.value = ''; }} />
          </label>
          <label className="bg-white border px-3 py-2 rounded-lg cursor-pointer">
            ใส่เฉลย (ground_truth.csv)
            <input type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => { if (e.target.files[0]) loadTruth(e.target.files[0]); e.target.value = ''; }} />
          </label>
          {cases.length > 0 && <button onClick={() => { if (confirm('ล้างรายการทั้งหมด?')) setCases([]); }} className="text-red-600 underline">ล้างรายการ</button>}
          <span className="text-gray-500">{cases.length} รูป · เฉลยแล้ว {cases.filter((c) => c.group).length}</span>
        </div>
        <p className="text-xs text-gray-500 mt-2">
          ตั้งชื่อไฟล์ขึ้นต้นด้วยกลุ่ม เช่น A01.jpg, B07.png แอปจะใส่กลุ่มให้อัตโนมัติ ·
          กลุ่ม: {Object.entries(GROUPS).map(([k, v]) => `${k} = ${v}`).join(', ')} · กลุ่ม E ให้เว้นชื่อยาว่าง
        </p>
      </Card>

      <Card title="ตรวจความพร้อมก่อนทดสอบโหมด AI">
        <ul className="text-sm space-y-1">
          <Check ok={true} text="เข้าสู่ระบบแล้ว" />
          <Check ok={!!(status && status.enabled)} text={status && status.enabled ? `AI เปิดอยู่: ${status.provider} (${status.model})`
            : `AI ยังไม่ทำงาน${status && status.keyProblem ? `: ${status.keyProblem}` : ''} → ใส่ GROQ_API_KEY=... ในไฟล์ .env แล้วปิด/เปิด npm start ใหม่`} />
          <Check ok={!!(status && status.evalMode)} warn text={status && status.evalMode ? 'EVAL_MODE เปิดอยู่ (ไม่จำกัดจำนวนครั้ง)'
            : 'EVAL_MODE ยังไม่เปิด → ทดสอบ AI ได้แค่ 20 รูปต่อ 10 นาที (ใส่ EVAL_MODE=1 ใน .env แล้วเปิด npm start ใหม่)'} />
          <Check ok={HAS_NEW_SCAN} text={HAS_NEW_SCAN ? 'ไฟล์ scan.jsx เป็นรุ่นล่าสุด' : 'ไฟล์ scan.jsx เป็นรุ่นเก่า → วางไฟล์ scan.jsx ล่าสุด แล้วรีเฟรช'} />
        </ul>
        <div className="flex flex-wrap items-center gap-3 mt-3 text-sm">
          <button onClick={testOne} disabled={!cases.length || (probe && probe.busy)} className="bg-white border px-3 py-1.5 rounded-lg disabled:opacity-40">ลองส่งรูปแรกให้ AI 1 รูป</button>
          {probe && <span className={probe.busy ? 'text-gray-500' : probe.ok ? 'text-green-700' : 'text-red-600'}>{probe.text}</span>}
        </div>
      </Card>

      <Card title="2. เลือกวิธีที่จะทดสอบ แล้วกดเริ่ม">
        <div className="flex flex-wrap gap-4 text-sm items-center">
          {MODES.map((m) => (
            <label key={m.id} className="flex items-center gap-1.5">
              <input type="checkbox" checked={modes[m.id]} disabled={running} onChange={(e) => setModes(Object.assign({}, modes, { [m.id]: e.target.checked }))} />
              {m.label}{m.id === 'ai' && aiEnabled === false ? <span className="text-red-600"> (server ยังไม่ได้เปิด AI)</span> : null}
            </label>
          ))}
          {modes.ai && (
            <label className="flex items-center gap-1.5" title="กันติดโควตาต่อนาทีของ AI ฟรี">
              เว้นระหว่างรูป
              <input type="number" min={0} max={30} value={aiDelay} disabled={running} onChange={(e) => setAiDelay(Math.max(0, Number(e.target.value) || 0))} className="border rounded px-1 py-0.5 w-14" />
              วินาที
            </label>
          )}
          <div className="ml-auto flex gap-2">
            {!running && <button disabled={!cases.length} onClick={() => run(false)} className="bg-green-700 disabled:opacity-40 text-white px-4 py-2 rounded-lg font-semibold">เริ่มทดสอบทั้งหมด</button>}
            {!running && done.length > 0 && (done.length < cases.length || aiErrors > 0) && <button onClick={() => run(true)} className="bg-white border px-3 py-2 rounded-lg">ทดสอบต่อ/ลองรูปที่ AI พังใหม่{aiErrors ? ` (${aiErrors})` : ''}</button>}
            {running && <button onClick={() => { stopRef.current = true; }} className="bg-red-600 text-white px-4 py-2 rounded-lg">หยุด</button>}
          </div>
        </div>
        {progress && <p className="text-sm text-gray-600 mt-2">กำลังทดสอบ {progress}</p>}
        <p className="text-xs text-gray-500 mt-2">
          โหมด "มี AI" เรียก AI 1 ครั้งต่อรูป · รันบนเครื่องตัวเองให้ตั้ง EVAL_MODE=1 ใน .env เพื่อไม่ติดจำกัด 20 ครั้ง/10 นาที
        </p>
      </Card>

      {done.length > 0 && (
        <Card title="3. ผลสรุป" right={<span className="flex gap-3 text-sm"><button onClick={exportSummary} className="text-green-700 underline">ดาวน์โหลดผลสรุป</button><button onClick={exportResults} className="text-green-700 underline">ดาวน์โหลดผลรายรูป</button></span>}>
          <div className="overflow-x-auto">
            <table className="text-sm w-full">
              <thead>
                <tr>
                  <th>กลุ่ม</th><th>จำนวน</th><th title="Character Error Rate ยิ่งต่ำยิ่งดี">CER</th><th title="Word Error Rate ยิ่งต่ำยิ่งดี">WER</th><th>OCR อ่านชื่อยาเจอ</th>
                  {activeModes.map((m) => <th key={m.id} colSpan={4} className="text-center border-l">{m.short}</th>)}
                </tr>
                <tr>
                  <th /><th /><th /><th /><th />
                  {activeModes.map((m) => [
                    <th key={m.id + 'a'} className="border-l" title="ตอบถูก (รวมภาพไม่ใช่ยาที่ตอบว่าไม่พบ) ÷ ทั้งหมด">Accuracy</th>,
                    <th key={m.id + 't'} title="ภาพยาที่ระบบให้ยาอันดับ 1 ถูก ÷ ภาพยาทั้งหมด (= Recall)">Top-1</th>,
                    <th key={m.id + 'p'} title="ครั้งที่ตอบชื่อยาแล้วถูก ÷ ครั้งที่ตอบชื่อยาทั้งหมด">Precision</th>,
                    <th key={m.id + 'f'} title="ภาพไม่ใช่ยาแต่ระบบบอกว่าเป็นยา ÷ ภาพไม่ใช่ยาทั้งหมด">FPR</th>,
                  ])}
                </tr>
              </thead>
              <tbody>
                {['ALL', ...groupsPresent].map((g) => {
                  const sub = g === 'ALL' ? cases : cases.filter((c) => c.group === g);
                  const o = ocrMetrics(sub);
                  return (
                    <tr key={g} className={g === 'ALL' ? 'font-bold bg-green-50' : ''}>
                      <td>{g === 'ALL' ? 'ทั้งหมด' : `${g}. ${GROUPS[g]}`}</td><td>{o.n}</td><td>{num(o.cer)}</td><td>{num(o.wer)}</td><td>{pct(o.nameFound)}</td>
                      {activeModes.map((m) => {
                        const x = metricsFor(sub, m.id);
                        return [<td key={m.id + 'a'} className="border-l">{pct(x.accuracy)}</td>, <td key={m.id + 't'}>{pct(x.top1)}</td>, <td key={m.id + 'p'}>{pct(x.precision)}</td>, <td key={m.id + 'f'}>{pct(x.fpr)}</td>];
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="grid md:grid-cols-2 gap-4 mt-4 text-sm">
            <div>
              <h3 className="font-semibold mb-1">เวลาเฉลี่ยต่อรูป</h3>
              <p>OCR {ocrAll.ms ? `${(ocrAll.ms / 1000).toFixed(2)} วินาที` : '–'}{activeModes.map((m) => { const x = metricsFor(cases, m.id); return x.ms ? ` · ${m.short} ${(x.ms / 1000).toFixed(2)} วินาที` : ''; }).join('')}</p>
            </div>
            {modes.ai && (
              <div>
                <h3 className="font-semibold mb-1">ความแม่นยำแยกตามความมั่นใจของ AI (เฉพาะภาพที่เป็นยา)</h3>
                <p>{aiByConf.map(([lv, n, acc]) => `${lv === 'high' ? 'สูง' : lv === 'medium' ? 'กลาง' : 'ต่ำ'}: ${pct(acc)} (${n} รูป)`).join(' · ')}</p>
                <p className="text-xs text-gray-500">ถ้า "สูง" แม่นกว่า "ต่ำ" ชัดเจน แปลว่าค่าความมั่นใจของ AI เชื่อถือได้</p>
              </div>
            )}
          </div>
        </Card>
      )}

      {cases.length > 0 && (
        <Card title="รายการรูป (แก้เฉลยในตารางได้)">
          <div className="overflow-x-auto">
            <table className="text-sm w-full">
              <thead>
                <tr><th>รูป</th><th>กลุ่ม</th><th>ชื่อยาที่ถูกต้อง (ชื่อสามัญ)</th><th>ข้อความบนฉลาก (ภาษาอังกฤษ)</th><th>CER</th>{activeModes.map((m) => <th key={m.id}>{m.short}</th>)}<th /></tr>
              </thead>
              <tbody>
                {cases.map((c, i) => {
                  const r = c.res || {};
                  return (
                    <tr key={c.file}>
                      <td style={{ minWidth: '9rem' }}>
                        <img src={c.thumb} alt="" style={{ width: 56, height: 56, objectFit: 'cover', borderRadius: 6, float: 'left', marginRight: 6 }} onError={(e) => { e.target.style.visibility = 'hidden'; }} />
                        <span className="text-xs break-all">{c.file}</span>
                      </td>
                      <td>
                        <select value={c.group} onChange={(e) => update(i, { group: e.target.value })} className="border rounded px-1 py-0.5">
                          <option value="">–</option>{Object.keys(GROUPS).map((g) => <option key={g} value={g}>{g}</option>)}
                        </select>
                      </td>
                      <td><input list="eval-drugs" value={c.drug} onChange={(e) => update(i, { drug: e.target.value })} className="border rounded px-1 py-0.5 w-44" placeholder={c.group === 'E' ? '(ไม่ใช่ยา: เว้นว่าง)' : ''} /></td>
                      <td><textarea value={c.label} onChange={(e) => update(i, { label: e.target.value })} rows={1} className="border rounded px-1 py-0.5 w-56 text-xs" /></td>
                      <td>{r.ocr && c.label ? num(cer(c.label, r.ocr.text), 2) : ''}</td>
                      {activeModes.map((m) => {
                        const x = r[m.id];
                        if (!x) return <td key={m.id} className="text-gray-300">{r.error ? <span className="text-red-600 text-xs">{r.error}</span> : '–'}</td>;
                        if (x.error) return <td key={m.id} className="text-orange-600 text-xs">⚠ {x.error}</td>;
                        const ok = c.drug ? sameDrug(c.drug, x.pred) : !x.pred;
                        return (
                          <td key={m.id} className={ok ? 'text-green-700' : 'text-red-600'}>
                            {ok ? '✓' : '✗'} <span className="text-xs">{x.pred || 'ไม่พบ'}{x.via ? ` (เห็น "${x.via}")` : ''}{x.confidence ? ` · ${x.confidence}` : ''}</span>
                          </td>
                        );
                      })}
                      <td>{r.ocr && <button onClick={() => setDetail(c)} className="text-xs text-green-700 underline">ดูข้อความ</button>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <datalist id="eval-drugs">{((names && names.items) || []).map((n) => <option key={n.id} value={n.name} />)}</datalist>
          </div>
        </Card>
      )}

      {detail && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50" onClick={() => setDetail(null)}>
          <div className="bg-white rounded-xl p-4 max-w-2xl w-full max-h-[80vh] overflow-auto" onClick={(e) => e.stopPropagation()}>
            <h3 className="font-bold mb-2">{detail.file}</h3>
            <p className="text-xs text-gray-500">ข้อความที่ OCR อ่านได้ (ความมั่นใจ {detail.res.ocr.conf != null ? Math.round(detail.res.ocr.conf) : '–'}%)</p>
            <pre className="text-xs bg-gray-50 p-2 rounded whitespace-pre-wrap">{detail.res.ocr.text || '(อ่านไม่ได้)'}</pre>
            {detail.label && <><p className="text-xs text-gray-500 mt-2">เฉลยข้อความ</p><pre className="text-xs bg-gray-50 p-2 rounded whitespace-pre-wrap">{detail.label}</pre></>}
            {detail.res.ai && <p className="text-xs mt-2">AI อ่านได้: <b>{detail.res.ai.aiName || '–'}</b> (มั่นใจ {detail.res.ai.confidence || '–'})</p>}
            <button onClick={() => setDetail(null)} className="mt-3 bg-gray-100 px-3 py-1.5 rounded-lg text-sm">ปิด</button>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- 2) ประเมินคำตอบ AI ----------
const CRITERIA = [
  ['accuracy', 'ความถูกต้อง', 'ข้อมูลตรงกับเอกสารกำกับยา/ตำรา'],
  ['completeness', 'ความครบถ้วน', 'มีข้อห้าม ข้อควรระวัง ผลข้างเคียงสำคัญครบ'],
  ['readability', 'ความเข้าใจง่าย', 'ผู้สูงอายุอ่านแล้วเข้าใจ'],
];
const INFO_FIELDS = [
  ['commonName', 'ชื่อเรียกทั่วไป'], ['oneLine', 'สรุป'], ['properties', 'สรรพคุณ'], ['indications', 'ข้อบ่งใช้'], ['howToUse', 'วิธีใช้'],
  ['contraindications', 'ข้อห้ามใช้'], ['cautions', 'ข้อควรระวัง'], ['sideEffects', 'ผลข้างเคียง'], ['interactions', 'ยาที่ใช้ร่วมกัน'],
  ['pregnancy', 'ตั้งครรภ์/ให้นม'], ['storage', 'การเก็บรักษา'],
];
const SRC_TEXT = { fda_pil: 'อย.', openfda: 'FDA+AI', ai: 'AI' };

function cohenKappa(pairs) {
  // pairs: [[a, b]] คะแนนจากผู้ประเมิน 2 คน (ค่าตรงกันเป๊ะ)
  if (!pairs.length) return null;
  const cats = [...new Set(pairs.flat())];
  const po = pairs.filter(([a, b]) => a === b).length / pairs.length;
  const pe = cats.reduce((s, c) => s + (pairs.filter(([a]) => a === c).length / pairs.length) * (pairs.filter(([, b]) => b === c).length / pairs.length), 0);
  return pe === 1 ? 1 : (po - pe) / (1 - pe);
}

function LLMEval() {
  const [names, setNames] = useState([]);
  const [input, setInput] = useState('');
  const [count, setCount] = useState(20);
  const [items, setItems] = useState(() => { try { return JSON.parse(localStorage.getItem('paoya_eval_llm') || '[]'); } catch { return []; } });
  const [rater, setRater] = useState(() => { try { return localStorage.getItem('paoya_eval_rater') || ''; } catch { return ''; } });
  const [loading, setLoading] = useState('');
  const [other, setOther] = useState(null);

  useEffect(() => { api.get('/medicines/names').then((d) => setNames(d.items || [])).catch(() => {}); }, []);
  useEffect(() => { try { localStorage.setItem('paoya_eval_llm', JSON.stringify(items)); localStorage.setItem('paoya_eval_rater', rater); } catch { /* ไม่เป็นไร */ } }, [items, rater]);

  const load = async (list) => {
    const out = [];
    for (let k = 0; k < list.length; k++) {
      const n = list[k];
      setLoading(`${k + 1}/${list.length}: ${n.name}`);
      try {
        const info = await api.get(`/ai/medicine-info/${n.id}`);
        out.push({ id: n.id, name: n.name, info: info.info, basis: info.info && info.info.basis ? info.info.basis.type : 'ai', scores: {}, hallucination: false, note: '' });
      } catch (err) {
        out.push({ id: n.id, name: n.name, error: err.message, scores: {}, hallucination: false, note: '' });
      }
    }
    setItems((old) => [...old, ...out.filter((x) => !old.some((o) => o.id === x.id))]);
    setLoading('');
  };
  const loadTyped = () => {
    const wanted = input.split(/\n|,/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    const found = wanted.map((w) => names.find((n) => n.name.toLowerCase() === w) || names.find((n) => n.name.toLowerCase().startsWith(w))).filter(Boolean);
    if (found.length < wanted.length) alert(`ไม่พบในบัญชียาหลัก ${wanted.length - found.length} ชื่อ (ใช้ชื่อสามัญภาษาอังกฤษ)`);
    load(found);
  };
  const loadRandom = () => {
    const pool = names.filter((n) => !items.some((i) => i.id === n.id));
    const pick = [];
    while (pick.length < Math.min(count, pool.length)) {
      const x = pool[Math.floor(Math.random() * pool.length)];
      if (!pick.includes(x)) pick.push(x);
    }
    load(pick);
  };
  const setScore = (i, patch) => setItems((old) => old.map((x, j) => (j === i ? Object.assign({}, x, patch) : x)));

  const rated = items.filter((x) => CRITERIA.every(([k]) => x.scores[k]));
  const summary = (sub) => ({
    n: sub.length,
    ...Object.fromEntries(CRITERIA.map(([k]) => [k, mean(sub.map((x) => Number(x.scores[k])))])),
    halluc: sub.length ? sub.filter((x) => x.hallucination).length / sub.length : null,
  });
  const exportCSV = () => {
    const head = ['drug', 'basis', 'rater', ...CRITERIA.map(([k]) => k), 'hallucination', 'note', ...INFO_FIELDS.map(([k]) => k), ...INFO_FIELDS.map(([k]) => `${k}_source`)];
    const lines = items.map((x) => [x.name, x.basis, rater, ...CRITERIA.map(([k]) => x.scores[k] || ''), x.hallucination ? 1 : 0, x.note,
      ...INFO_FIELDS.map(([k]) => (x.info && x.info[k]) || ''), ...INFO_FIELDS.map(([k]) => (x.info && x.info.fieldSources && x.info.fieldSources[k]) || '')].map(csvCell).join(','));
    downloadText(`paoya-llm-ratings-${rater || 'rater'}-${new Date().toISOString().slice(0, 10)}.csv`, [head.join(','), ...lines].join('\n'));
  };
  const importOther = async (file) => {
    const rows = parseCSV(await file.text());
    setOther(new Map(rows.map((r) => [r.drug, r])));
  };
  const kappas = other ? CRITERIA.map(([k, label]) => {
    const pairs = items.filter((x) => x.scores[k] && other.get(x.name) && other.get(x.name)[k]).map((x) => [String(x.scores[k]), String(other.get(x.name)[k])]);
    return [label, pairs.length, cohenKappa(pairs)];
  }) : null;

  return (
    <div>
      <Card title="1. เลือกยาที่จะให้ผู้เชี่ยวชาญประเมิน">
        <div className="grid md:grid-cols-2 gap-4 text-sm">
          <div>
            <p className="mb-1">พิมพ์ชื่อสามัญ (บรรทัดละ 1 ตัว)</p>
            <textarea value={input} onChange={(e) => setInput(e.target.value)} rows={4} className="border rounded w-full p-2" placeholder={'Paracetamol\nAmlodipine\nMetformin'} />
            <button disabled={!!loading || !input.trim()} onClick={loadTyped} className="mt-1 bg-green-700 disabled:opacity-40 text-white px-3 py-1.5 rounded-lg">โหลดข้อมูล</button>
          </div>
          <div>
            <p className="mb-1">หรือสุ่มจากบัญชียาหลัก</p>
            <input type="number" min={1} max={100} value={count} onChange={(e) => setCount(Number(e.target.value) || 1)} className="border rounded px-2 py-1 w-20" /> ตัว
            <button disabled={!!loading || !names.length} onClick={loadRandom} className="ml-2 bg-white border px-3 py-1.5 rounded-lg">สุ่ม</button>
            <p className="mt-3 mb-1">ชื่อผู้ประเมิน</p>
            <input value={rater} onChange={(e) => setRater(e.target.value)} className="border rounded px-2 py-1 w-56" placeholder="เช่น ภก.สมชาย" />
          </div>
        </div>
        {loading && <p className="text-sm text-gray-600 mt-2">กำลังโหลด {loading} (ยาที่ยังไม่เคยเปิดจะใช้เวลาสร้างข้อมูลสักครู่)</p>}
      </Card>

      {items.length > 0 && (
        <Card title={`2. ผลการประเมิน (ให้คะแนนแล้ว ${rated.length}/${items.length})`} right={
          <span className="flex gap-3 text-sm items-center">
            <button onClick={exportCSV} className="text-green-700 underline">ดาวน์โหลดคะแนน (CSV)</button>
            <label className="text-green-700 underline cursor-pointer">ใส่ไฟล์คะแนนของผู้ประเมินคนที่ 2<input type="file" accept=".csv" className="hidden" onChange={(e) => { if (e.target.files[0]) importOther(e.target.files[0]); e.target.value = ''; }} /></label>
            <button onClick={() => { if (confirm('ล้างรายการประเมินทั้งหมด?')) setItems([]); }} className="text-red-600 underline">ล้าง</button>
          </span>}>
          <table className="text-sm w-full">
            <thead><tr><th>ที่มาของข้อมูล</th><th>จำนวนที่ให้คะแนน</th>{CRITERIA.map(([k, l]) => <th key={k}>{l} (เฉลี่ย 1-5)</th>)}<th>มีข้อมูลแต่งขึ้น (Hallucination)</th></tr></thead>
            <tbody>
              {[['ทั้งหมด', rated], ['มีเอกสารอ้างอิง (อย./FDA)', rated.filter((x) => x.basis === 'docs')], ['AI ล้วน', rated.filter((x) => x.basis !== 'docs')]].map(([label, sub]) => {
                const s = summary(sub);
                return <tr key={label}><td>{label}</td><td>{s.n}</td>{CRITERIA.map(([k]) => <td key={k}>{num(s[k], 2)}</td>)}<td>{pct(s.halluc)}</td></tr>;
              })}
            </tbody>
          </table>
          {kappas && (
            <p className="text-sm mt-3">
              ความสอดคล้องระหว่างผู้ประเมิน 2 คน (Cohen's kappa): {kappas.map(([l, n, k]) => `${l} ${num(k, 2)} (${n} ตัว)`).join(' · ')}
              <span className="text-xs text-gray-500"> · 0.61–0.80 = สอดคล้องดี, มากกว่า 0.80 = สอดคล้องดีมาก</span>
            </p>
          )}
        </Card>
      )}

      {items.map((x, i) => (
        <Card key={x.id} title={`${i + 1}. ${x.name}`} right={<span className="text-xs px-2 py-0.5 rounded-full bg-gray-100">{x.basis === 'docs' ? 'มีเอกสารอ้างอิง' : 'AI ล้วน'}</span>}>
          {x.error ? <p className="text-red-600 text-sm">{x.error}</p> : !x.info ? <p className="text-gray-500 text-sm">ไม่มีข้อมูล (server ยังไม่ได้เปิด AI)</p> : (
            <dl className="grid md:grid-cols-2 gap-x-6 gap-y-2 text-sm">
              {INFO_FIELDS.filter(([k]) => x.info[k]).map(([k, label]) => (
                <div key={k}>
                  <dt className="font-semibold text-gray-600">{label} <span className="text-[10px] font-normal text-gray-400">[{SRC_TEXT[(x.info.fieldSources || {})[k]] || 'AI'}]</span></dt>
                  <dd className="whitespace-pre-line">{x.info[k]}</dd>
                </div>
              ))}
            </dl>
          )}
          <div className="flex flex-wrap gap-4 items-center mt-3 pt-3 border-t text-sm">
            {CRITERIA.map(([k, label, hint]) => (
              <label key={k} title={hint} className="flex items-center gap-1">
                {label}
                <select value={x.scores[k] || ''} onChange={(e) => setScore(i, { scores: Object.assign({}, x.scores, { [k]: e.target.value }) })} className="border rounded px-1 py-0.5">
                  <option value="">–</option>{[1, 2, 3, 4, 5].map((v) => <option key={v} value={v}>{v}</option>)}
                </select>
              </label>
            ))}
            <label className="flex items-center gap-1"><input type="checkbox" checked={x.hallucination} onChange={(e) => setScore(i, { hallucination: e.target.checked })} /> มีข้อมูลที่ไม่มีหลักฐานรองรับ</label>
            <input value={x.note} onChange={(e) => setScore(i, { note: e.target.value })} placeholder="หมายเหตุ (เช่น ข้อไหนผิด)" className="border rounded px-2 py-1 flex-1 min-w-[12rem]" />
          </div>
        </Card>
      ))}
    </div>
  );
}

function Help() {
  return (
    <Card title="วิธีใช้หน้าทดสอบ">
      <div className="text-sm space-y-3 leading-relaxed">
        <p><b>เตรียมตัว:</b> รันแอปบนเครื่องตัวเอง (npm start) โดยใส่ <code>EVAL_MODE=1</code> ใน .env เพื่อไม่ติดจำกัดจำนวนครั้ง แล้วเข้าสู่ระบบในแอปก่อน จากนั้นเปิด <code>http://localhost:3000/eval.html</code></p>
        <p><b>ทดสอบการสแกน:</b> ถ่ายรูปยาตามกลุ่ม A–E กลุ่มละ 15–20 รูป ตั้งชื่อไฟล์ขึ้นต้นด้วยกลุ่ม (A01.jpg) แล้วทำไฟล์เฉลยตามแบบฟอร์ม (file, group, drug_name, label_text)
          · drug_name ใช้ชื่อสามัญภาษาอังกฤษ (เลือกจากรายการในช่องได้) · label_text พิมพ์ข้อความภาษาอังกฤษทั้งหมดที่เห็นในรูป (ใช้คำนวณ CER/WER ถ้าไม่ใส่ จะไม่คำนวณ)</p>
        <p><b>ตัวชี้วัด:</b></p>
        <ul className="list-disc pl-5 space-y-1">
          <li><b>CER / WER</b>: อัตราตัวอักษร/คำที่ OCR อ่านผิด เทียบกับข้อความเฉลย (0 = ถูกหมด ยิ่งต่ำยิ่งดี)</li>
          <li><b>OCR อ่านชื่อยาเจอ</b>: สัดส่วนรูปที่ชื่อยาปรากฏในข้อความ OCR (ยอมให้ผิด 1–2 ตัวอักษร)</li>
          <li><b>Accuracy</b>: ตอบถูกทั้งหมด ÷ จำนวนรูป (รวมรูปไม่ใช่ยาที่ตอบว่า "ไม่พบ")</li>
          <li><b>Top-1 (Recall)</b>: รูปยาที่ระบบให้ยาอันดับ 1 ถูก ÷ รูปยาทั้งหมด</li>
          <li><b>Precision</b>: ตอบชื่อยาแล้วถูก ÷ ครั้งที่ตอบชื่อยา — สำหรับแอปยา ค่านี้สำคัญที่สุด เพราะบอกยาผิดตัวอันตรายกว่าบอกว่าหาไม่เจอ</li>
          <li><b>FPR</b>: รูปไม่ใช่ยา (กลุ่ม E) ที่ระบบบอกว่าเป็นยา ÷ รูปกลุ่ม E</li>
        </ul>
        <p><b>วิธีที่ทดสอบ:</b> "บนเครื่อง" = ตัวจับคู่ที่ใช้ตอนสแกนสด · "ไม่ใช้ AI" = server จับคู่จากข้อความ OCR กับบัญชียาหลักและชื่อการค้า · "มี AI" = แบบเดียวกับกดเลือกรูปจากคลังในแอป (OCR + AI อ่านภาพ)
          — เทียบ 2 แบบหลังจะเห็นว่า AI ช่วยเพิ่มความแม่นได้เท่าไร</p>
        <p><b>ข้อจำกัด:</b> ทดสอบด้วยรูปนิ่ง ไม่รวมข้อดีของการสแกนสดที่อ่านหลายเฟรม (ควรทดสอบสแกนสดแยกอีกชุด 10–20 ครั้ง และจับเวลาจนเจอยา)</p>
        <p><b>ประเมินคำตอบ AI:</b> เลือกยา 20–30 ตัว ให้เภสัชกรให้คะแนน 1–5 สามด้าน และติ๊กถ้ามีข้อมูลที่ไม่มีหลักฐานรองรับ แล้วดาวน์โหลด CSV
          ถ้ามีผู้ประเมิน 2 คน ให้แต่ละคนประเมินแยกกัน แล้วใส่ไฟล์ของอีกคนเพื่อคำนวณ Cohen's kappa · คะแนนบันทึกไว้ในเบราว์เซอร์นี้อัตโนมัติ (ปิดหน้าแล้วกลับมาทำต่อได้)</p>
      </div>
    </Card>
  );
}

ReactDOM.createRoot(document.getElementById('root')).render(<EvalApp />);