import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_STRATEGY_CONFIG, generateTrendSignal } from '../src/domain/strategyEngine.js'

// 使用确定性的合成收盘序列；date 只做有序标签，真实调用方必须过滤非交易日。
const barsFor = closes => closes.map((close, index) => ({ date: new Date(Date.UTC(2026, 9, index + 1)).toISOString().slice(0, 10), close }))
const rising = barsFor(Array.from({ length: 30 }, (_, index) => 10 + index * 0.1))
const falling = barsFor(Array.from({ length: 30 }, (_, index) => 20 - index * 0.1))

test('上涨趋势与前期突破共同触发可解释买入', () => {
  const result = generateTrendSignal(rising)
  assert.equal(result.signal, 'buy')
  assert.equal(result.executionTiming, 'next-session')
  assert.equal(result.asOf, rising.at(-1).date)
  assert(result.checks.every(check => check.passed))
  assert(result.indicators.smaShort > result.indicators.smaLong)
  assert(result.reasons.some(reason => reason.includes('突破')))
  assert(result.warnings.some(warning => warning.includes('不保证盈利')))
})

test('横盘或下降无持仓保持观望，不产生做空', () => {
  assert.equal(generateTrendSignal(barsFor(Array(30).fill(10))).signal, 'hold')
  assert.equal(generateTrendSignal(falling).signal, 'hold')
})

test('已持仓不重复加仓；均线转弱才退出', () => {
  assert.equal(generateTrendSignal(rising, { position: { quantity: 100, averageCost: 10, peakPrice: 12.9 } }).signal, 'hold')
  const result = generateTrendSignal(falling, { position: { quantity: 100, averageCost: 15, peakPrice: 17.1 } })
  assert.equal(result.signal, 'sell')
  assert(result.checks.some(check => check.code === 'TREND_EXIT' && check.passed))
})

test('成本止损及移动止损优先于趋势，包括样本不足的情况', () => {
  const loss = generateTrendSignal(barsFor([9]), { position: { quantity: 100, averageCost: 10 } })
  assert.equal(loss.signal, 'sell')
  assert(loss.reasons.some(reason => reason.includes('成本止损')))
  const trailing = generateTrendSignal(barsFor([10.8]), { position: { quantity: 100, averageCost: 10, peakPrice: 12 } })
  assert.equal(trailing.signal, 'sell')
  assert(trailing.reasons.some(reason => reason.includes('移动止损')))
  assert.equal(generateTrendSignal(barsFor([9]), { position: { quantity: 0, averageCost: 10, peakPrice: 12 } }).signal, 'hold')
})

test('历史波动率可配置阻断买入，突破可配置关闭', () => {
  const blocked = generateTrendSignal(rising, {}, { maxAnnualizedVolatility: 0 })
  assert.equal(blocked.signal, 'hold')
  assert(blocked.checks.some(check => check.code === 'VOLATILITY_GATE' && !check.passed))
  assert.equal(generateTrendSignal(rising, {}, { breakoutBufferPct: 0.5 }).signal, 'hold')
  assert.equal(generateTrendSignal(rising, {}, { requireBreakout: false, breakoutBufferPct: 0.5 }).signal, 'buy')
  assert.equal(generateTrendSignal(rising, {}, { minMomentumPct: 1 }).signal, 'hold')
})

test('无数据/样本不足返回 hold，缺少成本和高点有明确风险提示', () => {
  assert.equal(generateTrendSignal([]).signal, 'hold')
  assert.equal(generateTrendSignal([]).asOf, null)
  assert.equal(generateTrendSignal(rising.slice(0, 20)).signal, 'hold')
  assert.equal(generateTrendSignal(rising.slice(0, 21)).signal, 'buy')
  const result = generateTrendSignal(rising, { position: { quantity: 100 } })
  assert(result.warnings.some(warning => warning.includes('缺少 averageCost')))
  assert(result.warnings.some(warning => warning.includes('缺少入场后 peakPrice')))
})

test('asOf 防止未来函数：追加未来暴跌不改变历史信号和指标', () => {
  const extra = [...rising, { date: '2026-11-01', close: 1 }]
  const past = { asOf: rising.at(-1).date }
  assert.deepEqual(generateTrendSignal(extra, past), generateTrendSignal(rising, past))
  assert.equal(generateTrendSignal(rising, { asOf: '2026-09-30' }).signal, 'hold')
  // 突破参照点必须排除当日，否则严格突破永远不成立。
  assert(generateTrendSignal(rising).indicators.priorHigh < rising.at(-1).close)
})

test('非法价格、日期、乱序、重复、仓位和参数抛错，不被隐式转为信号', () => {
  for (const close of [0, -1, NaN, Infinity, '10']) assert.throws(() => generateTrendSignal(barsFor([close])))
  assert.throws(() => generateTrendSignal([...rising].reverse()))
  assert.throws(() => generateTrendSignal([rising[0], rising[0]]))
  assert.throws(() => generateTrendSignal([{ date: '2026-02-30', close: 10 }]))
  assert.throws(() => generateTrendSignal(rising, { asOf: 'invalid' }))
  assert.throws(() => generateTrendSignal(rising, { position: { quantity: -1 } }))
  assert.throws(() => generateTrendSignal(rising, { position: { quantity: 1, averageCost: 0 } }))
  for (const config of [
    { shortPeriod: 20 }, { longPeriod: 1 }, { volatilityPeriod: 1 },
    { breakoutPeriod: 0 }, { stopLossPct: 1 }, { trailingStopPct: -1 },
    { maxAnnualizedVolatility: NaN }, { requireBreakout: 'true' },
  ]) assert.throws(() => generateTrendSignal(rising, {}, config))
})

test('相同冻结输入产生相同输出，不排序或污染数据与配置', () => {
  const bars = Object.freeze(rising.map(bar => Object.freeze({ ...bar })))
  const context = Object.freeze({ position: Object.freeze({ quantity: 100, averageCost: 10, peakPrice: 12.9 }) })
  const config = Object.freeze({ shortPeriod: 3, longPeriod: 10 })
  assert.deepEqual(generateTrendSignal(bars, context, config), generateTrendSignal(bars, context, config))
  assert(Object.isFrozen(DEFAULT_STRATEGY_CONFIG))
})

test('极端价格溢出显式拒绝，不输出 NaN/Infinity 指标', () => {
  assert.throws(() => generateTrendSignal(barsFor(Array(30).fill(Number.MAX_VALUE))))
})
