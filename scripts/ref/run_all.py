"""
รันการดึงข้อมูลอ้างอิงทุกแหล่งที่พร้อม (ข้ามแหล่งที่ยังไม่มีไฟล์ต้นทาง)
  python scripts/ref/run_all.py

ลำดับ:
  1) RxNorm  (ออนไลน์ ฟรี)                         → aliases_rxnorm.json
  2) openFDA (ออนไลน์ ฟรี ใช้ผลจากข้อ 1)            → docs_openfda.json
  3) TMT     (ไฟล์ ZIP ใน data/ref/source/)         → aliases_tmt.json
  4) อย. รายการ PIL (ออนไลน์ หรือหน้าเว็บที่บันทึกไว้ใน data/ref/source/pil_pages/) → aliases_fda_th.json
  5) อย. PDF เอกสารกำกับยา (data/ref/source/pil/*.pdf) → docs_fda_pil.json
  6) อย. ทะเบียนตำรับยา (ไฟล์ drug_reg.* ใน data/ref/source/) → aliases_fda_reg.json
เสร็จแล้วรีสตาร์ท server (npm start) แอปจะโหลดข้อมูลใหม่อัตโนมัติ
"""
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).parent
SRC = HERE.parents[1] / "data" / "ref" / "source"


def run(*args):
    print(f"\n=== {' '.join(args)} ===")
    r = subprocess.run([sys.executable, str(HERE / args[0]), *args[1:]])
    if r.returncode:
        print(f"  (ขั้นนี้ไม่สำเร็จ ข้ามไปขั้นถัดไป)")


def main():
    run("fetch_rxnorm.py")
    run("fetch_openfda.py")
    tmt = sorted(SRC.glob("TMT*.zip"))
    run("import_tmt.py", str(tmt[-1])) if tmt else print("\n(ข้าม TMT: ยังไม่มีไฟล์ data/ref/source/TMTRF*.zip)")
    pages = SRC / "pil_pages"
    if pages.exists() and any(pages.glob("*.htm*")):
        run("fetch_fda_th.py", "listing", "--html-dir", str(pages))
    else:
        run("fetch_fda_th.py", "listing")
    if any((SRC / "pil").glob("*.pdf")) if (SRC / "pil").exists() else False:
        run("fetch_fda_th.py", "parse")
    else:
        print("\n(ข้าม PDF อย.: ยังไม่มีไฟล์ใน data/ref/source/pil/ — รัน fetch_fda_th.py download หรือวาง PDF เอง)")
    reg = sorted(p for p in SRC.glob("drug_reg.*") if p.suffix.lower() in (".xml", ".csv", ".xlsx", ".xls", ".json"))
    run("import_fda_registry.py", str(reg[-1])) if reg else print("\n(ข้ามทะเบียนตำรับยา: ยังไม่มีไฟล์ data/ref/source/drug_reg.*)")
    print("\nเสร็จแล้ว → รีสตาร์ท server (npm start) หรือรัน npm run reload-ref")


if __name__ == "__main__":
    main()