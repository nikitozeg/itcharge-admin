// График мощности зарядки — PNG без внешних сервисов и зависимостей (Cloudflare Worker, лимит процессора маленький):
// рисуем сразу номерами цветов палитры, сжимает встроенный CompressionStream.
import { REGULAR, BOLD } from './chart-font.mjs';

const W = 1000;
const LEFT = 78;
const RIGHT = 164; // справа подписи «ср. 47» и «батарея»
const TOP = 72;
const PLOT_H = 330;
const MSK = 3 * 3600e3;

const WHITE = [255, 255, 255];
const LINE = [37, 125, 224]; // #257de0
const FILL = [233, 242, 252]; // та же синяя, 10% на белом
const INK = [25, 25, 25];
const INK2 = [102, 102, 102];
// Палитра: 0 фон, 1 заливка, 2 и 3 сетка на фоне и на заливке, 4 линия среднего; дальше по 16 ступеней сглаживания.
const ON = { lineWhite: 16, lineFill: 32, text2: 48, text: 64, ring: 80 };
const mix = (a, b, k) => a.map((v, i) => Math.round(v + (b[i] - v) * k));
const PALETTE = (() => {
  const p = new Uint8Array(96 * 3);
  const set = (i, c) => p.set(c, i * 3);
  [WHITE, FILL, [230, 230, 230], [212, 222, 233], INK2].forEach((c, i) => set(i, c));
  for (let l = 0; l < 16; l++) {
    set(ON.lineWhite + l, mix(WHITE, LINE, l / 15));
    set(ON.lineFill + l, mix(FILL, LINE, l / 15));
    set(ON.text2 + l, mix(WHITE, INK2, l / 15));
    set(ON.text + l, mix(WHITE, INK, l / 15));
    set(ON.ring + l, mix(FILL, WHITE, l / 15));
  }
  return p;
})();

const fonts = new Map();
function glyph(font, ch) {
  if (!fonts.has(font)) fonts.set(font, new Map(font.map((g) => [g[0], { g, bits: null }])));
  const e = fonts.get(font).get(ch);
  if (e && !e.bits) e.bits = Uint8Array.from(atob(e.g[6]), (c) => c.charCodeAt(0));
  return e;
}
const textWidth = (font, s) => [...s].reduce((a, ch) => a + (glyph(font, ch)?.g[1] ?? 0), 0);

// Как в тексте сообщения, но без лишней точности: у медленной станции важны десятые, у быстрой — нет.
const kwText = (v) => (v < 20 ? String(Math.round(v * 10) / 10).replace('.', ',') : String(Math.round(v)));

// Шаг делений: наименьший «круглый», при котором их не больше max.
const pickStep = (range, steps, max) => steps.find((s) => range / s <= max) ?? steps[steps.length - 1];

// points: [{ t: мс, kw, soc: % | null }] по времени; max, avg — кВт из записи о зарядке.
// Возвращает PNG (Uint8Array) или null, если рисовать нечего.
export async function powerChart(points, { max = null, avg = null } = {}) {
  const pts = points.filter((p) => Number.isFinite(p.t) && Number.isFinite(p.kw) && p.kw >= 0);
  const peak = pts.reduce((a, p) => (p.kw > a.kw ? p : a), { kw: 0 });
  if (pts.length < 5 || !(peak.kw > 0)) return null;
  const t0 = pts[0].t;
  const t1 = pts[pts.length - 1].t;
  if (t1 - t0 < 60e3) return null;

  const hasSoc = pts.some((p) => p.soc != null);
  const H = TOP + PLOT_H + (hasSoc ? 96 : 58);
  const right = W - RIGHT;
  const base = TOP + PLOT_H;
  const yMax = peak.kw * 1.2; // над пиком — место для подписи
  const X = (t) => LEFT + ((t - t0) / (t1 - t0)) * (right - LEFT);
  const Y = (kw) => base - (kw / yMax) * PLOT_H;
  const px = new Uint8Array(W * H);

  const hline = (y, x0, x1, dash = 0) => {
    for (let x = x0; x < x1; x++) {
      if (dash && (x - x0) % (dash * 2.5) >= dash * 1.5) continue;
      const i = y * W + x;
      px[i] = dash ? 4 : px[i] === 1 || px[i] === 3 ? 3 : 2;
    }
  };
  // круглая «кисть» вдоль отрезка: линия и точка пика; ring — белая обводка точки
  const stroke = (x0, y0, x1, y1, r, ring = false) => {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len2 = dx * dx + dy * dy || 1;
    const yFrom = Math.max(0, Math.floor(Math.min(y0, y1) - r - 1));
    const yTo = Math.min(H - 1, Math.ceil(Math.max(y0, y1) + r + 1));
    const xFrom = Math.max(0, Math.floor(Math.min(x0, x1) - r - 1));
    const xTo = Math.min(W - 1, Math.ceil(Math.max(x0, x1) + r + 1));
    for (let y = yFrom; y <= yTo; y++) {
      for (let x = xFrom; x <= xTo; x++) {
        const k = Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / len2));
        const ex = x - x0 - k * dx;
        const ey = y - y0 - k * dy;
        const d2 = ex * ex + ey * ey;
        if (d2 >= (r + 0.5) * (r + 0.5)) continue;
        const l = Math.round(Math.min(1, r + 0.5 - Math.sqrt(d2)) * 15);
        if (!l) continue;
        const i = y * W + x;
        const v = px[i];
        if (ring) {
          if (l > 7) px[i] = 0;
          continue;
        }
        const from = v >= ON.lineWhite && v < ON.text2 ? v & 48 : v === 1 || v === 3 ? ON.lineFill : ON.lineWhite;
        if (v < ON.lineWhite || (v & 15) < l) px[i] = from + l;
      }
    }
  };
  const text = (font, s, x, y, color, align = 0) => {
    let at = Math.round(x - textWidth(font, s) * align);
    for (const ch of s) {
      const e = glyph(font, ch);
      if (!e) continue;
      const [, adv, w, h, dx, up] = e.g;
      for (let k = 0; k < w * h; k++) {
        const l = k & 1 ? e.bits[k >> 1] & 15 : e.bits[k >> 1] >> 4;
        if (l) px[(y - up + ((k / w) | 0)) * W + at + dx + (k % w)] = color + l;
      }
      at += adv;
    }
  };

  // заливка под линией — целыми отрезками строк: попиксельно в воркере дорого
  const cx0 = pts.map((p) => X(p.t));
  const cy0 = pts.map((p) => Y(p.kw));
  for (let y = Math.floor(Y(peak.kw)); y < base; y++) {
    let from = -1; // начало текущего отрезка, где линия выше строки
    for (let k = 0; k < pts.length; k++) {
      const under = cy0[k] <= y;
      if (k && under !== from >= 0) {
        const x = Math.round(cx0[k - 1] + ((y - cy0[k - 1]) / (cy0[k] - cy0[k - 1])) * (cx0[k] - cx0[k - 1]));
        if (under) from = x;
        else {
          px.fill(1, y * W + from, y * W + x + 1);
          from = -1;
        }
      } else if (!k && under) from = LEFT;
    }
    if (from >= 0) px.fill(1, y * W + from, y * W + right + 1);
  }

  // сетка и подписи мощности
  const step = pickStep(yMax, [0.5, 1, 2, 5, 10, 20, 25, 50, 100], 5);
  for (let v = 0; v <= yMax; v += step) {
    const y = Math.round(Y(v));
    hline(y, LEFT, right + 1);
    text(REGULAR, String(v).replace('.', ','), LEFT - 14, y + 10, ON.text2, 1);
  }
  text(REGULAR, 'Мощность, кВт', 14, 40, ON.text2);

  // время по Москве, под ним — заряд батареи в этот момент
  const tick = pickStep((t1 - t0) / 60e3, [1, 2, 5, 10, 15, 20, 30, 60, 120, 180, 240, 480], 6) * 60e3;
  for (let t = Math.ceil((t0 + MSK) / tick) * tick - MSK; t <= t1; t += tick) {
    const x = X(t);
    const d = new Date(t + MSK);
    text(REGULAR, `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`, x, base + 40, ON.text2, 0.5);
    if (hasSoc) {
      const near = pts.reduce((a, p) => (p.soc != null && Math.abs(p.t - t) < Math.abs(a.t - t) ? p : a), { t: Infinity, soc: null });
      if (near.soc != null) text(REGULAR, `${Math.round(near.soc)}%`, x, base + 78, ON.text, 0.5);
    }
  }
  if (hasSoc) text(REGULAR, 'батарея', W - 12, base + 78, ON.text2, 1);

  // средняя — пунктиром под линией, подпись справа
  if (avg > 0 && avg < yMax) {
    const y = Math.round(Y(avg));
    hline(y, LEFT, right + 1, 8);
    hline(y + 1, LEFT, right + 1, 8);
    text(REGULAR, `ср. ${kwText(avg)}`, right + 12, y + 10, ON.text);
  }

  for (let k = 1; k < pts.length; k++) stroke(cx0[k - 1], cy0[k - 1], cx0[k], cy0[k], 1.6);

  // пик — точкой и числом
  const cx = X(peak.t);
  const cy = Y(peak.kw);
  stroke(cx, cy, cx, cy, 10, true);
  stroke(cx, cy, cx, cy, 7);
  const label = `${kwText(max ?? peak.kw)} кВт`;
  const half = textWidth(BOLD, label) / 2;
  const lx = Math.max(LEFT + half + 4, Math.min(right - half, cx));
  for (let y = Math.round(cy) - 48; y < cy - 14; y++) px.fill(0, y * W + Math.round(lx - half) - 6, y * W + Math.round(lx + half) + 6);
  text(BOLD, label, lx, Math.round(cy) - 20, ON.text, 0.5);

  return encodePng(px, W, H);
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

async function encodePng(px, w, h) {
  const raw = new Uint8Array((w + 1) * h); // перед каждой строкой — байт фильтра 0
  for (let y = 0; y < h; y++) raw.set(px.subarray(y * w, (y + 1) * w), y * (w + 1) + 1);
  const data = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
  const head = new Uint8Array(13);
  const dv = new DataView(head.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  head[8] = 8; // 8 бит на пиксель
  head[9] = 3; // цвета из палитры
  const chunk = (type, body) => {
    const out = new Uint8Array(12 + body.length);
    const v = new DataView(out.buffer);
    v.setUint32(0, body.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(body, 8);
    let c = 0xffffffff;
    for (let i = 4; i < 8 + body.length; i++) c = CRC[(c ^ out[i]) & 255] ^ (c >>> 8);
    v.setUint32(8 + body.length, (c ^ 0xffffffff) >>> 0);
    return out;
  };
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', head), chunk('PLTE', PALETTE), chunk('IDAT', data), chunk('IEND', new Uint8Array(0))];
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}
