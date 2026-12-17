// Счета ТНС энерго за электричество: распознавание, комплект за месяц (аванс 30%,
// аванс 40%, окончательный), пени и полная статистика месяца для кнопок в канале.
import { MONTH_NAMES, monthTitle, monthStart, monthKey, doneIn, STOP_GROUPS, shortStation, IT_CHARGE_FEE } from './core.mjs';

// Расходы помимо электричества (со слов владельца): комиссия IT Charge и постоянные.
const FIXED_MONTH = 50000 / 12 + 200; // ИП 50 тыс. ₽ в год + связь 200 ₽ в месяц
const DEFAULT_TARIFF_VAT = 13.34; // ₽/кВт⋅ч с НДС, если в счетах месяца тарифа нет
const VAT = 0.22;

const MSK = 3 * 3600e3;
const nf0 = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const nf2 = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const plural = (n, one, few, many) => {
  const n10 = n % 10;
  const n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return one;
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return few;
  return many;
};
const ruNum = (s) => Number(String(s).replace(/\s/g, '').replace('−', '-').replace(',', '.'));
const MONTH_STEMS = ['янв', 'фев', 'мар', 'апр', 'мая|май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const monthIndex = (word) => MONTH_STEMS.findIndex((st) => new RegExp(`^(${st})`, 'i').test(word));
const keyOf = (y, m) => `${y}-${String(m + 1).padStart(2, '0')}`;
const startOfKey = (key) => {
  const [y, m] = key.split('-').map(Number);
  return Date.UTC(y, m - 1, 1) - MSK;
};

export const KINDS = { adv30: 'аванс 30%', adv40: 'аванс 40%', final: 'окончательный', penalty: 'пени' };

// Строки PDF → счета. ТНС присылает пакетом: окончательный за месяц, аванс 40% и 30% на следующие, УПД
// и ведомость; каждый счёт начинается со строки «СЧЕТ № …». Отдельный счёт на пени — так же, один в файле.
// Каждый счёт: { number, issued, kind, month: 'YYYY-MM', amount, kwh, tariff } (+ id у пеней из окончательного;
// у окончательного ещё accrued — начислено за месяц с НДС — и meters из ведомости).
export function parseInvoices(lines) {
  if (!/ТНС энерго|электроэнерги/i.test(lines.join('\n'))) return [];
  const starts = lines.flatMap((l, i) => (/^СЧЕТ(\s|$)/.test(l.trim()) ? [i] : []));
  const blocks = starts.length > 1 ? starts.map((st, k) => lines.slice(st, starts[k + 1])) : [lines];
  const invs = blocks.flatMap((b) => {
    // УПД и ведомость идут после последнего счёта — в его разбор не берём
    const end = b.findIndex((l) => /^(Универсальный|Ведомость электропотребления)/.test(l.trim()));
    return parseOne(end > 0 ? b.slice(0, end) : b);
  });
  // счёт общий на обе станции; ведомость делит его по точкам учёта — кладём её к окончательному за тот же месяц
  const sheet = parseSheet(lines);
  const fin = sheet && invs.find((i) => i.kind === 'final' && i.month === sheet.month);
  if (fin) {
    fin.meters = sheet.meters;
    // в старых пакетах строка энергии — по каждой точке учёта отдельно; объём месяца — сумма по ведомости
    fin.kwh = Math.round(sheet.meters.reduce((a, m) => a + m.kwh, 0) * 1000) / 1000;
    fin.accrued ??= round2(sheet.meters.reduce((a, m) => a + m.rub, 0));
  }
  return invs;
}

// Акт сверки (раз в квартал в пакете) — начислено за каждый месяц с начала года:
// «Счет-фактура № 1000/23700/01 от 30.04.2026  41 928,10», дата иногда переносится на следующую строку.
// → [{ month: 'YYYY-MM', accrued }]
export function parseAct(lines) {
  const at = lines.findIndex((l) => /^АКТ СВЕРКИ/.test(l.trim()));
  if (at < 0) return [];
  const out = new Map();
  for (let i = at; i < lines.length; i++) {
    const m = lines[i].match(/Счет-фактура\s*№\s*\S+\s+от\s*(\d{2}\.\d{2}\.\d{4})?\s+(-?\d[\d\s]*,\d{2})\s*$/);
    const date = m && (m[1] ?? lines[i + 1]?.trim().match(/^\d{2}\.\d{2}\.\d{4}$/)?.[0]);
    if (date) out.set(`${date.slice(6)}-${date.slice(3, 5)}`, ruNum(m[2]));
  }
  return [...out].map(([month, accrued]) => ({ month, accrued }));
}

// Ведомость электропотребления: строка точки учёта —
// «128000028373  47684209  31  150  1929  1981  OUT  52  60  3 120  НН  Первая  3 120  40947,17»
// (номер точки, …, макс. мощность, показания, тип, разность, коэффициент, расход, уровень напряжения, …, объём, сумма с НДС).
function parseSheet(lines) {
  const at = lines.findIndex((l) => /^Ведомость электропотребления/.test(l.trim()));
  if (at < 0) return null;
  const rest = lines.slice(at);
  const mm = rest.join('\n').match(/Месяц:\s*([А-Яа-яё]+)\s+(\d{4})/);
  if (!mm || monthIndex(mm[1]) < 0) return null;
  const meters = [];
  for (const l of rest) {
    const cells = l.trim().split(/\s{2,}/);
    if (!/^\d{12}$/.test(cells[0])) continue;
    const num = (c) => (/^-?[\d\s]+(,\d+)?$/.test(c ?? '') ? ruNum(c) : NaN);
    const kwh = num(cells.at(-2));
    const rub = num(cells.at(-1));
    // мощность — за три колонки до типа показаний (OUT, бывает и «ДС»): «… 150  1929  1981  OUT»
    const type = cells.findIndex((c) => /^[A-ZА-ЯЁ]{2,4}$/.test(c));
    const power = type > 3 ? num(cells[type - 3]) : NaN;
    if (!Number.isNaN(kwh) && !Number.isNaN(rub)) meters.push({ point: cells[0], power: Number.isNaN(power) ? null : power, kwh, rub });
  }
  return meters.length ? { month: keyOf(Number(mm[2]), monthIndex(mm[1])), meters } : null;
}

// Числа из строки таблицы, разбитой на колонки двойными пробелами (номер строки «1» в начале — не число таблицы).
const rowNums = (row) => row.split(/\s{2,}/).slice(1).filter((c) => /^-?[\d\s]+(,\d+)?$/.test(c.trim())).map(ruNum).filter((x) => !Number.isNaN(x));

function parseOne(lines) {
  const text = lines.join('\n');
  // номер: «№ 12100001187/201769 от 30.09.2026» в пакете, «№ 1000/70625/01 от 31.10.2026г.» в отдельном счёте
  const numM = text.match(/№\s*(\d+(?:\/\d+)+)\s+от\s+(\d{2})\.(\d{2})\.(\d{4})/);
  if (!numM) return [];
  const issued = `${numM[4]}-${numM[3]}-${numM[2]}`;
  const inv = { number: numM[1], issued, amount: null, kwh: null, tariff: null };
  const payM = text.match(/К оплате:?\s*(-?[\d\s]+,\d{2})\s*руб/i);
  if (/оплату\s+пеней/i.test(text)) {
    // пени относим к месяцу, в котором выставлен счёт
    return payM ? [{ ...inv, amount: ruNum(payM[1]), kind: 'penalty', month: issued.slice(0, 7) }] : [];
  }
  const per = text.match(/(?:(\d{2})\s*%\s*)?за\s+([А-Яа-яё]+)\s+(\d{4})\s*г/i);
  if (!per || monthIndex(per[2]) < 0) return [];
  const kind = per[1] === '30' ? 'adv30' : per[1] === '40' ? 'adv40' : per[1] ? null : 'final';
  if (!kind) return [];
  const month = keyOf(Number(per[3]), monthIndex(per[2]));
  // строки с энергией: «1  НН: электроэнергия … (менее 670 кВт)  982,89  10,93252  10 745,46  2 364,00  13 109,46»;
  // в старых счетах — по строке на каждую точку учёта, объём складываем
  const rows = lines.map((l) => l.trim()).filter((l) => /^\d+\s+\S+:\s*электроэнергия/i.test(l)).map(rowNums).filter((v) => v.length >= 2);
  if (rows.length) {
    inv.kwh = Math.round(rows.reduce((a, v) => a + v[0], 0) * 1000) / 1000;
    inv.tariff = rows[0][1];
  }
  if (kind !== 'final') return payM ? [{ ...inv, amount: ruNum(payM[1]), kind, month }] : [];
  // окончательный в пакете: «Итого к оплате по счёту» — остаток после авансов (последняя колонка строки «Электроэнергия»),
  // объём — по счётчику за весь месяц; пени, начисленные в этом месяце, — в той же таблице.
  // Отдельный счёт («Окончательный расчет за октябрь») — без этой таблицы: в нём вся сумма за месяц, авансы не вычтены.
  const debt = lines.find((l) => /^\d+\s+Электроэнергия(\s|$)/.test(l.trim()));
  const totalM = text.match(/Всего с НДС:?\s*(-?[\d\s]+,\d{2})/i);
  const amount = debt ? rowNums(debt).at(-1) : totalM ? ruNum(totalM[1]) : undefined;
  if (amount == null) return [];
  // к оплате бывает 0, если авансы переплатили; начислено за месяц — колонка «Начислено» той же строки
  const out = [{ ...inv, amount, kind, month, accrued: debt ? rowNums(debt)[1] ?? null : totalM ? ruNum(totalM[1]) : null }];
  const peni = lines.find((l) => /^\d+\s+ПЕНИ(\s|$)/i.test(l.trim()));
  const accrued = peni ? rowNums(peni)[1] : 0; // колонки: долг на начало, начислено, перерасчёт, оплачено, …
  if (accrued > 0) out.push({ id: `${numM[1]}-пени`, number: numM[1], issued, amount: accrued, kwh: null, tariff: null, kind: 'penalty', month });
  return out;
}

// Ручной ввод ответом на «не смог распознать»: «30% октябрь 2026 13109,46», «окончательный сентябрь 4321,10», «пени сентябрь 66,43».
export function parseManual(text, now = Date.now()) {
  const t = text.toLowerCase();
  const kind = /\b30\s*%/.test(t) ? 'adv30' : /\b40\s*%/.test(t) ? 'adv40' : /оконч|финал|итог/.test(t) ? 'final' : /пен/.test(t) ? 'penalty' : null;
  const mWord = t.split(/[\s,.;]+/).find((w) => /^[а-яё]{3,}$/.test(w) && monthIndex(w) >= 0 && !/оконч|финал|пен|аванс/.test(w));
  // сумма — последнее число (с копейками или целое); год и проценты убираем, чтобы не склеились с ней
  const rest = t.replace(/\b(30|40)\s*%/g, ' ').replace(/\b20\d\d\b/g, ' ');
  const amountM = rest.match(/-?\d[\d\s]*[.,]\d{1,2}(?!\d)/g) ?? rest.match(/\d[\d\s]*\d|\d/g);
  if (!kind || !mWord || !amountM) return null;
  const m = monthIndex(mWord);
  const yearM = t.match(/\b(20\d\d)\b/);
  const nowY = new Date(now + MSK).getUTCFullYear();
  const nowM = new Date(now + MSK).getUTCMonth();
  const year = yearM ? Number(yearM[1]) : m > nowM + 1 ? nowY - 1 : nowY;
  return { number: null, issued: null, kind, month: keyOf(year, m), amount: ruNum(amountM.at(-1).replace('.', ',')), kwh: null, tariff: null };
}

// Состояние комплекта счетов месяца: для каждого вида — счёт, «ждём» или «не хватает».
// Авансы ТНС выставляет 1-го числа месяца (оплата до 10-го и 25-го), окончательный — в начале следующего (до 18-го).
export function monthInvoices(invoices, key, now = Date.now()) {
  const s = startOfKey(key);
  const nextS = monthStart(s, 1);
  const expectFrom = { adv30: s, adv40: s, final: nextS + 9 * 86400e3 };
  const due = { adv30: s + 9 * 86400e3, adv40: s + 24 * 86400e3, final: nextS + 17 * 86400e3 };
  const mine = invoices.filter((i) => i.month === key);
  // «не хватает» — только с месяца, за который загружен самый ранний счёт; раньше счета просто не вели
  const tracking = invoices.some((i) => i.kind !== 'penalty' && i.month <= key);
  const items = ['adv30', 'adv40', 'final'].map((kind) => {
    const inv = mine.find((i) => i.kind === kind) ?? null;
    const state = inv ? 'ok' : !tracking ? 'none' : now >= expectFrom[kind] ? 'missing' : 'waiting';
    return { kind, inv, state, due: due[kind] };
  });
  const penalties = mine.filter((i) => i.kind === 'penalty');
  return { key, items, penalties, tracking, complete: items.every((i) => i.inv), missing: items.filter((i) => i.state === 'missing') };
}

const dateRu = (ms) => {
  const d = new Date(ms + MSK);
  return `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.${d.getUTCFullYear()}`;
};
const missingText = (st) => st.missing.map((i) => KINDS[i.kind]).join(', ');

const round2 = (x) => Math.round(x * 100) / 100;
const meterList = (inv) => (typeof inv?.meters === 'string' ? JSON.parse(inv.meters) : inv?.meters); // из D1 приходит строкой
// Начислено за месяц по окончательному счёту (или по акту сверки), с НДС: из таблицы задолженности,
// иначе сумма по ведомости, иначе объём × тариф + НДС. Сумма авансов и «к оплате» для этого не годится:
// переплата переходит на следующий месяц, и окончательный бывает нулевым.
const monthCharge = (inv) => {
  if (inv?.kind !== 'final') return null;
  if (inv.accrued != null) return inv.accrued;
  const m = meterList(inv);
  if (m?.length) return round2(m.reduce((a, x) => a + x.rub, 0));
  return inv.kwh && inv.tariff ? round2(round2(inv.kwh * inv.tariff) * (1 + VAT)) : null;
};
// Свет за месяц по счетам — начислено по окончательному или акту сверки; null — пока неизвестно.
const monthElectricity = (st) => monthCharge(st.items.find((i) => i.kind === 'final').inv);

// Сколько стоит свет на 1 кВт⋅ч, отпущенный машинам: начислено ТНС ÷ отпущено по IT Charge за последние
// PRICE_MONTHS месяцев, где начисление известно, — так в цене сразу НДС и потери станции (по счётчику всегда
// больше, чем машинам). Месяцев немного: тариф ТНС меняется каждый месяц, длинная средняя за ним не успевает.
// monthKwh — { 'YYYY-MM': кВт⋅ч }. Если таких месяцев нет — тариф из последнего счёта с НДС, без потерь.
const PRICE_MONTHS = 3;
export function electricityPerKwh(invoices, monthKwh = {}) {
  let rub = 0;
  let kwh = 0;
  const months = [];
  for (const [key, k] of Object.entries(monthKwh).sort((a, b) => b[0].localeCompare(a[0]))) {
    if (months.length >= PRICE_MONTHS) break;
    const e = k > 0 ? monthElectricity(monthInvoices(invoices, key)) : null;
    if (e == null) continue;
    rub += e;
    kwh += k;
    months.push(key);
  }
  if (kwh > 0) return { perKwh: rub / kwh, months: months.sort() };
  const last = invoices.filter((i) => i.tariff).sort((a, b) => b.month.localeCompare(a.month))[0];
  return { perKwh: last ? last.tariff * (1 + VAT) : DEFAULT_TARIFF_VAT, months: [] };
}

// Тариф ТНС за месяц, ₽/кВт⋅ч без НДС: из окончательного счёта, иначе — из авансов того же пакета
// (40% на следующий месяц и 30% через месяц ТНС считает по цене только что закрытого месяца); null — неизвестен.
export function monthTariff(invoices, key) {
  const s = startOfKey(key);
  const next = monthKey(monthStart(s, 1));
  const after = monthKey(monthStart(s, 2));
  const inv = invoices.find((i) => i.tariff && i.kind === 'final' && i.month === key)
    ?? invoices.find((i) => i.tariff && ((i.kind === 'adv40' && i.month === next) || (i.kind === 'adv30' && i.month === after)));
  return inv?.tariff ?? null;
}

const STATE_ICON = { ok: '✅', missing: '❌', waiting: '⏳', none: '⚪' };
const invoiceSummary = (inv) => {
  const charge = monthCharge(inv);
  if (charge != null && Math.abs(inv.amount - charge) < 0.005 && inv.amount > 0) return `${nf2.format(inv.amount)} ₽ — вся сумма за месяц${inv.kwh ? `, ${nf2.format(inv.kwh)} кВт⋅ч` : ''}; оплаченные авансы в счёте не вычтены`;
  if (charge != null) return `к оплате ${nf2.format(inv.amount)} ₽ · за месяц начислено ${nf2.format(charge)} ₽${inv.kwh ? ` за ${nf2.format(inv.kwh)} кВт⋅ч по счётчикам обеих станций` : ' (по акту сверки)'}`;
  return `${nf2.format(inv.amount)} ₽${inv.kwh != null ? ` · ${nf2.format(inv.kwh)} кВт⋅ч` : ''}`;
};
const updatedNote = ({ mode, existing, inv }) => (mode !== 'updated' ? ''
  : ` — дополнил запись, введённую вручную${Math.abs(existing.amount - inv.amount) > 0.005 ? ` (там было ${nf2.format(existing.amount)} ₽)` : ''}`);

// Ответ на загруженный файл. results: [{ inv, mode: new | updated (была ручная запись) | duplicate, existing }],
// statuses: месяц → monthInvoices(…) для месяцев из файла; actMonths — месяцы, где акт сверки уточнил начисление.
export function formatInvoiceAck(results, statuses, { actMonths = [] } = {}) {
  const lines = [];
  const titleOf = (inv) => monthTitle(startOfKey(inv.month));
  if (results.length === 1) {
    const r = results[0];
    const { inv, existing } = r;
    lines.push(r.mode === 'duplicate'
      ? `♻️ <b>Уже есть</b> ${KINDS[inv.kind]} за ${titleOf(inv)}${existing && Math.abs(existing.amount - inv.amount) > 0.005 ? ` на ${nf2.format(existing.amount)} ₽ — этот счёт не добавил. Если он исправленный, ответь «удалить» на старый и загрузи снова` : ''}`
      : `📄 <b>Счёт принят:</b> ${KINDS[inv.kind]} за ${titleOf(inv)}${updatedNote(r)}`);
    lines.push(`💰 ${invoiceSummary(inv)}${inv.number ? ` · №${esc(inv.number)}` : ''}`);
  } else {
    const n = results.length;
    const fresh = results.filter((r) => r.mode !== 'duplicate').length;
    lines.push(`📄 <b>В файле ${n} ${plural(n, 'счёт', 'счёта', 'счетов')}</b>${fresh < n ? ` · ${fresh ? `новых ${fresh}` : 'все уже были'}` : ''}`);
    for (const r of results) {
      const dup = r.mode === 'duplicate' ? ` — уже был${Math.abs(r.existing.amount - r.inv.amount) > 0.005 ? ` на ${nf2.format(r.existing.amount)} ₽, не добавил` : ''}` : '';
      lines.push(`${r.mode === 'duplicate' ? '♻️' : '✅'} ${KINDS[r.inv.kind]} за ${titleOf(r.inv)} — ${invoiceSummary(r.inv)}${dup}${updatedNote(r)}`);
    }
  }
  const sts = [...statuses.values()];
  for (const st of sts) {
    const title = monthTitle(startOfKey(st.key));
    lines.push(`🧾 За ${title}: ${st.items.map((i) => `${STATE_ICON[i.state]} ${KINDS[i.kind]}`).join(' · ')}`);
    if (st.missing.length) lines.push(`⚠️ Не хватает${sts.length > 1 ? ` за ${title}` : ''}: ${missingText(st)}`);
    else if (st.complete && sts.length === 1) lines.push('✅ Все счета за месяц на месте');
  }
  if (actMonths.length) lines.push(`📑 По акту сверки уточнил начисления: ${actMonths.map((k) => monthTitle(startOfKey(k))).join(', ')}`);
  return lines.join('\n');
}

// Название PDF по счетам в нём: пакет ТНС — по месяцу окончательного, отдельный счёт (или комплект авансов
// без окончательного) — по виду и месяцу каждого счёта.
const invTitle = (i) => `${KINDS[i.kind][0].toUpperCase() + KINDS[i.kind].slice(1)} за ${monthTitle(startOfKey(i.month))}`;
export function docTitle(list) {
  const fin = list.find((i) => i.kind === 'final');
  return list.length > 1 && fin ? `Пакет за ${monthTitle(startOfKey(fin.month))}` : list.map(invTitle).join(', ');
}

// Кнопки-ссылки на PDF в канале для карточки месяца — документы, где есть счёт за этот месяц.
// docs: [{ doc_msg, invoices: [{ month, kind }] }]; link(msgId) — ссылка на сообщение канала.
export function docButtons(docs, key, link) {
  const rank = { final: 0, penalty: 1, adv40: 2, adv30: 3 };
  return docs.map((d) => {
    const list = typeof d.invoices === 'string' ? JSON.parse(d.invoices) : d.invoices;
    const here = list.filter((i) => i.month === key);
    if (!here.length) return null;
    // у пакета дописываем, что в нём за этот месяц, — если это не сам окончательный; комплект авансов — по счетам месяца
    const fin = list.find((i) => i.kind === 'final');
    const text = !fin ? here.map(invTitle).join(', ') : `${docTitle(list)}${list.length > 1 && fin.month !== key ? ` — ${here.map((i) => KINDS[i.kind]).join(', ')}` : ''}`;
    return { order: Math.min(...here.map((i) => rank[i.kind] ?? 9)), msg: d.doc_msg, text: `📄 ${text}` };
  }).filter(Boolean).sort((a, b) => a.order - b.order || b.msg - a.msg).slice(0, 8).map((b) => [{ text: b.text, url: link(b.msg) }]);
}

export const UNRECOGNIZED = '❓ <b>Не смог распознать счёт.</b> Ответь на это сообщение текстом, например:\n<code>30% октябрь 2026 13109,46</code>\n<code>окончательный сентябрь 2026 4321,10</code>\n<code>пени сентябрь 2026 66,43</code>';

// Кнопки по месяцам: последние 12, по три в ряд; ✅ — все счета есть, ⚠️ — каких-то не хватает.
export function monthsKeyboard(invoices, now = Date.now()) {
  const SHORT = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
  const buttons = [];
  // окно — 12 месяцев до текущего; если уже есть счёт за следующий месяц, сдвигаем на него
  const ahead = invoices.some((i) => i.month > monthKey(monthStart(now))) ? 1 : 0;
  for (let n = 11 - ahead; n >= -ahead; n--) {
    const s = monthStart(now, -n);
    const key = monthKey(s);
    const st = monthInvoices(invoices, key, now);
    const d = new Date(s + MSK);
    const mark = st.complete ? ' ✅' : st.missing.length ? ' ⚠️' : '';
    buttons.push({ text: `${SHORT[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}${mark}`, callback_data: `m:${key}` });
  }
  const rows = [];
  for (let i = 0; i < buttons.length; i += 3) rows.push(buttons.slice(i, i + 3));
  return { inline_keyboard: rows };
}

const MENU_TEXT = '📅 <b>Статистика по месяцам</b>\nНажми месяц — покажу выручку, зарядки, счета ТНС энерго и прибыль.\n✅ — все счета на месте · ⚠️ — какого-то счёта не хватает';

// Напоминания под кнопками месяцев. Декларация УСН — каждый год сама; сумма взносов 1% у каждого года своя — следующую дописать сюда.
const TAX_DUES = [{ text: '1% взносов за 2026 год (37 000 ₽)', due: Date.UTC(2027, 6, 1) - MSK }];
const declaration = (year) => ({ text: `Декларация УСН за ${year - 1} год`, due: Date.UTC(year, 3, 25) - MSK });

export function menuText(now = Date.now()) {
  const open = (r) => now < r.due + 86400e3; // срок держим до конца его дня
  const year = new Date(now + MSK).getUTCFullYear();
  const dues = [[declaration(year), declaration(year + 1)].find(open), ...TAX_DUES.filter(open)].sort((a, b) => a.due - b.due);
  return [MENU_TEXT, '', '🔔 <b>Напоминания</b>', ...dues.map((r) => `• ${r.text} — до ${dateRu(r.due)}`)].join('\n');
}

// Полная статистика месяца: зарядки из IT Charge + счета ТНС + прибыль.
// costs — electricityPerKwh(…): им оцениваем свет, пока окончательного счёта нет.
export function formatMonthStats({ cur, prev, mStart, mEnd }, invoices, now = Date.now(), { costs = null } = {}) {
  const key = monthKey(mStart);
  const done = doneIn(cur, mStart, mEnd);
  const rub = done.reduce((a, r) => a + (r.invoice?.amount ?? r.payment?.amount ?? 0), 0);
  const kwh = done.reduce((a, r) => a + r.totalKW, 0);
  const title = monthTitle(mStart);
  const lines = [`📊 <b>${title[0].toUpperCase() + title.slice(1)} — полная статистика</b>`];
  // счёт на аванс 30% выставляют 1-го, поэтому следующий месяц может быть в меню раньше, чем начался
  const future = mStart > now;
  if (future) lines.push('<i>месяц ещё не начался — пока только счета</i>');
  else if (mEnd > now) lines.push(`<i>месяц ещё идёт — данные по ${dateRu(now)}</i>`);
  if (!future) lines.push(`💰 Выручка: <b>${nf2.format(rub)} ₽</b> · ${done.length} ${plural(done.length, 'зарядка', 'зарядки', 'зарядок')} · ${nf0.format(kwh)} кВт⋅ч`);
  const byStation = new Map();
  for (const r of done) {
    const a = byStation.get(r.chargingStation?.name) ?? { rub: 0, kwh: 0, n: 0 };
    a.rub += r.invoice?.amount ?? r.payment?.amount ?? 0;
    a.kwh += r.totalKW;
    a.n++;
    byStation.set(r.chargingStation?.name, a);
  }
  if (byStation.size > 1 && !future) for (const [name, a] of [...byStation].sort((x, y) => y[1].rub - x[1].rub)) lines.push(`• ${esc(shortStation(name))} — ${nf2.format(a.rub)} ₽ · ${a.n} · ${nf0.format(a.kwh)} кВт⋅ч`);
  if (done.length) {
    const counts = new Map(STOP_GROUPS.map(([k]) => [k, 0]));
    let other = 0;
    for (const r of done) counts.has(r.stopInitiator) ? counts.set(r.stopInitiator, counts.get(r.stopInitiator) + 1) : other++;
    const pct = (n) => `${Math.round((n / done.length) * 100)}%`;
    const parts = STOP_GROUPS.map(([k, label]) => `${label.replace(' (машина зарядилась)', '')} ${pct(counts.get(k))}`);
    if (other) parts.push(`прочее ${pct(other)}`);
    lines.push(`🛑 Кто остановил: ${parts.join(' · ')}`);
  }
  if (prev.length && kwh > 0 && !future) {
    lines.push(`📈 кВт⋅ч к прошлым годам: ${prev.map((p) => {
      const d = (kwh / p.kwh - 1) * 100;
      return `${new Date(p.start + MSK).getUTCFullYear()} ${Math.abs(d) < 0.5 ? '•' : d > 0 ? '▲ +' : '▼ −'}${nf0.format(Math.abs(d))}%`;
    }).join(' · ')}`);
  }

  // счета ТНС энерго
  const st = monthInvoices(invoices, key, now);
  lines.push('', '⚡ <b>Счета ТНС энерго</b>');
  for (const i of st.items) {
    if (i.inv) lines.push(`✅ ${KINDS[i.kind]} — ${invoiceSummary(i.inv)}`);
    else if (i.state === 'missing') lines.push(`❌ ${KINDS[i.kind]} — нет счёта (оплата до ${dateRu(i.due)})`);
    else if (i.state === 'waiting') lines.push(`⏳ ${KINDS[i.kind]} — ещё не выставлен`);
  }
  if (!st.tracking && !st.items.some((i) => i.inv)) lines.push('⚪ счета за этот месяц не загружены');
  const pen = st.penalties.reduce((a, i) => a + i.amount, 0);
  if (st.penalties.length) lines.push(`💸 пени — ${nf2.format(pen)} ₽`);
  if (future) return lines.join('\n');

  // прибыль: электричество по счетам, если они есть; иначе — оценка по отпущенным кВт⋅ч
  const fin = st.items.find((i) => i.kind === 'final').inv;
  const tariff = monthTariff(invoices, key);
  const tariffInv = st.items.find((i) => i.inv?.tariff)?.inv; // авансы месяца — по цене одного из прошлых месяцев
  const tariffVat = tariff ? tariff * (1 + VAT) : tariffInv ? tariffInv.tariff * (1 + VAT) : DEFAULT_TARIFF_VAT;
  // точнее всего — окончательный счёт из PDF (весь месяц по счётчику), потом полный комплект счетов, иначе оценка
  const charge = monthCharge(fin);
  const billed = st.items.reduce((a, i) => a + (i.inv?.amount ?? 0), 0);
  const billedMonth = monthElectricity(st);
  const exact = billedMonth != null;
  const estPerKwh = costs?.months?.length ? costs.perKwh : tariffVat; // средняя по счетам — с потерями станции
  const electricity = billedMonth ?? kwh * estPerKwh;
  const fee = rub * IT_CHARGE_FEE;

  // счёт общий на обе станции; ведомость делит его по счётчикам — станцию узнаём по мощности (DC150 → 150, АС22 → 22)
  const perStation = [];
  const meters = meterList(fin);
  // мощность точки в ведомости бывает разной (в октябре 2026 у DC150 — 85 вместо 150): сверяем со всеми, что знаем по этой точке
  const pointPowers = new Map();
  for (const i of invoices) for (const m of meterList(i) ?? []) if (m.power != null) pointPowers.set(m.point, new Set([...(pointPowers.get(m.point) ?? []), m.power]));
  if (meters?.length) {
    lines.push('🔌 Счёт общий на обе станции, по счётчикам:');
    for (const m of meters) {
      const powers = pointPowers.get(m.point) ?? new Set(m.power != null ? [m.power] : []);
      const name = [...byStation.keys()].find((n) => powers.has(Number(shortStation(n ?? '').replace(/\D/g, ''))));
      const a = byStation.get(name) ?? { rub: 0, kwh: 0 };
      const label = name ? esc(shortStation(name)) : m.power != null ? `станция ${nf0.format(m.power)} кВт` : `точка ${m.point}`;
      const d = m.kwh > 0 ? ((m.kwh - a.kwh) / m.kwh) * 100 : null; // меньше нуля — показания сдвинулись между месяцами
      const loss = d != null ? ` (разница ${d <= -0.5 ? '−' : ''}${nf0.format(Math.abs(d))}%)` : '';
      lines.push(`• ${label} — ${nf0.format(m.kwh)} кВт⋅ч на ${nf0.format(m.rub)} ₽ · машинам ${nf0.format(a.kwh)}${loss}`);
      perStation.push({ label, profit: a.rub - m.rub - a.rub * IT_CHARGE_FEE });
    }
  } else if (charge != null && fin.kwh > 0 && kwh > 0) {
    const diff = fin.kwh - kwh;
    lines.push(`🔌 По счётчикам обеих станций ${nf0.format(fin.kwh)} кВт⋅ч, машинам отпущено ${nf0.format(kwh)} — разница ${nf0.format(diff)} кВт⋅ч (${nf0.format((diff / fin.kwh) * 100)}%)`);
  }

  // цена кВт⋅ч: тариф ТНС и во что обошёлся кВт⋅ч, отданный машинам (счёт с НДС ÷ отпущено — сюда входят потери станции)
  const perDelivered = exact && kwh > 0 ? electricity / kwh : null;
  if (tariff || perDelivered) {
    const parts = [tariff ? `тариф ТНС ${nf2.format(tariff * (1 + VAT))} ₽/кВт⋅ч с НДС` : 'тариф ТНС неизвестен — он в PDF окончательного счёта'];
    if (perDelivered) {
      const d = tariff ? (perDelivered / (tariff * (1 + VAT)) - 1) * 100 : null;
      const vs = d == null ? '' : d >= 0.5 ? ` (+${nf0.format(d)}% к тарифу: потери станции)` : d <= -0.5 ? ` (−${nf0.format(-d)}% к тарифу)` : '';
      parts.push(`кВт⋅ч машинам обошёлся в <b>${nf2.format(perDelivered)} ₽</b>${vs}`);
    }
    lines.push(`💡 Свет: ${parts.join(' · ')}`);
  }

  const fixed = FIXED_MONTH * Math.min(1, Math.max(0, (Math.min(now, mEnd) - mStart) / (mEnd - mStart)));
  const profit = rub - electricity - fee - fixed - pen;
  lines.push('', '🧮 <b>Прибыль</b>');
  lines.push(`выручка ${nf0.format(rub)} − электричество ${exact ? '' : '≈ '}${nf0.format(electricity)} − комиссия IT Charge ${nf0.format(fee)} − ИП и связь ${nf0.format(fixed)}${pen ? ` − пени ${nf0.format(pen)}` : ''}`);
  lines.push(`= <b>${exact ? '' : '≈ '}${nf0.format(profit)} ₽</b>`);
  if (perStation.length > 1) {
    lines.push(`по станциям (выручка − свет − комиссия): ${perStation.map((x) => `${x.label} ${x.profit < 0 ? '−' : ''}${nf0.format(Math.abs(x.profit))} ₽`).join(' · ')}`);
  }
  if (!exact) {
    const how = estPerKwh === tariffVat ? `× ${nf2.format(tariffVat)} ₽ (тариф с НДС)` : `× ${nf2.format(estPerKwh)} ₽ — столько по счетам ТНС стоил кВт⋅ч машинам за ${costs.months.length} ${plural(costs.months.length, 'месяц', 'месяца', 'месяцев')}`;
    lines.push(`<i>электричество оценено: отпущено машинам ${nf0.format(kwh)} кВт⋅ч ${how}${billed ? `; по счетам уже ${nf0.format(billed)} ₽` : ''}</i>`);
  }
  if (st.missing.length) lines.push('', `⚠️ <b>Не хватает:</b> ${missingText(st)}`);
  return lines.join('\n');
}
