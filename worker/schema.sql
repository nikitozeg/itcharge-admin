-- Состояние уведомлений: state (JSON), token (IT Charge), lastRun, lock
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);

-- Счета ТНС энерго, загруженные в канал: id — номер счёта (или manual-<сообщение>)
CREATE TABLE IF NOT EXISTS invoices (
  id TEXT PRIMARY KEY,
  month TEXT NOT NULL,          -- 'YYYY-MM'
  kind TEXT NOT NULL,           -- adv30 | adv40 | final | penalty
  amount REAL NOT NULL,         -- «К оплате», ₽ с НДС
  kwh REAL,
  tariff REAL,                  -- ₽/кВт⋅ч без НДС
  number TEXT,
  issued TEXT,                  -- дата счёта 'YYYY-MM-DD'
  doc_msg INTEGER,              -- сообщение с PDF в канале
  ack_msg INTEGER,              -- ответ бота «счёт принят»
  added TEXT NOT NULL,
  meters TEXT,                  -- у окончательного: JSON [{ point, power, kwh, rub }] из ведомости — по станциям
  accrued REAL                  -- у окончательного: начислено за месяц, ₽ с НДС (таблица задолженности или акт сверки)
);
-- для базы, созданной раньше: ALTER TABLE invoices ADD COLUMN meters TEXT; ALTER TABLE invoices ADD COLUMN accrued REAL;

-- PDF счетов в канале: какие счета (месяц, вид) в каждом — для кнопок на документы в карточке месяца
CREATE TABLE IF NOT EXISTS docs (
  doc_msg INTEGER PRIMARY KEY,  -- сообщение с PDF в канале
  file_name TEXT,
  invoices TEXT NOT NULL,       -- JSON [{ month, kind }]
  added TEXT NOT NULL
);

-- Зарядки, к сообщениям которых осталось добавить график мощности (worker/charts.mjs)
CREATE TABLE IF NOT EXISTS charts (
  tx_id TEXT PRIMARY KEY,
  msg_id INTEGER NOT NULL,      -- сообщение о зарядке в канале
  text TEXT NOT NULL,           -- его текст: при добавлении картинки Telegram просит передать подпись целиком
  tries INTEGER NOT NULL DEFAULT 0,
  added TEXT NOT NULL
);

-- Очередь PDF из канала: разбор может не уложиться в лимит процессора — тогда повтор по cron
CREATE TABLE IF NOT EXISTS inbox (
  doc_msg INTEGER PRIMARY KEY,
  chat_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  file_name TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  claimed INTEGER,              -- когда взят в работу (мс), чтобы не разбирать дважды
  added TEXT NOT NULL
);
