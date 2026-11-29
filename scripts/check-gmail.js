// ทดสอบส่งอีเมล: npm run check-email -- อีเมลปลายทาง@example.com
require('dotenv').config();
const { sendEmail, emailInfo } = require('../server/email');

(async () => {
  const to = process.argv[2];
  const info = emailInfo();
  if (!info.enabled) {
    console.log('✗ ยังไม่ได้ตั้งค่าการส่งอีเมล: ใส่ BREVO_API_KEY (หรือ RESEND_API_KEY) และ EMAIL_FROM ในไฟล์ .env');
    process.exit(1);
  }
  console.log(`บริการอีเมล: ${info.provider}  ผู้ส่ง: ${info.from}`);
  if (!to) { console.log('ใส่อีเมลปลายทางด้วย เช่น  npm run check-email -- you@gmail.com'); process.exit(1); }
  const ok = await sendEmail({
    to,
    subject: 'ทดสอบส่งอีเมล - เป๋ายา',
    text: 'ถ้าคุณได้รับอีเมลนี้ แปลว่าระบบส่งอีเมลรีเซ็ตรหัสผ่านของเป๋ายาใช้งานได้แล้ว',
    html: '<p>ถ้าคุณได้รับอีเมลนี้ แปลว่าระบบส่งอีเมลรีเซ็ตรหัสผ่านของ<b>เป๋ายา</b>ใช้งานได้แล้ว</p>',
  });
  console.log(ok ? `✓ ส่งแล้ว ไปดูที่กล่องจดหมายของ ${to} (ถ้าไม่เจอ ดูในโฟลเดอร์สแปม/จดหมายขยะ)` : '✗ ส่งไม่สำเร็จ ดูข้อความผิดพลาดด้านบน');
  process.exit(ok ? 0 : 1);
})();