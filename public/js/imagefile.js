// เปิดไฟล์รูปได้ทุกแบบ แล้วแปลงเป็นรูปที่เบราว์เซอร์แสดงได้ → { url, img }
// ใช้ร่วมกันทั้งหน้าสแกน (เลือกจากคลังรูป / ลากมาวาง / Ctrl+V) และรูปยาในยาประจำ
//
// - JPG, PNG, WebP, GIF, BMP, AVIF, SVG, ICO: เบราว์เซอร์เปิดได้เอง
// - HEIC/HEIF (รูปจาก iPhone): Safari เปิดได้เอง, Chrome/Edge/Android แปลงด้วย heic2any (โหลดเมื่อจำเป็นครั้งแรก)
// - TIFF (รูปจากเครื่องสแกนเอกสาร): Safari เปิดได้เอง, เบราว์เซอร์อื่นแปลงด้วย UTIF
// - PDF: ใช้หน้าแรกเป็นรูป (pdf.js)
// ไลบรารีเสริมโหลดจาก CDN เฉพาะตอนเจอไฟล์ชนิดนั้น — คนที่ใช้ JPG/PNG ไม่ต้องโหลดอะไรเพิ่ม
(function () {
  const LIBS = {
    heic: 'https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js',
    pako: 'https://cdn.jsdelivr.net/npm/pako@1.0.11/dist/pako.min.js', // UTIF ใช้แตกไฟล์ TIFF แบบบีบอัด (ต้องโหลดก่อน UTIF)
    tiff: 'https://cdn.jsdelivr.net/npm/utif@3.1.0/UTIF.js',
    pdf: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js',
    pdfWorker: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js',
  };
  const MAX_BYTES = 50 * 1024 * 1024;
  const MAX_SIDE = 4096; // รูปใหญ่กว่านี้ย่อลง (กันมือถือหน่วยความจำไม่พอ)
  const EXT = /\.(jpe?g|jfif|pjpeg|png|apng|webp|gif|bmp|dib|avif|heic|heif|hif|tiff?|svg|ico|pdf)$/i;

  // ช่องเลือกไฟล์: ใส่นามสกุลด้วย เพราะ Windows ไม่รู้จักชนิดของไฟล์ HEIC/TIFF ทำให้ไม่แสดงในหน้าต่างเลือกไฟล์
  const ACCEPT = 'image/*,.heic,.heif,.hif,.tif,.tiff,.avif,.pdf,application/pdf';

  const scripts = {};
  function loadScript(src) {
    if (!scripts[src]) {
      scripts[src] = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src;
        s.async = true;
        s.onload = resolve;
        s.onerror = () => { delete scripts[src]; reject(new Error('โหลดตัวแปลงรูปไม่สำเร็จ กรุณาต่ออินเทอร์เน็ตแล้วลองใหม่')); };
        document.head.appendChild(s);
      });
    }
    return scripts[src];
  }

  // ดูชนิดไฟล์จากเนื้อไฟล์จริง (ไม่เชื่อนามสกุล/ชนิดที่เบราว์เซอร์บอก เพราะมักผิดหรือว่าง)
  async function sniff(file) {
    const b = new Uint8Array(await file.slice(0, 64).arrayBuffer());
    const ascii = (s, e) => String.fromCharCode(...b.slice(s, e));
    if (ascii(4, 8) === 'ftyp') {
      const brands = [ascii(8, 12), ...Array.from({ length: 10 }, (_, i) => ascii(16 + i * 4, 20 + i * 4))];
      if (brands.some((x) => /^avi[fs]$/.test(x))) return 'avif';
      if (brands.some((x) => /^(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|msf1)$/.test(x))) return 'heic';
    }
    if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2A) || (b[0] === 0x4D && b[1] === 0x4D && b[3] === 0x2A)) return 'tiff';
    if (ascii(0, 5) === '%PDF-') return 'pdf';
    if (b[0] === 0xFF && b[1] === 0xD8) return 'jpeg';
    if (b[0] === 0x89 && ascii(1, 4) === 'PNG') return 'png';
    if (ascii(0, 3) === 'GIF') return 'gif';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
    if (ascii(0, 2) === 'BM') return 'bmp';
    if (/<svg|<\?xml/i.test(ascii(0, 64))) return 'svg';
    return 'unknown';
  }

  async function decodeNative(blob) {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.src = url;
    try {
      await img.decode();
      if (!img.naturalWidth) throw new Error('empty');
      return { url, img };
    } catch {
      URL.revokeObjectURL(url);
      return null;
    }
  }

  async function fromCanvas(canvas) {
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.92));
    if (!blob) throw new Error('แปลงรูปไม่สำเร็จ');
    const out = await decodeNative(blob);
    if (!out) throw new Error('แปลงรูปไม่สำเร็จ');
    return out;
  }

  // รูปใหญ่มาก (เช่น 8000 px จากกล้อง DSLR) ย่อลงก่อนใช้งาน
  async function limitSize(result) {
    const { img } = result;
    const big = Math.max(img.naturalWidth, img.naturalHeight);
    if (big <= MAX_SIDE) return result;
    const scale = MAX_SIDE / big;
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale);
    c.height = Math.round(img.naturalHeight * scale);
    const g = c.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    URL.revokeObjectURL(result.url);
    return fromCanvas(c);
  }

  async function heicToImage(file) {
    await loadScript(LIBS.heic);
    const out = await window.heic2any({ blob: file, toType: 'image/jpeg', quality: 0.92 });
    const blob = Array.isArray(out) ? out[0] : out; // ไฟล์ Live Photo/ภาพต่อเนื่อง ใช้ภาพแรก
    const res = await decodeNative(blob);
    if (!res) throw new Error('แปลงรูป HEIC ไม่สำเร็จ');
    return res;
  }

  async function tiffToImage(file) {
    await loadScript(LIBS.pako);
    await loadScript(LIBS.tiff);
    const buf = await file.arrayBuffer();
    const ifds = window.UTIF.decode(buf);
    if (!ifds.length) throw new Error('เปิดไฟล์ TIFF ไม่ได้');
    window.UTIF.decodeImage(buf, ifds[0]);
    const rgba = window.UTIF.toRGBA8(ifds[0]);
    const c = document.createElement('canvas');
    c.width = ifds[0].width;
    c.height = ifds[0].height;
    c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer), c.width, c.height), 0, 0);
    return fromCanvas(c);
  }

  async function pdfToImage(file) {
    await loadScript(LIBS.pdf);
    const pdfjs = window.pdfjsLib;
    pdfjs.GlobalWorkerOptions.workerSrc = LIBS.pdfWorker;
    const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: Math.min(3, 2000 / Math.max(base.width, base.height)) });
    const c = document.createElement('canvas');
    c.width = Math.round(viewport.width);
    c.height = Math.round(viewport.height);
    const g = c.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: g, viewport }).promise;
    return fromCanvas(c);
  }

  // ไฟล์นี้น่าจะเป็นรูปไหม (ไว้กรองไฟล์ที่ลากมาวาง) — ชนิดว่าง/ไม่รู้จัก ให้ลองเปิดดูก่อน
  function maybeImage(file) {
    if (!file) return false;
    const t = String(file.type || '');
    return !t || t.startsWith('image/') || t === 'application/pdf' || t === 'application/octet-stream' || EXT.test(file.name || '');
  }

  async function open(file) {
    if (!file) throw new Error('ไม่พบไฟล์');
    if (file.size > MAX_BYTES) throw new Error('ไฟล์ใหญ่เกินไป (เกิน 50 MB) กรุณาเลือกรูปที่เล็กลง');
    if (!maybeImage(file)) throw new Error('ไฟล์นี้ไม่ใช่รูปภาพ');
    const kind = await sniff(file);
    if (kind === 'pdf') return limitSize(await pdfToImage(file));
    const native = await decodeNative(file);
    if (native) return limitSize(native);
    if (kind === 'heic') return limitSize(await heicToImage(file));
    if (kind === 'tiff') return limitSize(await tiffToImage(file));
    if (kind === 'avif') throw new Error('เบราว์เซอร์นี้เปิดรูป AVIF ไม่ได้ กรุณาอัปเดตเบราว์เซอร์ หรือเลือกรูป JPG/PNG');
    throw new Error('เปิดไฟล์นี้ไม่ได้ อาจไม่ใช่รูปภาพหรือไฟล์เสีย ลองเลือกรูปอื่น');
  }

  window.PaoyaImage = { open, maybeImage, sniff, ACCEPT };
})();