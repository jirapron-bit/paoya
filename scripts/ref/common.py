"""
ฟังก์ชันที่สคริปต์ดึงข้อมูลอ้างอิงทุกตัวใช้ร่วมกัน
- อ่านรายชื่อยาจากบัญชียาหลัก (data/medicines.json)
- ทำชื่อยาให้อยู่ในรูปเดียวกัน (ตัดเกลือ/คำที่ไม่ใช่ตัวยา) เพื่อจับคู่ข้ามแหล่งข้อมูล
- ดึงข้อมูลผ่าน HTTP แบบสุภาพ (หน่วงเวลา ลองใหม่เมื่อพลาด เก็บ cache ไว้รันต่อได้)
- เขียนไฟล์ผลลัพธ์ data/ref/*.json ในรูปแบบเดียวกันทุกแหล่ง

ใช้ได้กับ Python 3.9+ (ไม่ต้องติดตั้ง requests ใช้ urllib ที่มากับ Python)
"""
import json
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DATA = ROOT / "data"
REF = DATA / "ref"
CACHE = REF / "cache"
REF.mkdir(parents=True, exist_ok=True)
CACHE.mkdir(parents=True, exist_ok=True)

USER_AGENT = "PAOYA-data-import/1.0 (medication app for Thai elderly; contact: see README)"

# คำที่ไม่ใช่ตัวยาหลัก (เกลือ รูปแบบยา หน่วย) ตัดออกตอนเทียบชื่อ — ต้องตรงกับ server/refdata.js
SALT_WORDS = {
    "hydrochloride", "dihydrochloride", "hcl", "sodium", "potassium", "maleate", "besilate", "besylate",
    "sulfate", "sulphate", "tartrate", "acetate", "hydrobromide", "trihydrate", "monohydrate", "dihydrate",
    "calcium", "magnesium", "fumarate", "citrate", "mesylate", "mesilate", "succinate", "bisulfate",
    "phosphate", "bromide", "chloride", "nitrate", "anhydrous", "hemihydrate", "disodium", "dipropionate",
    "propionate", "valerate", "hyclate", "pamoate", "embonate", "lactate", "gluconate", "carbonate",
    "tab", "tablet", "tablets", "cap", "capsule", "capsules", "mg", "g", "mcg", "ml", "syrup", "injection",
    "oral", "cream", "ointment", "solution", "suspension", "usp", "bp",
}


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def norm_text(s):
    """ตัวพิมพ์เล็ก รวมสระไทยให้เป็นรูปเดียวกัน ตัดช่องว่างซ้ำ"""
    s = unicodedata.normalize("NFC", str(s or "")).replace("ํา", "ำ").strip().lower()
    return re.sub(r"\s+", " ", s)


def _part_key(part):
    part = re.sub(r"\([^)]*\)", " ", part)
    part = re.sub(r"\b([a-z]+)ic acid\b", r"\1ate", part)  # clavulanic acid = clavulanate, valproic acid = valproate
    words = [w for w in re.split(r"[^a-z0-9฀-๿-]+", part) if w and not re.match(r"^\d", w)]
    core = [w for w in words if w not in SALT_WORDS]
    return " ".join(core or words)


def generic_key(name):
    """'Amlodipine besilate' → 'amlodipine', 'Amoxicillin trihydrate + Potassium clavulanate' → 'amoxicillin+clavulanate'"""
    n = norm_text(name)
    parts = [p for p in re.split(r"\s*(?:\+|/|;|,| and | with )\s*", n) if p.strip()]
    keys = sorted({k for k in (_part_key(p) for p in parts) if k})
    return "+".join(keys)


def load_medicines():
    """รายชื่อยาในบัญชียาหลัก: [{generic, key, single}]"""
    rows = json.loads((DATA / "medicines.json").read_text(encoding="utf-8"))
    seen = {}
    for r in rows:
        g = str(r.get("generic_name") or "").strip()
        if not g or g in seen:
            continue
        key = generic_key(g)
        seen[g] = {"generic": g, "key": key, "single": "+" not in key, "synonyms": paren_synonyms(g)}
    return list(seen.values())


def medicine_key_index():
    """key → ชื่อสามัญในบัญชียาหลัก (ไว้แปลงชื่อจากแหล่งอื่นให้ตรงกับแอป)"""
    idx = {}
    meds = load_medicines()
    for m in meds:
        idx.setdefault(m["key"], m["generic"])
    # ชื่อในวงเล็บของบัญชียาหลักเป็นชื่อพ้อง เช่น "Aspirin (Acetylsalicylic acid)", "Aciclovir (Acyclovir)"
    for m in meds:
        for inner in paren_synonyms(m["generic"]):
            idx.setdefault(generic_key(inner), m["generic"])
    return idx


def paren_synonyms(name):
    out = []
    for inner in re.findall(r"\(([^()]+)\)", str(name)):
        inner = inner.strip()
        # ข้ามตัวย่อ (ABC, HCTZ) ข้อความอธิบาย และขนาดยา
        if len(inner) < 5 or re.search(r"\d|ชนิด|factor|recombinant|inhibitor|vaccine|preservative| or ", inner, re.I) or inner.isupper():
            continue
        if re.match(r"^(as|in|with|without|for|whole|trivalent|tetravalent|quadrivalent|live|inactivated)\b", inner, re.I):
            continue
        out.append(inner)
    return out


def strip_parenthetical(name):
    return re.sub(r"\s*\([^)]*\)", "", str(name)).strip()


class Http:
    """ดึงข้อมูลแบบสุภาพ: เว้นช่วงระหว่าง request, ลองใหม่ 3 ครั้ง, เก็บ cache เป็นไฟล์ (รันซ้ำไม่ต้องดึงใหม่)"""

    def __init__(self, name, min_interval=0.2, cache=True):
        self.min_interval = min_interval
        self.last = 0.0
        self.cache_file = CACHE / f"{name}.json"
        self.cache = {}
        if cache and self.cache_file.exists():
            try:
                self.cache = json.loads(self.cache_file.read_text(encoding="utf-8"))
            except Exception:
                self.cache = {}
        self.use_cache = cache
        self.dirty = 0

    def get(self, url, as_json=True, headers=None):
        if self.use_cache and url in self.cache:
            return self.cache[url]
        wait = self.min_interval - (time.time() - self.last)
        if wait > 0:
            time.sleep(wait)
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, **(headers or {})})
        for attempt in range(3):
            self.last = time.time()
            try:
                with urllib.request.urlopen(req, timeout=30) as res:
                    body = res.read().decode("utf-8", errors="replace")
                data = json.loads(body) if as_json else body
                break
            except urllib.error.HTTPError as e:
                if e.code == 404:
                    data = None
                    break
                if e.code == 429 or e.code >= 500:
                    time.sleep(2 * (attempt + 1) ** 2)
                    continue
                raise
            except (urllib.error.URLError, TimeoutError):
                time.sleep(2 * (attempt + 1) ** 2)
        else:
            raise RuntimeError(f"ดึงข้อมูลไม่สำเร็จ: {url}")
        if self.use_cache:
            self.cache[url] = data
            self.dirty += 1
            if self.dirty >= 25:
                self.save()
        return data

    def save(self):
        if self.use_cache and self.dirty:
            self.cache_file.write_text(json.dumps(self.cache, ensure_ascii=False), encoding="utf-8")
            self.dirty = 0


def write_output(filename, source, label, url, items, kind, extra=None):
    """เขียน data/ref/<filename> — server/refdata.js โหลดไฟล์นี้อัตโนมัติตอนเริ่มทำงาน
    kind = 'aliases' (ชื่อยา → ชื่อสามัญ) หรือ 'docs' (เนื้อหาเอกสารกำกับยา)"""
    out = {
        "source": source,
        "label": label,
        "url": url,
        "kind": kind,
        "fetchedAt": now_iso(),
        "count": len(items),
        **(extra or {}),
        "items": items,
    }
    path = REF / filename
    path.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"บันทึก {len(items):,} รายการ → {path.relative_to(ROOT)}")
    return path


def progress(i, total, label=""):
    if total and (i % 25 == 0 or i == total):
        sys.stdout.write(f"\r  {label} {i}/{total}")
        sys.stdout.flush()
        if i == total:
            sys.stdout.write("\n")