// График мощности к сообщению о зарядке. Сначала уходит текст, картинку добавляем в то же сообщение следом:
// если воркер не уложится в лимит процессора, зарядка уже опубликована, а график повторит следующий запуск.
import { chargeCurve, itchargeClient, normalizeChatId } from '../notifier/core.mjs';
import { powerChart } from '../notifier/chart.mjs';
import { getKv } from './db.mjs';

const MAX_TRIES = 3;

export async function queueCharts(db, posted) {
  for (const p of posted) {
    await db.prepare('INSERT OR IGNORE INTO charts (tx_id, msg_id, text, added) VALUES (?1, ?2, ?3, ?4)').bind(p.id, p.msgId, p.text, new Date().toISOString()).run();
  }
}

export async function chargeChart(env, txId) {
  const client = itchargeClient(env, await getKv(env.DB, 'token'));
  const { points, max, avg } = await client.withToken((t) => chargeCurve(t, txId));
  return powerChart(points, { max, avg });
}

// Один график за запуск. Возвращает строку для лога или null, если рисовать нечего.
export async function drawNextChart(env) {
  const db = env.DB;
  const job = await db.prepare('SELECT * FROM charts ORDER BY tries, added LIMIT 1').first();
  if (!job) return null;
  const done = () => db.prepare('DELETE FROM charts WHERE tx_id = ?1').bind(job.tx_id).run();
  if (job.tries >= MAX_TRIES) {
    await done();
    return `график: не вышло за ${MAX_TRIES} попытки, оставляю сообщение без него`;
  }
  await db.prepare('UPDATE charts SET tries = tries + 1 WHERE tx_id = ?1').bind(job.tx_id).run(); // до работы: её могут прервать
  const png = await chargeChart(env, job.tx_id);
  if (!png) {
    await done();
    return 'график: данных о мощности нет или слишком мало';
  }
  const r = await sendChart(env, job, png);
  if (!r.ok) throw new Error(`график: ${r.description}`);
  await done();
  return r.separate ? `график отправлен отдельно: ${r.separate}` : 'график добавлен в сообщение';
}

async function sendChart(env, job, png) {
  const chat = normalizeChatId(env.TELEGRAM_CHAT_ID);
  const post = async (method, fields) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
    form.append('chart', new Blob([png], { type: 'image/png' }), 'chart.png');
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN.trim()}/${method}`, { method: 'POST', body: form });
    return res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
  };
  const r = await post('editMessageMedia', {
    chat_id: chat,
    message_id: String(job.msg_id),
    media: { type: 'photo', media: 'attach://chart', caption: job.text, parse_mode: 'HTML', show_caption_above_media: true },
  });
  if (r.ok || /not modified/i.test(r.description ?? '')) return { ok: true };
  if (!/^Bad Request/i.test(r.description ?? '')) return r; // лимит или сбой Telegram — повторим
  // сообщение нельзя изменить (удалено, слишком длинная подпись) — отдельной картинкой, без звука
  const sent = await post('sendPhoto', { chat_id: chat, photo: 'attach://chart', disable_notification: 'true', reply_parameters: { message_id: job.msg_id, allow_sending_without_reply: true } });
  return { ...sent, separate: r.description };
}
