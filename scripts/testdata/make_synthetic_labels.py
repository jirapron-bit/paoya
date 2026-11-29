"""
สร้างชุดรูปฉลากยาจำลองพร้อมเฉลย สำหรับทดสอบความแม่นยำการสแกน (ใช้กับหน้า /eval.html หรือ benchmark_ocr.py)

ทำไมต้องจำลอง: รูปฉลากยาไทยพร้อมเฉลยที่เปิดให้ใช้ฟรียังไม่มี ชุดนี้ช่วยวัด "ขั้น OCR + จับคู่ชื่อยา"
ได้ซ้ำ ๆ แบบควบคุมตัวแปร (ความเบลอ ขนาดตัวอักษร การตัดขอบ) — แต่ไม่ใช่รูปถ่ายจริง ผลจะดีกว่าของจริง
ควรใช้คู่กับรูปถ่ายจริง (ดู download_dailymed.py, download_italian_otc.py และรูปที่ถ่ายเอง)

กลุ่ม (ตรงกับหน้า /eval.html):
  A ฉลากชัด                       — ชื่อสามัญ + ความแรง + ผู้ผลิต
  B เบลอ/ตัวเล็ก/เอียง/มีเงา         — ฉลากเดียวกับ A แต่ทำให้ภาพแย่ลงแบบสุ่ม
  C ชื่อการค้าตัวใหญ่ ชื่อสามัญตัวเล็ก  — แบบกล่องยาทั่วไป (ส่วน C-brand-only = มีแต่ชื่อการค้า)
  D ข้อมูลไม่ครบ                    — ภาพถูกตัด เห็นชื่อยาแค่บางส่วน
  E ไม่ใช่ยา                        — ฉลากอาหาร/ของใช้ (ควรตอบว่าไม่พบยา)

วิธีรัน:
  pip install pillow
  python scripts/testdata/make_synthetic_labels.py --out test-images/synthetic --per-group 60
ผลลัพธ์: รูป .jpg + ground_truth.csv (file, group, drug_name, label_text)
"""
import argparse
import csv
import json
import random
import re
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[2]
FONTS = {
    "bold": "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "regular": "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "serif": "/usr/share/fonts/truetype/dejavu/DejaVuSerifCondensed-Bold.ttf",
    "narrow": "/usr/share/fonts/truetype/liberation/LiberationSansNarrow-Bold.ttf",
    "thai": "/usr/share/fonts/truetype/freefont/FreeSerif.ttf",
}
# Windows: ใช้ฟอนต์ของระบบแทนถ้าไม่มีฟอนต์ข้างบน
WIN_FONTS = {"bold": "arialbd.ttf", "regular": "arial.ttf", "serif": "georgiab.ttf", "narrow": "arialnb.ttf", "thai": "tahoma.ttf"}

# ชื่อการค้าที่รู้จักกันทั่วไป (ใช้เป็น "ข้อความบนกล่อง" ในกลุ่ม C — เฉลยยังเป็นชื่อสามัญ)
BRANDS = {
    "Paracetamol": ["TYLENOL", "SARA", "PANADOL"], "Amlodipine": ["NORVASC", "AMLOPINE"], "Metformin": ["GLUCOPHAGE"],
    "Simvastatin": ["ZOCOR"], "Atorvastatin": ["LIPITOR"], "Losartan": ["COZAAR"], "Omeprazole": ["LOSEC", "MIRACID"],
    "Cetirizine": ["ZYRTEC"], "Salbutamol": ["VENTOLIN"], "Amoxicillin": ["AMOXIL"], "Ibuprofen": ["BRUFEN", "NUROFEN"],
    "Enalapril": ["RENITEC"], "Glipizide": ["MINIDIAB"], "Aspirin": ["ASPENT"], "Clopidogrel": ["PLAVIX"],
    "Warfarin": ["ORFARIN"], "Furosemide": ["LASIX"], "Diclofenac": ["VOLTAREN"], "Loratadine": ["CLARITYNE"],
    "Hydrochlorothiazide": ["DICHLOTRIDE"], "Atenolol": ["TENORMIN"], "Prednisolone": ["DELTA-CORTEF"],
}
MAKERS = ["GPO Thailand", "Siam Pharmaceutical Co., Ltd.", "Berlin Pharmaceutical Industry", "Thai Nakorn Patana",
          "Pharmasant Laboratories", "T.O. Chemicals (1979) Ltd.", "Atlantic Laboratories", "Biolab Co., Ltd."]
FORMS = [("Tablets", ["10", "20", "28", "100"], "tablets"), ("Film-coated Tablets", ["10", "30"], "tablets"),
         ("Capsules", ["10", "20", "100"], "capsules")]
STRENGTHS = ["5 mg", "10 mg", "20 mg", "25 mg", "50 mg", "100 mg", "250 mg", "400 mg", "500 mg"]
THAI_LINES = ["ยาเม็ด รับประทานครั้งละ 1 เม็ด", "ยาอันตราย อ่านคำเตือนในเอกสารกำกับยา", "เก็บยาให้พ้นมือเด็ก",
              "ใช้ตามแพทย์สั่ง", "ทะเบียนยาเลขที่ 1A 123/45"]
NEGATIVES = [
    ("CHOCOLATE COOKIES", ["Net wt. 120 g", "Ingredients: wheat flour, sugar, cocoa", "Best before 12/2027"]),
    ("INSTANT NOODLES", ["Tom Yum Shrimp Flavour", "Net wt. 55 g", "Contains: wheat, shrimp, soy"]),
    ("GREEN TEA", ["Honey Lemon", "500 ml", "Sugar 12 g per bottle"]),
    ("BODY LOTION", ["Vitamin E + Aloe Vera", "200 ml", "For external use, apply daily"]),
    ("SHAMPOO", ["Anti-dandruff", "Zinc formula", "340 ml"]),
    ("TOOTHPASTE", ["Fresh Mint", "Fluoride toothpaste 160 g", "Do not swallow"]),
    ("POTATO CHIPS", ["Original Salted", "Net wt. 75 g", "Contains vegetable oil"]),
    ("FISH SAUCE", ["Premium grade", "700 ml", "Anchovy extract, salt, sugar"]),
    ("DISHWASHING LIQUID", ["Lemon", "550 ml", "Keep out of reach of children"]),
    ("SOY MILK", ["Original", "300 ml UHT", "Soybean 14%, sugar, salt"]),
    ("COFFEE 3IN1", ["Rich aroma", "27 sachets x 15 g", "Sugar, creamer, instant coffee"]),
    ("HAND SANITIZER", ["Alcohol 70%", "Gel 50 ml", "For external use only"]),
]


def font(kind, size):
    for path in (FONTS[kind], WIN_FONTS[kind]):
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    return ImageFont.load_default()


def display_name(generic):
    """ชื่อที่พิมพ์บนฉลาก: ตัดวงเล็บ เช่น 'Paracetamol (Acetaminophen)' → 'Paracetamol'"""
    return re.sub(r"\s*\([^)]*\)", "", generic).strip()


def pick_drugs(n, rng):
    rows = json.loads((ROOT / "data" / "medicines.json").read_text(encoding="utf-8"))
    names = sorted({r["generic_name"] for r in rows
                    if "+" not in r["generic_name"] and len(display_name(r["generic_name"])) <= 34
                    and re.match(r"^[A-Za-z][A-Za-z \-]+$", display_name(r["generic_name"]))})
    # ใส่ยาที่ผู้สูงอายุใช้บ่อยก่อน แล้วสุ่มส่วนที่เหลือ
    common = [g for g in names if display_name(g).split()[0] in BRANDS]
    rest = [g for g in names if g not in common]
    rng.shuffle(rest)
    return (common + rest)[:n]


def draw_label(lines, size=(1000, 640), bg=None, accent=None, rng=None):
    """lines = [(text, font_kind, size, color)] วาดเรียงจากบนลงล่าง"""
    bg = bg or rng.choice(["#FFFFFF", "#F7F9FC", "#FFFDF5", "#F2F7F2"])
    accent = accent or rng.choice(["#1E5AA8", "#C62828", "#2E7D32", "#6A1B9A", "#EF6C00"])
    img = Image.new("RGB", size, bg)
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, size[0], 70], fill=accent)            # แถบสีหัวกล่อง
    d.rectangle([0, size[1] - 40, size[0], size[1]], fill=accent)
    y = 100
    for text, kind, fsize, color in lines:
        f = font(kind, fsize)
        w = d.textlength(text, font=f)
        x = max(30, (size[0] - w) / 2) if fsize >= 40 else 50
        d.text((x, y), text, font=f, fill=color if color != "accent" else accent)
        y += int(fsize * 1.35)
    return img


def degrade(img, rng):
    """ทำให้ภาพแย่ลงแบบที่เจอตอนถ่ายจริง: เบลอ ตัวเล็ก/ความละเอียดต่ำ เอียง มีเงา JPEG แตก"""
    kinds = rng.sample(["blur", "small", "rotate", "shadow", "noise", "jpeg"], k=rng.randint(2, 3))
    if "rotate" in kinds:
        img = img.rotate(rng.uniform(-12, 12), expand=True, fillcolor=(90, 90, 90))
    if "blur" in kinds:
        img = img.filter(ImageFilter.GaussianBlur(rng.uniform(1.6, 2.6)))
    if "small" in kinds:
        s = rng.uniform(0.32, 0.45)
        img = img.resize((int(img.width * s), int(img.height * s)), Image.BILINEAR)
    if "shadow" in kinds:
        shade = Image.new("L", img.size, 0)
        sd = ImageDraw.Draw(shade)
        x0 = rng.randint(0, img.width // 2)
        sd.polygon([(x0, 0), (img.width, 0), (img.width, img.height), (x0 + img.width // 4, img.height)], fill=110)
        img = Image.composite(Image.new("RGB", img.size, (40, 40, 40)), img, shade.filter(ImageFilter.GaussianBlur(30)))
    if "noise" in kinds:
        px = img.load()
        for _ in range(img.width * img.height // 25):
            x, y = rng.randrange(img.width), rng.randrange(img.height)
            v = rng.randint(0, 255)
            px[x, y] = (v, v, v)
    return img, kinds


def crop_partial(img, rng):
    """เห็นแค่บางส่วน: ตัดซ้าย/ขวาของภาพทิ้ง (ชื่อยาขาดบางตัวอักษร)"""
    w, h = img.size
    if rng.random() < 0.5:
        return img.crop((int(w * rng.uniform(0.15, 0.28)), 0, w, h)), "crop-left"
    return img.crop((0, 0, int(w * rng.uniform(0.62, 0.78)), h)), "crop-right"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default=str(ROOT / "test-images" / "synthetic"))
    ap.add_argument("--per-group", type=int, default=60)
    ap.add_argument("--seed", type=int, default=314)
    args = ap.parse_args()
    rng = random.Random(args.seed)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    n = args.per_group
    drugs = pick_drugs(n, rng)
    rows = []

    def label_for(generic):
        name = display_name(generic)
        strength = rng.choice(STRENGTHS)
        form, packs, unit = rng.choice(FORMS)
        maker = rng.choice(MAKERS)
        lines = [
            (name.upper() if rng.random() < 0.6 else name, rng.choice(["bold", "serif", "narrow"]), rng.choice([52, 60, 68]), "#111111"),
            (f"{strength} {form}", "regular", 34, "accent"),
            (f"{rng.choice(packs)} {unit}", "regular", 28, "#333333"),
            (f"Manufactured by {maker}", "regular", 24, "#444444"),
        ]
        text = "\n".join(t for t, *_ in lines)
        if rng.random() < 0.5:
            th = rng.choice(THAI_LINES)
            lines.append((th, "thai", 30, "#333333"))
        return lines, text

    def save(img, group, idx, drug, text, note):
        fname = f"{group}{idx:03d}.jpg"
        img.convert("RGB").save(out / fname, "JPEG", quality=rng.choice([70, 80, 90]))
        rows.append({"file": fname, "group": group[0], "drug_name": drug, "label_text": text, "note": note})

    # A: ชัด / B: แย่ลง (ฉลากชุดเดียวกัน)
    for i, g in enumerate(drugs, 1):
        lines, text = label_for(g)
        base = draw_label(lines, rng=rng)
        save(base, "A", i, g, text, "clean")
        img, kinds = degrade(base, rng)
        save(img, "B", i, g, text, "+".join(kinds))
    # C: ชื่อการค้าตัวใหญ่ + ชื่อสามัญตัวเล็ก (และบางส่วนมีแต่ชื่อการค้า)
    brand_pool = [(g, b) for g in drugs for b in BRANDS.get(display_name(g).split()[0], [])]
    rng.shuffle(brand_pool)
    for i in range(1, n + 1):
        g, brand = brand_pool[(i - 1) % len(brand_pool)]
        name = display_name(g)
        strength = rng.choice(STRENGTHS)
        brand_only = i > int(n * 0.75)
        lines = [(brand, rng.choice(["bold", "serif"]), 76, "accent")]
        if not brand_only:
            lines.append((f"{name} {strength}", "regular", rng.choice([22, 26, 30]), "#222222"))
        lines += [(f"{rng.choice(['10', '30'])} tablets", "regular", 26, "#333333"), (f"Manufactured by {rng.choice(MAKERS)}", "regular", 22, "#555555")]
        text = "\n".join(t for t, *_ in lines)
        img = draw_label(lines, rng=rng)
        if rng.random() < 0.4:
            img, _ = degrade(img, rng)
        save(img, "C", i, g, text, "brand-only" if brand_only else "brand+generic")
    # D: ตัดขอบ เห็นชื่อยาไม่ครบ
    for i, g in enumerate(drugs, 1):
        lines, text = label_for(g)
        img, how = crop_partial(draw_label(lines, rng=rng), rng)
        save(img, "D", i, g, text, how)
    # E: ไม่ใช่ยา
    for i in range(1, n + 1):
        title, extra = NEGATIVES[(i - 1) % len(NEGATIVES)]
        lines = [(title, rng.choice(["bold", "serif", "narrow"]), 60, "#111111")] + [(t, "regular", 28, "#333333") for t in extra]
        text = "\n".join(t for t, *_ in lines)
        img = draw_label(lines, rng=rng)
        if rng.random() < 0.4:
            img, _ = degrade(img, rng)
        save(img, "E", i, "", text, "non-drug")

    with open(out / "ground_truth.csv", "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=["file", "group", "drug_name", "label_text", "note"])
        w.writeheader()
        w.writerows(rows)
    print(f"สร้าง {len(rows)} รูป → {out}  (เฉลย: ground_truth.csv)")


if __name__ == "__main__":
    main()