/**
 * 可解释的日线趋势跟踪示例，仅用于模拟研究，不预测最佳卖点、不保证盈利。
 * 输入必须按 date 严格升序且使用一致复权口径；只读取 asOf 及之前的已完成 K 线。
 * 当日收盘才知道的信号只能交给下一交易时段执行，不能按同一收盘价假设成交。
 */
export const DEFAULT_STRATEGY_CONFIG = Object.freeze({
  shortPeriod: 5,
  longPeriod: 20,
  breakoutPeriod: 20,
  volatilityPeriod: 20,
  annualizationFactor: 252,
  maxAnnualizedVolatility: 0.6,
  minMomentumPct: 0,
  breakoutBufferPct: 0,
  exitBufferPct: 0,
  stopLossPct: 0.08,
  trailingStopPct: 0.10,
  requireBreakout: true,
})

const DISCLAIMER = '仅为可解释的模拟信号，不保证盈利；下单仍须通过交易规则、资金和 T+1 校验。'
const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length

function positive(value, name, allowZero = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || (allowZero ? value < 0 : value <= 0)) {
    throw new RangeError(`${name} 必须为${allowZero ? '非负' : '正'}有限数字`)
  }
}

function dateOnly(value, name) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new TypeError(`${name} 必须为 YYYY-MM-DD`)
  const parsed = new Date(`${value}T00:00:00.000Z`)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw new RangeError(`${name} 不是有效日期`)
}

/**
 * @param {Array<{date: string, close: number}>} bars 已完成的日线，不自动排序/填补停牌数据。
 * @param {{asOf?: string, position?: {quantity: number, averageCost?: number, peakPrice?: number}}} context
 * peakPrice 由账户维护为「入场后且截至 asOf 的最高价」，禁止传入未来高点。
 * @param {object} config 见 DEFAULT_STRATEGY_CONFIG；所有 Pct 字段均为小数比例。
 * @returns {{signal: 'buy'|'sell'|'hold', reasons: string[], indicators: object, checks: object[], asOf: string|null, executionTiming: string, warnings: string[]}}
 * 无持仓：均线多头+长均线上升+动量+（可配置）突破+波动率门槛全部通过才买入。
 * 有持仓：成本止损/移动止损优先，其次均线转弱退出；否则持有，不重复加仓。
 * 数据不足返回 hold；非法/乱序输入抛错，调用方不应将其当成交易指令。
 */
export function generateTrendSignal(bars, context = {}, config = {}) {
  if (!Array.isArray(bars)) throw new TypeError('bars 必须为数组')
  if (!context || typeof context !== 'object' || !config || typeof config !== 'object') throw new TypeError('context/config 必须为对象')
  const cfg = { ...DEFAULT_STRATEGY_CONFIG, ...config }
  for (const name of ['shortPeriod', 'longPeriod', 'breakoutPeriod', 'volatilityPeriod', 'annualizationFactor']) {
    if (!Number.isSafeInteger(cfg[name]) || cfg[name] < (name === 'shortPeriod' || name === 'breakoutPeriod' ? 1 : 2)) throw new RangeError(`${name} 不符合最小整数要求`)
  }
  if (cfg.shortPeriod >= cfg.longPeriod) throw new RangeError('shortPeriod 必须小于 longPeriod')
  positive(cfg.maxAnnualizedVolatility, 'maxAnnualizedVolatility', true)
  positive(cfg.minMomentumPct, 'minMomentumPct', true)
  for (const name of ['breakoutBufferPct', 'exitBufferPct', 'stopLossPct', 'trailingStopPct']) {
    positive(cfg[name], name, name === 'breakoutBufferPct' || name === 'exitBufferPct')
    if (cfg[name] >= 1) throw new RangeError(`${name} 必须小于 1`)
  }
  if (typeof cfg.requireBreakout !== 'boolean') throw new TypeError('requireBreakout 必须为布尔值')
  if (context.asOf != null) dateOnly(context.asOf, 'asOf')
  const position = context.position ?? { quantity: 0 }
  if (!position || !Number.isSafeInteger(position.quantity) || position.quantity < 0) throw new RangeError('position.quantity 必须为非负安全整数')
  if (position.averageCost != null) positive(position.averageCost, 'position.averageCost')
  if (position.peakPrice != null) positive(position.peakPrice, 'position.peakPrice')
  const eligible = []
  let previousDate = null
  for (const bar of bars) {
    if (!bar || typeof bar !== 'object') throw new TypeError('bar 必须为对象')
    dateOnly(bar.date, 'bar.date')
    if (previousDate !== null && bar.date <= previousDate) throw new RangeError('bars 必须按 date 严格升序，不能重复')
    previousDate = bar.date
    // 未来 K 线的价格不参与计算，即使调用方一次提供完整回测数据集。
    if (context.asOf != null && bar.date > context.asOf) continue
    positive(bar.close, 'bar.close')
    eligible.push(bar)
  }
  const requiredBars = Math.max(cfg.longPeriod + 1, cfg.volatilityPeriod + 1, cfg.requireBreakout ? cfg.breakoutPeriod + 1 : 0)
  const result = {
    signal: 'hold', reasons: [], checks: [],
    asOf: eligible.at(-1)?.date ?? null,
    executionTiming: 'next-session',
    indicators: { barsUsed: eligible.length, requiredBars },
    warnings: [DISCLAIMER, '未模拟流动性、排队、停牌跳空及价格笼子；止损信号不保证能止损成交。'],
  }
  if (eligible.length === 0) {
    result.reasons.push('没有截至指定日期的已完成日线，保持观望。')
    return result
  }
  const latest = eligible.at(-1).close
  const peak = position.peakPrice == null ? null : Math.max(position.peakPrice, latest)
  const stopLossPrice = position.averageCost == null ? null : position.averageCost * (1 - cfg.stopLossPct)
  const trailingStopPrice = peak == null ? null : peak * (1 - cfg.trailingStopPct)
  Object.assign(result.indicators, { close: latest, stopLossPrice, trailingStopPrice, peakPrice: peak })
  const held = position.quantity > 0
  const stopLossHit = held && stopLossPrice !== null && latest <= stopLossPrice
  const trailingStopHit = held && trailingStopPrice !== null && latest <= trailingStopPrice
  if (held) {
    result.checks.push({ code: 'STOP_LOSS', passed: stopLossHit, value: latest, threshold: stopLossPrice })
    result.checks.push({ code: 'TRAILING_STOP', passed: trailingStopHit, value: latest, threshold: trailingStopPrice })
    if (position.averageCost == null) result.warnings.push('缺少 averageCost，未启用成本止损。')
    if (position.peakPrice == null) result.warnings.push('缺少入场后 peakPrice，未启用移动止损。')
  }
  if (stopLossHit || trailingStopHit) {
    result.signal = 'sell'
    if (stopLossHit) result.reasons.push(`收盘价 ${latest} 不高于成本止损线 ${stopLossPrice.toFixed(2)}，触发风险退出。`)
    if (trailingStopHit) result.reasons.push(`收盘价 ${latest} 不高于移动止损线 ${trailingStopPrice.toFixed(2)}，触发回撤保护。`)
    return result
  }
  if (eligible.length < requiredBars) {
    result.reasons.push(`日线样本不足：已有 ${eligible.length} 根，需要至少 ${requiredBars} 根；不产生趋势买卖信号。`)
    return result
  }
  const closes = eligible.map(bar => bar.close)
  const smaShort = mean(closes.slice(-cfg.shortPeriod))
  const smaLong = mean(closes.slice(-cfg.longPeriod))
  const previousSmaLong = mean(closes.slice(-cfg.longPeriod - 1, -1))
  const momentum = latest / closes[closes.length - cfg.shortPeriod - 1] - 1
  const priorHigh = closes.slice(-cfg.breakoutPeriod - 1, -1).reduce((max, value) => Math.max(max, value), -Infinity)
  const volatilityCloses = closes.slice(-cfg.volatilityPeriod - 1)
  const returns = volatilityCloses.slice(1).map((close, index) => close / volatilityCloses[index] - 1)
  const avgReturn = mean(returns)
  const variance = returns.reduce((sum, value) => sum + (value - avgReturn) ** 2, 0) / (returns.length - 1)
  const annualizedVolatility = Math.sqrt(variance * cfg.annualizationFactor)
  if (![smaShort, smaLong, previousSmaLong, momentum, priorHigh, annualizedVolatility].every(Number.isFinite)) {
    throw new RangeError('输入价格导致指标溢出，拒绝生成信号')
  }
  Object.assign(result.indicators, { smaShort, smaLong, previousSmaLong, momentum, priorHigh, annualizedVolatility })
  if (held) {
    const exit = smaShort < smaLong && latest < smaLong * (1 - cfg.exitBufferPct)
    result.checks.push({ code: 'TREND_EXIT', passed: exit, value: latest, threshold: smaLong * (1 - cfg.exitBufferPct) })
    result.signal = exit ? 'sell' : 'hold'
    result.reasons.push(exit ? '短均线低于长均线，且收盘价跌破长均线退出阈值，建议下一交易时段模拟退出。' : '已有持仓，未触发保护止损或均线转弱退出，保持持有、不重复加仓。')
    return result
  }
  const checks = [
    { code: 'BULLISH_ALIGNMENT', passed: smaShort > smaLong && latest > smaShort, value: smaShort, threshold: smaLong, reason: '收盘价高于短均线，且短均线高于长均线' },
    { code: 'RISING_LONG_MA', passed: smaLong > previousSmaLong, value: smaLong, threshold: previousSmaLong, reason: '长均线高于上一交易日长均线' },
    { code: 'POSITIVE_MOMENTUM', passed: momentum > cfg.minMomentumPct, value: momentum, threshold: cfg.minMomentumPct, reason: '短周期动量超过设定门槛' },
    { code: 'VOLATILITY_GATE', passed: annualizedVolatility <= cfg.maxAnnualizedVolatility, value: annualizedVolatility, threshold: cfg.maxAnnualizedVolatility, reason: '年化历史波动率不超过风险门槛' },
  ]
  if (cfg.requireBreakout) checks.push({ code: 'PRIOR_HIGH_BREAKOUT', passed: latest > priorHigh * (1 + cfg.breakoutBufferPct), value: latest, threshold: priorHigh * (1 + cfg.breakoutBufferPct), reason: '收盘价突破不含当日的历史收盘高点' })
  result.checks.push(...checks)
  result.signal = checks.every(check => check.passed) ? 'buy' : 'hold'
  result.reasons.push(...checks.map(check => `${check.passed ? '通过' : '未通过'}：${check.reason}。`))
  if (result.signal === 'buy') result.reasons.push('所有入场条件成立，仅产生下一交易时段的模拟买入候选，不计算仓位或保证成交。')
  return result
}
