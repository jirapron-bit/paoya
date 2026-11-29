"""
แหล่งที่ 1: TMT — บัญชีข้อมูลยาและรหัสยามาตรฐานไทย (สวรส. / ศมสท.)
ใช้ส่วน: ชื่อการค้าที่ขายในไทย (TP/TPU) → ชื่อสามัญ (ตัวยาสำคัญ)
ช่วยให้: สแกนกล่องยาที่มีแต่ชื่อการค้า (เช่น SARA, TYLENOL) แล้วจับคู่กับยาในแอปได้, ช่องพิมพ์ชื่อยาแนะนำชื่อการค้า,
        ตรวจยาซ้ำได้แม้ผู้ใช้พิมพ์ชื่อการค้าแทนชื่อสามัญ

วิธีได้ไฟล์:
  1) สมัครสมาชิกที่ https://opendata.hsri.or.th แล้วค้นคำว่า "TMT"
  2) ดาวน์โหลด "TMT Release File Download" (ไฟล์ ZIP เช่น TMTRF20250804.zip)
  3) วางไฟล์ ZIP (ไม่ต้องแตก) ไว้ที่ data/ref/source/ หรือระบุ path ตอนรัน

วิธีรัน (จากโฟลเดอร์โปรเจกต์):
  pip install pandas openpyxl xlrd
  python scripts/ref/import_tmt.py data/ref/source/TMTRF20250804.zip
ผลลัพธ์: data/ref/aliases_tmt.json
"""
import io
import re
import sys
import zipfile
from pathlib import Path

import pandas as pd

sys.path.insert(0, str(Path(__file__).parent))
from common import REF, generic_key, medicine_key_index, norm_text, write_output  # noqa: E402

STRENGTH = re.compile(r"\d")


def top_groups(text):
    """หาวงเล็บชั้นนอกสุดทั้งหมด → [(start, end, inner)]"""
    out, depth, start = [], 0, None
    for i, ch in enumerate(text):
        if ch == "(":
            if depth == 0:
                start = i
            depth += 1
        elif ch == ")" and depth:
            depth -= 1
            if depth == 0:
                out.append((start, i, text[start + 1:i]))
    return out


def parse_fsn(fsn):
    """'SARA (THAI NAKORN PATANA) (paracetamol 500 mg) tablet, 1 tablet' → ('SARA', 'paracetamol', 'THAI NAKORN PATANA')"""
    fsn = str(fsn or "").strip()
    groups = top_groups(fsn)
    if not groups:
        return None
    trade = fsn[:groups[0][0]].strip(" ,")
    # TP/TPU มีชื่อการค้าก่อนวงเล็บ + (ผู้ผลิต) + (ตัวยา ความแรง); GP ไม่มีชื่อการค้า
    if not trade or len(groups) < 2 and not re.search(r"[A-Z฀-๿]{2,}", trade):
        return None
    ingr = next((g[2] for g in reversed(groups) if STRENGTH.search(g[2])), groups[-1][2])
    names = []
    for part in re.split(r"\s+\+\s+|\s*\+\s*", ingr):
        m = re.match(r"^\s*([^\d]+?)\s*(?:\d|$)", part)
        name = (m.group(1) if m else part).strip(" ,;")
        if name:
            names.append(name)
    if not names:
        return None
    maker = groups[0][2].strip() if len(groups) >= 2 and groups[0][2] != ingr else ""
    return trade, " + ".join(names), maker


def iter_tables(src):
    """อ่านทุกตาราง (xls/xlsx/csv/txt) จากไฟล์ ZIP, โฟลเดอร์ หรือไฟล์เดียว"""
    def read(name, data):
        low = name.lower()
        try:
            if low.endswith((".xls", ".xlsx")):
                for sheet, df in pd.read_excel(io.BytesIO(data), sheet_name=None, dtype=str).items():
                    yield f"{name}:{sheet}", df
            elif low.endswith((".csv", ".txt")):
                text = data.decode("utf-8-sig", errors="replace")
                sep = "|" if text.count("|") > text.count(",") else ","
                yield name, pd.read_csv(io.StringIO(text), sep=sep, dtype=str)
        except ImportError as e:
            sys.exit(f"อ่าน {name} ไม่ได้: {e}\nติดตั้งเพิ่ม: pip install openpyxl xlrd")
        except Exception as e:  # ไฟล์อื่นในชุด (เช่น PDF คู่มือ) ข้ามไป
            print(f"  ข้าม {name}: {e}")

    src = Path(src)
    if src.suffix.lower() == ".zip":
        with zipfile.ZipFile(src) as z:
            for info in z.infolist():
                if not info.is_dir():
                    yield from read(info.filename, z.read(info))
    elif src.is_dir():
        for p in sorted(src.rglob("*")):
            if p.is_file():
                yield from read(str(p.relative_to(src)), p.read_bytes())
    else:
        yield from read(src.name, src.read_bytes())


def find_col(df, *patterns):
    for c in df.columns:
        if any(re.search(p, str(c), re.I) for p in patterns):
            return c
    return None


def main():
    if len(sys.argv) > 1:
        src = Path(sys.argv[1])
    else:
        found = sorted((REF / "source").glob("TMT*.zip"))
        if not found:
            sys.exit("ไม่พบไฟล์ TMT — ใส่ path ไฟล์ ZIP: python scripts/ref/import_tmt.py <ไฟล์.zip>")
        src = found[-1]
    print(f"อ่าน TMT จาก {src}")
    release = re.search(r"TMTRF\d{8}", src.name)
    med_idx = medicine_key_index()

    items, seen = [], set()
    tables = 0
    for name, df in iter_tables(src):
        fsn_col = find_col(df, r"^fsn$", r"fsn", r"fully.?specified")
        if fsn_col is None:
            continue
        # ใช้เฉพาะไฟล์ระดับชื่อการค้า (TP/TPU) — ไฟล์ GP/VTM/SUBS ไม่มีชื่อการค้า parse_fsn จะคืน None เอง
        id_col = find_col(df, r"^tpuid$", r"^tpid$", r"tmtid", r"id$")
        tables += 1
        n_before = len(items)
        for _, row in df.iterrows():
            parsed = parse_fsn(row.get(fsn_col))
            if not parsed:
                continue
            trade, generic, maker = parsed
            key = generic_key(generic)
            dedupe = (norm_text(trade), key)
            if not key or dedupe in seen or len(trade) < 2:
                continue
            seen.add(dedupe)
            ours = med_idx.get(key)
            items.append({
                "alias": trade.title() if trade.isupper() else trade,
                "generic": ours or generic,
                "matched": bool(ours),
                "kind": "trade",
                "lang": "th" if re.search(r"[฀-๿]", trade) else "en",
                "maker": maker.title() if maker.isupper() else maker,
                "ref": str(row.get(id_col) or "") if id_col else "",
            })
        print(f"  {name}: ได้ชื่อการค้า {len(items) - n_before:,} ชื่อ")
    if not tables:
        sys.exit("ไม่พบตารางที่มีคอลัมน์ FSN — ตรวจว่าเป็นไฟล์ TMT Release File")
    matched = sum(1 for i in items if i["matched"])
    print(f"รวม {len(items):,} ชื่อการค้า (ตรงกับยาในบัญชียาหลัก {matched:,})")
    write_output("aliases_tmt.json", "tmt", "TMT บัญชีข้อมูลยาและรหัสยามาตรฐานไทย (สวรส.)",
                 "https://opendata.hsri.or.th", items, "aliases",
                 {"release": release.group(0) if release else src.name})


if __name__ == "__main__":
    main()