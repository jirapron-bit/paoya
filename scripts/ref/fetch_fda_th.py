"""
แหล่งที่ 2: เอกสารกำกับยาสำหรับประชาชน (PIL) ของ อย. — ข้อมูลยาภาษาไทยที่เป็นทางการ
ใช้ส่วน:
  - listing : ตารางรายการ PIL (ชื่อสามัญ รูปแบบ ความแรง ชื่อการค้าไทย/อังกฤษ เลขทะเบียน ลิงก์ PDF)
              → ชื่อการค้าภาษาไทย/อังกฤษ → ชื่อสามัญ (aliases_fda_th.json) + รายการลิงก์ PDF
  - download: ดาวน์โหลดไฟล์ PDF ตามรายการ (ถ้าเว็บไม่อนุญาตให้ดาวน์โหลดเอง ดูด้านล่าง)
  - parse   : อ่านข้อความใน PDF แยกเป็นหัวข้อตามแบบเอกสารกำกับยาของ อย.
              (ยานี้คือยาอะไร / ห้ามใช้ / ข้อควรระวัง / วิธีใช้ / ลืมใช้ยา / ใช้เกินขนาด / อันตรายจากยา / การเก็บรักษา)
              → docs_fda_pil.json  (ไม่ใช้ AI — เป็นข้อความจากเอกสารจริง)

แหล่งข้อมูล:
  - https://innovative.fda.moph.go.th/general-public/category/pil   (ตารางรายการ PIL มีลิงก์ดาวน์โหลด)
  - https://drug.fda.moph.go.th/drug-information                     (reference PIL / SmPC ฉบับอ้างอิง)
    เว็บนี้บล็อกโปรแกรมดึงข้อมูลอัตโนมัติ → ให้เปิดด้วยเบราว์เซอร์แล้วกดดาวน์โหลด PDF เอง

วิธีรัน (จากโฟลเดอร์โปรเจกต์):
  pip install pdfplumber            (หรือ pypdf)
  python scripts/ref/fetch_fda_th.py listing            # ดึงตารางรายการจากเว็บ (หน่วง 2 วินาที/หน้า)
  python scripts/ref/fetch_fda_th.py listing --html-dir data/ref/source/pil_pages   # ถ้าเว็บบล็อก: บันทึกหน้าเว็บ (Ctrl+S) มาวางแล้วอ่านจากไฟล์
  python scripts/ref/fetch_fda_th.py download --limit 300
  python scripts/ref/fetch_fda_th.py parse              # อ่าน PDF ทั้งหมดใน data/ref/source/pil/

ดาวน์โหลด PDF เอง: วางไฟล์ไว้ที่ data/ref/source/pil/ ตั้งชื่อไฟล์ขึ้นต้นด้วยชื่อสามัญ เช่น
  Paracetamol.pdf, Amlodipine_tablet.pdf, Omeprazole-capsule.pdf
"""
import argparse
import json
import re
import sys
import unicodedata
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin

sys.path.insert(0, str(Path(__file__).parent))
from common import (CACHE, REF, Http, generic_key, load_medicines, medicine_key_index,  # noqa: E402
                    norm_text, write_output)

LIST_URL = "https://innovative.fda.moph.go.th/general-public/category/pil?page={page}"
PDF_DIR = REF / "source" / "pil"
INDEX_FILE = CACHE / "fda_pil_index.json"
PLACEHOLDER = {"", "-", "corepil", "core pil", "n/a"}


# ---------------------------------------------------------------- listing
class TableParser(HTMLParser):
    """เก็บทุกแถวของตาราง: [{cells: [ข้อความ], links: [href]}]"""

    def __init__(self):
        super().__init__()
        self.rows, self.row, self.cell, self.in_cell = [], None, None, False

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "tr":
            self.row = {"cells": [], "links": []}
        elif tag in ("td", "th") and self.row is not None:
            self.cell, self.in_cell = [], True
        elif tag == "a" and self.row is not None and a.get("href"):
            self.row["links"].append(a["href"])

    def handle_endtag(self, tag):
        if tag in ("td", "th") and self.row is not None and self.in_cell:
            self.row["cells"].append(re.sub(r"\s+", " ", "".join(self.cell)).strip())
            self.in_cell = False
        elif tag == "tr" and self.row is not None:
            if self.row["cells"]:
                self.rows.append(self.row)
            self.row = None

    def handle_data(self, data):
        if self.in_cell:
            self.cell.append(data)


def parse_listing_html(html, base_url):
    p = TableParser()
    p.feed(html)
    out = []
    for r in p.rows:
        c = r["cells"]
        # คอลัมน์: ชื่อสามัญ | รูปแบบยา | ความแรง | ชื่อการค้า (อังกฤษ) | ชื่อการค้า (ไทย) | ผู้รับอนุญาต | เลขทะเบียน | ดาวน์โหลด
        if len(c) < 7 or re.search(r"ชื่อสามัญ|generic", c[0], re.I):
            continue
        pdf = next((urljoin(base_url, h) for h in reversed(r["links"]) if h and not h.startswith("#")), "")
        out.append({
            "generic": c[0], "form": c[1], "strength": c[2],
            "tradeEn": c[3], "tradeTh": c[4], "licensee": c[5], "regNo": c[6], "url": pdf,
        })
    return out


def cmd_listing(args):
    rows = []
    if args.html_dir:
        for f in sorted(Path(args.html_dir).glob("*.htm*")):
            got = parse_listing_html(f.read_text(encoding="utf-8", errors="replace"), LIST_URL.format(page=1))
            print(f"  {f.name}: {len(got)} แถว")
            rows += got
    else:
        http = Http("fda_pil_listing", min_interval=2.0)
        prev = None
        for page in range(1, args.max_pages + 1):
            url = LIST_URL.format(page=page)
            html = http.get(url, as_json=False) or ""
            if "suspended" in html.lower() and "security" in html.lower():
                http.save()
                sys.exit("เว็บ อย. บล็อกการดึงอัตโนมัติ → เปิดหน้าเว็บด้วยเบราว์เซอร์ กด Ctrl+S บันทึกแต่ละหน้า "
                         "ไว้ใน data/ref/source/pil_pages/ แล้วรัน: python scripts/ref/fetch_fda_th.py listing --html-dir data/ref/source/pil_pages")
            got = parse_listing_html(html, url)
            sig = json.dumps(got[:3], ensure_ascii=False)
            if not got or sig == prev:
                break
            prev = sig
            rows += got
            print(f"  หน้า {page}: {len(got)} แถว (รวม {len(rows)})")
        http.save()
    if not rows:
        sys.exit("ไม่พบรายการ")

    med_idx = medicine_key_index()
    INDEX_FILE.write_text(json.dumps(rows, ensure_ascii=False, indent=1), encoding="utf-8")
    aliases, seen = [], set()
    for r in rows:
        key = generic_key(r["generic"])
        ours = med_idx.get(key)
        for alias, lang in ((r["tradeTh"], "th"), (r["tradeEn"], "en")):
            alias = re.sub(r"\s*\(\s*\d.*$", "", alias).strip()  # ตัด "(500 มิลลิกรัม)" ท้ายชื่อ
            if norm_text(alias) in PLACEHOLDER or (norm_text(alias), key) in seen:
                continue
            seen.add((norm_text(alias), key))
            aliases.append({"alias": alias, "generic": ours or r["generic"], "matched": bool(ours), "kind": "trade",
                            "lang": lang, "maker": r["licensee"] if norm_text(r["licensee"]) not in PLACEHOLDER else "",
                            "ref": r["regNo"] if norm_text(r["regNo"]) not in PLACEHOLDER else ""})
    print(f"รายการ PIL {len(rows):,} แถว, ชื่อการค้า {len(aliases):,} ชื่อ")
    write_output("aliases_fda_th.json", "fda_th", "อย. ทะเบียนตำรับยา (จากรายการเอกสารกำกับยา)",
                 "https://innovative.fda.moph.go.th/general-public/category/pil", aliases, "aliases")


# ---------------------------------------------------------------- download
def safe_name(s):
    return re.sub(r"[^A-Za-z0-9ก-๙]+", "_", s).strip("_")[:60]


def cmd_download(args):
    if not INDEX_FILE.exists():
        sys.exit("ยังไม่มีรายการ PIL — รัน listing ก่อน")
    rows = json.loads(INDEX_FILE.read_text(encoding="utf-8"))
    PDF_DIR.mkdir(parents=True, exist_ok=True)
    meta_file = PDF_DIR / "_index.json"
    meta = json.loads(meta_file.read_text(encoding="utf-8")) if meta_file.exists() else {}
    http = Http("fda_pil_pdf", min_interval=2.0, cache=False)
    done = 0
    # 1 ไฟล์ต่อ (ชื่อสามัญ + รูปแบบยา) พอ — ไม่ต้องโหลดทุกยี่ห้อ
    picked = {}
    for r in rows:
        if r["url"]:
            picked.setdefault((generic_key(r["generic"]), norm_text(r["form"])), r)
    for r in list(picked.values())[: args.limit]:
        name = f"{safe_name(r['generic'])}__{safe_name(r['form'])}.pdf"
        if (PDF_DIR / name).exists():
            continue
        import urllib.request
        req = urllib.request.Request(r["url"], headers={"User-Agent": "Mozilla/5.0 PAOYA-data-import"})
        try:
            with urllib.request.urlopen(req, timeout=60) as res:
                data = res.read()
        except Exception as e:
            print(f"  โหลดไม่ได้ {r['generic']}: {e}")
            continue
        if not data.startswith(b"%PDF"):
            print(f"  ไม่ใช่ PDF (อาจถูกบล็อก): {r['url']}")
            continue
        (PDF_DIR / name).write_bytes(data)
        meta[name] = {"generic": r["generic"], "form": r["form"], "strength": r["strength"], "url": r["url"]}
        done += 1
        print(f"  ✓ {name}")
        import time
        time.sleep(http.min_interval)
    meta_file.write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"ดาวน์โหลดเพิ่ม {done} ไฟล์ → {PDF_DIR}")


# ---------------------------------------------------------------- parse
# หัวข้อในเอกสารกำกับยาสำหรับประชาชนตามแนวทางของ อย. → ช่องข้อมูลในแอป
HEADINGS = [
    ("indications", r"ยานี้คือยาอะไร|ยานี้ใช้(?:เพื่อ|รักษา)|ข้อบ่งใช้"),
    ("contraindications", r"ห้ามใช้ยานี้(?:เมื่อ)?|ข้อห้ามใช้"),
    ("cautions", r"ข้อควรระวัง(?:เมื่อใช้ยานี้|ในการใช้ยา)?"),
    ("beforeUse", r"ข้อควรรู้ก่อนใช้ยา"),
    ("howToUse", r"ขนาดและวิธีใช้|วิธีใช้ยา"),
    ("missedDose", r"(?:ถ้า|หาก)ลืม(?:รับประทาน|ใช้|กิน)ยา(?:ควรทำอย่างไร)?"),
    ("overdose", r"(?:(?:ถ้า|หาก)(?:รับประทาน|ใช้|กิน)ยา(?:นี้)?|ใช้ยา)เกินขนาด(?:ควรทำอย่างไร)?"),
    ("duringUse", r"ข้อควรปฏิบัติ(?:ระหว่าง|ขณะ)ใช้ยา"),
    ("sideEffects", r"อันตรายที่อาจเกิดจากยา|อาการไม่พึงประสงค์"),
    ("storage", r"ควรเก็บยานี้อย่างไร|การเก็บรักษา(?:ยา)?"),
    ("composition", r"ลักษณะและส่วนประกอบของยา"),
]
HEADING_RE = re.compile(
    r"(?m)^[\s•\-]*(?:\d{1,2}(?:\.\d{1,2})*\s*[.)]?\s*)?(" + "|".join(f"(?P<{k}>{p})" for k, p in HEADINGS) + r")"
)


def clean_thai(text):
    """แก้ปัญหาที่พบบ่อยตอนดึงข้อความไทยจาก PDF: สระอำแยก, ช่องว่างแทรก, ตัดคำท้ายบรรทัด"""
    t = unicodedata.normalize("NFC", text).replace("ํา", "ำ").replace(" ", " ")
    t = re.sub(r"(?<=[฀-๿]) (?=[ัิ-ฺ็-๎])", "", t)  # ช่องว่างหน้าสระบน/ล่าง
    t = re.sub(r"[ \t]+", " ", t)
    t = re.sub(r"\n{3,}", "\n\n", t)
    return t.strip()


def pdf_text(path):
    try:
        import pdfplumber
        with pdfplumber.open(path) as pdf:
            return "\n".join((p.extract_text() or "") for p in pdf.pages)
    except ImportError:
        pass
    try:
        from pypdf import PdfReader
    except ImportError:
        sys.exit("ติดตั้งตัวอ่าน PDF ก่อน: pip install pdfplumber  (หรือ pip install pypdf)")
    return "\n".join((p.extract_text() or "") for p in PdfReader(str(path)).pages)


def split_sections(text):
    hits = []
    for m in HEADING_RE.finditer(text):
        field = next(k for k, _ in HEADINGS if m.group(k))
        hits.append((m.start(), m.end(), field))
    sections = {}
    for i, (start, end, field) in enumerate(hits):
        stop = hits[i + 1][0] if i + 1 < len(hits) else len(text)
        body = text[end:stop].strip(" :：.-\n")
        body = re.sub(r"\n(?![•\-\d])", " ", body)          # ต่อบรรทัดที่ถูกตัดกลางประโยค
        body = re.sub(r" {2,}", " ", body).strip()
        if len(body) < 3:
            continue
        sections[field] = (sections[field] + "\n" + body) if field in sections else body
    # หัวข้อใหญ่ "ข้อควรรู้ก่อนใช้ยา" ถ้าไม่มีหัวข้อย่อย ให้นับเป็นข้อควรระวัง
    if "beforeUse" in sections:
        before = sections.pop("beforeUse")
        sections.setdefault("cautions", before)
    if "duringUse" in sections:
        during = sections.pop("duringUse")
        sections["cautions"] = (sections.get("cautions", "") + "\n" + during).strip()
    return {k: v[:2500] for k, v in sections.items()}


def guess_generic(stem, text, med_idx, meds):
    base = re.split(r"__|[_\-]", stem)[0]
    if generic_key(base) in med_idx:
        return med_idx[generic_key(base)]
    head = norm_text(text[:1500])
    best = None
    for m in meds:
        name = norm_text(m["generic"].split(" (")[0])
        if len(name) >= 4 and re.search(r"\b" + re.escape(name) + r"\b", head) and (not best or len(name) > len(best)):
            best = m["generic"]
    return best


def cmd_parse(args):
    pdf_dir = Path(args.dir)
    pdfs = sorted(pdf_dir.glob("*.pdf"))
    if not pdfs:
        sys.exit(f"ไม่พบไฟล์ PDF ใน {pdf_dir}")
    meta_file = pdf_dir / "_index.json"
    meta = json.loads(meta_file.read_text(encoding="utf-8")) if meta_file.exists() else {}
    med_idx = medicine_key_index()
    meds = load_medicines()
    dump_dir = REF / "cache" / "pil_text"
    if args.dump:
        dump_dir.mkdir(parents=True, exist_ok=True)
    docs, skipped = [], []
    for p in pdfs:
        text = clean_thai(pdf_text(p))
        if args.dump:
            (dump_dir / f"{p.stem}.txt").write_text(text, encoding="utf-8")
        info = meta.get(p.name, {})
        generic = med_idx.get(generic_key(info["generic"])) if info.get("generic") else None
        generic = generic or guess_generic(p.stem, text, med_idx, meds) or info.get("generic")
        sections = split_sections(text)
        thai_ratio = len(re.findall(r"[฀-๿]", text)) / max(1, len(text))
        if not generic or len(sections) < 2 or thai_ratio < 0.2:
            skipped.append(f"{p.name} (ชื่อยา: {generic or '?'}, หัวข้อที่พบ: {len(sections)}, อักษรไทย {thai_ratio:.0%})")
            continue
        docs.append({
            "generic": generic,
            "form": info.get("form", ""),
            "title": f"เอกสารกำกับยาสำหรับประชาชน: {generic}" + (f" ({info['form']})" if info.get("form") else ""),
            "url": info.get("url") or "https://drug.fda.moph.go.th/drug-information",
            "publishedAt": info.get("publishedAt", ""),
            "lang": "th",
            "file": p.name,
            "sections": sections,
        })
        print(f"  ✓ {p.name} → {generic}: {', '.join(sections)}")
    for s in skipped:
        print(f"  ✗ ข้าม {s}")
    if skipped:
        print("  (ไฟล์ที่ข้ามมักเป็น PDF แบบภาพสแกนที่ไม่มีข้อความ หรือรูปแบบหัวข้อต่างจากแบบมาตรฐาน — ใช้ --dump ดูข้อความที่อ่านได้)")
    write_output("docs_fda_pil.json", "fda_pil", "อย. เอกสารกำกับยาสำหรับประชาชน (PIL)",
                 "https://drug.fda.moph.go.th/drug-information", docs, "docs")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("listing")
    a.add_argument("--html-dir")
    a.add_argument("--max-pages", type=int, default=200)
    b = sub.add_parser("download")
    b.add_argument("--limit", type=int, default=300)
    c = sub.add_parser("parse")
    c.add_argument("--dir", default=str(PDF_DIR))
    c.add_argument("--dump", action="store_true", help="บันทึกข้อความที่อ่านได้ไว้ตรวจ (data/ref/cache/pil_text)")
    args = ap.parse_args()
    {"listing": cmd_listing, "download": cmd_download, "parse": cmd_parse}[args.cmd](args)


if __name__ == "__main__":
    main()