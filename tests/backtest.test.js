import test from 'node:test';
import assert from 'node:assert/strict';
import { DATA_NOTICE, INSTRUMENTS, getInstrument, generateDailyBars } from '../src/domain/marketData.js';
import { runBacktest } from '../src/domain/backtest.js';

const NO_COSTS = { commissionRate: 0, commissionMinimum: 0, stampTaxRate: 0, transferRate: 0, slippageBps: 0 };
function makeBars(closes, overrides = {}) {
  let time = Date.parse('2026-01-05T00:00:00Z');
  return closes.map((close, index) => {
    while ([0, 6].includes(new Date(time).getUTCDay())) time += 86_400_000;
    const date = new Date(time).toISOString().slice(0, 10);
    time += 86_400_000;
    const open = close;
    return { date, open, close, high: Math.max(open, close) + 1, low: Math.min(open, close) - 1, volume: 100_000, ...overrides[index] };
  });
}
const trendingBars = (count = 60) => makeBars(Array.from({ length: count }, (_, i) => 10 + i * 0.01));
function roundTripBars(sellOpen = 10) {
  return makeBars([...Array(19).fill(10), 10.1, 9.9, sellOpen], {
    20: { open: 10 }, 21: { open: sellOpen },
  });
}
const clone = (value) => structuredClone(value);

test('six immutable, explicitly synthetic instrument records and code aliases', () => {
  assert.equal(INSTRUMENTS.length, 6);
  assert.equal(new Set(INSTRUMENTS.map((item) => item.code)).size, 6);
  assert.match(DATA_NOTICE, /synthetic/);
  for (const item of INSTRUMENTS) {
    assert.equal(item.synthetic, true);
    assert.equal(item.source, 'synthetic');
    assert.equal(item.lotSize, 100);
    assert.equal(getInstrument(item.code), item);
    assert.equal(getInstrument(item.symbol), item);
    assert.equal(getInstrument(`${item.exchange}${item.code}`.toLowerCase()), item);
    assert.ok(Object.isFrozen(item));
  }
  assert.equal(getInstrument(1).code, '000001');
  assert.equal(getInstrument('nonsense'), undefined);
  assert.equal(getInstrument('600519.SZ'), undefined);
});

test('seeded bars are deterministic, fresh, finite, weekday-only and explicitly synthetic', () => {
  const bars = generateDailyBars('600519');
  assert.equal(bars.length, 180);
  assert.equal(bars.at(-1).date, '2026-12-16');
  assert.deepEqual(bars, generateDailyBars('600519'));
  assert.notEqual(bars, generateDailyBars('600519'));
  assert.notDeepEqual(bars, generateDailyBars('000001'));
  for (const [i, bar] of bars.entries()) {
    assert.ok(bar.date <= '2026-12-16');
    assert.ok(![0, 6].includes(new Date(`${bar.date}T00:00:00Z`).getUTCDay()));
    if (i) assert.ok(bar.date > bars[i - 1].date);
    assert.ok(bar.low > 0 && bar.low <= Math.min(bar.open, bar.close));
    assert.ok(bar.high >= Math.max(bar.open, bar.close));
    assert.ok(Number.isInteger(bar.volume) && bar.volume % 100 === 0);
    assert.equal(bar.source, 'synthetic');
    assert.equal(bar.synthetic, true);
  }
  bars[0].close = -1;
  assert.ok(generateDailyBars('600519')[0].close > 0);
});

test('overlapping counts and endpoints preserve identical historical observations', () => {
  const long = generateDailyBars('000001', { count: 180 });
  assert.deepEqual(generateDailyBars('000001', { count: 40 }), long.slice(-40));
  assert.deepEqual(
    generateDailyBars('000001', { count: 40, endDate: long.at(-2).date }),
    long.slice(-41, -1),
  );
  assert.equal(generateDailyBars('000001', { count: 1, endDate: '2026-12-13' })[0].date, '2026-12-11');
  assert.deepEqual(generateDailyBars('000001', { count: 0 }), []);
});

test('generator rejects unknown instruments, malformed/future dates and impossible counts', () => {
  assert.throws(() => generateDailyBars('999999'), /Unknown/);
  for (const endDate of ['2026-12-17', '2027-01-01', '2026-02-30', '2026-2-3', '1999-12-31', null]) {
    assert.throws(() => generateDailyBars('000001', { endDate }));
  }
  for (const count of [-1, 1.5, NaN, Infinity, 10_001, '180']) {
    assert.throws(() => generateDailyBars('000001', { count }));
  }
  assert.throws(() => generateDailyBars('000001', { endDate: '2000-01-03', count: 2 }), /available/);
});

for (const [strategy, warmup] of [['trend', 20], ['conservative', 30], ['momentum', 21]]) {
  test(`${strategy}: warmup ${warmup} closes, then only next-open fills`, () => {
    const bars = trendingBars(60);
    const result = runBacktest({ bars, strategy, ...NO_COSTS });
    assert.equal(result.trades[0].date, bars[warmup].date);
    assert.equal(result.trades[0].signalDate, bars[warmup - 1].date);
    assert.equal(result.trades[0].price, bars[warmup].open);
    assert.equal(result.trades[0].quantity % 100, 0);
    assert.equal(result.trades.length, 1);
    assert.equal(result.trades[0].side, 'buy');
    assert.equal(runBacktest({ bars: bars.slice(0, warmup), strategy }).trades.length, 0);
  });
}

test('uses close for signal and next open for execution, never signal-day close', () => {
  const bars = trendingBars(22);
  bars[20] = { ...bars[20], open: 10.5, low: 10, high: 11 };
  const { trades } = runBacktest({ bars, ...NO_COSTS });
  assert.equal(trades[0].price, 10.5);
  assert.equal(trades[0].date, bars[20].date);
  assert.equal(trades[0].signalDate, bars[19].date);
});

test('future closes cannot change earlier signals, fills or equity (prefix invariance)', () => {
  const bars = generateDailyBars('000001', { count: 160 });
  for (const strategy of ['trend', 'conservative', 'momentum']) {
    const full = runBacktest({ bars, strategy });
    const prefix = runBacktest({ bars: bars.slice(0, 80), strategy });
    assert.deepEqual(full.equity.slice(0, 80), prefix.equity);
    assert.deepEqual(full.trades.filter((trade) => trade.date <= bars[79].date), prefix.trades);
    const changed = clone(bars);
    for (let i = 80; i < changed.length; i += 1) {
      changed[i] = { ...changed[i], open: 30, close: 31, low: 29, high: 32 };
    }
    const altered = runBacktest({ bars: changed, strategy });
    assert.deepEqual(altered.equity.slice(0, 80), prefix.equity);
    assert.deepEqual(altered.trades.filter((trade) => trade.date <= bars[79].date), prefix.trades);
  }
});

test('round trip obeys T+1, cash sizing, minimum commission and both fee directions', () => {
  const bars = roundTripBars();
  const { trades, metrics } = runBacktest({ bars, initialCash: 10_005.1, slippageBps: 0 });
  assert.equal(trades.length, 2);
  const [buy, sell] = trades;
  assert.equal(buy.quantity, 1000);
  assert.equal(buy.cashAfter, 0);
  assert.equal(buy.commission, 5);
  assert.equal(buy.stampTax, 0);
  assert.equal(buy.transferFee, 0.1);
  assert.equal(buy.fees, 5.1);
  assert.equal(sell.commission, 5);
  assert.equal(sell.stampTax, 5);
  assert.equal(sell.transferFee, 0.1);
  assert.equal(sell.fees, 10.1);
  assert.equal(sell.realizedPnl, -15.2);
  assert.ok(sell.date > buy.date);
  assert.equal(sell.date, bars[21].date);
  assert.equal(sell.positionAfter, 0);
  assert.equal(metrics.fees, 15.2);
  assert.equal(metrics.finalEquity, 9989.9);
  assert.equal(metrics.winRate, 0);
  assert.equal(metrics.tradeCount, 2);
  assert.equal(metrics.totalReturn, Math.round((9989.9 / 10005.1 - 1) * 100 * 1e6) / 1e6);
});

test('fee settings can be zero; percentage commission overrides the minimum', () => {
  const free = runBacktest({ bars: roundTripBars(), initialCash: 10_000, ...NO_COSTS });
  assert.equal(free.metrics.fees, 0);
  assert.equal(free.metrics.finalEquity, 10_000);
  const costly = runBacktest({ bars: roundTripBars(), initialCash: 20_000, ...NO_COSTS, commissionRate: 0.01 });
  assert.equal(costly.trades[0].quantity, 1900);
  assert.equal(costly.trades[0].commission, 190);
});

test('winRate uses closed net-profitable trips only; open mark-to-market gains are not wins', () => {
  const profitable = runBacktest({ bars: roundTripBars(10.2), initialCash: 10_005.1, slippageBps: 0 });
  assert.equal(profitable.metrics.winRate, 100);
  assert.ok(profitable.trades[1].realizedPnl > 0);
  const open = runBacktest({ bars: trendingBars(), ...NO_COSTS });
  assert.ok(open.metrics.totalReturn > 0);
  assert.equal(open.metrics.winRate, 0);
  assert.equal(open.trades.at(-1).side, 'buy');
});

test('default slippage is adverse and fill prices stay inside bar ranges', () => {
  const { trades } = runBacktest({ bars: roundTripBars(), initialCash: 100_000 });
  assert.equal(trades[0].price, 10.01);
  assert.equal(trades[1].price, 9.99);
});

test('cannot buy a partial lot or use cash reserved for fees', () => {
  for (const initialCash of [0, 100, 999, 1000]) {
    const result = runBacktest({ bars: roundTripBars(), initialCash, slippageBps: 0 });
    assert.equal(result.trades.length, 0);
    assert.equal(result.metrics.finalEquity, initialCash);
  }
  const result = runBacktest({ bars: roundTripBars(), initialCash: 1005.01, slippageBps: 0 });
  assert.equal(result.trades[0].quantity, 100);
  assert.equal(result.trades[0].cashAfter, 0);
});

test('zero-volume bars cannot fill; next close replaces the signal', () => {
  const bars = trendingBars(25);
  bars[20].volume = 0;
  const { trades } = runBacktest({ bars, ...NO_COSTS });
  assert.equal(trades[0].date, bars[21].date);
  assert.equal(trades[0].signalDate, bars[20].date);
  const selling = roundTripBars();
  selling[21].volume = 0;
  assert.equal(runBacktest({ bars: selling, ...NO_COSTS }).trades.length, 1);
});

test('previous-close limit-up open blocks buy; configurable 20% permits a 10% open', () => {
  const bars = trendingBars(21);
  const upper = Math.round(bars[19].close * 1.1 * 100) / 100;
  bars[20] = { ...bars[20], open: upper, close: upper, high: upper + 0.1, low: upper - 0.1 };
  assert.equal(runBacktest({ bars, ...NO_COSTS }).trades.length, 0);
  assert.equal(runBacktest({ bars, ...NO_COSTS, limitRate: 0.2 }).trades.length, 1);
});

test('previous-close limit-down open blocks sell even if the range later opens up', () => {
  const bars = roundTripBars();
  const lower = Math.round(bars[20].close * 0.9 * 100) / 100;
  bars[21] = { ...bars[21], open: lower, close: lower, high: lower + 0.1, low: lower - 0.1 };
  assert.equal(runBacktest({ bars, ...NO_COSTS }).trades.length, 1);
});

test('locked limit bars, out-of-band opens and slipped limit quotes are rejected', () => {
  for (const open of [9.17, 11.21, 8, 13]) {
    const bars = trendingBars(21);
    bars[20] = { ...bars[20], open, close: open, low: open, high: open };
    assert.equal(runBacktest({ bars, ...NO_COSTS }).trades.length, 0);
  }
  const bars = trendingBars(21);
  bars[20] = { ...bars[20], open: 11.2, close: 11.2, low: 11.1, high: 11.3 };
  assert.equal(runBacktest({ bars, ...NO_COSTS, slippageBps: 10 }).trades.length, 0);
});

test('slippage outside session high/low rejects rather than inventing clipped fills', () => {
  const buyBars = trendingBars(21);
  buyBars[20] = { ...buyBars[20], open: 10.2, close: 10.2, low: 10.1, high: 10.2 };
  assert.equal(runBacktest({ bars: buyBars, slippageBps: 100 }).trades.length, 0);
  const sellBars = roundTripBars();
  sellBars[21] = { ...sellBars[21], low: 10, high: 10.1 };
  assert.equal(runBacktest({ bars: sellBars, slippageBps: 10 }).trades.length, 1);
});

test('benchmark starts at first close, independent of strategy, and returns percentage points', () => {
  const bars = makeBars([10, 12, 9]);
  const result = runBacktest({ bars, initialCash: 1000, ...NO_COSTS });
  assert.deepEqual(result.equity.map((point) => point.benchmark), [1000, 1200, 900]);
  assert.deepEqual(result.equity.map((point) => point.equity), [1000, 1000, 1000]);
  assert.equal(result.metrics.benchmarkReturn, -10);
  assert.equal(result.metrics.totalReturn, 0);
});

test('maxDrawdown includes warmup cash peak and is expressed in percentage points', () => {
  const bars = roundTripBars();
  bars[20] = { ...bars[20], close: 9, low: 9 };
  bars[21] = { ...bars[21], open: 9, close: 9, low: 8.9, high: 9.1 };
  const result = runBacktest({ bars, initialCash: 10_000, ...NO_COSTS });
  assert.equal(result.metrics.maxDrawdown, 10);
  assert.equal(result.metrics.totalReturn, -10);
  assert.equal(result.metrics.finalEquity, 9000);
});

test('empty series and flat warmup-only series are valid finite no-trade results', () => {
  const result = runBacktest({ bars: [] });
  assert.deepEqual(result, {
    equity: [], trades: [],
    metrics: { totalReturn: 0, benchmarkReturn: 0, maxDrawdown: 0, tradeCount: 0, fees: 0, finalEquity: 100000, winRate: 0 },
  });
  assert.equal(runBacktest({ bars: makeBars(Array(60).fill(10)) }).trades.length, 0);
  assert.equal(runBacktest({ bars: [], initialCash: 0 }).metrics.totalReturn, 0);
});

test('pure function does not mutate inputs and repeated runs agree', () => {
  const bars = generateDailyBars('601318');
  const snapshot = clone(bars);
  bars.forEach(Object.freeze);
  Object.freeze(bars);
  const first = runBacktest({ bars });
  assert.deepEqual(runBacktest({ bars }), first);
  assert.deepEqual(bars, snapshot);
  for (const trade of first.trades) {
    assert.ok(trade.signalDate < trade.date);
    assert.equal(trade.quantity % 100, 0);
    assert.ok(trade.cashAfter >= 0);
  }
  assert.ok(Object.values(first.metrics).every(Number.isFinite));
});

test('invalid bars and options are rejected explicitly instead of silently sorted/coerced', () => {
  assert.throws(() => runBacktest(), /array/);
  assert.throws(() => runBacktest({ bars: [], strategy: '__proto__' }), /Unknown strategy/);
  assert.throws(() => runBacktest({ bars: [], strategy: 'random' }), /Unknown strategy/);
  for (const field of ['initialCash', 'commissionRate', 'stampTaxRate', 'transferRate', 'commissionMinimum', 'slippageBps', 'limitRate']) {
    for (const value of [-1, NaN, Infinity, '1']) {
      assert.throws(() => runBacktest({ bars: [], [field]: value }), { name: 'RangeError' });
    }
  }
  for (const options of [{ commissionRate: 1 }, { stampTaxRate: 1 }, { transferRate: 1 }, { slippageBps: 10000 }, { limitRate: 0 }, { limitRate: 1 }]) {
    assert.throws(() => runBacktest({ bars: [], ...options }));
  }
  for (const override of [{ date: '2026-02-30' }, { open: -1 }, { close: NaN }, { volume: -1 }, { high: 1 }, { low: 100 }, { volume: undefined }]) {
    const bars = trendingBars(1);
    bars[0] = { ...bars[0], ...override };
    assert.throws(() => runBacktest({ bars }));
  }
  const duplicate = trendingBars(2);
  duplicate[1].date = duplicate[0].date;
  assert.throws(() => runBacktest({ bars: duplicate }), /ascending/);
  assert.throws(() => runBacktest({ bars: trendingBars(2).reverse() }), /ascending/);
});

test('extreme sell costs cannot create margin debt', () => {
  const bars = roundTripBars();
  const result = runBacktest({ bars, initialCash: 10_000, ...NO_COSTS, stampTaxRate: 0.99, transferRate: 0.99 });
  assert.equal(result.trades.length, 1);
  assert.ok(result.trades[0].cashAfter >= 0);
  assert.ok(result.metrics.finalEquity >= 0);
});

test('all six instruments and three strategies preserve fill and accounting invariants', () => {
  for (const instrument of INSTRUMENTS) {
    const bars = generateDailyBars(instrument.code, { count: 500 });
    const byDate = new Map(bars.map((bar, index) => [bar.date, { bar, index }]));
    for (const strategy of ['trend', 'conservative', 'momentum']) {
      const result = runBacktest({ bars, strategy, limitRate: instrument.board === 'CHINEXT' ? 0.2 : 0.1 });
      let cash = 100_000;
      let quantity = 0;
      let previousBuyDate = '';
      let summedFees = 0;
      for (const trade of result.trades) {
        const { bar, index } = byDate.get(trade.date);
        assert.equal(trade.signalDate, bars[index - 1].date);
        assert.ok(trade.price >= bar.low && trade.price <= bar.high);
        assert.equal(trade.quantity % 100, 0);
        assert.ok(trade.quantity > 0 && bar.volume > 0);
        if (trade.side === 'buy') {
          assert.equal(quantity, 0);
          assert.ok(trade.price >= bar.open);
          quantity = trade.quantity;
          cash -= trade.amount + trade.fees;
          previousBuyDate = trade.date;
        } else {
          assert.equal(trade.quantity, quantity);
          assert.ok(trade.date > previousBuyDate);
          assert.ok(trade.price <= bar.open);
          quantity = 0;
          cash += trade.amount - trade.fees;
        }
        cash = Math.round(cash * 100) / 100;
        assert.equal(trade.cashAfter, cash);
        assert.ok(cash >= 0);
        summedFees += trade.fees;
      }
      assert.equal(result.metrics.fees, Math.round(summedFees * 100) / 100);
      assert.equal(result.metrics.finalEquity, Math.round((cash + quantity * bars.at(-1).close) * 100) / 100);
      assert.equal(result.metrics.tradeCount, result.trades.length);
      assert.ok(result.metrics.maxDrawdown >= 0 && result.metrics.maxDrawdown <= 100);
      assert.ok(result.metrics.winRate >= 0 && result.metrics.winRate <= 100);
    }
  }
});
