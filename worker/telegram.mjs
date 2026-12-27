// Обновления Telegram (вебхук): счета ТНС энерго в канале и кнопки статистики по месяцам.
import { normalizeChatId, tgCall, itchargeClient, monthData, monthTitle } from '../notifier/core.mjs';
import { pdfLines } from '../notifier/pdf.mjs';
import { parseInvoices, parseAct, parseManual, monthInvoices, formatInvoiceAck, formatMonthStats, monthsKeyboard, electricityPerKwh, docButtons, menuText, UNRECOGNIZED, KINDS } from '../notifier/invoices.mjs';
import { getKv, setKv } from './db.mjs';

const MAX_ATTEMPTS = 3;
const CLAIM_TTL = 120e3;
const MSK = 3 * 3600e3;

// FlateDecode в воркере — встроенный DecompressionStream («deflate» = zlib-формат, как в PDF)
const inflate = async (bytes) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
const startOfKey = (key) => {
  const [y, m] = key.split('-').map(Number);
  return Date.UTC(y, m - 1, 1) - MSK;
};

const bot = (env) => env.TELEGRAM_BOT_TOKEN.trim();
const tg = (env, method, payload) => tgCall(bot(env), method, payload);
const send = (env, chat, text, extra = {}) => tg(env, 'sendMessage', { chat_id: chat, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra });
const replyTo = (msgId) => ({ reply_parameters: { message_id: msgId, allow_sending_without_reply: true } });

function isOurChat(env, chat) {
  const id = normalizeChatId(env.TELEGRAM_CHAT_ID);
  return Boolean(chat) && (String(chat.id) === id || (chat.username && `@${chat.username}`.toLowerCase() === id.toLowerCase()));
}

export async function loadInvoices(db) {
  const { results } = await db.prepare('SELECT id, month, kind, amount, kwh, tariff, number, issued, doc_msg, ack_msg, meters, accrued FROM invoices').all();
  return results.map((r) => ({ ...r, meters: r.meters ? JSON.parse(r.meters) : null }));
}

// Ссылка на сообщение канала: закрытый — t.me/c/<id без -100>/<сообщение>, публичный — t.me/<имя>/<сообщение>.
const msgLink = (env, msgId) => {
  const id = normalizeChatId(env.TELEGRAM_CHAT_ID);
  return id.startsWith('@') ? `https://t.me/${id.slice(1)}/${msgId}` : `https://t.me/c/${id.replace(/^-100/, '')}/${msgId}`;
};

const statsButtons = (month) => ({ inline_keyboard: [[{ text: `📊 ${monthTitle(startOfKey(month))}`, callback_data: `m:${month}` }, { text: '📅 Все месяцы', callback_data: 'menu' }]] });

export async function handleUpdate(env, update, ctx) {
  const post = update.channel_post;
  if (post && isOurChat(env, post.chat)) {
    const doc = post.document;
    if (doc && (/pdf/i.test(doc.mime_type ?? '') || /\.pdf$/i.test(doc.file_name ?? ''))) return onDocument(env, post, ctx);
    if (post.text) return onText(env, post);
    return;
  }
  const msg = update.message;
  if (msg && /^(group|supergroup)$/.test(msg.chat?.type ?? '')) return onGroup(env, msg);
  const cb = update.callback_query;
  if (cb && isOurChat(env, cb.message?.chat)) return onCallback(env, cb);
}

// ---------- группа оператора ----------

// В группе бот отвечает только на /start и /stop. В тревогах телефоны клиентов, поэтому подключить группу может
// лишь администратор канала: иначе любой добавил бы бота к себе и получал бы номера.
async function onGroup(env, msg) {
  const db = env.DB;
  const id = String(msg.chat.id);
  const saved = JSON.parse((await getKv(db, 'opsChat')) ?? 'null');
  if (msg.migrate_to_chat_id) {
    if (saved?.id === id) await setKv(db, 'opsChat', JSON.stringify({ ...saved, id: String(msg.migrate_to_chat_id) }));
    return;
  }
  const m = (msg.text ?? '').match(/^\/(start|stop)(?:@(\w+))?(?:\s|$)/i);
  if (!m) return;
  if (m[2] && (await tg(env, 'getMe', {})).result?.username?.toLowerCase() !== m[2].toLowerCase()) return; // команда другому боту
  const member = msg.sender_chat ? null : await tg(env, 'getChatMember', { chat_id: normalizeChatId(env.TELEGRAM_CHAT_ID), user_id: msg.from?.id });
  if (!['creator', 'administrator'].includes(member?.result?.status)) {
    return send(env, id, '⛔ Подключить или отключить группу может только администратор канала с зарядками.\nЕсли вы пишете от имени группы, выключите анонимность в правах администратора и повторите команду.', replyTo(msg.message_id));
  }
  if (m[1].toLowerCase() === 'stop') {
    if (saved?.id !== id) return send(env, id, 'Эта группа и так не подключена.', replyTo(msg.message_id));
    await db.prepare("DELETE FROM kv WHERE k = 'opsChat'").run();
    return send(env, id, '🔕 Отключено: сообщений о неудачных попытках и зависших сессиях здесь больше не будет.', replyTo(msg.message_id));
  }
  if (msg.chat.username) return send(env, id, '⛔ Группа публичная, а в тревогах телефоны клиентов. Сделайте её закрытой и повторите /start.', replyTo(msg.message_id));
  await setKv(db, 'opsChat', JSON.stringify({ id, title: msg.chat.title ?? null, since: Date.now() }));
  return send(env, id, [
    '✅ <b>Группа подключена</b>',
    'Сюда приходят неудачные попытки зарядиться — с телефоном клиента, чтобы ему позвонить, — и зависшие сессии.',
    '• тревога приходит, если клиент за 5 минут так и не начал заряжаться, а при второй неудаче подряд — сразу;',
    '• если он потом зарядится, отвечу на тревогу ✅ — звонить уже не нужно;',
    '• зависшую сессию нужно закрыть в панели IT Charge — когда её закроют, тоже отвечу ✅.',
    'Отключить: /stop',
    ...(saved && saved.id !== id ? [`<i>Раньше тревоги шли в группу «${String(saved.title ?? saved.id).replace(/&/g, '&amp;').replace(/</g, '&lt;')}» — туда больше не пишу.</i>`] : []),
  ].join('\n'), replyTo(msg.message_id));
}

// ---------- PDF счетов ----------

async function onDocument(env, post, ctx) {
  await env.DB.prepare('INSERT OR IGNORE INTO inbox (doc_msg, chat_id, file_id, file_name, attempts, added) VALUES (?1, ?2, ?3, ?4, 0, ?5)')
    .bind(post.message_id, String(post.chat.id), post.document.file_id, post.document.file_name ?? null, new Date().toISOString())
    .run();
  const work = processInbox(env, post.message_id);
  if (ctx?.waitUntil) ctx.waitUntil(work);
  else await work;
}

// Разобрать файл из очереди. Если воркер не уложится в лимит процессора, запись останется и cron повторит.
export async function processInbox(env, docMsg) {
  const db = env.DB;
  const now = Date.now();
  const claimed = await db.prepare('UPDATE inbox SET attempts = attempts + 1, claimed = ?2 WHERE doc_msg = ?1 AND (claimed IS NULL OR claimed < ?3)')
    .bind(docMsg, now, now - CLAIM_TTL).run();
  if (claimed.meta.changes !== 1) return; // уже разбирается
  const row = await db.prepare('SELECT * FROM inbox WHERE doc_msg = ?1').bind(docMsg).first();
  if (!row) return;
  const done = () => db.prepare('DELETE FROM inbox WHERE doc_msg = ?1').bind(docMsg).run();
  if (row.attempts > MAX_ATTEMPTS) {
    await send(env, row.chat_id, UNRECOGNIZED, replyTo(docMsg));
    return done();
  }
  let invs = [];
  let act = [];
  try {
    const f = await tg(env, 'getFile', { file_id: row.file_id });
    const res = await fetch(`https://api.telegram.org/file/bot${bot(env)}/${f.result.file_path}`);
    const lines = await pdfLines(new Uint8Array(await res.arrayBuffer()), inflate);
    invs = parseInvoices(lines);
    act = parseAct(lines);
  } catch (err) {
    console.log('счёт не прочитан:', err.message);
  }
  if (!invs.length) {
    await send(env, row.chat_id, UNRECOGNIZED, replyTo(docMsg));
    return done();
  }
  await saveInvoices(env, invs, docMsg, row.chat_id, { act, fileName: row.file_name, pdf: true });
  await done();
}

// Сохранить счёт. Аванс и окончательный бывают один раз в месяц: тот же вид за тот же месяц — это тот же счёт.
// Если он был введён вручную, PDF дополняет запись (номер, кВт⋅ч, тариф), а не дублирует её.
// Пеней в месяце может быть несколько: их сверяем по id, а с другими — по сумме за тот же месяц;
// пени из PDF без совпадения по сумме дополняют введённые вручную за тот же месяц (там их обычно округляли).
const meters = (inv) => (inv.meters?.length ? JSON.stringify(inv.meters) : null);

export async function storeInvoice(db, inv, docMsg) {
  const id = inv.id ?? inv.number ?? `manual-${docMsg}`;
  let same;
  if (inv.kind !== 'penalty') same = await db.prepare('SELECT * FROM invoices WHERE month = ?1 AND kind = ?2').bind(inv.month, inv.kind).first();
  else {
    same = await db.prepare('SELECT * FROM invoices WHERE id = ?1').bind(id).first();
    if (!same && inv.number) {
      same = await db.prepare("SELECT * FROM invoices WHERE kind = 'penalty' AND month = ?1 AND abs(amount - ?2) < 0.005").bind(inv.month, inv.amount).first()
        ?? await db.prepare("SELECT * FROM invoices WHERE kind = 'penalty' AND month = ?1 AND number IS NULL").bind(inv.month).first();
    }
  }
  if (same && inv.number && !same.number) {
    await db.prepare('UPDATE invoices SET amount = ?2, kwh = ?3, tariff = ?4, number = ?5, issued = ?6, doc_msg = ?7, meters = ?8, accrued = ?9 WHERE id = ?1')
      .bind(same.id, inv.amount, inv.kwh, inv.tariff, inv.number, inv.issued, docMsg, meters(inv), inv.accrued ?? null).run();
    return { inv, mode: 'updated', existing: same, id: same.id };
  }
  if (same) {
    // тот же документ загрузили ещё раз (например, после обновления бота) — дописываем то, чего раньше не разбирали
    if (inv.number && same.number === inv.number) {
      await db.prepare('UPDATE invoices SET kwh = ?2, meters = COALESCE(?3, meters), accrued = COALESCE(?4, accrued) WHERE id = ?1')
        .bind(same.id, inv.kwh ?? same.kwh, meters(inv), inv.accrued ?? null).run();
    }
    return { inv, mode: 'duplicate', existing: same, id: same.id };
  }
  await db.prepare('INSERT INTO invoices (id, month, kind, amount, kwh, tariff, number, issued, doc_msg, added, meters, accrued) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)')
    .bind(id, inv.month, inv.kind, inv.amount, inv.kwh, inv.tariff, inv.number, inv.issued, docMsg, new Date().toISOString(), meters(inv), inv.accrued ?? null).run();
  return { inv, mode: 'new', existing: null, id };
}

// Начисления из акта сверки — к окончательным счетам тех месяцев (если окончательный введён вручную, начисления
// в нём нет). Возвращает месяцы, где что-то поменялось.
export async function applyAct(db, act) {
  const changed = [];
  for (const { month, accrued } of act) {
    const r = await db.prepare("UPDATE invoices SET accrued = ?2 WHERE kind = 'final' AND month = ?1 AND (accrued IS NULL OR abs(accrued - ?2) >= 0.005)").bind(month, accrued).run();
    if (r.meta.changes) changed.push(month);
  }
  return changed;
}

// Сохранить счета из файла (в пакете ТНС их несколько) и ответить одним сообщением: что принято и чего не хватает.
// pdf — счета пришли файлом: запоминаем его, чтобы в карточках месяцев были кнопки на этот PDF (и для дублей тоже).
async function saveInvoices(env, invs, docMsg, chat, { act = [], fileName = null, pdf = false } = {}) {
  const db = env.DB;
  const results = [];
  for (const inv of invs) results.push(await storeInvoice(db, inv, docMsg));
  if (pdf) {
    await db.prepare('INSERT OR REPLACE INTO docs (doc_msg, file_name, invoices, added) VALUES (?1, ?2, ?3, ?4)')
      .bind(docMsg, fileName, JSON.stringify(invs.map((i) => ({ month: i.month, kind: i.kind }))), new Date().toISOString()).run();
  }
  // начисления окончательных из самого пакета не трогаем — акт уточняет только остальные месяцы
  const own = new Set(invs.filter((i) => i.kind === 'final').map((i) => i.month));
  const actMonths = await applyAct(db, act.filter((a) => !own.has(a.month)));
  const all = await loadInvoices(db);
  const statuses = new Map([...new Set(invs.map((i) => i.month))].sort().map((m) => [m, monthInvoices(all, m)]));
  const firstMonth = [...statuses.keys()][0];
  const r = await send(env, chat, formatInvoiceAck(results, statuses, { actMonths }), { ...replyTo(docMsg), reply_markup: statsButtons(firstMonth) });
  if (!r.ok) return;
  // ответ «удалить» на это сообщение снимет все счета из файла
  for (const x of results) if (x.mode !== 'duplicate') await db.prepare('UPDATE invoices SET ack_msg = ?2 WHERE id = ?1').bind(x.id, r.result.message_id).run();
}

// ---------- текст в канале: команды, ручной ввод, удаление ----------

async function onText(env, post) {
  const db = env.DB;
  const text = post.text.trim();
  const reply = post.reply_to_message;
  if (reply) {
    if (/^удал/i.test(text)) {
      const { results: gone } = await db.prepare('SELECT * FROM invoices WHERE ack_msg = ?1 ORDER BY month, kind').bind(reply.message_id).all();
      if (!gone.length) return;
      await db.prepare('DELETE FROM invoices WHERE ack_msg = ?1').bind(reply.message_id).run();
      for (const d of new Set(gone.map((i) => i.doc_msg).filter(Boolean))) await db.prepare('DELETE FROM docs WHERE doc_msg = ?1').bind(d).run();
      const what = gone.map((i) => `${KINDS[i.kind]} за ${monthTitle(startOfKey(i.month))}, ${i.amount.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₽`).join('\n');
      return send(env, post.chat.id, `🗑 ${gone.length > 1 ? 'Счета удалены:\n' : 'Счёт удалён: '}${what}`, { ...replyTo(post.message_id), reply_markup: statsButtons(gone[0].month) });
    }
    if ((reply.text ?? '').startsWith('❓')) {
      const inv = parseManual(text);
      if (!inv) return send(env, post.chat.id, 'Не понял. Пример: <code>30% октябрь 2026 13109,46</code>', replyTo(post.message_id));
      return saveInvoices(env, [inv], post.message_id, post.chat.id);
    }
    return;
  }
  if (/^\/?(stats|menu|статистика|итоги|месяцы|счета)\b/i.test(text)) {
    await send(env, post.chat.id, menuText(), { reply_markup: monthsKeyboard(await loadInvoices(db)) });
    await tg(env, 'deleteMessage', { chat_id: post.chat.id, message_id: post.message_id }); // если у бота есть право удалять
  }
}

// ---------- кнопки ----------

async function onCallback(env, cb) {
  const db = env.DB;
  const msg = cb.message;
  const data = cb.data ?? '';
  if (data === 'menu') {
    await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
    const kb = monthsKeyboard(await loadInvoices(db));
    // меню и статистику листаем в одном сообщении; из ответа на счёт — новым сообщением
    if (/^(📅|📊)/.test(msg.text ?? '')) return tg(env, 'editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, text: menuText(), parse_mode: 'HTML', reply_markup: kb });
    return send(env, msg.chat.id, menuText(), { reply_markup: kb });
  }
  const m = data.match(/^m:(\d{4}-\d{2})$/);
  if (!m) return tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
  await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'Считаю…' });
  const saved = await getKv(db, 'token');
  const client = itchargeClient(env, saved);
  let text;
  const docs = await (async () => (await db.prepare('SELECT doc_msg, invoices FROM docs').all()).results)().catch(() => []);
  try {
    const invoices = await loadInvoices(db);
    // пока окончательного нет, свет оцениваем по средней цене кВт⋅ч машинам из прошлых счетов
    const monthKwh = JSON.parse((await getKv(db, 'state')) ?? '{}').monthKwh ?? {};
    text = formatMonthStats(await monthData(client.withToken, startOfKey(m[1])), invoices, Date.now(), { costs: electricityPerKwh(invoices, monthKwh) });
  } catch (err) {
    text = `⚠️ Не получилось собрать статистику: ${err.message}`;
  }
  if (client.token() && client.token() !== saved) await setKv(db, 'token', client.token());
  // документы месяца — кнопками-ссылками на PDF в канале
  const back = { inline_keyboard: [...docButtons(docs, m[1], (id) => msgLink(env, id)), [{ text: '◀️ Все месяцы', callback_data: 'menu' }]] };
  if (/^(📅|📊)/.test(msg.text ?? '')) return tg(env, 'editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: back });
  return send(env, msg.chat.id, text, { reply_markup: back });
}

// Для cron: доразобрать один зависший файл из очереди.
export async function retryInbox(env) {
  const row = await env.DB.prepare('SELECT doc_msg FROM inbox WHERE claimed IS NULL OR claimed < ?1 ORDER BY added LIMIT 1').bind(Date.now() - CLAIM_TTL).first();
  if (row) await processInbox(env, row.doc_msg);
}

export async function parseInvoicePdf(bytes) {
  const lines = await pdfLines(bytes, inflate);
  return { invoices: parseInvoices(lines), act: parseAct(lines), lines: lines.length };
}

// Выложить в канал PDF, которого там ещё нет (счета уже в базе — их разобрали на компьютере), тихо,
// и запомнить для кнопок в карточках месяцев. invoices — [{ month, kind }] из разбора.
export async function archiveDoc(env, bytes, { name, invoices, caption }) {
  const form = new FormData();
  form.append('chat_id', normalizeChatId(env.TELEGRAM_CHAT_ID));
  form.append('caption', caption);
  form.append('disable_notification', 'true');
  form.append('document', new Blob([bytes], { type: 'application/pdf' }), name);
  const r = await fetch(`https://api.telegram.org/bot${bot(env)}/sendDocument`, { method: 'POST', body: form }).then((x) => x.json());
  if (!r.ok) return { ok: false, error: r.description };
  await env.DB.prepare('INSERT OR REPLACE INTO docs (doc_msg, file_name, invoices, added) VALUES (?1, ?2, ?3, ?4)')
    .bind(r.result.message_id, name, JSON.stringify(invoices), new Date().toISOString()).run();
  return { ok: true, msg: r.result.message_id };
}

export async function postMenu(env) {
  return send(env, normalizeChatId(env.TELEGRAM_CHAT_ID), menuText(), { reply_markup: monthsKeyboard(await loadInvoices(env.DB)) });
}

export async function setWebhook(env, origin) {
  const set = await tg(env, 'setWebhook', { url: `${origin}/tg`, secret_token: env.TG_WEBHOOK_SECRET, allowed_updates: ['channel_post', 'callback_query', 'message'] });
  // «already set» не говорит, применились ли новые виды обновлений, — показываем, что действует на самом деле
  const { result: i } = await tg(env, 'getWebhookInfo', {});
  return { ...set, info: i && { allowed_updates: i.allowed_updates, pending: i.pending_update_count, last_error: i.last_error_message ?? null } };
}
