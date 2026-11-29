// ส่งอีเมล (ลิงก์ตั้งรหัสผ่านใหม่) ผ่านบริการอีเมลแบบ HTTPS API — ไม่ต้องติดตั้งแพ็กเกจเพิ่ม
// หมายเหตุ: Railway แผน Free/Trial/Hobby ปิดการส่งแบบ SMTP (Gmail SMTP ใช้ไม่ได้) ต้องใช้บริการแบบ API เท่านั้น
//
// ทาง 1 (แนะนำ ไม่ต้องมีโดเมน): Brevo  https://www.brevo.com  ฟรีวันละ 300 ฉบับ
//   BREVO_API_KEY=xkeysib-...
//   EMAIL_FROM=เป๋ายา <อีเมลที่ยืนยันใน Brevo แล้ว เช่น yourname@gmail.com>
// ทาง 2 (ต้องมีโดเมนของตัวเอง): Resend  https://resend.com
//   RESEND_API_KEY=re_...
//   EMAIL_FROM=เป๋ายา <no-reply@โดเมนของคุณ>
//   (ถ้าใช้ onboarding@resend.dev จะส่งได้เฉพาะอีเมลเจ้าของบัญชี Resend เท่านั้น)

function provider() {
  if (!process.env.EMAIL_FROM) return null;
  if (process.env.BREVO_API_KEY) return 'brevo';
  if (process.env.RESEND_API_KEY) return 'resend';
  return null;
}
const isEmailConfigured = () => Boolean(provider());

// "เป๋ายา <me@gmail.com>" → { name: 'เป๋ายา', email: 'me@gmail.com' }
function parseFrom(from) {
  const m = String(from).match(/^\s*(.*?)\s*<\s*([^>]+)\s*>\s*$/);
  return m ? { name: m[1].replace(/^"|"$/g, '') || 'เป๋ายา', email: m[2] } : { name: 'เป๋ายา', email: String(from).trim() };
}

function emailInfo() {
  const p = provider();
  return { enabled: Boolean(p), provider: p, from: p ? parseFrom(process.env.EMAIL_FROM).email : null };
}

async function post(url, headers, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`${res.status} ${detail}`);
  }
}

// คืน true ถ้าส่งสำเร็จ / false ถ้ายังไม่ได้ตั้งค่า หรือส่งไม่ได้ (ดูสาเหตุใน log)
async function sendEmail({ to, subject, html, text }) {
  const p = provider();
  if (!p) return false;
  const from = parseFrom(process.env.EMAIL_FROM);
  try {
    if (p === 'brevo') {
      await post('https://api.brevo.com/v3/smtp/email', { 'api-key': process.env.BREVO_API_KEY }, {
        sender: from, to: [{ email: to }], subject, htmlContent: html, textContent: text,
      });
    } else {
      await post('https://api.resend.com/emails', { Authorization: `Bearer ${process.env.RESEND_API_KEY}` }, {
        from: `${from.name} <${from.email}>`, to: [to], subject, html, text,
      });
    }
    return true;
  } catch (err) {
    console.error(`ส่งอีเมลไม่สำเร็จ (${p}):`, err.message);
    return false;
  }
}

module.exports = { sendEmail, isEmailConfigured, emailInfo };