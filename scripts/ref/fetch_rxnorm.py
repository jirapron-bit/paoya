"""
แหล่งที่ 3: RxNorm API (หอสมุดแพทย์แห่งชาติสหรัฐฯ — NLM) ฟรี ไม่ต้องมี key
ใช้ส่วน:
  - ชื่อสากล/ชื่อพ้องของตัวยา (เช่น Paracetamol = Acetaminophen, Salbutamol = Albuterol)  → kind "synonym"
  - ชื่อการค้าในต่างประเทศ (Brand Name เช่น Tylenol, Norvasc)                          → kind "trade"
  - รหัส RxCUI + ชื่อตัวยาแบบสหรัฐฯ ให้สคริปต์ openFDA ใช้ค้นต่อ (cache/rxnorm_map.json)
ช่วยให้: สแกนฉลากยานำเข้า/ฉลากภาษาอังกฤษที่ใช้ชื่อต่างจากบัญชียาหลักได้, จับคู่ชื่อที่สะกดต่างกัน

API ที่ใช้ (https://lhncbc.nlm.nih.gov/RxNav/APIs/RxNormAPIs.html):
  GET https://rxnav.nlm.nih.gov/REST/approximateTerm.json?term=<ชื่อ>&maxEntries=5
  GET https://rxnav.nlm.nih.gov/REST/rxcui/<rxcui>/properties.json
  GET https://rxnav.nlm.nih.gov/REST/rxcui/<rxcui>/related.json?tty=IN+BN
ข้อกำหนด: ไม่เกิน 20 request/วินาที (สคริปต์นี้ใช้ ~8/วินาที) ห้ามใช้ชื่อ/โลโก้ NLM ในแอป

วิธีรัน (ใช้เวลาประมาณ 5-10 นาที รันซ้ำได้ ข้อมูลที่ดึงแล้วเก็บ cache ไว้):
  python scripts/ref/fetch_rxnorm.py
ผลลัพธ์: data/ref/aliases_rxnorm.json และ data/ref/cache/rxnorm_map.json
"""
import json
import os
import sys
from pathlib import Path
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).parent))
from common import CACHE, Http, generic_key, load_medicines, norm_text, progress, write_output  # noqa: E402

BASE = os.environ.get("RXNAV_BASE", "https://rxnav.nlm.nih.gov/REST")
MAX_BRANDS = 15


def edit_distance(a, b):
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def similar(a, b):
    a, b = norm_text(a), norm_text(b)
    return a == b or a in b.split() or (len(a) >= 6 and edit_distance(a, b) <= 2)


def find_ingredient(http, key):
    """ชื่อตัวยา (key) → (rxcui ของ ingredient, ชื่อ ingredient แบบ RxNorm) หรือ None"""
    data = http.get(f"{BASE}/approximateTerm.json?term={quote(key)}&maxEntries=5") or {}
    cands = (data.get("approximateGroup") or {}).get("candidate") or []
    for c in cands:
        name = c.get("name") or ""
        # ยอมรับเฉพาะผลที่ชื่อที่จับคู่ได้ใกล้เคียงกับชื่อที่ค้นจริง (กันได้ยาผิดตัว)
        if name and not any(similar(w, key) for w in [name, *name.split()]) and not similar(key, name.split(" ")[0]):
            continue
        rxcui = c.get("rxcui")
        if not rxcui:
            continue
        props = (http.get(f"{BASE}/rxcui/{rxcui}/properties.json") or {}).get("properties") or {}
        if props.get("tty") in ("IN", "PIN", "MIN"):
            return rxcui, props.get("name", ""), props.get("tty")
        rel = http.get(f"{BASE}/rxcui/{rxcui}/related.json?tty=IN") or {}
        for g in (rel.get("relatedGroup") or {}).get("conceptGroup") or []:
            ins = g.get("conceptProperties") or []
            if g.get("tty") == "IN" and len(ins) == 1:   # ยาเดี่ยวเท่านั้น
                return ins[0]["rxcui"], ins[0]["name"], "IN"
    return None


def brand_names(http, rxcui):
    rel = http.get(f"{BASE}/rxcui/{rxcui}/related.json?tty=BN") or {}
    out = []
    for g in (rel.get("relatedGroup") or {}).get("conceptGroup") or []:
        if g.get("tty") == "BN":
            out += [c["name"] for c in g.get("conceptProperties") or []]
    return sorted(set(out), key=len)[:MAX_BRANDS]


def main():
    http = Http("rxnorm", min_interval=0.12)
    meds = [m for m in load_medicines() if m["single"] and len(m["key"]) >= 4]
    # ชื่อที่ key ซ้ำกัน (เช่น Amikacin / Amikacin sulfate) ค้นครั้งเดียว
    by_key, syn_of = {}, {}
    for m in meds:
        by_key.setdefault(m["key"], m["generic"])
        syn_of.setdefault(m["key"], [generic_key(x) for x in m["synonyms"] if "+" not in generic_key(x)])
    print(f"ค้น RxNorm {len(by_key)} ตัวยา (ยาเดี่ยวในบัญชียาหลัก)")
    items, rx_map, missing = [], {}, []
    for i, (key, generic) in enumerate(by_key.items(), 1):
        progress(i, len(by_key), "RxNorm")
        try:
            found = find_ingredient(http, key)
            # ไม่เจอ → ลองชื่อในวงเล็บของบัญชียาหลัก เช่น Dicycloverine (Dicyclomine), Simeticone (Simethicone)
            for alt in syn_of.get(key, []):
                if found:
                    break
                found = find_ingredient(http, alt)
        except Exception as e:
            print(f"\n  ผิดพลาด {generic}: {e}")
            continue
        if not found:
            missing.append(generic)
            continue
        rxcui, in_name, tty = found
        rx_map[generic] = {"rxcui": rxcui, "ingredient": in_name, "tty": tty}
        if in_name and generic_key(in_name) != key:
            items.append({"alias": in_name, "generic": generic, "matched": True, "kind": "synonym",
                          "lang": "en", "ref": f"RxCUI {rxcui}"})
        for bn in brand_names(http, rxcui):
            items.append({"alias": bn, "generic": generic, "matched": True, "kind": "trade", "lang": "en",
                          "maker": "", "ref": f"RxCUI {rxcui}", "region": "US"})
    http.save()
    (CACHE / "rxnorm_map.json").write_text(json.dumps(rx_map, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"พบใน RxNorm {len(rx_map)} ตัวยา, ไม่พบ {len(missing)} (เช่น {', '.join(missing[:5])})")
    write_output("aliases_rxnorm.json", "rxnorm", "RxNorm (U.S. National Library of Medicine)",
                 "https://lhncbc.nlm.nih.gov/RxNav/", items, "aliases")


if __name__ == "__main__":
    main()