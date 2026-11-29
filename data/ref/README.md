# ข้อมูลอ้างอิงยา (data/ref)

โฟลเดอร์นี้เก็บข้อมูลยาจากแหล่งทางการ เพื่อลดการพึ่ง AI
server โหลดไฟล์ `*.json` ในโฟลเดอร์นี้อัตโนมัติตอนเริ่มทำงาน ถ้าไฟล์เปลี่ยนก็จะโหลดใหม่
ไฟล์เหล่านี้สร้างด้วยสคริปต์ใน `scripts/ref/` แล้ว commit ขึ้น GitHub ได้เลย

| ไฟล์ | แหล่ง | ส่วนที่นำมาใช้ | ใช้ในแอปตรงไหน |
|---|---|---|---|
| `aliases_tmt.json` | TMT บัญชีข้อมูลยาและรหัสยามาตรฐานไทย (สวรส.) | ชื่อการค้าที่ขายในไทย (TP/TPU) → ตัวยาสำคัญ, ผู้ผลิต, รหัส TMT | สแกนกล่องยาที่มีแต่ชื่อการค้า, แนะนำชื่อตอนพิมพ์, ค้นหายา, ตรวจยาซ้ำ, เตือนแพ้ยา, การ์ด "ชื่อการค้า" |
| `aliases_fda_th.json` | อย. รายการเอกสารกำกับยาสำหรับประชาชน | ชื่อการค้าไทย/อังกฤษ, ชื่อสามัญ, เลขทะเบียน, ผู้รับอนุญาต | เหมือน TMT (และรู้จักชื่อการค้าภาษาไทย เช่น "ซาร่า") |
| `aliases_fda_reg.json` | อย. ทะเบียนตำรับยา (Web Service บน data.go.th) | ชื่อการค้าไทย/อังกฤษ, ตัวยาสำคัญ, เลขทะเบียน | เหมือน TMT |
| `aliases_rxnorm.json` | RxNorm (NLM สหรัฐฯ) | ชื่อสากล/ชื่อพ้อง (Acetaminophen = Paracetamol), ชื่อการค้าต่างประเทศ, RxCUI | สแกนฉลากภาษาอังกฤษ/ยานำเข้า, การ์ด "ชื่อพ้อง/ชื่อสากล" |
| `docs_fda_pil.json` | อย. เอกสารกำกับยาสำหรับประชาชน (PDF ภาษาไทย) | ยานี้คือยาอะไร, ห้ามใช้, ข้อควรระวัง, วิธีใช้, ลืมใช้ยา, ใช้เกินขนาด, อันตรายจากยา, การเก็บรักษา | หน้ารายละเอียดยา: **แสดงข้อความจากเอกสารตรง ๆ ไม่ผ่าน AI** (ป้ายสีเขียว "อย.") |
| `docs_openfda.json` | openFDA Drug Label (FDA สหรัฐฯ) | boxed warning, indications, dosage, contraindications, warnings, adverse reactions, interactions, pregnancy, overdosage, storage | หน้ารายละเอียดยา: AI แปล/สรุปเป็นภาษาไทยจากเอกสารนี้เท่านั้น (ป้ายสีฟ้า) + ดูข้อความต้นฉบับและลิงก์ DailyMed ได้ |

ข้อมูลที่มีอยู่ในแอปแล้วและถูกใช้ร่วมกัน:
- บัญชียาหลักแห่งชาติ (`data/medicines.json`) และชื่อในวงเล็บที่เป็นชื่อพ้อง เช่น `Aciclovir (Acyclovir)`
- พจนานุกรมชื่อไทยของแอป (`server/thaiDrugNames.js`)

## ลำดับความน่าเชื่อถือในหน้ารายละเอียดยา
1. เอกสาร อย. ภาษาไทย แสดงตามเอกสาร (ป้าย **อย.**)
2. บัญชียาหลัก / TMT (ป้าย **บัญชียาหลัก**, **TMT**)
3. เอกสาร FDA สหรัฐฯ แปลโดย AI (ป้าย **FDA สหรัฐฯ · แปลโดย AI**)
4. ไม่มีเอกสาร ใช้ AI สรุป (ป้าย **สรุปโดย AI**)

## วิธีดึงข้อมูล (ทำบนคอมพิวเตอร์ของเรา ไม่ต้องทำบน Railway)

```
pip install -r scripts/ref/requirements.txt
python scripts/ref/run_all.py
```

หรือรันทีละแหล่งก็ได้ (คำสั่งอยู่ในหัวไฟล์ของแต่ละสคริปต์)

| แหล่ง | สิ่งที่ต้องเตรียม | คำสั่ง |
|---|---|---|
| RxNorm | ไม่ต้องเตรียม (ฟรี ไม่ต้องมี key) | `python scripts/ref/fetch_rxnorm.py` |
| openFDA | ไม่ต้องเตรียม (ถ้าจะดึงเกิน 1,000 ครั้งต่อวัน ให้ขอ key ฟรีแล้วตั้ง `OPENFDA_API_KEY`) | `python scripts/ref/fetch_openfda.py` |
| TMT | สมัครสมาชิกที่ opendata.hsri.or.th แล้วดาวน์โหลด "TMT Release File" (ZIP) มาวางที่ `data/ref/source/` | `python scripts/ref/import_tmt.py data/ref/source/TMTRF....zip` |
| อย. รายการ PIL | ไม่ต้องเตรียม ถ้าเว็บบล็อก ให้เปิดหน้าเว็บแล้วกด Ctrl+S บันทึกไว้ที่ `data/ref/source/pil_pages/` | `python scripts/ref/fetch_fda_th.py listing` |
| อย. PDF | ใช้คำสั่ง `download` หรือดาวน์โหลด PDF เองจาก drug.fda.moph.go.th/drug-information มาวางที่ `data/ref/source/pil/` โดยตั้งชื่อไฟล์ขึ้นต้นด้วยชื่อสามัญ เช่น `Paracetamol.pdf` | `python scripts/ref/fetch_fda_th.py parse --dump` |
| อย. ทะเบียนตำรับยา | อีเมลขอข้อมูลที่ itcenter@fda.moph.go.th แล้ววางไฟล์ที่ได้ไว้ที่ `data/ref/source/drug_reg.xml` (หรือ .csv/.xlsx) | `python scripts/ref/import_fda_registry.py data/ref/source/drug_reg.xml` |

เสร็จแล้วให้รีสตาร์ท `npm start` จากนั้น `git add data/ref` และ push ขึ้น GitHub
ไฟล์ต้นทางใน `data/ref/source/` และ `data/ref/cache/` ไม่ถูก commit (อยู่ใน .gitignore)

## ข้อกำหนดการใช้ข้อมูล
- **RxNorm:** ใช้ฟรี แต่ห้ามส่งเกิน 20 request ต่อวินาที และห้ามใช้ชื่อหรือโลโก้ NLM ในแอป
- **openFDA:** ใช้ฟรี (ข้อมูลรัฐบาลสหรัฐฯ) แต่ต้องระบุว่าไม่ใช่คำแนะนำทางการแพทย์
- **TMT:** สัญญาอนุญาต Open Data Common ต้องสมัครสมาชิกก่อนดาวน์โหลด
- **อย.:** เป็นเอกสารเผยแพร่ของหน่วยงานรัฐ ให้แสดงที่มาและลิงก์ไปเอกสารต้นฉบับทุกครั้ง (แอปทำให้แล้ว)