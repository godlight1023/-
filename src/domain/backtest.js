/**
 * Pure, single-instrument, long-only daily-bar simulator. No external modules.
 *
 * Signal: close on day t; fill: next supplied session's open with adverse
 * slippage. trend = SMA5 > SMA20; conservative = SMA10 > SMA30;
 * momentum = close[t] > close[t - 20]. Otherwise target cash. Warmup requires
 * 20, 30, 21 closes respectively. Ties target cash. No final forced sale.
 *
 * Execution: 100-share lots, no leverage/shorts, all-in/all-out, T+1 (a newly
 * bought position cannot be sold on its purchase session), no fills on zero
 * volume. Sells whose fees exceed proceeds plus cash are rejected (no debt).
 * A signal expires after its next session; each close replaces it.
 * Fees are configurable SIMULATION assumptions, not a live brokerage tariff.
 * Each fee is rounded to CNY cents; commission minimum applies to each order,
 * stamp tax to sells only, transfer fee to both sides. Price tick is CNY 0.01;
 * slipped buy prices round UP and sell prices DOWN to the next tick.
 * Default limitRate=0.1 is a SIMPLIFIED constant previous-close price band;
 * callers may pass 0.2 for their normalized ChiNext series. ST/IPO exceptions,
 * changing historical rules and corporate actions (dividends/splits) are NOT
 * modeled. Only normalized SINGLE-INSTRUMENT OHLCV daily bars are supported;
 * use raw comparable execution prices, not unadjusted corporate-action gaps.
 * Corporate-action adjustment factors/total returns are not inferred.
 * No partial fills, exact exchange calendar, volume capacity, limit queues,
 * or real-world suspension detection beyond zero volume is modeled.
 *
 * Reject buys opening at upper limit and sells opening at lower limit. Locked
 * limit bars and out-of-band opens/fills are rejected, never clipped. Slipped
 * quotes outside the day's high/low are also rejected, never clipped to a
 * future favorable extreme. This DAILY feasibility filter uses the supplied
 * full-session range/volume ONLY to reject fills, never to generate signals or
 * improve a quote. It is an ex-post approximation, NOT an intraday execution
 * forecast: daily bars cannot prove liquidity/queue priority at the open.
 *
 * Equity includes all input sessions, including cash-only warmup. Benchmark is
 * frictionless fractional buy-and-hold from FIRST CLOSE, not a market index.
 * Returns/drawdown/winRate are percentage POINTS (12.3 means 12.3%). Drawdown
 * is nonnegative; winRate counts net-profitable CLOSED round trips only (fees
 * included); tradeCount counts individual fills. Open trades are not wins.
 */
const STRATEGIES = Object.freeze({
  trend: Object.freeze({ fast: 5, slow: 20, warmup: 20 }),
  conservative: Object.freeze({ fast: 10, slow: 30, warmup: 30 }),
  momentum: Object.freeze({ warmup: 21, lookback: 20 }),
});
const LOT_SIZE = 100;
const toCents = (amount) => Math.round((amount + Number.EPSILON) * 100);
const fromCents = (amount) => amount / 100;
const roundMetric = (value) => Math.round(value * 1_000_000) / 1_000_000;

function validateNumber(name, value, { upper = Infinity, inclusive = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0
      || (inclusive ? value > upper : value >= upper)) {
    throw new RangeError(`${name} must be a finite nonnegative number${upper < Infinity ? ` ${inclusive ? '<=' : '<'} ${upper}` : ''}`);
  }
}

function validateBars(bars) {
  if (!Array.isArray(bars)) throw new TypeError('bars must be an array');
  let previousDate = '';
  for (const [index, bar] of bars.entries()) {
    if (!bar || typeof bar !== 'object') throw new TypeError(`bars[${index}] must be an OHLCV object`);
    const date = bar.date;
    const time = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
      ? Date.parse(`${date}T00:00:00Z`) : NaN;
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) {
      throw new RangeError(`bars[${index}].date must be a valid YYYY-MM-DD date`);
    }
    if (date <= previousDate) throw new RangeError('bars must have strictly ascending, unique dates');
    previousDate = date;
    for (const field of ['open', 'high', 'low', 'close']) {
      if (typeof bar[field] !== 'number' || !Number.isFinite(bar[field]) || bar[field] <= 0) {
        throw new RangeError(`bars[${index}].${field} must be a finite positive price`);
      }
      if (!Number.isSafeInteger(toCents(bar[field]))) throw new RangeError('Price exceeds safe currency precision');
    }
    if (bar.low > Math.min(bar.open, bar.close) || bar.high < Math.max(bar.open, bar.close) || bar.low > bar.high) {
      throw new RangeError(`bars[${index}] has inconsistent OHLC bounds`);
    }
    validateNumber(`bars[${index}].volume`, bar.volume);
  }
}

// Reads only [0, index]. Last-day signals never become fills without a next bar.
function targetAtClose(bars, index, spec) {
  if (index + 1 < spec.warmup) return null;
  if (spec.lookback) return bars[index].close > bars[index - spec.lookback].close;
  let fast = 0;
  let slow = 0;
  for (let offset = 0; offset < spec.slow; offset += 1) {
    const close = bars[index - offset].close;
    slow += close;
    if (offset < spec.fast) fast += close;
  }
  return fast / spec.fast > slow / spec.slow;
}

/**
 * @param {object} options
 * @returns {{equity: Array<{date: string, equity: number, benchmark: number}>,
 *   trades: Array<object>, metrics: {totalReturn: number, benchmarkReturn: number,
 *   maxDrawdown: number, tradeCount: number, fees: number, finalEquity: number, winRate: number}}}
 */
export function runBacktest({
  bars,
  initialCash = 100_000,
  strategy = 'trend',
  commissionRate = 0.0003,
  stampTaxRate = 0.0005,
  slippageBps = 5,
  commissionMinimum = 5,
  transferRate = 0.00001,
  limitRate = 0.1,
} = {}) {
  validateBars(bars);
  if (!Object.hasOwn(STRATEGIES, strategy)) throw new RangeError(`Unknown strategy: ${String(strategy)}`);
  validateNumber('initialCash', initialCash);
  validateNumber('commissionMinimum', commissionMinimum);
  for (const [name, value] of Object.entries({ commissionRate, stampTaxRate, transferRate })) {
    validateNumber(name, value, { upper: 1 });
  }
  validateNumber('slippageBps', slippageBps, { upper: 10_000 });
  validateNumber('limitRate', limitRate, { upper: 1 });
  if (limitRate === 0) throw new RangeError('limitRate must be greater than zero');
  if (!Number.isSafeInteger(toCents(initialCash)) || !Number.isSafeInteger(toCents(commissionMinimum))) {
    throw new RangeError('Cash or minimum commission exceeds safe currency precision');
  }

  const startingCash = toCents(initialCash);
  const spec = STRATEGIES[strategy];
  let cash = startingCash;
  let position = 0;
  let entryIndex = -1;
  let entryCost = 0;
  let signal = null;
  let signalDate = null;
  let totalFees = 0;
  let closedTrips = 0;
  let winningTrips = 0;
  let peak = fromCents(startingCash);
  let maxDrawdown = 0;
  const trades = [];
  const equity = [];

  function costs(notionalCents, side) {
    const commission = Math.max(toCents(commissionMinimum), Math.round(notionalCents * commissionRate));
    const stampTax = side === 'sell' ? Math.round(notionalCents * stampTaxRate) : 0;
    const transferFee = Math.round(notionalCents * transferRate);
    return { commission, stampTax, transferFee, total: commission + stampTax + transferFee };
  }

  for (let index = 0; index < bars.length; index += 1) {
    const bar = bars[index];
    let side = null;
    let quantity = 0;
    let priceCents = 0;
    if (bar.volume > 0 && signal !== null) {
      if (signal && position === 0) {
        side = 'buy';
        priceCents = Math.max(1, Math.ceil(toCents(bar.open) * (1 + slippageBps / 10_000) - 1e-9));
        // Binary search includes minimum commission and rounded fees, avoiding
        // the negative cash bug in floor(cash / price) sizing.
        let low = 0;
        let high = Math.floor(cash / (priceCents * LOT_SIZE));
        while (low < high) {
          const lots = Math.ceil((low + high) / 2);
          const amount = lots * LOT_SIZE * priceCents;
          if (amount + costs(amount, 'buy').total <= cash) low = lots;
          else high = lots - 1;
        }
        quantity = low * LOT_SIZE;
      } else if (!signal && position > 0 && index > entryIndex) {
        side = 'sell';
        priceCents = Math.max(1, Math.floor(toCents(bar.open) * (1 - slippageBps / 10_000) + 1e-9));
        quantity = position;
      }
    }

    if (quantity > 0) {
      const previousClose = bars[index - 1].close;
      const upper = toCents(previousClose * (1 + limitRate));
      const lower = Math.max(1, toCents(previousClose * (1 - limitRate)));
      const open = toCents(bar.open);
      const low = toCents(bar.low);
      const high = toCents(bar.high);
      const lockedLimit = low === high && (low >= upper || high <= lower);
      const openingBlocked = (side === 'buy' && open >= upper)
        || (side === 'sell' && open <= lower);
      if (lockedLimit || openingBlocked || open > upper || open < lower
          || priceCents > upper || priceCents < lower
          || (side === 'buy' && priceCents >= upper)
          || (side === 'sell' && priceCents <= lower)
          || priceCents > high || priceCents < low) {
        quantity = 0;
      }
    }

    if (quantity > 0) {
      const amount = quantity * priceCents;
      const fee = costs(amount, side);
      const net = side === 'buy' ? -amount - fee.total : amount - fee.total;
      // Unusual fee configurations/penny prices can make liquidation cost more
      // than its proceeds. Decline instead of silently creating margin debt.
      if (cash + net < 0) {
        quantity = 0;
      }
    }

    if (quantity > 0) {
      const amount = quantity * priceCents;
      const fee = costs(amount, side);
      const net = side === 'buy' ? -amount - fee.total : amount - fee.total;
      cash += net;
      let realizedPnl = null;
      if (side === 'buy') {
        position = quantity;
        entryIndex = index;
        entryCost = amount + fee.total;
      } else {
        position = 0;
        realizedPnl = fromCents(net - entryCost);
        closedTrips += 1;
        if (net > entryCost) winningTrips += 1;
        entryCost = 0;
      }
      totalFees += fee.total;
      trades.push({
        date: bar.date, signalDate, side, quantity, price: fromCents(priceCents),
        amount: fromCents(amount), commission: fromCents(fee.commission),
        stampTax: fromCents(fee.stampTax), transferFee: fromCents(fee.transferFee),
        fees: fromCents(fee.total), cashAfter: fromCents(cash), positionAfter: position,
        realizedPnl,
      });
    }

    const value = fromCents(cash + toCents(position * bar.close));
    const benchmark = fromCents(startingCash) * (bar.close / bars[0].close);
    peak = Math.max(peak, value);
    if (peak > 0) maxDrawdown = Math.max(maxDrawdown, (peak - value) / peak * 100);
    equity.push({ date: bar.date, equity: value, benchmark: fromCents(toCents(benchmark)) });
    signal = targetAtClose(bars, index, spec);
    signalDate = signal === null ? null : bar.date;
  }

  const finalEquity = equity.length ? equity[equity.length - 1].equity : fromCents(startingCash);
  const totalReturn = startingCash > 0 ? (finalEquity / fromCents(startingCash) - 1) * 100 : 0;
  const benchmarkReturn = bars.length ? (bars[bars.length - 1].close / bars[0].close - 1) * 100 : 0;
  return {
    equity,
    trades,
    metrics: {
      totalReturn: roundMetric(totalReturn), benchmarkReturn: roundMetric(benchmarkReturn),
      maxDrawdown: roundMetric(maxDrawdown), tradeCount: trades.length,
      fees: fromCents(totalFees), finalEquity,
      winRate: closedTrips > 0 ? roundMetric(winningTrips / closedTrips * 100) : 0,
    },
  };
}
