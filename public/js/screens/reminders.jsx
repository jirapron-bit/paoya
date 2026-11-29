// เตือนกินยา: รายการยาวันนี้ (หน้าแรก) + ตัวเตือนเมื่อถึงเวลา (เสียง สั่น อ่านออกเสียง แจ้งเตือนของระบบ)

// โหลดรายการยาที่ต้องกินวันนี้ และโหลดใหม่เมื่อมีการเปลี่ยนแปลง / ทุก 5 นาที / ข้ามวัน
function useTodayDoses(enabled = true) {
  const [state, setState] = useState({ date: todayISO(), doses: [], loading: true });
  const load = useCallback(async () => {
    const date = todayISO();
    try {
      const data = await api.get(`/meds/today?date=${date}`);
      setState({ date, doses: data.doses, loading: false });
    } catch {
      setState((s) => ({ ...s, loading: false }));
    }
  }, []);
  useEffect(() => {
    if (!enabled) return undefined;
    load();
    const onChange = () => load();
    window.addEventListener('paoya:doses-changed', onChange);
    const timer = setInterval(() => { if (todayISO() !== state.date) load(); }, 60 * 1000);
    const refresh = setInterval(load, 5 * 60 * 1000);
    return () => { window.removeEventListener('paoya:doses-changed', onChange); clearInterval(timer); clearInterval(refresh); };
  }, [enabled, load, state.date]);
  return { ...state, reload: load };
}

async function markDose(dose, status, date = todayISO()) {
  try {
    if (status === 'pending') await api.del(`/meds/${dose.medId}/doses`, { date, time: dose.time });
    else await api.post(`/meds/${dose.medId}/doses`, { date, time: dose.time, status });
    window.dispatchEvent(new Event('paoya:doses-changed'));
    return true;
  } catch (err) {
    toast(err.message, 'error');
    return false;
  }
}

const doseText = (d) => `${d.commonName ? `${d.commonName} (${d.name})` : d.name}${d.dosage ? ` ${d.dosage}` : ''} ${d.amount} เม็ด`;

// ---------- การ์ด "ยาวันนี้" ในหน้าแรก ----------
function TodayDosesCard({ go }) {
  const { doses, loading } = useTodayDoses();
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 60 * 1000); return () => clearInterval(t); }, []);

  if (loading) return null;
  if (!doses.length) {
    return (
      <button onClick={() => go('mymeds', { tab: 'meds' })}
        className="w-full text-left bg-white border border-dashed border-green-300 rounded-2xl p-3.5 flex items-center gap-3">
        <div className="p-2 bg-green-50 text-[#2D7A4C] rounded-xl"><Icon name="alarm" /></div>
        <div className="flex-1">
          <p className="font-bold text-sm text-gray-800">ตั้งเวลาเตือนกินยา</p>
          <p className="text-xs text-gray-500">เลือกเวลา เช้า กลางวัน เย็น ก่อนนอน ให้แอปเตือนและนับยาให้</p>
        </div>
        <Icon name="chevron-right" className="w-4 h-4 text-gray-400" />
      </button>
    );
  }

  const now = minutesOf(nowHHMM());
  const taken = doses.filter((d) => d.status === 'taken').length;
  const pending = doses.filter((d) => d.status === 'pending');
  const overdue = pending.filter((d) => now > minutesOf(d.time) + 30).length;
  const pct = Math.round((taken / doses.length) * 100);
  const alert = pending.length > 0; // ยังมียาที่ต้องกิน → การ์ดสีแดงเตือน
  const theme = alert
    ? { border: '#FCA5A5', head: '#FEF2F2', title: '#B91C1C', ring: '#DC2626', track: '#FECACA' }
    : { border: '#BBF7D0', head: '#F0FDF4', title: '#004D25', ring: '#388E3C', track: '#DCFCE7' };
  const groups = [...new Set(doses.map((d) => d.time))].map((time) => ({ time, items: doses.filter((d) => d.time === time) }));
  const summaryForSpeech = () => {
    if (!pending.length) return 'วันนี้กินยาครบทุกมื้อแล้ว เยี่ยมมาก';
    return `ยาที่ยังไม่ได้กินวันนี้ ${pending.map((d) => `เวลา ${d.time} ${doseText(d)}`).join(' ')}`;
  };

  return (
    <div className="bg-white rounded-2xl overflow-hidden shadow-sm" style={{ border: `1.5px solid ${theme.border}` }}>
      <div className="px-4 py-3 flex items-center justify-between gap-2" style={{ background: theme.head }}>
        <div className="min-w-0">
          <p className="font-bold text-sm flex items-center gap-1.5" style={{ color: theme.title }}>
            <Icon name={alert ? 'bell-ring' : 'check-circle'} className={`w-4 h-4 ${alert ? 'animate-pulse' : ''}`} />
            {alert ? 'เตือนกินยาวันนี้' : 'ยาวันนี้ กินครบแล้ว'}
          </p>
          <p className="text-xs" style={{ color: alert ? '#991B1B' : '#4B5563' }}>
            {alert
              ? `ยังไม่ได้กินอีก ${pending.length} มื้อ${overdue ? ` • เลยเวลาแล้ว ${overdue} มื้อ` : ''}`
              : `กินแล้ว ${taken} จาก ${doses.length} มื้อ`}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <SpeakButton text={summaryForSpeech} id="today-doses" label="ฟัง" />
          {/* วงกลมความคืบหน้า: สีเติมตามเปอร์เซ็นต์ที่กินแล้ว */}
          <div className="rounded-full flex items-center justify-center" aria-label={`กินแล้ว ${pct}%`}
            style={{ width: '2.9rem', height: '2.9rem', background: `conic-gradient(${theme.ring} ${pct * 3.6}deg, ${theme.track} 0deg)` }}>
            <div className="rounded-full bg-white flex items-center justify-center text-[11px] font-bold"
              style={{ width: '2.25rem', height: '2.25rem', color: theme.ring }}>{pct}%</div>
          </div>
        </div>
      </div>
      <div className="divide-y divide-gray-100">
        {groups.map((g) => {
          const overdue = now > minutesOf(g.time) + 30;
          return (
            <div key={g.time} className="px-4 py-2.5">
              <p className="text-[11px] font-bold text-gray-500 mb-1.5">{timeLabel(g.time) ? `${timeLabel(g.time)} • ` : ''}{g.time} น.</p>
              <div className="space-y-1.5">
                {g.items.map((d) => (
                  <div key={`${d.medId}-${d.time}`} className={`flex items-center gap-2 p-2 rounded-xl ${d.status === 'taken' ? 'bg-green-50' : d.status === 'skipped' ? 'bg-gray-50' : overdue ? 'bg-red-50 border border-red-200' : 'bg-white border border-red-100'}`}>
                    {d.photoVersion && <img src={medPhotoUrl(d.medId, d.photoVersion)} alt="" loading="lazy" className={`w-10 h-10 rounded-lg object-cover flex-shrink-0 ${d.status !== 'pending' ? 'opacity-50' : ''}`} />}
                    <div className="flex-1 min-w-0">
                      <p className={`text-sm font-bold truncate ${d.status !== 'pending' ? 'text-gray-400 line-through' : 'text-gray-800'}`}>{d.commonName || d.name}</p>
                      <p className="text-[11px] text-gray-500 truncate">{d.commonName ? `${d.name} • ` : ''}{d.amount} เม็ด{d.dosage ? ` • ${d.dosage}` : ''}{d.note ? ` • ${d.note}` : ''}
                        {d.status === 'pending' && overdue && <span className="text-red-600 font-bold"> • เลยเวลาแล้ว</span>}
                      </p>
                    </div>
                    {d.status === 'pending' ? (
                      <>
                        <button onClick={() => markDose(d, 'skipped')} className="text-[11px] text-gray-500 px-2 py-1.5 rounded-lg hover:bg-gray-100">ข้าม</button>
                        <button onClick={async () => { if (await markDose(d, 'taken')) toast(`บันทึกแล้ว: ${d.commonName || d.name}`); }}
                          className="text-xs font-bold bg-[#388E3C] text-white px-3 py-1.5 rounded-lg flex items-center gap-1 active:scale-95">
                          <Icon name="check" className="w-3.5 h-3.5" /> กินแล้ว
                        </button>
                      </>
                    ) : (
                      <button onClick={() => markDose(d, 'pending')} className="text-[11px] text-gray-500 px-2 py-1.5 rounded-lg hover:bg-gray-100 flex items-center gap-1" aria-label="ยกเลิก">
                        <Icon name={d.status === 'taken' ? 'check-circle' : 'x-circle'} className={`w-4 h-4 ${d.status === 'taken' ? 'text-green-600' : 'text-gray-400'}`} />
                        {d.status === 'taken' ? 'กินแล้ว' : 'ข้าม'} <Icon name="undo" className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
      <button onClick={() => go('mymeds', { tab: 'history' })}
        className="w-full px-4 py-2.5 border-t border-gray-100 text-xs font-bold text-[#2D7A4C] flex items-center justify-center gap-1 hover:bg-green-50">
        <Icon name="calendar" className="w-3.5 h-3.5" /> ดูประวัติการกินยา
      </button>
    </div>
  );
}

// ไอคอนข้าม (Lucide skip-forward)
if (window.PAOYA_ICONS && !window.PAOYA_ICONS['skip-forward']) {
  window.PAOYA_ICONS['skip-forward'] = [['polygon', { points: '5 4 15 12 5 20 5 4' }], ['line', { x1: '19', x2: '19', y1: '5', y2: '19' }]];
}

// ---------- ประวัติการกินยา (ยาย้อนหลัง: กินแล้ว / ข้าม / ไม่ได้กิน) ----------
const DOSE_STATUS = {
  taken: { label: 'กินแล้ว', icon: 'check', dot: '#388E3C', chip: 'bg-green-50 text-green-700 border-green-200' },
  skipped: { label: 'ข้าม', icon: 'skip-forward', dot: '#9CA3AF', chip: 'bg-gray-100 text-gray-600 border-gray-200' },
  missed: { label: 'ไม่ได้กิน', icon: 'x', dot: '#DC2626', chip: 'bg-red-50 text-red-700 border-red-200' },
  upcoming: { label: 'ยังไม่ถึงเวลา', icon: 'clock', dot: '#E5E7EB', chip: 'bg-white text-gray-500 border-gray-200' },
};
const thaiDay = (iso, today) => {
  if (iso === today) return 'วันนี้';
  const y = new Date(`${today}T00:00:00`); y.setDate(y.getDate() - 1);
  if (iso === y.toLocaleDateString('sv-SE')) return 'เมื่อวาน';
  return new Date(`${iso}T00:00:00`).toLocaleDateString('th-TH', { weekday: 'short', day: 'numeric', month: 'short' });
};
// สีจุดของวันหนึ่ง ๆ ของยาตัวหนึ่ง: มีมื้อที่ไม่ได้กิน = แดง, กินครบ = เขียว, ข้าม = เทา
function dayStatus(doses) {
  if (!doses.length) return null;
  if (doses.some((d) => d.status === 'missed')) return 'missed';
  if (doses.every((d) => d.status === 'taken')) return 'taken';
  if (doses.some((d) => d.status === 'upcoming')) return 'upcoming';
  return doses.some((d) => d.status === 'taken') ? 'taken' : 'skipped';
}

function DoseHistoryTab() {
  const [days, setDays] = useState(7);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [action, setAction] = useState(null); // มื้อที่กำลังแก้สถานะ
  const today = todayISO();

  const load = useCallback(async () => {
    try {
      const q = `days=${days}&today=${todayISO()}&now=${nowHHMM()}&tz=${new Date().getTimezoneOffset()}`;
      setData(await api.get(`/meds/history?${q}`));
      setError('');
    } catch (err) { setError(err.message); }
  }, [days]);
  useEffect(() => {
    load();
    window.addEventListener('paoya:doses-changed', load);
    return () => window.removeEventListener('paoya:doses-changed', load);
  }, [load]);

  if (error) return <div className="p-4"><ErrorText>{error}</ErrorText></div>;
  if (!data) return <Spinner />;
  const medOf = new Map(data.meds.map((m) => [m.medId, m]));
  const t = data.totals;
  const counted = t.taken + t.skipped + t.missed;
  const pct = counted ? Math.round((t.taken / counted) * 100) : null;
  const chronological = [...data.days].reverse(); // เก่า → ใหม่ (ซ้าย → ขวา)
  const nameOf = (m) => m?.commonName || m?.name || '';

  if (!data.meds.length) {
    return (
      <div className="p-4">
        <EmptyState icon="alarm" title="ยังไม่มีประวัติการกินยา" subtitle="ตั้งเวลาเตือนกินยาที่ ยาของฉัน → ยาประจำ แล้วกด “กินแล้ว” ทุกครั้ง ระบบจะบันทึกให้ที่นี่" />
      </div>
    );
  }

  return (
    <div className="p-4 space-y-4">
      <div className="flex gap-2">
        {[7, 30].map((n) => (
          <button key={n} onClick={() => { setData(null); setDays(n); }}
            className="px-4 py-1.5 rounded-full text-sm font-bold border"
            style={days === n ? { background: '#2D7A4C', color: '#fff', borderColor: '#2D7A4C' } : { background: '#fff', color: '#4B5563', borderColor: '#E5E7EB' }}>
            {n} วันล่าสุด
          </button>
        ))}
      </div>

      {/* สรุปรวม */}
      <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-4">
        <div className="flex items-center gap-4">
          <div className="rounded-full flex items-center justify-center flex-shrink-0"
            style={{ width: '5rem', height: '5rem', background: pct === null ? '#F3F4F6' : `conic-gradient(#388E3C ${pct * 3.6}deg, #FEE2E2 0deg)` }}>
            <div className="rounded-full bg-white flex flex-col items-center justify-center" style={{ width: '4rem', height: '4rem' }}>
              <span className="text-lg font-bold text-gray-900 leading-none">{pct === null ? '-' : `${pct}%`}</span>
              <span className="text-[9px] text-gray-500 mt-0.5">กินครบ</span>
            </div>
          </div>
          <div className="flex-1 grid grid-cols-3 gap-2 text-center">
            {['taken', 'skipped', 'missed'].map((k) => (
              <div key={k} className={`rounded-xl border py-2 ${DOSE_STATUS[k].chip}`}>
                <p className="text-xl font-bold leading-none">{t[k]}</p>
                <p className="text-[10px] mt-1 font-medium">{DOSE_STATUS[k].label}</p>
              </div>
            ))}
          </div>
        </div>
        <p className="text-[11px] text-gray-500 mt-3">
          {pct === null ? 'ยังไม่ถึงเวลากินยามื้อแรก' : t.missed ? `มี ${t.missed} มื้อที่เลยเวลาแล้วยังไม่ได้บันทึกว่ากิน แตะที่มื้อนั้นด้านล่างเพื่อแก้ได้` : 'เยี่ยมมาก ไม่มีมื้อที่ลืมกินเลย'}
        </p>
      </div>

      {/* รายยา: จุดสีรายวัน */}
      <div className="space-y-2">
        <h4 className="font-bold text-xs text-gray-500 px-1">แยกตามยา</h4>
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm divide-y divide-gray-100">
          {data.meds.map((m) => {
            const c = m.taken + m.skipped + m.missed;
            const p = c ? Math.round((m.taken / c) * 100) : null;
            return (
              <div key={m.medId} className="p-3.5">
                <div className="flex items-center gap-2.5">
                  {m.photoVersion && <img src={medPhotoUrl(m.medId, m.photoVersion)} alt="" loading="lazy" className="rounded-lg object-cover flex-shrink-0" style={{ width: '2.5rem', height: '2.5rem' }} />}
                  <div className="flex-1 min-w-0">
                    <p className="font-bold text-sm text-gray-900 truncate">{nameOf(m)}</p>
                    <p className="text-[11px] text-gray-500 truncate">{m.commonName ? `${m.name} • ` : ''}กิน {m.taken} • ข้าม {m.skipped} • ไม่ได้กิน {m.missed}</p>
                  </div>
                  <span className={`text-sm font-bold ${p === null ? 'text-gray-400' : p >= 80 ? 'text-green-700' : p >= 50 ? 'text-amber-600' : 'text-red-600'}`}>{p === null ? '-' : `${p}%`}</span>
                </div>
                <div className="flex flex-wrap gap-1 mt-2.5" aria-label={`สถานะรายวันของ ${nameOf(m)}`}>
                  {chronological.map((d) => {
                    const st = dayStatus(d.doses.filter((x) => x.medId === m.medId));
                    return (
                      <span key={d.date} title={`${thaiDay(d.date, today)}: ${st ? DOSE_STATUS[st].label : 'ไม่มียา'}`}
                        className="rounded-full" style={{ width: days > 7 ? '0.6rem' : '1.4rem', height: days > 7 ? '0.6rem' : '1.4rem',
                          background: st ? DOSE_STATUS[st].dot : 'transparent', border: st ? 'none' : '1.5px dashed #E5E7EB' }} />
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
        <div className="flex flex-wrap gap-3 px-1 text-[10px] text-gray-500">
          {['taken', 'skipped', 'missed', 'upcoming'].map((k) => (
            <span key={k} className="flex items-center gap-1"><span className="rounded-full inline-block" style={{ width: '0.6rem', height: '0.6rem', background: DOSE_STATUS[k].dot }} />{DOSE_STATUS[k].label}</span>
          ))}
          <span className="text-gray-400">(เรียงจากเก่า → ล่าสุด)</span>
        </div>
      </div>

      {/* รายวัน */}
      <div className="space-y-2">
        <h4 className="font-bold text-xs text-gray-500 px-1">แยกตามวัน</h4>
        {data.days.filter((d) => d.doses.length).map((d) => {
          const tk = d.doses.filter((x) => x.status === 'taken').length;
          return (
            <div key={d.date} className="bg-white rounded-2xl border border-gray-100 shadow-sm p-3.5">
              <div className="flex justify-between items-center mb-2">
                <p className="font-bold text-sm text-gray-800">{thaiDay(d.date, today)}</p>
                <p className="text-[11px] text-gray-500">กิน {tk}/{d.doses.length} มื้อ</p>
              </div>
              <div className="space-y-1.5">
                {d.doses.map((x) => {
                  const st = DOSE_STATUS[x.status];
                  const m = medOf.get(x.medId);
                  return (
                    <button key={`${x.medId}-${x.time}`} type="button" onClick={() => x.status !== 'upcoming' && setAction({ ...x, date: d.date })}
                      className="w-full flex items-center gap-2 text-left">
                      <span className="text-xs text-gray-500 w-11 flex-shrink-0">{x.time}</span>
                      <span className="flex-1 min-w-0 text-sm text-gray-800 truncate">{nameOf(m)}</span>
                      <span className={`text-[11px] font-bold border rounded-full px-2 py-0.5 flex items-center gap-1 whitespace-nowrap ${st.chip}`}>
                        <Icon name={st.icon} className="w-3 h-3" /> {st.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {action && (
        <Modal title={`${nameOf(medOf.get(action.medId))} • ${thaiDay(action.date, today)} ${action.time} น.`} icon="pencil" onClose={() => setAction(null)}>
          <p className="text-sm text-gray-600">ตอนนี้บันทึกว่า: <b>{DOSE_STATUS[action.status].label}</b> แก้ไขเป็น</p>
          <div className="grid grid-cols-2 gap-2">
            <Button onClick={async () => { if (await markDose(action, 'taken', action.date)) { toast('บันทึกว่ากินแล้ว'); setAction(null); } }}>
              <Icon name="check" className="w-4 h-4" /> กินแล้ว
            </Button>
            <Button variant="ghost" onClick={async () => { if (await markDose(action, 'skipped', action.date)) { toast('บันทึกว่าข้าม', 'info'); setAction(null); } }}>ข้ามมื้อนี้</Button>
          </div>
          {action.status !== 'missed' && (
            <button className="w-full text-xs text-gray-500 py-1" onClick={async () => { if (await markDose(action, 'pending', action.date)) setAction(null); }}>ล้างการบันทึก (ถือว่าไม่ได้กิน)</button>
          )}
        </Modal>
      )}
    </div>
  );
}

// ---------- ตัวเตือนเมื่อถึงเวลา (ทำงานตลอดขณะเปิดแอป) ----------
const REMIND_WINDOW_MIN = 120; // เตือนได้ถึง 2 ชั่วโมงหลังเวลา
const SNOOZE_MIN = 10;

function remindedKey(date, time) { return `paoya_reminded_${date}_${time}`; }
function readStore(key) { try { return localStorage.getItem(key); } catch { return null; } }
function writeStore(key, v) { try { localStorage.setItem(key, v); } catch { /* ignore */ } }

async function showSystemNotification(title, body) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) reg.showNotification(title, { body, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', tag: 'paoya-reminder', renotify: true, requireInteraction: true });
    else new Notification(title, { body, icon: '/icons/icon-192.png' });
  } catch { /* ignore */ }
}

function ReminderCenter({ user }) {
  const n = user.settings.notifications;
  const enabled = n.enableAll && n.medReminder;
  const { doses, date } = useTodayDoses(enabled);
  const [active, setActive] = useState(null); // { time, items }

  useEffect(() => {
    if (!enabled) return undefined;
    const check = () => {
      if (active) return;
      const now = minutesOf(nowHHMM());
      const dueTimes = [...new Set(doses.filter((d) => d.status === 'pending').map((d) => d.time))]
        .filter((t) => now >= minutesOf(t) && now - minutesOf(t) <= REMIND_WINDOW_MIN);
      for (const t of dueTimes) {
        const mark = readStore(remindedKey(date, t));
        if (mark === 'done') continue;
        if (mark && Date.now() < Number(mark)) continue; // ยังอยู่ในช่วงเลื่อนเตือน
        const items = doses.filter((d) => d.time === t && d.status === 'pending');
        setActive({ time: t, items });
        const text = `ถึงเวลากินยาแล้ว ${items.map(doseText).join(' และ ')}`;
        playAlarm({ sound: n.sound, vibrate: n.vibrate });
        if (n.speakReminders) setTimeout(() => tts.speak(text, 'reminder'), 1200);
        if (document.hidden) showSystemNotification(`ถึงเวลากินยา ${t} น.`, items.map(doseText).join(', '));
        break;
      }
    };
    check();
    const t = setInterval(check, 20 * 1000);
    const onVisible = () => document.visibilityState === 'visible' && check();
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVisible); };
  }, [enabled, doses, date, active, n.sound, n.vibrate, n.speakReminders]);

  if (!active) return null;
  const close = (mark) => { writeStore(remindedKey(date, active.time), mark); tts.stop(); setActive(null); };
  const takeAll = async () => {
    for (const d of active.items) await markDose(d, 'taken', date);
    toast('บันทึกว่ากินยาแล้ว');
    close('done');
  };

  return (
    <Modal title={`ถึงเวลากินยา ${active.time} น.`} icon="bell-ring" iconClass="text-red-600 animate-pulse" onClose={() => close(String(Date.now() + SNOOZE_MIN * 60000))} wide>
      <div className="space-y-2">
        {active.items.map((d) => (
          <div key={d.medId} className="p-3 rounded-2xl flex gap-3 items-center" style={{ background: '#FEF2F2', border: '1.5px solid #FCA5A5' }}>
            {d.photoVersion && <img src={medPhotoUrl(d.medId, d.photoVersion)} alt={`รูปยา ${d.commonName || d.name}`} className="w-20 h-20 rounded-xl object-cover flex-shrink-0 bg-white" />}
            <div className="min-w-0">
            <p className="text-lg font-bold text-gray-900 leading-tight">{d.commonName || d.name}</p>
            {d.commonName && <p className="text-xs text-gray-500">{d.name}</p>}
            <p className="text-sm text-gray-700">{d.amount} เม็ด{d.dosage ? ` • ${d.dosage}` : ''}{d.note ? ` • ${d.note}` : ''}</p>
            {d.stock <= d.amount * 3 && <p className="text-xs text-amber-700 mt-1">ยาใกล้หมด เหลือ {d.stock} เม็ด</p>}
            </div>
          </div>
        ))}
      </div>
      <div className="flex justify-center">
        <SpeakButton text={`ถึงเวลากินยาแล้ว ${active.items.map(doseText).join(' และ ')}`} id="reminder" label="ฟังอีกครั้ง" />
      </div>
      <Button size="lg" className="w-full text-lg" onClick={takeAll}><Icon name="check" className="w-5 h-5" /> กินแล้ว</Button>
      <div className="grid grid-cols-2 gap-2">
        <Button variant="ghost" onClick={() => close(String(Date.now() + SNOOZE_MIN * 60000))}>เตือนอีก {SNOOZE_MIN} นาที</Button>
        <Button variant="ghost" onClick={async () => { for (const d of active.items) await markDose(d, 'skipped', date); close('done'); }}>ข้ามมื้อนี้</Button>
      </div>
    </Modal>
  );
}