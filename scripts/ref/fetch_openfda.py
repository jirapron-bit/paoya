"""
แหล่งที่ 4: openFDA Drug Label API (สำนักงานอาหารและยาสหรัฐฯ) ฟรี ไม่ต้องมี key
ใช้ส่วน (จากเอกสารกำกับยาที่ FDA อนุมัติ ภาษาอังกฤษ):
  boxed_warning → คำเตือนกรอบดำ          indications_and_usage / purpose → ข้อบ่งใช้
  dosage_and_administration → วิธีใช้     contraindications / do_not_use → ข้อห้ามใช้
  warnings_and_cautions / warnings / precautions / ask_doctor / stop_use → ข้อควรระวัง
  adverse_reactions → ผลข้างเคียง         drug_interactions → ยาที่ใช้ร่วมกันไม่ได้
  pregnancy / pregnancy_or_breast_feeding → หญิงตั้งครรภ์    overdosage → ใช้เกินขนาด
  storage_and_handling → การเก็บรักษา
ช่วยให้: ยาที่ไม่มีเอกสารภาษาไทยของ อย. ยังมีข้อมูลจากเอกสารทางการ (แอปจะให้ AI สรุปเป็นภาษาไทยจากเอกสารนี้
        และแสดงข้อความต้นฉบับพร้อมลิงก์ DailyMed ให้ตรวจสอบได้)

API: GET https://api.fda.gov/drug/label.json?search=openfda.generic_name:"<ชื่อ>"&limit=20
โควตา: ไม่มี key = 240 ครั้ง/นาที, 1,000 ครั้ง/วัน ต่อ IP / ขอ key ฟรีที่ https://open.fda.gov/apis/authentication/
       แล้วตั้ง OPENFDA_API_KEY=... ได้ 120,000 ครั้ง/วัน

วิธีรัน (ควรรัน fetch_rxnorm.py ก่อน เพื่อได้ชื่อแบบสหรัฐฯ เช่น Paracetamol → acetaminophen):
  python scripts/ref/fetch_openfda.py
ผลลัพธ์: data/ref/docs_openfda.json
"""
import json
import os
import re
import sys
from pathlib import Path
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).parent))
from common import CACHE, Http, generic_key, load_medicines, progress, write_output  # noqa: E402

BASE = os.environ.get("OPENFDA_BASE", "https://api.fda.gov")
API_KEY = os.environ.get("OPENFDA_API_KEY", "")
MAX_LEN = 1800

FIELDS = {
    "boxedWarning": ["boxed_warning"],
    "indications": ["indications_and_usage", "purpose"],
    "howToUse": ["dosage_and_administration"],
    "contraindications": ["contraindications", "do_not_use"],
    "cautions": ["warnings_and_cautions", "warnings", "precautions", "ask_doctor", "ask_doctor_or_pharmacist", "stop_use"],
    "sideEffects": ["adverse_reactions"],
    "interactions": ["drug_interactions"],
    "pregnancy": ["pregnancy", "pregnancy_or_breast_feeding"],
    "overdose": ["overdosage"],
    "storage": ["storage_and_handling"],
}
HEADING = re.compile(r"^\s*(?:\d+(?:\.\d+)*\s+)?[A-Z][A-Z &/,()-]{3,60}(?=\s+[A-Z][a-z]|\s*:)\s*:?\s*")


def clean(parts):
    text = " ".join(p for p in parts if p)
    text = HEADING.sub("", text, count=1)
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) > MAX_LEN:
        cut = text[:MAX_LEN]
        text = cut[: cut.rfind(". ") + 1] or cut
    return text


def storage_from_how_supplied(label):
    txt = " ".join(label.get("how_supplied") or [])
    sents = [s for s in re.split(r"(?<=\.)\s+", txt) if re.search(r"\bstore\b|°|temperature", s, re.I)]
    return " ".join(sents[:3])


def pick_label(results, key):
    exact = [r for r in results if any(generic_key(g) == key for g in (r.get("openfda") or {}).get("generic_name") or [])]

    def score(r):
        return (sum(1 for fs in FIELDS.values() if any(r.get(f) for f in fs)), r.get("effective_time", ""))
    return max(exact, key=score) if exact else None


def main():
    http = Http("openfda", min_interval=0.3)
    rx_map_file = CACHE / "rxnorm_map.json"
    rx_map = json.loads(rx_map_file.read_text(encoding="utf-8")) if rx_map_file.exists() else {}
    if not rx_map:
        print("ยังไม่มี rxnorm_map.json — จะค้นด้วยชื่อในบัญชียาหลักแทน (แนะนำรัน fetch_rxnorm.py ก่อน)")
    by_key, syn_of = {}, {}
    for m in load_medicines():
        if m["single"] and len(m["key"]) >= 4:
            by_key.setdefault(m["key"], m["generic"])
            syn_of.setdefault(m["key"], [generic_key(x) for x in m["synonyms"]])
    docs, missing = [], []
    print(f"ค้น openFDA {len(by_key)} ตัวยา")
    for i, (key, generic) in enumerate(by_key.items(), 1):
        progress(i, len(by_key), "openFDA")
        rx_name = (rx_map.get(generic) or {}).get("ingredient")
        names = [n for n in dict.fromkeys([rx_name, key, *syn_of.get(key, [])]) if n]
        label, us_name = None, names[0]
        for name in names:   # ชื่อจาก RxNorm ก่อน แล้วค่อยชื่อในบัญชียาหลัก/ชื่อในวงเล็บ
            url = f'{BASE}/drug/label.json?search=openfda.generic_name:"{quote(name)}"&limit=20'
            if API_KEY:
                url += f"&api_key={API_KEY}"
            try:
                data = http.get(url) or {}
            except Exception as e:
                print(f"\n  ผิดพลาด {generic}: {e}")
                continue
            label = pick_label(data.get("results") or [], generic_key(name))
            if label:
                us_name = name
                break
        if not label:
            missing.append(generic)
            continue
        sections = {}
        for field, names in FIELDS.items():
            text = clean([p for n in names for p in (label.get(n) or [])])
            if text:
                sections[field] = text
        if "storage" not in sections:
            s = storage_from_how_supplied(label)
            if s:
                sections["storage"] = clean([s])
        of = label.get("openfda") or {}
        set_id = label.get("set_id") or (of.get("spl_set_id") or [""])[0]
        eff = label.get("effective_time", "")
        docs.append({
            "generic": generic,
            "title": f"FDA label: {(of.get('brand_name') or [us_name])[0]} ({us_name})",
            "url": f"https://dailymed.nlm.nih.gov/dailymed/lookup.cfm?setid={set_id}" if set_id else "https://open.fda.gov/apis/drug/label/",
            "publishedAt": f"{eff[:4]}-{eff[4:6]}-{eff[6:8]}" if len(eff) >= 8 else "",
            "lang": "en",
            "productType": (of.get("product_type") or [""])[0],
            "sections": sections,
        })
    http.save()
    print(f"พบเอกสาร {len(docs)} ตัวยา, ไม่พบ {len(missing)}")
    write_output("docs_openfda.json", "openfda", "openFDA Drug Label (U.S. FDA)",
                 "https://open.fda.gov/apis/drug/label/", docs, "docs")


if __name__ == "__main__":
    main()