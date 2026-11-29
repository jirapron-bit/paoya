// สแกนฉลากยา: กล้อง + อ่านตัวหนังสือสด (Tesseract.js) + ให้ AI สรุปฉลากผ่าน backend

let tesseractLoading = null;
function loadTesseract() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!tesseractLoading) {
    tesseractLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
      s.onload = () => resolve(window.Tesseract);
      s.onerror = () => { tesseractLoading = null; reject(new Error('โหลดระบบอ่านตัวหนังสือไม่สำเร็จ')); };
      document.head.appendChild(s);
    });
  }
  return tesseractLoading;
}

// ย่อรูปให้ไม่เกิน maxSize px แล้วแปลงเป็น base64 (jpeg)
// ขนาดรูปที่ส่งให้ AI อ่านฉลาก (ใหญ่ขึ้น = อ่านตัวหนังสือเล็กได้ดีขึ้น)
const SCAN_UPLOAD_SIZE = 1600;
function canvasFrom(source, maxSize = 1280) {
  const w = source.videoWidth || source.naturalWidth || source.width;
  const h = source.videoHeight || source.naturalHeight || source.height;
  const scale = Math.min(1, maxSize / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * scale);
  c.height = Math.round(h * scale);
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  return c;
}

// ---------- จับคู่ชื่อยาแบบฉลาด ----------
// - ทนตัวอักษรที่กล้องอ่านเพี้ยนได้ (เช่น Paracetam0l, Amoxicilin) ด้วยการเทียบความใกล้เคียงของคำ
// - รู้จักชื่อเรียกอื่นของยา (เช่น Acetaminophen = Paracetamol, Albuterol = Salbutamol)
// - ถ้าเจอหลายตัว เลือกตัวที่คำตรงมากที่สุด เช่น "Amoxicillin" ธรรมดา ไม่ใช่ "Amoxicillin + Clavulanate"
const NAME_SYNONYMS = {
  acetaminophen: 'paracetamol', apap: 'paracetamol', albuterol: 'salbutamol', amoxycillin: 'amoxicillin',
  frusemide: 'furosemide', adrenaline: 'epinephrine', noradrenaline: 'norepinephrine', chlorphenamine: 'chlorpheniramine',
  lignocaine: 'lidocaine', cephalexin: 'cefalexin', acetylsalicylic: 'aspirin', glyburide: 'glibenclamide',
  cyclosporin: 'ciclosporin', rifampin: 'rifampicin', levothyroxin: 'levothyroxine', dimenhydrinat: 'dimenhydrinate',
};
// ตัวเลขที่ OCR มักอ่านสลับกับตัวอักษร
const OCR_FIX = { 0: 'o', 1: 'l', 5: 's', 8: 'b', 6: 'g' };
function ocrTokens(text) {
  const raw = String(text || '').toLowerCase().match(/[a-z0-9]{3,}/g) || [];
  const out = new Set();
  for (let t of raw) {
    const digits = (t.match(/\d/g) || []).length;
    if (digits === t.length) continue; // ตัวเลขล้วน เช่น 500
    if (digits && digits <= 2 && t.length >= 5) t = t.replace(/\d/g, (d) => OCR_FIX[d] || d);
    if (/\d/.test(t)) continue;        // ยังมีตัวเลข เช่น 500mg
    out.add(NAME_SYNONYMS[t] || t);
  }
  return [...out];
}
function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
// คะแนนความตรงของคำหนึ่งคำ: ตรงเป๊ะ 10, ใกล้เคียง 7, ไม่ตรง 0
function wordScore(word, tokens) {
  let best = 0;
  for (const t of tokens) {
    if (t === word) return 10;
    if (word.length < 5 || t.length < 5 || t[0] !== word[0]) continue;
    const allowed = word.length >= 8 ? 2 : 1;
    if (editDistance(t, word, allowed) <= allowed) best = 7;
  }
  return best;
}
function buildNameIndex(names) {
  return names.map((n) => ({
    item: n,
    words: [...new Set((n.matchName || n.name).toLowerCase().split(/[^a-z0-9-]+/).filter((w) => w.length >= 4).map((w) => NAME_SYNONYMS[w] || w))],
    // จำนวนคำนอกวงเล็บ (ชื่อในวงเล็บเป็นชื่อพ้อง ไม่นับว่าต้องเจอ)
    coreWords: [...new Set((n.matchName || n.name).replace(/\([^)]*\)/g, ' ').toLowerCase().split(/[^a-z0-9-]+/).filter((w) => w.length >= 4).map((w) => NAME_SYNONYMS[w] || w))],
  })).filter((n) => n.words.length);
}
// คำที่พบบนฉลากยาแทบทุกกล่อง ถ้าชื่อยาขึ้นต้นด้วยคำเหล่านี้ ต้องเจอคำอื่นในชื่อด้วย ไม่งั้นจะจับคู่มั่ว
// (เช่น เห็นคำว่า "oral" หรือ "sodium" บนกล่อง ไม่ได้แปลว่าเป็นยา ORS หรือ Sodium phosphates)
const COMMON_FIRST_WORDS = new Set(['fresh', 'dried', 'liquid', 'cream', 'oral', 'sodium', 'potassium', 'calcium', 'magnesium', 'water', 'aluminium', 'zinc', 'ferrous',
  'human', 'normal', 'dextrose', 'glucose', 'vitamin', 'compound', 'concentrated', 'sterile', 'purified', 'activated']);
function matchNames(text, index) {
  const tokens = ocrTokens(text);
  if (!tokens.length) return null;
  let best = null;
  let bestScore = 0;
  for (const n of index) {
    const first = wordScore(n.words[0], tokens);
    if (!first) continue;
    let score = first;
    let hits = 1;
    for (const w of n.words.slice(1)) {
      const ws = wordScore(w, tokens);
      if (ws) hits += 1;
      score += ws || -1; // คำที่ไม่เจอ หักคะแนน
    }
    const core = n.coreWords.length;
    const coreHits = n.coreWords.filter((w) => wordScore(w, tokens)).length;
    if (COMMON_FIRST_WORDS.has(n.words[0]) && (core < 2 || coreHits < core)) continue; // ต้องเจอครบทุกคำ (นอกวงเล็บ)
    // ชื่อยาว 3 คำขึ้นไป ต้องเจออย่างน้อยครึ่งหนึ่ง (กัน "Fresh mint toothpaste" ไปตรงกับ "Fresh dried plasma")
    if (core >= 3 && coreHits < Math.ceil(core / 2)) continue;
    if (score > bestScore) { best = n.item; bestScore = score; }
  }
  return best;
}

// ตัดเฉพาะส่วนในกรอบสแกน (ขยายขอบนิดหน่อย) + ขยายภาพ + ทำเป็นขาวดำเพิ่มความคมชัด ให้ OCR อ่านง่ายขึ้น
function cropGuideArea(video, { gray = true, width = 1100 } = {}) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const cw = video.clientWidth || vw;
  const ch = video.clientHeight || vh;
  const s = Math.max(cw / vw, ch / vh);           // วิดีโอแสดงแบบ object-cover
  const offX = (cw - vw * s) / 2;
  const offY = (ch - vh * s) / 2;
  const box = { x: cw * 0.04, y: ch * 0.11, w: cw * 0.92, h: ch * 0.48 }; // กรอบเหลือง (left 9% top 15% กว้าง 82% สูง 40%) + ขอบเผื่อ
  const sx = Math.max(0, (box.x - offX) / s);
  const sy = Math.max(0, (box.y - offY) / s);
  const sw = Math.min(vw - sx, box.w / s);
  const sh = Math.min(vh - sy, box.h / s);
  const scale = Math.min(2.5, width / sw);
  const c = document.createElement('canvas');
  c.width = Math.round(sw * scale);
  c.height = Math.round(sh * scale);
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(video, sx, sy, sw, sh, 0, 0, c.width, c.height);
  if (gray) {
    const img = g.getImageData(0, 0, c.width, c.height);
    const d = img.data;
    let lo = 255;
    let hi = 0;
    for (let i = 0; i < d.length; i += 4) {
      const v = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
      d[i] = v;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    const range = Math.max(40, hi - lo);
    for (let i = 0; i < d.length; i += 4) {
      const v = Math.max(0, Math.min(255, ((d[i] - lo) * 255) / range));
      d[i] = d[i + 1] = d[i + 2] = v;
    }
    g.putImageData(img, 0, 0);
  }
  // แปลงตำแหน่งในภาพที่ตัด กลับเป็น % บนหน้าจอ (ไว้วาดกรอบเหลืองรอบคำ)
  const toScreen = (bb) => ({
    x: ((offX + (sx + bb.x0 / scale) * s) / cw) * 100,
    y: ((offY + (sy + bb.y0 / scale) * s) / ch) * 100,
    w: (((bb.x1 - bb.x0) / scale) * s / cw) * 100,
    h: (((bb.y1 - bb.y0) / scale) * s / ch) * 100,
  });
  return { canvas: c, toScreen };
}

// ไอคอนไฟฉาย (Lucide)
if (window.PAOYA_ICONS && !window.PAOYA_ICONS.flashlight) {
  window.PAOYA_ICONS.flashlight = [['path', { d: 'M18 6c0 2-2 2-2 4v10a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2V10c0-2-2-2-2-4V2h12z' }], ['line', { x1: '6', x2: '18', y1: '6', y2: '6' }], ['line', { x1: '12', x2: '12', y1: '12', y2: '12' }]];
}
const AI_ASSIST_EVERY_MS = 8000; // ให้ AI ช่วยอ่านได้ไม่ถี่กว่านี้
const AI_ASSIST_MAX = 5;         // ต่อการเปิดหน้าสแกนหนึ่งครั้ง (ประหยัดโควตา)

// กันเปิดหน้ายาตัวเดิมซ้ำทันทีหลังกดย้อนกลับมาที่หน้าสแกน
const AUTO_OPEN_COOLDOWN_MS = 30 * 1000;
const AUTO_OPEN_DELAY_MS = 1500;
function recentlyAutoOpened(id) {
  try {
    const v = JSON.parse(sessionStorage.getItem('paoya_auto_opened') || '{}');
    return v.id === id && Date.now() - v.at < AUTO_OPEN_COOLDOWN_MS;
  } catch { return false; }
}
function markAutoOpened(id) {
  try { sessionStorage.setItem('paoya_auto_opened', JSON.stringify({ id, at: Date.now() })); } catch { /* ignore */ }
}

// เสียง "ติ๊ง" สั้น ๆ ตอนเจอยา
function foundBeep() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 1320;
    gain.gain.setValueAtTime(0.2, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.25);
    setTimeout(() => ctx.close(), 400);
  } catch { /* บางเบราว์เซอร์ไม่อนุญาตให้เล่นเสียง */ }
}

function ScanScreen({ openMedicine, isActive, askAI }) {
  const videoRef = useRef(null);
  const galleryRef = useRef(null); // เลือกรูปจากคลังรูป/ไฟล์ในเครื่อง
  const cameraRef = useRef(null);  // เปิดแอปกล้องของมือถือถ่ายรูปนิ่ง (ชัดกว่าภาพจากกล้องสด)
  const [preview, setPreview] = useState(null); // { url, img }
  const [hasCamera, setHasCamera] = useState(null); // null = กำลังเปิด
  const [live, setLive] = useState(true);
  const [ocrBusy, setOcrBusy] = useState(false);
  const [ocrError, setOcrError] = useState('');
  const [blocks, setBlocks] = useState([]);
  const [rawText, setRawText] = useState('');
  const [liveMatch, setLiveMatch] = useState(null);
  const [autoOpen, setAutoOpen] = useState(null); // ยาที่กำลังจะเปิดหน้าข้อมูลให้อัตโนมัติ
  const streak = useRef({ id: null, count: 0 });   // อ่านเจอยาตัวเดิมติดกันกี่ครั้ง
  const ignored = useRef(new Set());               // ยาที่ผู้ใช้กดยกเลิกการเปิดอัตโนมัติ
  const [step, setStep] = useState('camera'); // camera | analyzing | result
  const [result, setResult] = useState(null);
  const names = useApi('/medicines/names');
  const status = useApi('/ai/status');
  // ชื่อสามัญจากบัญชียาหลัก + ชื่อการค้า/ชื่อพ้องจากแหล่งทางการ (TMT, อย., RxNorm) เช่น เห็น "TYLENOL" → Paracetamol
  const nameList = useMemo(() => [
    ...(names.data?.items || []),
    ...(names.data?.aliases || []).map((a) => ({ id: a.id, matchName: a.name, name: `${a.name} (${String(a.generic).split(' (')[0]})` })),
  ], [names.data]);
  const nameIndex = useMemo(() => buildNameIndex(nameList), [nameList]);
  const aiEnabled = !!status.data?.enabled;
  const streamRef = useRef(null);
  const [torch, setTorch] = useState({ supported: false, on: false });
  const [hint, setHint] = useState('');
  const [aiAssist, setAiAssist] = useState({ busy: false, found: null }); // AI ช่วยอ่านอัตโนมัติ
  const assist = useRef({ last: 0, count: 0, off: false });

  // เปิดกล้อง
  useEffect(() => {
    if (step !== 'camera' || !isActive) return;
    let stream;
    let cancelled = false;
    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) { setHasCamera(false); return; }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
      } catch {
        try { stream = await navigator.mediaDevices.getUserMedia({ video: true }); } catch { stream = null; }
      }
      if (cancelled) { stream && stream.getTracks().forEach((t) => t.stop()); return; }
      if (stream && videoRef.current) {
        videoRef.current.srcObject = stream;
        streamRef.current = stream;
        setHasCamera(true);
        try {
          const caps = stream.getVideoTracks()[0]?.getCapabilities?.() || {};
          setTorch({ supported: !!caps.torch, on: false });
          // ให้กล้องโฟกัสอัตโนมัติต่อเนื่อง (ถ้ารองรับ) ตัวหนังสือจะคมขึ้น
          if (caps.focusMode?.includes?.('continuous')) await stream.getVideoTracks()[0].applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
        } catch { /* ไม่รองรับ */ }
      } else {
        setHasCamera(false);
      }
    })();
    return () => { cancelled = true; streamRef.current = null; stream && stream.getTracks().forEach((t) => t.stop()); };
  }, [step, isActive]);

  // เข้าหน้าสแกนใหม่ทุกครั้ง: เริ่มนับโควตา AI ช่วยอ่านใหม่
  useEffect(() => {
    if (!isActive) return;
    assist.current = { last: 0, count: 0, off: false };
    setAiAssist({ busy: false, found: null });
    setHint('');
  }, [isActive]);

  const toggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    try {
      await track.applyConstraints({ advanced: [{ torch: !torch.on }] });
      setTorch((t) => ({ ...t, on: !t.on }));
    } catch { toast('เปิดไฟฉายไม่ได้ในเครื่องนี้', 'error'); }
  };

  // ให้ AI ช่วยอ่านภาพอัตโนมัติ เมื่อกล้องเห็นตัวหนังสือแต่ยังจับคู่ชื่อยาไม่ได้ (เช่น ชื่อการค้า ตัวอักษรไทย ตัวหนังสือเล็ก)
  const runAiAssist = async (video, ocrText) => {
    const a = assist.current;
    if (!aiEnabled || a.off || a.count >= AI_ASSIST_MAX || Date.now() - a.last < AI_ASSIST_EVERY_MS) return;
    a.last = Date.now();
    a.count += 1;
    setAiAssist({ busy: true, found: null });
    try {
      const shot = cropGuideArea(video, { gray: false, width: 1400 }).canvas;
      const image = shot.toDataURL('image/jpeg', 0.9).split(',')[1];
      const res = await api.post('/ai/scan', { image, ocrText, quick: true });
      res.photo = canvasFrom(shot, 640).toDataURL('image/jpeg', 0.8);
      const r = res.result || {};
      const med = res.matches?.[0];
      if (med && r.confidence !== 'low' && !ignored.current.has(med.id) && !recentlyAutoOpened(med.id)) {
        setAiAssist({ busy: false, found: null });
        setLiveMatch({ id: med.id, name: med.genericName });
        setAutoOpen((cur) => cur || { id: med.id, name: med.genericName, viaAI: true });
      } else if (r.drugName && r.confidence !== 'low') {
        setAiAssist({ busy: false, found: res }); // ยานอกบัญชียาหลัก: ให้กดดูผลจาก AI เอง
      } else {
        setAiAssist({ busy: false, found: null });
      }
    } catch {
      a.off = true; // เช่น โควตาเต็ม: หยุดช่วยอ่านในรอบนี้ ผู้ใช้ยังกดปุ่มเองได้
      setAiAssist({ busy: false, found: null });
    }
  };

  // อ่านตัวหนังสือจากกล้องเป็นระยะ
  useEffect(() => {
    if (!hasCamera || !live || step !== 'camera' || !isActive) return;
    let cancelled = false;
    let worker = null;
    let misses = 0;
    const recent = [];
    (async () => {
      try {
        const T = await loadTesseract();
        worker = await T.createWorker('eng');
        // โหมดอ่านตัวหนังสือกระจัดกระจาย เหมาะกับกล่อง/แผงยาที่มีข้อความหลายจุด
        try { await worker.setParameters({ tessedit_pageseg_mode: '11' }); } catch { /* ใช้ค่าเริ่มต้น */ }
      } catch (err) {
        setOcrError(err.message);
        return;
      }
      while (!cancelled) {
        const video = videoRef.current;
        if (video && video.readyState === 4) {
          setOcrBusy(true);
          try {
            const { canvas, toScreen } = cropGuideArea(video);
            const { data } = await worker.recognize(canvas);
            if (cancelled) break;
            const words = (data.words || [])
              .filter((w) => w.confidence > 45 && /[a-z]{2,}/i.test(w.text))
              .map((w) => ({ text: w.text.trim(), ...toScreen(w.bbox) }));
            setBlocks(words);
            const text = words.map((w) => w.text).join(' ');
            setRawText(text);
            // รวมข้อความ 3 เฟรมล่าสุด: ชื่อยายาว ๆ ที่อ่านได้ทีละท่อนก็ยังจับคู่ได้
            recent.push(text);
            if (recent.length > 3) recent.shift();
            const found = text.length >= 3 ? (matchNames(text, nameIndex) || matchNames(recent.join(' '), nameIndex)) : null;
            if (found) {
              misses = 0;
              setHint('');
              setAiAssist((x) => (x.found ? { busy: false, found: null } : x));
              setLiveMatch(found);
              // อ่านเจอชื่อเดิมติดกัน 2 ครั้ง = มั่นใจพอ → เปิดหน้าข้อมูลยาให้อัตโนมัติ
              streak.current = streak.current.id === found.id
                ? { id: found.id, count: streak.current.count + 1 }
                : { id: found.id, count: 1 };
              if (streak.current.count >= 2 && !ignored.current.has(found.id) && !recentlyAutoOpened(found.id)) {
                setAutoOpen((cur) => cur || found);
              }
            } else {
              streak.current = { id: null, count: 0 };
              misses += 1;
              if (misses >= 3) setLiveMatch(null); // ไม่เห็นชื่อยาแล้ว ไม่ต้องค้างการ์ดเดิมไว้
              const letters = text.replace(/[^a-z]/gi, '').length;
              if (letters >= 6 && misses >= 3) runAiAssist(video, recent.join(' '));
              if (misses >= 6 && (letters < 6 || !aiEnabled)) setHint('ขยับให้ชื่อยาอยู่ในกรอบสีเหลือง ถือให้นิ่ง และให้มีแสงสว่างพอ');
            }
          } catch { /* ข้ามเฟรมนี้ */ }
          setOcrBusy(false);
        }
        await new Promise((r) => setTimeout(r, 900));
      }
      worker && worker.terminate();
    })();
    return () => { cancelled = true; };
  }, [hasCamera, live, step, isActive, nameIndex, aiEnabled]);

  const analyze = async (imageSource, ocrText) => {
    setLive(false);
    setStep('analyzing');
    try {
      const image = imageSource ? canvasFrom(imageSource, SCAN_UPLOAD_SIZE).toDataURL('image/jpeg', 0.9).split(',')[1] : '';
      const res = await api.post('/ai/scan', { image, ocrText });
      // เก็บรูปที่สแกนไว้ ใช้เป็นรูปยาตอนกด "เพิ่มเป็นยาประจำ" ได้เลย (ย่อให้เล็กลง)
      res.photo = imageSource ? canvasFrom(imageSource, 640).toDataURL('image/jpeg', 0.8) : null;
      setResult(res);
      setStep('result');
    } catch (err) {
      toast(err.message, 'error');
      setStep('camera');
      setLive(true);
    }
  };

  // เปิดหน้าข้อมูลยาอัตโนมัติหลังนับถอยหลังสั้น ๆ (กดยกเลิกได้)
  useEffect(() => {
    if (!autoOpen) return undefined;
    setLive(false);
    if (navigator.vibrate) navigator.vibrate(120);
    foundBeep();
    const t = setTimeout(() => openFound(autoOpen), AUTO_OPEN_DELAY_MS);
    return () => clearTimeout(t);
  }, [autoOpen]);

  // เปิดหน้าข้อมูลยา แล้วรีเซ็ตหน้าสแกนให้พร้อมสแกนใหม่เมื่อกดย้อนกลับมา
  const openFound = (med) => {
    markAutoOpened(med.id);
    streak.current = { id: null, count: 0 };
    setAutoOpen(null);
    setLiveMatch(null);
    setLive(true);
    openMedicine({ id: med.id });
  };

  const cancelAutoOpen = () => {
    if (autoOpen) ignored.current.add(autoOpen.id);
    streak.current = { id: null, count: 0 };
    setAutoOpen(null);
    setLive(true);
  };

  // นำเข้ารูปถ่าย: เลือกจากคลังรูป / ถ่ายด้วยแอปกล้อง / ลากมาวาง / วาง (Ctrl+V)
  const openImage = async (file) => {
    if (!file) return;
    let opened;
    try {
      // เปิดได้ทุกแบบ: JPG PNG WebP GIF BMP AVIF HEIC/HEIF (iPhone) TIFF และ PDF (หน้าแรก) — ดู js/imagefile.js
      opened = await window.PaoyaImage.open(file);
    } catch (err) {
      toast(err.message || 'เปิดรูปนี้ไม่ได้ ลองเลือกรูปอื่น', 'error');
      return;
    }
    setLive(false);
    if (preview) URL.revokeObjectURL(preview.url);
    setPreview(opened);
    setStep('preview');
  };

  const onPickFile = (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    openImage(file);
  };

  const cancelPreview = () => {
    if (preview) URL.revokeObjectURL(preview.url);
    setPreview(null);
    setStep('camera');
    setLive(true);
  };

  const analyzePreview = async () => {
    if (!preview) return;
    setStep('analyzing');
    let text = '';
    try {
      const T = await loadTesseract();
      const { data } = await T.recognize(canvasFrom(preview.img), 'eng');
      text = data.text || '';
    } catch { /* ถ้า OCR ไม่ได้ ให้ AI อ่านจากรูปอย่างเดียว */ }
    await analyze(preview.img, text);
  };

  // วางรูปจากคลิปบอร์ด (Ctrl+V) บนคอมพิวเตอร์
  useEffect(() => {
    if (!isActive) return undefined;
    const onPaste = (e) => {
      const item = [...(e.clipboardData?.items || [])].find((i) => i.kind === 'file' && window.PaoyaImage.maybeImage(i.getAsFile()));
      if (item) openImage(item.getAsFile());
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [isActive, preview]);

  const [dragging, setDragging] = useState(false);
  const dropHandlers = {
    onDragOver: (e) => { e.preventDefault(); setDragging(true); },
    onDragLeave: () => setDragging(false),
    onDrop: (e) => { e.preventDefault(); setDragging(false); openImage(e.dataTransfer.files?.[0]); },
  };

  const closeResult = () => {
    if (preview) URL.revokeObjectURL(preview.url);
    setPreview(null);
    setResult(null);
    setStep('camera');
    setLive(true);
  };

  // absolute inset-0 = สูงเท่าพื้นที่ที่มองเห็นพอดี (ไม่ยืดเกินจอ) ปุ่มด้านล่างจึงไม่จมใต้แถบเมนู
  return (
    <div className="absolute inset-0 bg-black flex flex-col justify-between overflow-hidden" {...dropHandlers}>
      {dragging && (
        <div className="absolute inset-0 z-[60] bg-[#004D25]/80 border-4 border-dashed border-white/70 m-3 rounded-3xl flex items-center justify-center text-white font-bold pointer-events-none">
          ปล่อยรูปที่นี่เพื่อสแกน
        </div>
      )}
      <div className="w-full px-4 pt-4 pb-6 flex items-center justify-between z-30 text-white absolute top-0 left-0 bg-gradient-to-b from-black/70 to-transparent">
        <div className="flex items-center gap-2 bg-black/50 backdrop-blur-md px-3 py-1.5 rounded-full border border-white/15">
          <span className={`w-2 h-2 rounded-full ${live && hasCamera ? 'bg-green-400 animate-pulse' : 'bg-amber-400'}`} />
          <span className="text-[11px] font-medium">
            {!hasCamera ? 'ไม่มีกล้อง' : aiAssist.busy ? 'AI กำลังช่วยอ่าน...' : live ? (ocrBusy ? 'กำลังอ่าน...' : 'อ่านฉลากสด') : 'พบยาแล้ว'}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {hasCamera && torch.supported && step === 'camera' && (
            <button onClick={toggleTorch} aria-label={torch.on ? 'ปิดไฟฉาย' : 'เปิดไฟฉาย'}
              className={`w-8 h-8 rounded-full border flex items-center justify-center ${torch.on ? 'bg-yellow-300 text-black border-yellow-200' : 'bg-black/50 border-white/20 text-white'}`}>
              <Icon name="flashlight" className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      <div className="relative flex-1 w-full h-full flex items-center justify-center overflow-hidden">
        <video ref={videoRef} autoPlay playsInline muted className={`absolute inset-0 w-full h-full object-cover ${hasCamera ? 'block' : 'hidden'}`} />

        {hasCamera && step === 'camera' && (
          <div className="absolute inset-0 pointer-events-none z-20">
            {blocks.map((b, i) => (
              <div key={i} style={{ left: `${b.x}%`, top: `${b.y}%`, width: `${Math.max(b.w, 6)}%`, height: `${Math.max(b.h, 3)}%` }}
                className="absolute border border-yellow-400 bg-yellow-400/20 rounded" />
            ))}
          </div>
        )}

        {hasCamera === false && step === 'camera' && (
          <div className="text-center text-white/80 px-8 z-10 -mt-24">
            <Icon name="image" className="w-12 h-12 mx-auto mb-3 text-yellow-400" />
            <p className="text-sm font-bold">นำเข้ารูปถ่ายยาเพื่อสแกน</p>
            <p className="text-xs text-white/60 mt-1">เลือกรูปจากเครื่องด้านล่าง หรือลากรูปมาวางในหน้านี้ / กด Ctrl+V เพื่อวางรูป</p>
            <p className="text-[11px] text-white/40 mt-3">(ใช้กล้องสดไม่ได้: ต้องอนุญาตกล้องในเบราว์เซอร์ และเปิดผ่าน https)</p>
          </div>
        )}

        {hasCamera && (
          <div className="absolute left-[9%] top-[15%] w-[82%] h-[40%] border border-white/30 rounded-2xl pointer-events-none z-10">
            {['-top-0.5 -left-0.5 border-t-2 border-l-2 rounded-tl-lg', '-top-0.5 -right-0.5 border-t-2 border-r-2 rounded-tr-lg',
              '-bottom-0.5 -left-0.5 border-b-2 border-l-2 rounded-bl-lg', '-bottom-0.5 -right-0.5 border-b-2 border-r-2 rounded-br-lg'].map((c) => (
              <div key={c} className={`absolute w-5 h-5 border-yellow-400 ${c}`} />
            ))}
          </div>
        )}
      </div>

      {step === 'camera' && (
        <div className="w-full p-4 pb-nav bg-gradient-to-t from-black/95 via-black/80 to-transparent z-30 space-y-3 absolute bottom-0">
          {ocrError && <p className="text-xs text-amber-300 text-center">{ocrError}</p>}
          {rawText && (
            <div className="bg-white/10 backdrop-blur-md border border-white/15 rounded-xl px-3 py-2 text-white">
              <span className="text-[10px] text-yellow-300 font-bold block">ข้อความที่กล้องอ่านได้:</span>
              <p className="text-xs truncate text-white/90">{rawText}</p>
            </div>
          )}
          {autoOpen ? (
            <div className="bg-white rounded-2xl p-3.5 shadow-xl border-2 border-[#388E3C] space-y-3 pop-in" role="alert">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-green-100 text-[#2D7A4C] flex items-center justify-center flex-shrink-0">
                  <Icon name="check-circle" className="w-6 h-6" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-[11px] font-bold text-[#2D7A4C]">พบยาแล้ว กำลังเปิดข้อมูลยา...</p>
                  <p className="text-base font-bold text-gray-900 truncate">{autoOpen.name}</p>
                </div>
              </div>
              <div className="h-1.5 bg-green-100 rounded-full overflow-hidden">
                <div className="h-full bg-[#388E3C] rounded-full auto-open-bar" style={{ animationDuration: `${AUTO_OPEN_DELAY_MS}ms` }} />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Button variant="ghost" onClick={cancelAutoOpen}>ไม่ใช่ยานี้</Button>
                <Button onClick={() => openFound(autoOpen)}>เปิดเลย</Button>
              </div>
            </div>
          ) : liveMatch ? (
            <div className="bg-white rounded-2xl p-3.5 shadow-xl border-2 border-[#388E3C] flex items-center justify-between pop-in">
              <div className="pr-2 min-w-0">
                <span className="text-[10px] bg-green-100 text-[#2D7A4C] font-bold px-2 py-0.5 rounded-full">พบยาในบัญชียาหลัก</span>
                <h4 className="font-bold text-gray-900 text-sm mt-1 truncate">{liveMatch.name}</h4>
              </div>
              <button onClick={() => openMedicine({ id: liveMatch.id })}
                className="bg-[#388E3C] text-white text-xs font-bold px-3.5 py-2.5 rounded-xl shadow whitespace-nowrap active:scale-95">ดูข้อมูลยา</button>
            </div>
          ) : aiAssist.found ? (
            <div className="bg-white rounded-2xl p-3.5 shadow-xl border-2 border-[#388E3C] flex items-center justify-between pop-in">
              <div className="pr-2 min-w-0">
                <span className="text-[10px] bg-blue-100 text-blue-700 font-bold px-2 py-0.5 rounded-full">AI อ่านได้ (ไม่อยู่ในบัญชียาหลัก)</span>
                <h4 className="font-bold text-gray-900 text-sm mt-1 truncate">
                  {[aiAssist.found.result.brandName, aiAssist.found.result.drugName].filter(Boolean).join(' · ')}
                </h4>
              </div>
              <button onClick={() => { setLive(false); setResult(aiAssist.found); setStep('result'); setAiAssist({ busy: false, found: null }); }}
                className="bg-[#388E3C] text-white text-xs font-bold px-3.5 py-2.5 rounded-xl shadow whitespace-nowrap active:scale-95">ดูผล</button>
            </div>
          ) : hasCamera && (
            <p className={`text-center text-xs ${hint ? 'text-yellow-300 font-bold' : 'text-white/75'}`}>
              {aiAssist.busy ? 'AI กำลังช่วยอ่านภาพ รอสักครู่...' : hint || 'ให้ชื่อยาบนแผง ซอง หรือกล่องอยู่ในกรอบสีเหลือง (เอียงได้) ระบบจะเปิดข้อมูลยาให้เอง'}
            </p>
          )}
          {hasCamera && (
            <button onClick={() => analyze(videoRef.current, rawText)}
              className="w-full bg-[#388E3C] hover:bg-[#2e7d32] text-white font-bold py-3.5 rounded-full text-sm shadow-lg flex items-center justify-center gap-2 active:scale-95">
              <Icon name="sparkles" className="w-4 h-4" /> ถ่ายแล้วให้ AI บอกว่าเป็นยาอะไร
            </button>
          )}
          <div className="grid grid-cols-2 gap-2">
            <button onClick={() => galleryRef.current?.click()} aria-label="เลือกรูปจากคลังรูปเพื่อสแกน"
              className="text-white font-bold py-3 rounded-full text-xs flex items-center justify-center gap-1.5 shadow-lg active:scale-95"
              style={{ background: '#388E3C', border: '1px solid rgba(255,255,255,0.3)' }}>
              <Icon name="image" className="w-4 h-4" /> เลือกจากคลังรูป
            </button>
            <button onClick={() => cameraRef.current?.click()}
              className="bg-white/15 hover:bg-white/25 text-white font-bold py-3 rounded-full text-xs flex items-center justify-center gap-1.5 border border-white/20 active:scale-95">
              <Icon name="camera" className="w-4 h-4" /> ถ่ายรูปใหม่
            </button>
          </div>
          {/* ไม่ใส่ capture = ให้เลือกจากคลังรูปได้ (iPhone/Android จะมีตัวเลือก คลังรูป / ไฟล์ / กล้อง) */}
          <input ref={galleryRef} type="file" accept={window.PaoyaImage.ACCEPT} className="hidden" onChange={onPickFile} aria-label="เลือกรูปจากคลังรูป" />
          <input ref={cameraRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={onPickFile} aria-label="ถ่ายรูปใหม่" />
        </div>
      )}

      {step === 'preview' && preview && (
        <div className="absolute inset-0 bg-black z-50 flex flex-col">
          <div className="flex-1 min-h-0 flex items-center justify-center p-4 pt-6">
            <img src={preview.url} alt="รูปที่เลือก" className="max-w-full max-h-full object-contain rounded-2xl shadow-2xl" />
          </div>
          <div className="p-4 pb-nav space-y-2 bg-gradient-to-t from-black via-black/90 to-transparent">
            <p className="text-center text-white/80 text-xs">ตรวจว่าเห็นชื่อยาชัด แล้วกด "ให้ AI อ่านรูปนี้"</p>
            <button onClick={analyzePreview}
              className="w-full bg-[#388E3C] hover:bg-[#2e7d32] text-white font-bold py-3.5 rounded-full text-sm shadow-lg flex items-center justify-center gap-2 active:scale-95">
              <Icon name="sparkles" className="w-4 h-4" /> ให้ AI อ่านรูปนี้
            </button>
            <div className="grid grid-cols-2 gap-2">
              <button onClick={() => galleryRef.current?.click()}
                className="bg-white/15 text-white font-bold py-3 rounded-full text-xs border border-white/20 flex items-center justify-center gap-1.5">
                <Icon name="image" className="w-4 h-4" /> เลือกรูปอื่น
              </button>
              <button onClick={cancelPreview}
                className="bg-white/15 text-white font-bold py-3 rounded-full text-xs border border-white/20 flex items-center justify-center gap-1.5">
                <Icon name="x" className="w-4 h-4" /> ยกเลิก
              </button>
            </div>
          </div>
          <input ref={galleryRef} type="file" accept={window.PaoyaImage.ACCEPT} className="hidden" onChange={onPickFile} />
        </div>
      )}

      {step === 'analyzing' && (
        <div className="absolute inset-0 bg-black/85 backdrop-blur-md z-50 flex flex-col items-center justify-center text-white p-6">
          {preview && <img src={preview.url} alt="" className="w-40 h-40 object-cover rounded-2xl mb-5 opacity-80" />}
          <div className="w-12 h-12 border-4 border-yellow-400 border-t-transparent rounded-full animate-spin mb-4" />
          <h4 className="font-bold text-base mb-1">กำลังอ่านฉลากยา...</h4>
          <p className="text-xs text-gray-300 text-center max-w-xs">อาจใช้เวลาสักครู่</p>
        </div>
      )}

      {step === 'result' && result && (
        <ScanResult result={result} onClose={closeResult} openMedicine={openMedicine} askAI={askAI} />
      )}
    </div>
  );
}

// ---------- ผลการสแกน ----------
const CONFIDENCE_TH = { high: 'สูง', medium: 'ปานกลาง', low: 'ต่ำ' };

function ResultSection({ icon, title, children, tone = 'plain' }) {
  if (!children) return null;
  const tones = {
    plain: 'bg-white border-gray-100',
    green: 'bg-green-50 border-green-100',
    amber: 'bg-amber-50 border-amber-200',
    blue: 'bg-blue-50 border-blue-100',
  };
  return (
    <div className={`p-3.5 rounded-2xl border ${tones[tone]}`}>
      <p className="text-xs font-bold text-gray-800 flex items-center gap-1.5 mb-1">
        <Icon name={icon} className="w-4 h-4 text-[#2D7A4C]" /> {title}
      </p>
      <p className="text-sm text-gray-700 leading-relaxed whitespace-pre-line">{children}</p>
    </div>
  );
}

// บอกผู้ใช้ว่าผลนี้ตรวจซ้ำแล้วหรือยัง (OCR ตรงกับ AI / AI 2 ตัวตอบตรงกัน / พบชื่อยาบนฉลาก)
function ScanVerification({ result }) {
  const v = result.verification;
  const r = result.result || {};
  if (!v || result.mode === 'ocr') return null;
  const good = [];
  if (v.ocrAgree) good.push('ตรงกับตัวหนังสือที่อ่านได้จากฉลาก');
  if (v.secondOpinion === 'agree') good.push('AI 2 ตัวอ่านได้ตรงกัน');
  if (v.evidence && !v.ocrAgree) good.push('พบชื่อยานี้ในข้อความบนฉลาก');
  if (v.secondOpinion === 'disagree') {
    return (
      <div className="rounded-xl p-3 bg-amber-50 border border-amber-200 text-xs text-amber-900 flex gap-2">
        <Icon name="alert-triangle" className="w-4 h-4 flex-shrink-0" />
        <span>
          AI อ่านได้ไม่ตรงกัน{r.drugName && v.otherName ? ` (อาจเป็น ${r.drugName} หรือ ${v.otherName})` : ''} กรุณาเทียบชื่อยากับฉลากจริง
          แล้วเลือกยาที่ถูกต้องด้านล่าง หรือถ่ายรูปใหม่ให้เห็นชื่อยาชัด ๆ
        </span>
      </div>
    );
  }
  if (r.drugName && !v.evidence && !v.ocrAgree && v.secondOpinion !== 'agree') {
    return (
      <div className="rounded-xl p-3 bg-amber-50 border border-amber-200 text-xs text-amber-900 flex gap-2">
        <Icon name="alert-triangle" className="w-4 h-4 flex-shrink-0" />
        <span>ไม่พบชื่อยานี้ในข้อความที่อ่านได้จากฉลาก กรุณาตรวจชื่อยากับฉลากจริงก่อนใช้</span>
      </div>
    );
  }
  if (!good.length) return null;
  return (
    <div className="rounded-xl p-3 bg-green-50 border border-green-200 text-xs text-green-900 flex gap-2">
      <Icon name="check-circle" className="w-4 h-4 flex-shrink-0" />
      <span>ตรวจซ้ำแล้ว: {good.join(' · ')}</span>
    </div>
  );
}

function ScanResult({ result, onClose, openMedicine, askAI }) {
  const r = result.result || {};
  const [showAdd, setShowAdd] = useState(false);
  const found = Boolean(r.drugName) && r.confidence !== 'low';
  // ติดดาวยาที่สแกนเจอ (ยาตัวแรกที่ตรงในบัญชียาหลัก)
  const favTarget = found ? result.matches?.[0] : null;
  const [fav, setFav] = useState(false);
  useEffect(() => {
    if (!favTarget) return;
    api.get(`/medicines/${favTarget.id}`).then((d) => setFav(Boolean(d.medicine?.isFavorite))).catch(() => {});
  }, [favTarget?.id]);
  const onToggleFav = async () => {
    const isFavorite = await toggleFavorite({ id: favTarget.id, isFavorite: fav });
    if (typeof isFavorite === 'boolean') setFav(isFavorite);
  };
  const title = r.brandName && r.drugName ? r.brandName : r.drugName;

  return (
    <div className="absolute inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-end md:items-center justify-center p-3 pb-nav md:pb-3">
      <div className="pop-in bg-gray-50 w-full max-w-lg rounded-3xl shadow-2xl max-h-[88%] flex flex-col overflow-hidden">
        <div className="bg-white px-5 pt-4 pb-3 border-b border-gray-100 flex justify-between items-start">
          <div className="min-w-0">
            <p className="text-[11px] text-gray-500">
              {result.mode !== 'ocr' ? `AI อ่านจากภาพ • ความมั่นใจ${CONFIDENCE_TH[r.confidence] || '-'}` : 'อ่านจากตัวหนังสือบนฉลาก (โหมดพื้นฐาน)'}
            </p>
            {found ? (
              <>
                <h3 className="font-bold text-gray-900 text-xl leading-tight mt-0.5">{title}</h3>
                <p className="text-sm text-gray-600">
                  {[r.brandName && r.drugName ? r.drugName : '', r.strength, r.dosageForm].filter(Boolean).join(' • ')}
                </p>
              </>
            ) : (
              <h3 className="font-bold text-gray-900 text-base mt-0.5">ยังระบุยาไม่ได้</h3>
            )}
          </div>
          <div className="flex items-center gap-1 flex-shrink-0">
            {favTarget && (
              <button onClick={onToggleFav} aria-label={fav ? 'เลิกติดดาว' : 'ติดดาว'} aria-pressed={fav}
                className="p-1" style={{ color: fav ? '#EAB308' : '#9CA3AF' }}>
                <svg className="w-6 h-6" viewBox="0 0 24 24" fill={fav ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
                  <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
                </svg>
              </button>
            )}
            <button onClick={() => { tts.stop(); onClose(); }} aria-label="ปิด" className="text-gray-400 p-1"><Icon name="x" className="w-5 h-5" /></button>
          </div>
        </div>

        <div className="p-4 space-y-3 overflow-y-auto">
          <AllergyBanner warnings={result.allergyWarnings} />

          {found && (
            <div className="flex justify-end">
              <SpeakButton id="scan-result" label="อ่านผลให้ฟัง" text={() => [
                result.allergyWarnings?.length ? 'คำเตือน คุณเคยบันทึกว่าแพ้ยานี้ ห้ามใช้โดยไม่ปรึกษาแพทย์' : '',
                `ยา ${title}`, r.strength, r.usedFor && `ใช้รักษา ${r.usedFor}`, r.howToUse && `วิธีใช้ ${r.howToUse}`,
                r.labelInstruction && `วิธีใช้บนฉลาก ${r.labelInstruction}`, r.cautions && `ข้อควรระวัง ${r.cautions}`,
              ].filter(Boolean).join('. ')} />
            </div>
          )}

          {!found && (
            <div className="bg-white p-4 rounded-2xl border border-gray-100 text-sm text-gray-600 space-y-2">
              <p>{r.aiAdvice || 'อ่านชื่อยาจากภาพไม่ชัด'}</p>
              <p className="text-xs text-gray-500">ลองใหม่: ถ่ายให้เห็นชื่อยาเต็ม ๆ ไม่ให้แสงสะท้อนบนแผงฟอยล์ และถือกล้องให้นิ่ง</p>
              {r.drugName && <p className="text-xs text-amber-700">AI คิดว่าอาจเป็น "{r.drugName}" แต่ไม่มั่นใจ จึงไม่แสดงวิธีใช้</p>}
            </div>
          )}

          {found && (
            <>
              <ResultSection icon="pill" title="ใช้รักษา" tone="green">{r.usedFor}</ResultSection>
              <ResultSection icon="clock" title="วิธีใช้ทั่วไป (ผู้ใหญ่)" tone="blue">{r.howToUse}</ResultSection>
              <ResultSection icon="list" title="วิธีใช้ที่พิมพ์บนฉลาก">{r.labelInstruction}</ResultSection>
              <ResultSection icon="info" title="ผลข้างเคียงที่พบบ่อย">{r.sideEffects}</ResultSection>
              <ResultSection icon="alert-triangle" title="ข้อควรระวัง" tone="amber">{r.cautions}</ResultSection>
              {result.mode === 'ocr' && r.aiAdvice && <p className="text-xs text-gray-500 px-1">{r.aiAdvice}</p>}
            </>
          )}

          <ScanVerification result={result} />

          {result.matches?.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-bold text-gray-500 px-1">
                {result.verification?.secondOpinion === 'disagree' ? 'อาจเป็นยาตัวใดตัวหนึ่งนี้ (แตะเพื่อดูข้อมูล)' : 'ข้อมูลในบัญชียาหลักแห่งชาติ'}
              </p>
              {result.matches.map((m) => (
                <button key={m.id} onClick={() => { onClose(); openMedicine(m); }}
                  className="w-full text-left p-3 rounded-xl border border-gray-200 bg-white hover:border-[#2D7A4C] flex justify-between items-center">
                  <span className="text-sm font-bold text-gray-800">{m.genericName} <span className="font-normal text-gray-500">{m.dosageForm}</span></span>
                  <Icon name="chevron-right" className="w-4 h-4 text-gray-400" />
                </button>
              ))}
            </div>
          )}

          <p className="text-[11px] text-gray-500 bg-white rounded-xl p-3 border border-gray-100">
            {result.disclaimer} ถ้าแพทย์สั่งวิธีใช้ไว้ต่างจากนี้ ให้ทำตามแพทย์
          </p>
        </div>

        <div className="bg-white border-t border-gray-100 p-3 grid grid-cols-2 gap-2">
          {found ? (
            <>
              <Button onClick={() => setShowAdd(true)}><Icon name="plus-circle" className="w-4 h-4" /> เพิ่มเป็นยาประจำ</Button>
              <Button variant="soft" onClick={() => askAI(`ยา ${title}${r.strength ? ` ${r.strength}` : ''} (${r.drugName}) ใช้อย่างไร ต้องระวังอะไรบ้าง`)}>
                <Icon name="bot" className="w-4 h-4" /> ถามเภสัชกร AI ต่อ
              </Button>
            </>
          ) : null}
          <Button variant="ghost" className={found ? 'col-span-2' : 'col-span-2'} onClick={onClose}>สแกนใหม่</Button>
        </div>
      </div>

      {showAdd && (
        <AddToMyMedsModal
          medicine={{ genericName: r.drugName, strength: r.strength, commonName: r.brandName || '', photo: result.photo }}
          onClose={() => setShowAdd(false)} />
      )}
    </div>
  );
}