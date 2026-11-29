"""
แหล่งที่ 5: ข้อมูลทะเบียนตำรับยาของ อย. ([Web Service] สืบค้นข้อมูลผลิตภัณฑ์ยา บน data.go.th)
ใช้ส่วน: ชื่อการค้าภาษาไทย/อังกฤษ + ชื่อสามัญ (ตัวยาสำคัญ) + เลขทะเบียน + ผู้รับอนุญาต
ช่วยให้: แอปรู้จักชื่อการค้าภาษาไทยที่พิมพ์บนกล่องยา (เช่น "ซาร่า") และยาที่ไม่มีใน TMT

วิธีได้ไฟล์:
  หน้า https://gdcc.data.go.th/dataset/web-service-drug-reg ไม่ได้ระบุวิธีเรียกใช้ไว้
  → อีเมลขอข้อมูล/สิทธิ์ใช้ Web Service ที่ itcenter@fda.moph.go.th (ศูนย์เทคโนโลยีสารสนเทศ อย.)
  เมื่อได้ไฟล์ (XML / CSV / Excel) มาแล้ว วางไว้ที่ data/ref/source/ แล้วรันสคริปต์นี้
  สคริปต์หาคอลัมน์ให้อัตโนมัติจากชื่อหัวตาราง (ไทย/อังกฤษ) ถ้าหาไม่เจอระบุเองได้ด้วย --col-*

วิธีรัน:
  pip install pandas openpyxl lxml
  python scripts/ref/import_fda_registry.py data/ref/source/drug_reg.xml
  python scripts/ref/import_fda_registry.py data/ref/source/drug_reg.xlsx --col-generic "ตัวยาสำคัญ" --col-th "ชื่อการค้าไทย"
ผลลัพธ์: data/ref/aliases_fda_reg.json
"""
import argparse
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import pandas as pd

sys.path.insert(0, str(Path(__file__).parent))
from common import generic_key, medicine_key_index, norm_text, write_output  # noqa: E402

PATTERNS = {
    "generic": [r"ชื่อสามัญ", r"ตัวยาสำคัญ", r"สารสำคัญ", r"generic", r"active", r"ingredient", r"iowanm"],
    "th": [r"ชื่อ.*การค้า.*ไทย", r"ชื่อ.*ไทย", r"trade.*th", r"thai.*name", r"name.*th", r"thanm", r"productnameth"],
    "en": [r"ชื่อ.*การค้า.*(อังกฤษ|eng)", r"ชื่อ.*อังกฤษ", r"trade.*en", r"eng.*name", r"name.*en", r"engnm", r"productnameen"],
    "reg": [r"เลขทะเบียน", r"ทะเบียน", r"reg", r"rgtno", r"license"],
    "maker": [r"ผู้รับอนุญาต", r"ผู้ผลิต", r"licen?see", r"manufactur", r"company", r"lcnsnm"],
}


def read_any(path):
    p = Path(path)
    low = p.suffix.lower()
    if low in (".xlsx", ".xls"):
        return pd.read_excel(p, dtype=str)
    if low in (".csv", ".txt"):
        return pd.read_csv(p, dtype=str, encoding="utf-8-sig")
    if low == ".json":
        return pd.read_json(p, dtype=str)
    if low == ".xml":
        # รองรับ XML แบบ "รายการซ้ำกัน" ทั่วไป: เลือก element ที่ซ้ำมากที่สุดเป็น 1 แถว
        root = ET.parse(p).getroot()
        counts = {}
        for el in root.iter():
            if len(el) and all(len(c) == 0 for c in el):
                counts[el.tag] = counts.get(el.tag, 0) + 1
        if not counts:
            sys.exit("อ่าน XML ไม่ได้: ไม่พบรายการ")
        tag = max(counts, key=counts.get)
        rows = [{re.sub(r"^\{.*\}", "", c.tag): (c.text or "").strip() for c in el} for el in root.iter(tag)]
        return pd.DataFrame(rows, dtype=str)
    sys.exit(f"ไม่รองรับไฟล์ {p.suffix}")


def pick(df, field, override):
    if override:
        if override not in df.columns:
            sys.exit(f"ไม่พบคอลัมน์ '{override}' — คอลัมน์ที่มี: {list(df.columns)}")
        return override
    for pat in PATTERNS[field]:
        for c in df.columns:
            if re.search(pat, str(c), re.I):
                return c
    return None


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("file")
    for f in PATTERNS:
        ap.add_argument(f"--col-{f}")
    args = ap.parse_args()
    df = read_any(args.file)
    cols = {f: pick(df, f, getattr(args, f"col_{f}")) for f in PATTERNS}
    print("คอลัมน์ที่ใช้:", {k: v for k, v in cols.items()})
    if not cols["generic"] or not (cols["th"] or cols["en"]):
        sys.exit(f"หาคอลัมน์ชื่อสามัญ/ชื่อการค้าไม่เจอ ระบุเองด้วย --col-generic --col-th --col-en\nคอลัมน์ที่มี: {list(df.columns)}")

    med_idx = medicine_key_index()
    items, seen = [], set()
    for _, r in df.iterrows():
        generic = re.sub(r"\s+\d.*$", "", str(r.get(cols["generic"]) or "")).strip()
        key = generic_key(generic)
        if not key:
            continue
        ours = med_idx.get(key)
        for field, lang in (("th", "th"), ("en", "en")):
            if not cols[field]:
                continue
            alias = str(r.get(cols[field]) or "").strip()
            alias = re.sub(r"\s*\(\s*\d.*$", "", alias)
            if len(alias) < 2 or alias.lower() in ("nan", "-") or (norm_text(alias), key) in seen:
                continue
            seen.add((norm_text(alias), key))
            items.append({
                "alias": alias, "generic": ours or generic, "matched": bool(ours), "kind": "trade", "lang": lang,
                "maker": str(r.get(cols["maker"]) or "").strip() if cols["maker"] else "",
                "ref": str(r.get(cols["reg"]) or "").strip() if cols["reg"] else "",
            })
    print(f"ได้ชื่อการค้า {len(items):,} ชื่อ (ตรงกับยาในบัญชียาหลัก {sum(i['matched'] for i in items):,})")
    write_output("aliases_fda_reg.json", "fda_reg", "อย. ทะเบียนตำรับยา (Web Service สืบค้นข้อมูลผลิตภัณฑ์ยา)",
                 "https://gdcc.data.go.th/dataset/web-service-drug-reg", items, "aliases")


if __name__ == "__main__":
    main()