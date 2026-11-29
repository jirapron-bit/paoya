"""
ดาวน์โหลดรูปฉลาก/กล่องยาจริงจาก DailyMed (หอสมุดแพทย์แห่งชาติสหรัฐฯ) พร้อมเฉลย สำหรับหน้า /eval.html
- รูปมาจาก "Package Label - Principal Display Panel" ที่ผู้ผลิตส่งให้ FDA (ภาพกล่อง/ฉลากจริง แต่เป็นภาพสแกนตรง ไม่ใช่รูปถ่ายมือถือ)
- เฉลย = ชื่อสามัญในบัญชียาหลักที่ใช้ค้น (ยาเดี่ยวเท่านั้น)
- ข้อมูล DailyMed เป็นข้อมูลสาธารณะของรัฐบาลสหรัฐฯ ใช้ทดสอบได้ (ระบุแหล่งที่มาในรายงาน)

API: https://dailymed.nlm.nih.gov/dailymed/services/v2/spls.json?drug_name=<ชื่อ>
     https://dailymed.nlm.nih.gov/dailymed/services/v2/spls/<SETID>/media.json

วิธีรัน:
  python scripts/testdata/download_dailymed.py --count 80
ผลลัพธ์: test-images/dailymed/ (รูป + ground_truth.csv ใช้ในหน้า /eval.html ได้เลย กลุ่ม = A)
"""
import argparse
import csv
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ref"))
from common import generic_key, load_medicines  # noqa: E402

BASE = os.environ.get("DAILYMED_BASE", "https://dailymed.nlm.nih.gov/dailymed/services/v2")
ROOT = Path(__file__).resolve().parents[2]
UA = {"User-Agent": "PAOYA-test-data/1.0 (student project, Thammasat University)"}
LABEL_HINT = re.compile(r"carton|label|pdp|principal|package|box|container|bottle", re.I)

# ยาที่ผู้สูงอายุใช้บ่อย ดึงก่อน แล้วค่อยเติมจากบัญชียาหลัก
COMMON = ["paracetamol", "amlodipine", "metformin", "simvastatin", "atorvastatin", "losartan", "enalapril", "omeprazole",
          "aspirin", "clopidogrel", "warfarin", "furosemide", "hydrochlorothiazide", "atenolol", "glipizide", "metoprolol",
          "cetirizine", "loratadine", "ibuprofen", "naproxen", "diclofenac", "prednisolone", "allopurinol", "colchicine",
          "levothyroxine", "gabapentin", "amoxicillin", "ciprofloxacin", "doxycycline", "salbutamol"]
US_NAME = {"paracetamol": "acetaminophen", "salbutamol": "albuterol", "levothyroxine": "levothyroxine"}


def get_json(url):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode("utf-8"))


def download(url, dest):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=60) as r:
        data = r.read()
    if data[:2] != b"\xff\xd8" and data[:4] != b"\x89PNG":
        return False
    dest.write_bytes(data)
    return True


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--count", type=int, default=80, help="จำนวนยา (1 รูปต่อยา)")
    ap.add_argument("--out", default=str(ROOT / "test-images" / "dailymed"))
    args = ap.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    meds = {m["key"]: m["generic"] for m in load_medicines() if m["single"]}
    order = [k for k in COMMON if k in meds] + sorted(k for k in meds if k not in COMMON and len(k) >= 5 and " " not in k)
    rows, done = [], 0
    for key in order:
        if done >= args.count:
            break
        query = US_NAME.get(key, key)
        try:
            spls = get_json(f"{BASE}/spls.json?drug_name={urllib.parse.quote(query)}&pagesize=10").get("data") or []
        except Exception as e:
            print(f"  ข้าม {key}: {e}")
            continue
        # เลือกฉลากยาเดี่ยวที่ชื่อเรื่องมีชื่อยาตรง ๆ (ไม่เอายาสูตรผสม)
        spls = [s for s in spls if query in s.get("title", "").lower() and not re.search(r"\band\b|/|\+", s.get("title", "").lower().split("[")[0])]
        got = False
        for s in spls[:3]:
            try:
                media = (get_json(f"{BASE}/spls/{s['setid']}/media.json").get("data") or {}).get("media") or []
            except Exception:
                continue
            imgs = [m for m in media if str(m.get("mime_type", "")).startswith("image/") or re.search(r"\.(jpe?g|png)$", m.get("name", ""), re.I)]
            if not imgs:
                continue
            labeled = [m for m in imgs if LABEL_HINT.search(m.get("name", ""))]
            pick = (labeled or imgs)[-1]  # ภาพหน้ากล่องมักเป็นภาพท้าย ๆ ของเอกสาร
            fname = f"A_dm_{done + 1:03d}{Path(pick['name']).suffix.lower() or '.jpg'}"
            try:
                if download(pick["url"], out / fname):
                    rows.append({"file": fname, "group": "A", "drug_name": meds[key], "label_text": "",
                                 "note": f"DailyMed setid={s['setid']} ({s.get('title', '')[:80]})"})
                    done += 1
                    got = True
                    print(f"  ✓ {fname} {meds[key]}")
                    break
            except Exception as e:
                print(f"  โหลดรูปไม่ได้ {key}: {e}")
            time.sleep(0.3)
        if not got:
            print(f"  ไม่พบรูปฉลาก: {key}")
        time.sleep(0.3)

    with open(out / "ground_truth.csv", "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=["file", "group", "drug_name", "label_text", "note"])
        w.writeheader()
        w.writerows(rows)
    print(f"ได้ {len(rows)} รูป → {out}")
    print("หมายเหตุ: บางรูปอาจเป็นรูปเม็ดยาหรือโครงสร้างเคมีแทนฉลาก ให้เปิดดูแล้วลบรูปที่ไม่ใช่ฉลากออก (และลบแถวในเฉลย) ก่อนทดสอบ")


if __name__ == "__main__":
    main()