'use strict';
// Локальный движок учёта клуба. Логика перенесена из Apps Script v16:
// те же таблицы (строки-массивы, те же столбцы), даты хранятся строками ГГГГ-ММ-ДД.
const TABLES = ['kids', 'groups', 'sessions', 'pay', 'bills', 'visits', 'audit'];
let DB = null, CACHE = {};
const pad = n => String(n).padStart(2, '0');
function todayKey() { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
function stamp() { const d = new Date(); return todayKey() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); }
function dayKey(v) { return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : ''; }
function monthKey(v) { return dayKey(v).slice(0, 7); }
function first(v) { return monthKey(v) + '-01'; }
function addMonths(d, n) { let y = +d.slice(0, 4), m = +d.slice(5, 7) - 1 + n; y += Math.floor(m / 12); m = ((m % 12) + 12) % 12; return y + '-' + pad(m + 1) + '-01'; }
function uuid() { return crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }); }
function cash(n) { return (Math.round(n * 100) / 100).toLocaleString('ru-RU', { maximumFractionDigits: 2 }) + ' ₽'; }
function touch() { CACHE = {}; }
function audit(action, obj, before, after) { DB.audit.push([stamp(), action, String(obj ?? ''), String(before ?? ''), String(after ?? '')]); touch(); }
function markLabel(v) { return ({ '+': 'Был', '−': 'Пропуск', '-': 'Пропуск', 'Б': 'Болезнь', 'П': 'Пробное' })[v] || v || ''; }
function markCode(v) { return ({ 'Был': '+', 'Пропуск': '−', 'Болезнь': 'Б', 'Пробное': 'П' })[v] || v || ''; }
const KNOWN = ['Просрочено', 'К оплате', 'Аванс', 'Бесплатно', 'Оплачено'];
const PLANS = ['Обычная', 'Бесплатно', 'СВО'];
const MARKS = ['', 'Был', 'Пропуск', 'Болезнь', 'Пробное'];

function mobileDate_(value, month) {
  const pattern = month ? /^\d{4}-\d{2}$/ : /^\d{4}-\d{2}-\d{2}$/;
  if (typeof value !== 'string' || !pattern.test(value)) throw Error('Выберите корректную дату');
  const a = (month ? value + '-01' : value).split('-').map(Number), d = new Date(a[0], a[1] - 1, a[2], 12);
  if (d.getFullYear() !== a[0] || d.getMonth() !== a[1] - 1 || d.getDate() !== a[2] || a[0] < 2026 || a[0] > 2100) throw Error('Некорректная дата');
  return month ? value + '-01' : value;
}

// ---------- Условия ребёнка (история в журнале событий) ----------
const TERMS_ACTION = 'Условия ребёнка v12';
function childTerms_(k) { return { group: k[2], end: dayKey(k[4]), plan: k[5], tariff: k[6], status: k[7] }; }
function termsEvents_(id) {
  if (!CACHE.terms) {
    const byId = new Map();
    DB.audit.forEach((r, i) => {
      if (r[1] !== TERMS_ACTION) return; let e;
      try { e = { before: JSON.parse(r[3]), after: JSON.parse(r[4]), i }; } catch (err) { throw Error('Повреждена история условий ребёнка ' + r[2]); }
      if (!byId.has(r[2])) byId.set(r[2], []); byId.get(r[2]).push(e);
    });
    for (const list of byId.values()) list.sort((a, b) => a.after.month.localeCompare(b.after.month) || a.i - b.i);
    CACHE.terms = byId;
  }
  return CACHE.terms.get(id) || [];
}
function termsAt_(k, month) { const events = termsEvents_(k[0]); let t = events.length ? events[0].before : childTerms_(k); for (const e of events) if (e.after.month <= month) t = e.after; return t; }
function kidAt_(k, month) { const t = termsAt_(k, month), r = k.slice(); r[2] = t.group; r[4] = t.end || ''; r[5] = t.plan; r[6] = t.tariff; r[7] = t.status; return r; }
function applyTerms_(bills, kids) {
  const map = new Map(kids.map(k => [k[0], k]));
  return bills.map(b => {
    const k = map.get(b[2]), events = k ? termsEvents_(k[0]) : [];
    if (!events.length || monthKey(b[1]) < events[0].after.month) return b;
    const t = termsAt_(k, monthKey(b[1])), r = b.slice(); r[4] = t.group; r[6] = t.end || ''; r[7] = t.plan; r[8] = t.tariff; r[9] = 'Подтверждено'; return r;
  });
}
function syncCurrentTerms_() {
  for (const k of DB.kids) {
    if (!termsEvents_(k[0]).length) continue;
    const r = kidAt_(k, monthKey(todayKey()));
    for (const i of [2, 4, 5, 6, 7]) if ((i === 4 ? dayKey(k[i]) : k[i]) !== (i === 4 ? dayKey(r[i]) : r[i])) k[i] = r[i];
  }
}
function cardRevision_(k) { return JSON.stringify([k, termsEvents_(k[0]).map(e => e.after)]); }

// ---------- Месяц: занятия и начисления ----------
function ensureMonth(d) {
  if (!dayKey(d)) throw Error('Выберите дату месяца'); d = first(d);
  if (d < '2026-10-01') throw Error('История до октября сохранена отдельно; начало учёта — октябрь 2026');
  const mk = monthKey(d), kids = DB.kids.map(k => kidAt_(k, mk)), known = new Set(DB.sessions.map(r => r[0])), bknown = new Set(DB.bills.map(r => r[0])), news = [], nb = [];
  // Заполняем все пропущенные месяцы, чтобы аванс не пропадал.
  const existing = DB.bills.map(r => monthKey(r[1])).sort(), begin = existing.length ? existing[existing.length - 1] + '-01' : '2026-10-01';
  if (d > addMonths(begin, 24)) throw Error('Создавайте не более 24 месяцев за один раз');
  if (begin < d) for (let x = begin; x < d; x = addMonths(x, 1)) if (!existing.includes(monthKey(x))) ensureMonth(x);
  const y = +d.slice(0, 4), m = +d.slice(5, 7), days = new Date(y, m, 0).getDate();
  for (const g of DB.groups) {
    if (g[5] !== 'Да') continue; const wd = String(g[2]).split(',').map(Number);
    for (let day = 1; day <= days; day++) {
      const w = new Date(y, m - 1, day).getDay() || 7; if (!wd.includes(w)) continue;
      const t = mk + '-' + pad(day), id = g[0] + '|' + t;
      if (!known.has(id)) news.push([id, d, g[1], t, t, g[3], g[4] || '', 'По плану']);
    }
  }
  for (const k of kids) {
    if (!k[1] || !dayKey(k[3])) continue; const id = k[0] + '|' + mk;
    if (bknown.has(id) || first(k[3]) > d) continue;
    if (isArchived_(DB.kids.find(x => x[0] === k[0])) && dayKey(k[4]) && first(k[4]) < d) { const lastB = DB.bills.filter(b => b[2] === k[0]).sort((a, b) => String(a[1]).localeCompare(String(b[1]))).at(-1); if (!lastB || !(Number(lastB[19]) > 0)) continue; }
    const confirmed = ['Занимается', 'Пауза', 'Завершил'].includes(k[7]) && typeof k[6] === 'number' && k[6] >= 0 && (k[7] !== 'Завершил' || dayKey(k[4]));
    nb.push([id, d, k[0], k[1], k[2], k[3], k[4], k[5], k[6], confirmed ? 'Подтверждено' : 'Проверить', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, mk + '-10', '', k[11]]);
  }
  DB.sessions.push(...news); DB.bills.push(...nb); touch();
  audit('Создан месяц', mk, '', nb.length + ' начислений; ' + news.length + ' занятий');
}

// ---------- Расчёт (как в таблице) ----------
function calculate(bills, kids, sessions, visits, payments, today) {
  const masters = new Map(kids.map(k => [k[0], k])), last = new Map(), vmap = new Map(visits.map(v => [v[0], v])), byMG = new Map(), pays = new Map();
  for (const s of sessions) { const key = monthKey(s[1]) + '|' + s[2]; if (!byMG.has(key)) byMG.set(key, []); byMG.get(key).push(s); }
  for (const list of byMG.values()) list.sort((a, b) => dayKey(a[3]).localeCompare(dayKey(b[3])));
  for (const p of payments) { if (p[8] !== 'Учтён') continue; if (!pays.has(p[3])) pays.set(p[3], []); pays.get(p[3]).push(p); }
  const ordered = bills.map((r, i) => ({ r: r.slice(), i })).sort((a, b) => String(a.r[1]).localeCompare(String(b.r[1])) || a.i - b.i), out = [];
  for (const o of ordered) {
    const r = o.r, k = masters.get(r[2]), mk = monthKey(r[1]), ss = byMG.get(mk + '|' + r[4]) || [], validStart = dayKey(r[5]), end = dayKey(r[6]);
    const eligible = ss.filter(s => validStart && dayKey(s[3]) >= validStart && (!end || dayKey(s[3]) <= end));
    const sick = eligible.filter(s => vmap.get(r[2] + '|' + s[0])?.[6] === 'Б').length;
    const ok = r[9] === 'Подтверждено' && ss.length > 0 && !!validStart && typeof r[8] === 'number' && r[8] >= 0 && PLANS.includes(r[7]);
    const tariff = r[7] === 'Обычная' ? r[8] : 0, base = ok ? Math.round(tariff * 100 * eligible.length / ss.length) : 0, discount = ok ? Math.round(tariff * 100 * sick / ss.length) : 0, net = Math.max(0, base - discount);
    const kp = pays.get(r[2]) || [], paid = kp.filter(p => monthKey(p[2]) === mk).reduce((a, p) => a + Math.round(Number(p[5]) * 100), 0);
    const prev = last.get(r[2]), opening = Math.round(Number(k?.[10] || 0) * 100) - kp.filter(p => monthKey(p[2]) < '2026-10').reduce((a, p) => a + Math.round(Number(p[5]) * 100), 0);
    const credit = prev ? prev.credit : Math.max(0, -opening), oldDebt = prev ? prev.debt : Math.max(0, opening), known = prev ? prev.known : !!(k && k[11] === 'Сверено' && typeof k[10] === 'number');
    const balance = net - paid - credit, totalDebt = oldDebt + Math.max(0, balance), complete = !!ok && known;
    const due = validStart && first(r[5]) === first(r[1]) && +validStart.slice(8, 10) > 1 ? (dayKey(eligible[0]?.[4]) || validStart) : mk + '-10';
    const status = !ok ? 'Проверить начисление' : !known ? 'Начальный остаток не сверён' : totalDebt > 0 ? (oldDebt > 0 || dayKey(today) > dayKey(due) ? 'Просрочено' : 'К оплате') : balance < 0 ? 'Аванс' : tariff === 0 ? 'Бесплатно' : 'Оплачено';
    r.splice(10, 14, ss.length, eligible.length, sick, base / 100, discount / 100, net / 100, paid / 100, credit / 100, balance / 100, totalDebt / 100, Math.max(0, -balance) / 100, due, status, known ? 'Сверено' : 'Не сверено');
    last.set(r[2], { debt: totalDebt, credit: Math.max(0, -balance), known: complete }); out[o.i] = r;
  }
  return out;
}
function recalc() {
  for (const rr of [DB.bills, DB.kids, DB.sessions, DB.pay]) if (new Set(rr.map(r => r[0])).size !== rr.length) throw Error('Повтор ID в данных: устраните дубликат');
  if (DB.pay.some(p => p[8] === 'Учтён' && (!dayKey(p[1]) || !dayKey(p[2]) || typeof p[5] !== 'number' || p[5] <= 0))) throw Error('Некорректная дата или сумма в платежах');
  let bills = applyTerms_(DB.bills, DB.kids); syncCurrentTerms_();
  const kmap = new Map(DB.kids.map(k => [k[0], k]));
  bills = bills.map(b => {
    if (b[9] !== 'Проверить') return b; let k = kmap.get(b[2]); if (k) k = kidAt_(k, monthKey(b[1]));
    if (k && ['Занимается', 'Пауза', 'Завершил'].includes(k[7]) && dayKey(k[3]) && typeof k[6] === 'number' && k[6] >= 0 && (k[7] !== 'Завершил' || dayKey(k[4]))) { b = b.slice(); b.splice(3, 7, k[1], k[2], k[3], k[4], k[5], k[6], 'Подтверждено'); }
    return b;
  });
  DB.bills = calculate(bills, DB.kids, DB.sessions, DB.visits, DB.pay, todayKey()); touch(); return DB.bills;
}
function reportTotals(bills, payments, month) {
  const bb = bills.filter(b => monthKey(b[1]) === month), valid = bb.filter(b => KNOWN.includes(b[22]));
  const confirmed = bb.filter(b => b[9] === 'Подтверждено'), pp = payments.filter(p => p[8] === 'Учтён' && monthKey(p[1]) === month), sum = (rr, i) => Math.round(rr.reduce((a, r) => a + Number(r[i] || 0), 0) * 100) / 100;
  return {
    month, rows: bb.length, known: valid.length, pending: bb.length - valid.length, received: sum(pp, 5), charged: sum(confirmed, 15), discount: sum(confirmed, 14), debt: sum(valid, 19), advance: sum(valid, 20), debtors: valid.filter(b => b[19] > 0).length,
    methods: ['Перевод', 'Наличные', 'QR'].map(x => [x, sum(pp.filter(p => p[6] === x), 5)]),
    groups: [...new Set(bb.map(b => b[4]))].sort().map(g => { const a = bb.filter(b => b[4] === g), v = valid.filter(b => b[4] === g); return [g, a.length, sum(a.filter(b => b[9] === 'Подтверждено'), 15), sum(v, 19), a.length - v.length]; })
  };
}
function normPhone(v) { let phone = String(v || '').replace(/\D/g, ''); if (phone.length === 11 && phone[0] === '8') phone = '7' + phone.slice(1); return phone; }
function whatsapp_(b, k) {
  if (!KNOWN.includes(b[22])) return { reason: 'Сначала сверьте начисление и начальный остаток' };
  if (!(b[19] > 0)) return { reason: 'Подтверждённого долга нет' };
  const phone = normPhone(k?.[8]); if (!/^[1-9]\d{10,14}$/.test(phone)) return { reason: 'Добавьте телефон родителя с кодом страны в разделе «Дети»' };
  const text = 'Здравствуйте! По занятиям ' + b[3] + ' общий остаток к оплате на конец расчётного месяца ' + monthKey(b[1]) + ' составляет ' + cash(b[19]) + '. Если уже оплатили, сообщите дату и способ — проверю поступление.';
  return { text, url: 'https://wa.me/' + phone + '?text=' + encodeURIComponent(text) };
}

// ---------- Экраны ----------
function enrolled_(b, s) { return dayKey(b[5]) && dayKey(s[3]) >= dayKey(b[5]) && (!dayKey(b[6]) || dayKey(s[3]) <= dayKey(b[6])); }
function mobileDay_(p) {
  mobileDate_(p.date);
  const ss = DB.sessions.filter(s => dayKey(s[4]) === p.date && (!p.group || s[2] === p.group)).sort((a, b) => String(a[5]).localeCompare(String(b[5])) || a[2].localeCompare(b[2]));
  const bb = applyTerms_(DB.bills, DB.kids), vv = new Map(DB.visits.map(v => [v[0], v[6]]));
  return { date: p.date, sessions: ss.map(s => ({ id: s[0], group: s[2], time: String(s[5] || ''), status: s[7], original: dayKey(s[3]), children: bb.filter(b => monthKey(b[1]) === monthKey(s[1]) && b[4] === s[2] && enrolled_(b, s)).map(b => ({ id: b[2], name: b[3], mark: markLabel(vv.get(b[2] + '|' + s[0])) })).sort((a, b) => a.name.localeCompare(b.name, 'ru')) })) };
}
function mobileFinance_(p) {
  mobileDate_(p.month, true); const all = recalc(), t = reportTotals(all, DB.pay, p.month), kmap = new Map(DB.kids.map(k => [k[0], k]));
  return { ...t, children: all.filter(b => monthKey(b[1]) === p.month).map(b => ({ id: b[2], name: b[3], group: b[4], status: b[22], known: KNOWN.includes(b[22]), debt: KNOWN.includes(b[22]) ? b[19] : null, advance: KNOWN.includes(b[22]) ? b[20] : null, month: b[18], charged: b[15], paid: b[16], due: dayKey(b[21]), whatsapp: whatsapp_(b, kmap.get(b[2])) })).sort((a, b) => a.name.localeCompare(b.name, 'ru')) };
}
function mobilePayment_(p) {
  if (typeof p.requestId !== 'string' || !/^M-[a-f0-9-]{36}$/.test(p.requestId)) throw Error('Не удалось определить платёж. Обновите страницу.');
  const k = DB.kids.find(k => k[0] === p.child); if (!k) throw Error('Выберите ребёнка');
  const date = mobileDate_(p.date), month = mobileDate_(p.month, true), amount = Number(p.amount), note = String(p.note || '').trim();
  if (!Number.isFinite(amount) || amount <= 0 || Math.abs(amount * 100 - Math.round(amount * 100)) > 0.00001 || amount > 10000000) throw Error('Укажите положительную сумму с точностью до копеек');
  if (!['Перевод', 'Наличные', 'QR'].includes(p.method) || note.length > 500) throw Error('Проверьте способ оплаты и комментарий (до 500 символов)');
  const existing = DB.pay.find(r => r[0] === p.requestId);
  if (existing) { if (existing[3] !== p.child || Number(existing[5]) !== amount) throw Error('Этот номер уже связан с другим платежом. Обновите форму.'); return { message: 'Этот платёж уже сохранён', id: p.requestId, duplicate: true }; }
  DB.pay.push([p.requestId, date, month, k[0], k[1], amount, p.method, note, 'Учтён']);
  audit('Оплата с телефона', k[0], '', cash(amount) + ' · ' + p.method); return { message: 'Сохранено: ' + cash(amount) + ' · ' + k[1], id: p.requestId };
}
function mobilePayments_(p) {
  const rows = DB.pay.filter(r => r[8] === 'Учтён' && (!p.child || r[3] === p.child) && (!p.month || monthKey(r[1]) === p.month)).sort((a, b) => String(b[1]).localeCompare(String(a[1])));
  return rows.map(r => ({ id: r[0], date: dayKey(r[1]), month: monthKey(r[2]), child: r[3], name: r[4], amount: r[5], method: r[6], note: r[7] }));
}
function mobileCancelPayment_(p) {
  const r = DB.pay.find(r => r[0] === p.id); if (!r) throw Error('Платёж не найден'); if (r[8] !== 'Учтён') return { message: 'Платёж уже отменён' };
  r[8] = 'Отменён'; audit('Отмена оплаты', r[3], cash(r[5]) + ' · ' + dayKey(r[1]), 'Отменён'); return { message: 'Платёж отменён: ' + cash(r[5]) + ' · ' + r[4] };
}
function mobileChildInput_(p) {
  if (typeof p.requestId !== 'string' || !/^R-[a-f0-9-]{36}$/.test(p.requestId)) throw Error('Обновите форму добавления ребёнка');
  const clean = (v, max) => { const s = String(v || '').trim().replace(/\s+/g, ' '); if (s.length > max) throw Error('Слишком длинное значение в форме'); return s; };
  const name = clean(p.name, 150), parent = clean(p.parent, 150), note = clean(p.note, 500), group = String(p.group || ''), start = mobileDate_(p.start), plan = String(p.plan || '');
  if (name.length < 2) throw Error('Укажите ФИО ребёнка');
  if (!DB.groups.some(g => g[1] === group && g[5] === 'Да')) throw Error('Выберите действующую группу');
  if (!PLANS.includes(plan)) throw Error('Выберите тариф или льготу');
  const tariff = plan === 'Обычная' ? Number(p.tariff) : 0;
  if (plan === 'Обычная' && (p.tariff === '' || p.tariff == null) || !Number.isFinite(tariff) || tariff < 0 || tariff > 1000000 || Math.abs(tariff * 100 - Math.round(tariff * 100)) > 0.00001) throw Error('Проверьте месячный тариф: от 0 до 1 000 000 ₽, до двух знаков после запятой');
  let phone = String(p.phone || '').trim(); if (phone && !/^[+\d\s()-]+$/.test(phone)) throw Error('Проверьте телефон родителя'); phone = normPhone(phone);
  if (phone && (phone.length < 10 || phone.length > 15)) throw Error('В телефоне должно быть от 10 до 15 цифр');
  if (!['zero', 'unknown'].includes(p.opening)) throw Error('Укажите, проверен ли начальный остаток');
  const limit = addMonths(first(todayKey()), 24);
  if (start < '2026-10-01' || first(start) > limit) throw Error('Дата начала — с октября 2026 и не более двух лет вперёд');
  const normalized = s => String(s).toLocaleLowerCase('ru').replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
  if (!DB.kids.some(k => k[0] === p.requestId) && p.namesake !== true && DB.kids.some(k => normalized(k[1]) === normalized(name) && k[2] === group)) throw Error('Такое ФИО уже есть в этой группе. Проверьте список. Для другого ребёнка с тем же ФИО подтвердите совпадение в форме.');
  return { name, parent, note, group, start, plan, tariff, phone, opening: p.opening, birthYear: mobileBirthYear_(p.birthYear) };
}
function mobileAddChild_(p) {
  let q; try { q = mobileChildInput_(p); } catch (e) { return { rejected: true, message: e.message }; }
  if (!DB.kids.some(k => k[0] === p.requestId)) {
    DB.kids.push([p.requestId, q.name, q.group, q.start, '', q.plan, q.tariff, 'Занимается', q.phone, q.parent, q.opening === 'zero' ? 0 : '', q.opening === 'zero' ? 'Сверено' : 'Не сверено', 'Приложение', q.name + ' [' + p.requestId + ']', q.note, q.birthYear]);
    audit('Новый ребёнок', p.requestId, '', q.name + ' · ' + q.group);
  }
  const months = DB.bills.map(b => monthKey(b[1])).filter(Boolean), lastM = [monthKey(todayKey()), monthKey(q.start), ...months].sort().pop();
  const end = lastM + '-01'; for (let d = first(q.start); d <= end; d = addMonths(d, 1)) ensureMonth(d);
  return { id: p.requestId, child: { id: p.requestId, name: q.name, group: q.group }, message: 'Ребёнок добавлен: ' + q.name, ready: true, warning: '' };
}
function mobileBirthYear_(value) { if (value == null || value === '') return ''; const s = String(value).trim(), n = Number(s); if (!/^\d{4}$/.test(s) || n < 1900 || n > new Date().getFullYear()) throw Error('Год рождения: четыре цифры, от 1900 до текущего года'); return n; }
function mobileCard_(p) {
  const k = DB.kids.find(k => k[0] === p.child); if (!k) throw Error('Ребёнок не найден');
  const events = termsEvents_(k[0]), month = p.month || monthKey(todayKey()); mobileDate_(month, true);
  return { id: k[0], name: k[1], start: dayKey(k[3]), birthYear: k[15] || '', parent: k[9] || '', phone: String(k[8] || ''), note: k[14] || '', revision: cardRevision_(k), currentGroup: termsAt_(k, monthKey(todayKey())).group, month, terms: termsAt_(k, month), history: events.map(e => e.after), lastMonth: events.at(-1)?.after.month || '', opening: k[10], openingState: k[11] || 'Не сверено', archived: isArchived_(k), archivedAt: k[17] || '', payments: mobilePayments_({ child: k[0] }).slice(0, 12) };
}
function mobileContacts_(p) {
  const k = DB.kids.find(k => k[0] === p.child); if (!k) throw Error('Ребёнок не найден');
  const parent = String(p.parent || '').trim(), note = String(p.note || '').trim(); let phone = String(p.phone || '').trim();
  if (parent.length > 150 || note.length > 500 || phone && !/^[+\d\s()-]+$/.test(phone)) return { rejected: true, message: 'Проверьте контакты и комментарий' };
  phone = normPhone(phone); if (phone && (phone.length < 11 || phone.length > 15)) return { rejected: true, message: 'Введите телефон с кодом страны, от 11 до 15 цифр' };
  let birthYear; try { birthYear = mobileBirthYear_(p.birthYear === undefined ? k[15] : p.birthYear); } catch (e) { return { rejected: true, message: e.message }; }
  if (String(k[9] || '') === parent && String(k[8] || '') === phone && String(k[14] || '') === note && String(k[15] || '') === String(birthYear)) return { message: 'Контакты сохранены', card: mobileCard_({ child: p.child }) };
  if (cardRevision_(k) !== p.revision) return { rejected: true, message: 'Карточка изменилась. Откройте её заново.' };
  k[8] = phone; k[9] = parent; k[14] = note; k[15] = birthYear;
  audit('Контакты', p.child, '', 'Обновлены родитель, телефон и комментарий'); return { message: 'Контакты сохранены', warning: '', card: mobileCard_({ child: p.child }) };
}
// Новое: сверка начального остатка (раньше правилось прямо в листе УЧЕНИКИ).
function mobileOpening_(p) {
  const k = DB.kids.find(k => k[0] === p.child); if (!k) throw Error('Ребёнок не найден');
  if (p.state === 'unknown') { const before = k[10] + ' · ' + k[11]; k[10] = ''; k[11] = 'Не сверено'; audit('Начальный остаток', k[0], before, 'Не сверено'); return { message: 'Остаток отмечен как несверенный', card: mobileCard_({ child: k[0] }) }; }
  const v = Number(String(p.amount ?? '').replace(/\s/g, '').replace(',', '.'));
  if (String(p.amount ?? '').trim() === '' || !Number.isFinite(v) || Math.abs(v) > 10000000 || Math.abs(v * 100 - Math.round(v * 100)) > 0.00001) return { rejected: true, message: 'Укажите сумму: долг со знаком плюс, аванс со знаком минус, 0 если ничего' };
  const before = k[10] + ' · ' + k[11]; k[10] = Math.round(v * 100) / 100; k[11] = 'Сверено';
  audit('Начальный остаток', k[0], before, k[10] + ' · Сверено'); return { message: 'Начальный остаток сверён: ' + (v > 0 ? 'долг ' + cash(v) : v < 0 ? 'аванс ' + cash(-v) : '0 ₽'), card: mobileCard_({ child: k[0] }) };
}
function mobileTerms_(p) {
  const k = DB.kids.find(k => k[0] === p.child); if (!k) throw Error('Ребёнок не найден');
  let t; const events = termsEvents_(p.child), previous = events.find(e => e.after.requestId === p.requestId);
  try {
    if (!/^E-[a-f0-9-]{36}$/.test(p.requestId || '')) throw Error('Обновите форму');
    if (isArchived_(k)) throw Error('Ребёнок в архиве. Сначала верните его из архива.'); mobileDate_(p.month, true);
    if (!DB.groups.some(g => g[1] === p.group && g[5] === 'Да')) throw Error('Выберите действующую группу');
    if (!PLANS.includes(p.plan)) throw Error('Выберите тариф / льготу'); const tariff = p.plan === 'Обычная' ? Number(p.tariff) : 0;
    if (p.tariff == null || p.tariff === '' || !Number.isFinite(tariff) || tariff < 0 || tariff > 1000000 || Math.abs(tariff * 100 - Math.round(tariff * 100)) > 0.00001) throw Error('Проверьте полный месячный тариф');
    if (p.end) { mobileDate_(p.end); if (p.end < dayKey(k[3]) || p.end.slice(0, 7) < p.month) throw Error('Дата завершения не может быть раньше начала занятий или месяца изменения'); }
    t = { requestId: p.requestId, month: p.month, group: p.group, end: p.end || '', plan: p.plan, tariff, status: 'Занимается' };
    if (previous) { if (JSON.stringify(previous.after) !== JSON.stringify(t)) throw Error('Этот номер изменения уже использован. Откройте карточку заново.'); }
    else {
      if (p.month < monthKey(todayKey()) || p.month < monthKey(k[3]) || p.month < '2026-10') throw Error('Прошлые месяцы закрыты для изменения через приложение');
      if (p.month > monthKey(addMonths(first(todayKey()), 24))) throw Error('Можно планировать не более двух лет вперёд');
      if (events.length && p.month < events.at(-1).after.month) throw Error('Уже запланированы более поздние условия. Выберите месяц не раньше ' + events.at(-1).after.month);
      if (p.revision !== cardRevision_(k)) throw Error('Карточка изменилась. Откройте её заново перед сохранением');
      const sessions = new Map(DB.sessions.map(s => [s[0], s]));
      for (const v of DB.visits) { if (v[1] !== p.child || !v[6]) continue; const s = sessions.get(v[2]); if (!s || monthKey(s[1]) < p.month) continue; if (s[2] !== t.group || t.end && dayKey(s[3]) > t.end) throw Error('Изменение противоречит уже отмеченным занятиям. Выберите следующий месяц или сначала проверьте отметки.'); }
    }
  } catch (e) { return { rejected: true, message: e.message }; }
  if (!previous) audit(TERMS_ACTION, p.child, JSON.stringify(termsAt_(k, p.month)), JSON.stringify(t));
  ensureMonth(p.month + '-01'); recalc();
  return { message: 'Условия сохранены с ' + p.month, ready: true, warning: '', card: mobileCard_({ child: p.child, month: p.month }) };
}
function mobileSaveVisits_(changes) {
  const sessions = new Map(DB.sessions.map(s => [s[0], s])), bills = applyTerms_(DB.bills, DB.kids), index = new Map(DB.visits.map((r, i) => [r[0], i])), logs = [];
  const plan = [];
  for (const [id, sid, label] of changes) {
    if (!MARKS.includes(label)) throw Error('Неизвестная отметка');
    const session = sessions.get(sid); if (!session) throw Error('Занятие не найдено');
    const b = bills.find(b => b[2] === id && monthKey(b[1]) === monthKey(session[1]) && b[4] === session[2]);
    if (!b || !enrolled_(b, session)) throw Error('Ребёнок не записан на это занятие');
    const key = id + '|' + sid, code = markCode(label) || '', i = index.get(key), old = i === undefined ? '' : DB.visits[i][6];
    if (old === code) continue; plan.push([i, [key, id, sid, session[1], session[2], session[4], code, stamp()]]); logs.push([stamp(), 'Посещение', key, old, code]);
  }
  for (const [i, row] of plan) { if (i === undefined) { index.set(row[0], DB.visits.length); DB.visits.push(row); } else DB.visits[i] = row; }
  DB.audit.push(...logs); touch();
}
function mobileVisitsBatch_(p) {
  if (!Array.isArray(p.changes) || !p.changes.length || p.changes.length > 2000) return { rejected: true, message: 'Некорректный пакет посещений' };
  const keys = new Set(), changes = [];
  for (const c of p.changes) {
    if (!c || typeof c.child !== 'string' || typeof c.session !== 'string' || !MARKS.includes(c.mark)) return { rejected: true, message: 'Некорректная отметка' };
    const key = c.child + '|' + c.session; if (keys.has(key)) return { rejected: true, message: 'Повторная отметка в пакете' }; keys.add(key); changes.push([c.child, c.session, c.mark]);
  }
  try { mobileSaveVisits_(changes); } catch (e) { return { rejected: true, message: e.message }; }
  return { message: 'Все отметки сохранены', count: changes.length };
}
function mobileBulkVisit_(p, target = 'Был') {
  const s = DB.sessions.find(s => s[0] === p.session); if (!s) throw Error('Занятие не найдено');
  const live = mobileDay_({ date: dayKey(s[4]), group: s[2] }).sessions.find(x => x.id === p.session);
  const changes = live.children.filter(k => k.mark !== target).map(k => [k.id, p.session, target]); if (changes.length) mobileSaveVisits_(changes);
  return { message: target === '' ? 'Отметки выбранного занятия сняты у всей группы.' : 'Группа отмечена: «Был» — ' + live.children.length + ' детей.', warning: '' };
}
// Болезнь за период (раньше — форма в листе ВНЕСТИ_ОПЛАТУ).
function mobileIllness_(p) {
  const k = DB.kids.find(k => k[0] === p.child); if (!k) throw Error('Ребёнок не найден');
  mobileDate_(p.from); mobileDate_(p.to); if (p.to < p.from) return { rejected: true, message: 'Дата окончания раньше начала' };
  const bb = applyTerms_(DB.bills, DB.kids), vv = new Map(DB.visits.map(v => [v[0], v[6]])), changes = []; let conflicts = 0;
  for (const x of DB.sessions) {
    const b = bb.find(b => b[2] === k[0] && b[4] === x[2] && monthKey(b[1]) === monthKey(x[1]));
    if (!b || dayKey(x[4]) < p.from || dayKey(x[4]) > p.to || !enrolled_(b, x)) continue;
    const old = vv.get(k[0] + '|' + x[0]); if (old === '+' || old === 'П') { conflicts++; continue; }
    changes.push([k[0], x[0], 'Болезнь']);
  }
  if (!changes.length && !conflicts) return { rejected: true, message: 'В этот период нет созданных занятий ребёнка. Сначала создайте месяц в «Расписании».' };
  mobileSaveVisits_(changes);
  return { message: 'Болезнь: ' + changes.length + ' занятий.' + (conflicts ? ' Уже отмечены посещения: ' + conflicts + ' (сохранены).' : '') };
}
// Перенос занятия (раньше — правка «Фактической даты» в листе ЗАНЯТИЯ).
function mobileMoveSession_(p) {
  const s = DB.sessions.find(s => s[0] === p.session); if (!s) throw Error('Занятие не найдено'); mobileDate_(p.date);
  if (dayKey(s[4]) === p.date) return { message: 'Дата не изменилась' };
  const before = dayKey(s[4]); s[4] = p.date; for (const v of DB.visits) if (v[2] === s[0]) v[5] = p.date;
  audit('Перенос занятия', s[0], before, p.date); return { message: 'Занятие перенесено на ' + p.date + '. Оплата считается по исходному месяцу.' };
}


// ---------- Группы (v1.1) ----------
const DAYS = ['ПН', 'ВТ', 'СР', 'ЧТ', 'ПТ', 'СБ', 'ВС'];
function daysLabel(list) { return list.map(n => DAYS[n - 1]).join(' '); }
function existingMonthsFrom_(from) { return [...new Set(DB.bills.map(b => monthKey(b[1])))].filter(m => m && m >= from).sort(); }
function activeKidsIn_(name) { const m = monthKey(todayKey()); return DB.kids.filter(k => !isArchived_(k) && termsAt_(k, m).group === name); }
function mobileGroups_() {
  return DB.groups.map(g => ({ id: g[0], name: g[1], days: String(g[2]).split(',').map(Number).filter(Boolean), time: String(g[3] || ''), coach: String(g[4] || ''), active: g[5] === 'Да', kids: activeKidsIn_(g[1]).length }));
}
function groupInput_(p) {
  const name = String(p.name || '').trim().replace(/\s+/g, ' '), time = String(p.time || '').trim(), coach = String(p.coach || '').trim();
  if (name.length < 3 || name.length > 120) throw Error('Укажите название группы (от 3 символов)');
  if (!/^\d{2}:\d{2}$/.test(time)) throw Error('Укажите время занятия');
  if (coach.length > 100) throw Error('Слишком длинное имя тренера');
  return { name, time, coach };
}
function mobileAddGroup_(p) {
  let q, days;
  try {
    q = groupInput_(p); days = [...new Set((p.days || []).map(Number))].filter(n => n >= 1 && n <= 7).sort();
    if (!days.length) throw Error('Выберите хотя бы один день недели');
    if (DB.groups.some(g => g[1].toLowerCase() === q.name.toLowerCase())) throw Error('Группа с таким названием уже есть');
  } catch (e) { return { rejected: true, message: e.message }; }
  const num = Math.max(0, ...DB.groups.map(g => Number(String(g[0]).replace(/\D/g, '')) || 0)) + 1, id = 'G' + pad(num);
  DB.groups.push([id, q.name, days.join(','), q.time, q.coach, 'Да']); touch();
  audit('Новая группа', id, '', q.name);
  const months = existingMonthsFrom_(monthKey(todayKey())); for (const m of months) ensureMonth(m + '-01');
  return { message: 'Группа создана: ' + q.name + (months.length ? '. Занятия добавлены в расписание: ' + months.join(', ') : '. Занятия появятся после «Создать / обновить месяц»') };
}
function mobileEditGroup_(p) {
  const g = DB.groups.find(g => g[0] === p.id); if (!g) throw Error('Группа не найдена');
  let q; try { q = groupInput_(p); if (q.name !== g[1] && DB.groups.some(x => x !== g && x[1].toLowerCase() === q.name.toLowerCase())) throw Error('Группа с таким названием уже есть'); } catch (e) { return { rejected: true, message: e.message }; }
  const old = g[1], today = todayKey();
  if (q.name !== old) {
    const ren = v => v === old ? q.name : v;
    for (const k of DB.kids) k[2] = ren(k[2]);
    for (const b of DB.bills) b[4] = ren(b[4]);
    for (const s of DB.sessions) s[2] = ren(s[2]);
    for (const v of DB.visits) v[4] = ren(v[4]);
    for (const r of DB.audit) if (r[1] === TERMS_ACTION) for (const i of [3, 4]) { try { const o = JSON.parse(r[i]); if (o.group === old) { o.group = q.name; r[i] = JSON.stringify(o); } } catch (e) { } }
    g[1] = q.name;
  }
  g[3] = q.time; g[4] = q.coach;
  for (const s of DB.sessions) if (s[2] === g[1] && dayKey(s[4]) >= today) { s[5] = q.time; s[6] = q.coach; }
  touch(); audit('Изменена группа', g[0], old, q.name + ' · ' + q.time + ' · ' + q.coach);
  return { message: 'Группа сохранена' + (q.name !== old ? '. Название обновлено у всех детей и в истории.' : '') };
}
function mobileGroupActive_(p) {
  const g = DB.groups.find(g => g[0] === p.id); if (!g) throw Error('Группа не найдена');
  if (p.active) {
    g[5] = 'Да'; touch(); audit('Группа возвращена', g[0], 'Нет', 'Да');
    for (const m of existingMonthsFrom_(monthKey(todayKey()))) ensureMonth(m + '-01');
    return { message: 'Группа снова действует: ' + g[1] };
  }
  const kids = activeKidsIn_(g[1]);
  if (kids.length) return { rejected: true, message: 'В группе ещё ' + kids.length + ' детей. Сначала переведите их в другую группу или уберите в архив.' };
  const marked = new Set(DB.visits.filter(v => v[6]).map(v => v[2])), today = todayKey(), before = DB.sessions.length;
  DB.sessions = DB.sessions.filter(s => !(s[2] === g[1] && dayKey(s[4]) > today && !marked.has(s[0])));
  g[5] = 'Нет'; touch(); audit('Группа скрыта', g[0], 'Да', 'Нет');
  return { message: 'Группа скрыта: ' + g[1] + '. Будущих занятий удалено: ' + (before - DB.sessions.length) + '. История сохранена.' };
}

// ---------- Архив детей (v1.1) ----------
// Столбцы 16–17 карточки: «Архив» и дата последнего занятия.
function isArchived_(k) { return k[16] === 'Архив'; }
function mobileArchive_(p) {
  const k = DB.kids.find(k => k[0] === p.child); if (!k) throw Error('Ребёнок не найден');
  if (isArchived_(k)) return { message: 'Ребёнок уже в архиве' };
  try { mobileDate_(p.date); } catch (e) { return { rejected: true, message: 'Укажите дату последнего занятия' }; }
  if (p.date < dayKey(k[3])) return { rejected: true, message: 'Дата раньше начала занятий (' + dayKey(k[3]) + ')' };
  const sessions = new Map(DB.sessions.map(s => [s[0], s]));
  const later = DB.visits.filter(v => v[1] === k[0] && v[6] && sessions.get(v[2]) && dayKey(sessions.get(v[2])[3]) > p.date);
  if (later.length) return { rejected: true, message: 'После ' + p.date + ' у ребёнка есть отметки (' + later.length + '). Уберите их или выберите более позднюю дату.' };
  const month = monthKey(p.date), events = termsEvents_(k[0]);
  if (events.length && events.at(-1).after.month > month) return { rejected: true, message: 'На ' + events.at(-1).after.month + ' уже запланированы новые условия. Выберите дату не раньше этого месяца.' };
  const cur = termsAt_(k, month), t = { requestId: 'E-' + uuid(), month, group: cur.group, end: p.date, plan: cur.plan, tariff: cur.tariff, status: 'Завершил' };
  audit(TERMS_ACTION, k[0], JSON.stringify(cur), JSON.stringify(t));
  k[16] = 'Архив'; k[17] = p.date; audit('В архив', k[0], '', 'Последнее занятие ' + p.date);
  recalc();
  // Пустые начисления после ухода (без долга, аванса и оплат) убираем, чтобы ребёнок не висел в отчётах.
  const before = DB.bills.length;
  DB.bills = DB.bills.filter(b => !(b[2] === k[0] && monthKey(b[1]) > month && !(Number(b[19]) > 0) && !(Number(b[20]) > 0) && !(Number(b[16]) > 0)));
  if (DB.bills.length !== before) { touch(); recalc(); }
  return { message: k[1] + ' в архиве. Последнее занятие: ' + p.date + '. Начисления после этой даты не делаются; долг, если есть, остаётся в отчётах.' };
}
function mobileUnarchive_(p) {
  const k = DB.kids.find(k => k[0] === p.child); if (!k) throw Error('Ребёнок не найден');
  if (!isArchived_(k)) return { message: 'Ребёнок не в архиве' };
  const events = termsEvents_(k[0]), month = [monthKey(todayKey()), events.at(-1)?.after.month || ''].sort().pop();
  const cur = termsAt_(k, month), t = { requestId: 'E-' + uuid(), month, group: cur.group, end: '', plan: cur.plan, tariff: cur.tariff, status: 'Занимается' };
  if (!DB.groups.some(g => g[1] === t.group && g[5] === 'Да')) return { rejected: true, message: 'Прежняя группа скрыта. Верните группу или после возврата измените группу в карточке.' };
  audit(TERMS_ACTION, k[0], JSON.stringify(cur), JSON.stringify(t));
  k[16] = ''; k[17] = ''; audit('Из архива', k[0], '', 'С ' + month);
  ensureMonth(month + '-01'); recalc();
  return { message: k[1] + ' снова занимается с ' + month + '. Проверьте группу и тариф в карточке.' };
}

const MUTATING = new Set(['addChild', 'contacts', 'terms', 'opening', 'visitsBatch', 'bulkVisit', 'bulkClear', 'payment', 'cancelPayment', 'month', 'illness', 'moveSession', 'finance', 'addGroup', 'editGroup', 'groupActive', 'archive', 'unarchive']);
function clubApi(action, p) {
  p = p || {}; if (!DB) throw Error('Данные не загружены'); touch();
  if (action === 'start') return { user: 'local', today: todayKey(), month: monthKey(todayKey()), groups: DB.groups.filter(g => g[5] === 'Да').map(g => ({ id: g[0], name: g[1] })), children: DB.kids.map(k => ({ id: k[0], name: k[1], group: termsAt_(k, monthKey(todayKey())).group, archived: isArchived_(k) })).sort((a, b) => a.name.localeCompare(b.name, 'ru')) };
  if (action === 'card') return mobileCard_(p);
  if (action === 'groups') return mobileGroups_();
  if (action === 'addGroup') return mobileAddGroup_(p);
  if (action === 'editGroup') return mobileEditGroup_(p);
  if (action === 'groupActive') return mobileGroupActive_(p);
  if (action === 'archive') return mobileArchive_(p);
  if (action === 'unarchive') return mobileUnarchive_(p);
  if (action === 'contacts') return mobileContacts_(p);
  if (action === 'opening') return mobileOpening_(p);
  if (action === 'terms') return mobileTerms_(p);
  if (action === 'addChild') return mobileAddChild_(p);
  if (action === 'day') return mobileDay_(p);
  if (action === 'schedule') { mobileDate_(p.month, true); return { created: DB.bills.some(b => monthKey(b[1]) === p.month), sessions: DB.sessions.filter(s => monthKey(s[4]) === p.month && (!p.group || s[2] === p.group)).map(s => ({ id: s[0], date: dayKey(s[4]), original: dayKey(s[3]), group: s[2], status: s[7], time: String(s[5] || '') })).sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time)) }; }
  if (action === 'visitsBatch') return mobileVisitsBatch_(p);
  if (action === 'bulkVisit') return mobileBulkVisit_(p);
  if (action === 'bulkClear') return mobileBulkVisit_(p, '');
  if (action === 'payment') return mobilePayment_(p);
  if (action === 'payments') return mobilePayments_(p);
  if (action === 'cancelPayment') return mobileCancelPayment_(p);
  if (action === 'finance') return mobileFinance_(p);
  if (action === 'illness') return mobileIllness_(p);
  if (action === 'moveSession') return mobileMoveSession_(p);
  if (action === 'month') { ensureMonth(mobileDate_(p.month, true)); recalc(); return { message: 'Месяц готов. Повторный запуск не создаёт дубликаты.' }; }
  throw Error('Действие не поддерживается');
}

// ---------- Хранение на устройстве (IndexedDB) ----------
const Store = {
  db: null,
  open() { return this.db || (this.db = new Promise((res, rej) => { const r = indexedDB.open('club-offline', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); })); },
  async get(key) { const db = await this.open(); return new Promise((res, rej) => { const q = db.transaction('kv').objectStore('kv').get(key); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); },
  async set(key, val) { const db = await this.open(); return new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(val, key); tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); }); }
};
function validateData(obj) {
  const t = obj && obj.tables; if (!t || obj.app !== 'club-offline') throw Error('Это не файл данных клуба');
  for (const n of TABLES) if (!Array.isArray(t[n])) throw Error('В файле нет таблицы: ' + n);
  if (!t.groups.length) throw Error('В файле нет групп');
  return t;
}
async function loadDB() { const saved = await Store.get('db'); if (saved) DB = saved; return !!saved; }
async function saveDB() { DB.savedAt = stamp(); await Store.set('db', DB); }
async function importData(obj) { const t = validateData(obj); DB = {}; for (const n of TABLES) DB[n] = t[n]; DB.importedAt = stamp(); DB.lastBackup = obj.source ? '' : (obj.exported || ''); touch(); await saveDB(); }
function exportData() { return { app: 'club-offline', version: 1, exported: stamp(), tables: Object.fromEntries(TABLES.map(n => [n, DB[n]])) }; }
async function markBackup() { DB.lastBackup = stamp(); await saveDB(); }
// Каждый изменяющий вызов атомарен: при ошибке данные откатываются, при успехе сразу записываются на устройство.
async function localApi(action, p) {
  if (!MUTATING.has(action)) return clubApi(action, p);
  const snap = JSON.stringify(DB);
  try { const r = clubApi(action, p); if (r && r.rejected) { DB = JSON.parse(snap); touch(); return r; } await saveDB(); return r; }
  catch (e) { DB = JSON.parse(snap); touch(); throw e; }
}
if (typeof module !== 'undefined') module.exports = { clubApi, calculate, recalc, ensureMonth, setDB: d => { DB = d; touch(); }, getDB: () => DB, exportData };
