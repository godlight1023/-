/**
 * Deterministic SYNTHETIC demo data; NOT historical/live market quotes.
 * Weekdays only: Chinese exchange holidays, suspensions, corporate actions and
 * price-limit rules are NOT modeled. Prices/volumes must not guide real orders.
 */
export const DATA_SOURCE = 'synthetic';
export const DATA_NOTICE = '合成演示数据（synthetic），不是真实行情；仅排除周末，不是精确交易日历。';
export const MAX_DATE = '2026-12-16';
const ANCHOR_DATE = '2000-01-03';
const DAY_MS = 86_400_000;

// basePrice is a fictional simulation starting price, never a current quote.
export const INSTRUMENTS = Object.freeze([
  { code: '600519', name: '贵州茅台', exchange: 'SH', board: 'MAIN', industry: '白酒', basePrice: 1500 },
  { code: '300750', name: '宁德时代', exchange: 'SZ', board: 'CHINEXT', industry: '电池', basePrice: 220 },
  { code: '000858', name: '五粮液', exchange: 'SZ', board: 'MAIN', industry: '白酒', basePrice: 130 },
  { code: '601318', name: '中国平安', exchange: 'SH', board: 'MAIN', industry: '保险', basePrice: 45 },
  { code: '000001', name: '平安银行', exchange: 'SZ', board: 'MAIN', industry: '银行', basePrice: 12 },
  { code: '002594', name: '比亚迪', exchange: 'SZ', board: 'MAIN', industry: '汽车', basePrice: 240 },
].map((item) => Object.freeze({
  ...item, symbol: `${item.code}.${item.exchange}`, currency: 'CNY', lotSize: 100,
  source: DATA_SOURCE, synthetic: true, dataNotice: DATA_NOTICE,
})));

/** Bare six-digit codes, exchange-prefixed codes and .SH/.SZ symbols work. */
export function getInstrument(code) {
  const text = typeof code === 'number' && Number.isInteger(code)
    ? String(code).padStart(6, '0')
    : String(code ?? '').trim().toUpperCase();
  return INSTRUMENTS.find((item) => [item.code, item.symbol, `${item.exchange}${item.code}`].includes(text));
}

function parseDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new TypeError('endDate must be a valid YYYY-MM-DD date');
  }
  const time = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) {
    throw new RangeError('endDate is not a real calendar date');
  }
  if (value < ANCHOR_DATE || value > MAX_DATE) {
    throw new RangeError(`endDate must be between ${ANCHOR_DATE} and ${MAX_DATE}`);
  }
  return time;
}

function hash(text) {
  let seed = 2166136261;
  for (const char of text) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619);
  return seed >>> 0;
}

// Mulberry32: local state only. No Math.random(), current date or shared cache.
function seededRandom(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) >>> 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const roundPrice = (value) => Math.max(0.01, Math.round(value * 100) / 100);

/**
 * Return count ascending OHLCV bars ending on/before endDate, with explicit
 * synthetic/source fields. volume is SHARES, not lots. Endpoints are inclusive.
 * The fixed code-specific seed and fixed 2000-01-03 anchor make overlapping
 * windows identical, including when endDate changes. UTC avoids timezone drift.
 * count may be zero; insufficient anchor history and future dates are rejected.
 */
export function generateDailyBars(code, { count = 180, endDate = MAX_DATE } = {}) {
  const instrument = getInstrument(code);
  if (!instrument) throw new RangeError(`Unknown instrument: ${String(code)}`);
  if (!Number.isInteger(count) || count < 0 || count > 10_000) {
    throw new RangeError('count must be an integer between 0 and 10000');
  }
  const endTime = parseDate(endDate);
  if (count === 0) return [];

  const random = seededRandom(hash(`synthetic-v1:${instrument.code}`));
  const phase = (hash(instrument.code) % 628) / 100;
  const bars = [];
  let previousClose = instrument.basePrice;
  let index = 0;
  for (let time = Date.parse(`${ANCHOR_DATE}T00:00:00Z`); time <= endTime; time += DAY_MS) {
    const date = new Date(time);
    if (date.getUTCDay() === 0 || date.getUTCDay() === 6) continue;
    const gap = (random() - 0.5) * 0.009;
    const change = (random() - 0.5) * 0.034 + 0.0001 + Math.sin(index / 35 + phase) * 0.0018;
    const open = roundPrice(previousClose * (1 + gap));
    const close = roundPrice(open * (1 + change));
    const high = roundPrice(Math.max(open, close) * (1 + random() * 0.012));
    const low = roundPrice(Math.min(open, close) * (1 - random() * 0.012));
    const volume = Math.max(100, Math.round((800_000 + random() * 5_000_000) / 100) * 100);
    bars.push({
      date: date.toISOString().slice(0, 10), open, high, low, close, volume,
      source: DATA_SOURCE, synthetic: true,
    });
    previousClose = close;
    index += 1;
  }
  if (bars.length < count) {
    throw new RangeError(`Only ${bars.length} weekday bars available since ${ANCHOR_DATE}; requested ${count}`);
  }
  return bars.slice(-count);
}
