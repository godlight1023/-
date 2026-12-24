import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_TRADING_CONFIG, getSellableQuantity, normalizeOrderQuantity,
  getPriceLimits, estimateFees, applySlippage, validateOrder,
} from '../src/domain/tradingRules.js'

const DATE = '2026-12-16'
const order = changes => ({ symbol: '600000', side: 'buy', quantity: 100, price: 10, ...changes })
const context = changes => ({
  tradeDate: DATE, instrument: { board: 'main', isST: false }, previousClose: 10,
  availableCash: 100_000, position: { quantity: 200, todayBoughtQuantity: 0, frozenQuantity: 0 },
  ...changes,
})
const hasError = (result, code) => result.errors.some(error => error.code === code)
const hasWarning = (result, code) => result.warnings.some(warning => warning.code === code)
const frozenCopy = value => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(frozenCopy)
    Object.freeze(value)
  }
  return value
}

test('T+1：当日购入不可卖，减去冻结股份，次日批次解锁', () => {
  const position = { quantity: 350, frozenQuantity: 50, lots: [
    { quantity: 250, acquiredDate: '2026-12-15' }, { quantity: 100, acquiredDate: DATE },
  ] }
  assert.equal(getSellableQuantity(position, DATE), 200)
  assert.equal(getSellableQuantity(position, '2026-12-17'), 300)
  assert.equal(getSellableQuantity({ quantity: 300, todayBoughtQuantity: 100, frozenQuantity: 50 }, DATE), 150)
  assert.equal(getSellableQuantity(position, DATE, { tPlusOne: false }), 300)
  assert.equal(getSellableQuantity({ quantity: 0, todayBoughtQuantity: 0 }, DATE), 0)
})

test('T+1：拒绝未知买入日期、未来批次、不一致合计和无效日期', () => {
  const invalid = [
    { quantity: 100 }, { quantity: 100, todayBoughtQuantity: 101 },
    { quantity: 100, todayBoughtQuantity: 100, frozenQuantity: 1 },
    { quantity: 100, lots: [{ quantity: 100, acquiredDate: '2026-12-17' }] },
    { quantity: 100, lots: [{ quantity: 50, acquiredDate: DATE }] },
    { quantity: 100, todayBoughtQuantity: 0, lots: [{ quantity: 100, acquiredDate: DATE }] },
    { quantity: -1, todayBoughtQuantity: 0 }, { quantity: 1.5, todayBoughtQuantity: 0 },
  ]
  for (const position of invalid) assert.throws(() => getSellableQuantity(position, DATE))
  for (const date of ['2026-02-30', '2026-2-1', 'bad', undefined]) {
    assert.throws(() => getSellableQuantity({ quantity: 0, todayBoughtQuantity: 0 }, date))
  }
})

test('整手建议向下取整，支持参数但不默默修正提交的数量', () => {
  assert.equal(normalizeOrderQuantity(255), 200)
  assert.equal(normalizeOrderQuantity(99), 0)
  assert.equal(normalizeOrderQuantity(299, { lotSize: 200 }), 200)
  assert.throws(() => normalizeOrderQuantity(-1))
  assert.throws(() => normalizeOrderQuantity(Infinity))
  assert.throws(() => normalizeOrderQuantity('100'))
  assert.throws(() => normalizeOrderQuantity(100, { lotSize: 0 }))
  assert(hasError(validateOrder(order({ quantity: 150 }), context()), 'INVALID_BUY_LOT'))
})

test('涨跌停：主板、创业板、四舍五入、低价边界和显式豁免', () => {
  assert.deepEqual(getPriceLimits(10), { upper: 11, lower: 9, limitRate: 0.1, tickSize: 0.01 })
  assert.deepEqual(getPriceLimits(10, { board: 'chinext' }), { upper: 12, lower: 8, limitRate: 0.2, tickSize: 0.01 })
  assert.equal(getPriceLimits(10.05).upper, 11.06)
  assert.equal(getPriceLimits(10.05).lower, 9.05)
  assert.equal(getPriceLimits(0.04).upper, 0.05)
  assert.equal(getPriceLimits(0.04).lower, 0.03)
  assert.equal(getPriceLimits(0.01).lower, 0.01)
  assert.deepEqual(getPriceLimits(null, { priceLimitExempt: true }), { upper: null, lower: null, limitRate: null, tickSize: 0.01 })
  assert.equal(getPriceLimits(10, { limitRate: 0.15 }).upper, 11.5)
  for (const previous of [0, -1, NaN, Infinity]) assert.throws(() => getPriceLimits(previous))
  assert.throws(() => getPriceLimits(10, { board: 'star' }))
})

test('费用：印花税仅卖出，佣金最低额、双向过户费、零成交不收费', () => {
  assert.deepEqual(estimateFees({ side: 'buy', price: 10, quantity: 100 }), {
    turnover: 1000, commission: 5, stampDuty: 0, transferFee: 0.01, total: 5.01,
    cashRequired: 1005.01, netProceeds: 0,
  })
  assert.deepEqual(estimateFees({ side: 'sell', price: 10, quantity: 100 }), {
    turnover: 1000, commission: 5, stampDuty: 0.5, transferFee: 0.01, total: 5.51,
    cashRequired: 0, netProceeds: 994.49,
  })
  assert.equal(estimateFees({ side: 'sell', price: 10, quantity: 0 }).total, 0)
  assert.equal(estimateFees({ side: 'buy', price: 100, quantity: 1000 }).commission, 30)
  assert.equal(estimateFees({ side: 'sell', price: 10, quantity: 100 }, {
    minCommission: 0, commissionRate: 0, stampDutyRate: 0, transferFeeRate: 0,
  }).total, 0)
  assert.equal(estimateFees({ side: 'sell', price: 10.01, quantity: 1000 }).stampDuty, 5.01)
  assert.throws(() => estimateFees({ side: 'hold', price: 10, quantity: 100 }))
  assert.throws(() => estimateFees({ side: 'buy', price: 10, quantity: -100 }))
  assert.throws(() => estimateFees({ side: 'buy', price: 1e16, quantity: 100 }))
})

test('不利滑点：买入向上，卖出向下取最小价位；配置非法失败', () => {
  assert.equal(applySlippage(10, 'buy', { slippageBps: 5 }), 10.01)
  assert.equal(applySlippage(10, 'sell', { slippageBps: 5 }), 9.99)
  assert.equal(applySlippage(10, 'buy'), 10)
  assert.equal(applySlippage(0.01, 'sell', { slippageBps: 5 }), 0.01)
  assert.throws(() => applySlippage(10, 'buy', { slippageBps: -1 }))
  assert.throws(() => applySlippage(10, 'sell', { slippageBps: 10_000 }))
  assert.throws(() => applySlippage(10, 'hold'))
})

test('订单校验：允许普通主板/创业板，拒绝 ST/北交/科创/代码板块错配', () => {
  assert.equal(validateOrder(order(), context()).valid, true)
  assert.equal(validateOrder(order({ symbol: '300750', price: 12 }), context({ instrument: { board: 'chinext', isST: false } })).valid, true)
  for (const [symbol, board] of [['688001', 'star'], ['920001', 'bse'], ['300750', 'main'], ['600000', 'chinext'], ['510300', 'main']]) {
    assert.equal(validateOrder(order({ symbol }), context({ instrument: { board, isST: false } })).valid, false)
  }
  for (const instrument of [{ board: 'main', isST: true }, { board: 'main' }, { board: 'main', isST: false, name: '*ST测试' }, { board: 'main', isST: false, isDelisting: true }]) {
    assert(hasError(validateOrder(order(), context({ instrument })), 'UNSUPPORTED_RISK_STATUS'))
  }
  assert(hasError(validateOrder(order(), context({ instrument: undefined })), 'INSTRUMENT_REQUIRED'))
})

test('订单校验：停牌、新股/不限涨跌幅、市价和无效申报价明确拒绝', () => {
  for (const instrument of [
    { board: 'main', isST: false, isSuspended: true },
    { board: 'main', isST: false, listingTradingDays: 3 },
    { board: 'main', isST: false, priceLimitExempt: true },
  ]) assert.equal(validateOrder(order(), context({ instrument })).valid, false)
  assert(hasError(validateOrder(order({ type: 'market' }), context()), 'UNSUPPORTED_ORDER_TYPE'))
  assert(hasError(validateOrder(order({ price: 10.001 }), context()), 'INVALID_PRICE_TICK'))
  assert(hasError(validateOrder(order({ price: 11.01 }), context()), 'PRICE_OUT_OF_LIMIT'))
  assert(hasError(validateOrder(order({ price: 8.99 }), context()), 'PRICE_OUT_OF_LIMIT'))
  assert(hasError(validateOrder(order(), context({ previousClose: undefined })), 'INVALID_PREVIOUS_CLOSE'))
  assert(hasError(validateOrder(order(), context({ tradeDate: undefined })), 'INVALID_TRADE_DATE'))
  assert(hasError(validateOrder(order({ quantity: NaN }), context()), 'INVALID_QUANTITY'))
  assert(hasError(validateOrder(order({ quantity: 1_000_100 }), context()), 'ORDER_TOO_LARGE'))
})

test('订单校验：买入全费用资金检查，按委托上限而非较低报价预留', () => {
  assert.equal(validateOrder(order(), context({ availableCash: 1005.01 })).valid, true)
  assert(hasError(validateOrder(order(), context({ availableCash: 1005 })), 'INSUFFICIENT_CASH'))
  assert(hasError(validateOrder(order(), context({ availableCash: 950, marketPrice: 9 })), 'INSUFFICIENT_CASH'))
  assert(hasError(validateOrder(order(), context({ availableCash: undefined })), 'INVALID_CASH'))
})

test('订单校验：卖出遵循 T+1、冻结、零股必须一次性处理', () => {
  const sell = order({ side: 'sell' })
  assert.equal(validateOrder(sell, context()).valid, true)
  assert(hasError(validateOrder(sell, context({ position: { quantity: 200, todayBoughtQuantity: 200 } })), 'INSUFFICIENT_SELLABLE'))
  assert(hasError(validateOrder(sell, context({ position: { quantity: 200, todayBoughtQuantity: 0, frozenQuantity: 200 } })), 'INSUFFICIENT_SELLABLE'))
  const oddContext = context({ position: { quantity: 250, todayBoughtQuantity: 0 } })
  for (const quantity of [50, 100, 150, 200, 250]) assert.equal(validateOrder(order({ side: 'sell', quantity }), oddContext).valid, true)
  for (const quantity of [25, 125, 225]) assert(hasError(validateOrder(order({ side: 'sell', quantity }), oddContext), 'INVALID_ODD_LOT_SELL'))
  assert(hasError(validateOrder(order({ side: 'sell', quantity: 50 }), context({ position: { quantity: 250, todayBoughtQuantity: 100 } })), 'INVALID_ODD_LOT_SELL'))
  assert(hasError(validateOrder(order({ side: 'sell', quantity: 50 }), oddContext, { allowOddLotSell: false }), 'INVALID_ODD_LOT_SELL'))
})

test('成交估价受限价约束，涨跌停/无行情/不可立即成交均有警告', () => {
  const buy = validateOrder(order(), context({ marketPrice: 10.5 }), { slippageBps: 5 })
  assert.equal(buy.executionPrice, 10)
  assert(hasWarning(buy, 'LIMIT_NOT_MARKETABLE'))
  const sell = validateOrder(order({ side: 'sell' }), context({ marketPrice: 9.5 }), { slippageBps: 5 })
  assert.equal(sell.executionPrice, 10)
  assert(hasWarning(sell, 'LIMIT_NOT_MARKETABLE'))
  assert(hasWarning(validateOrder(order({ price: 11 }), context()), 'AT_PRICE_LIMIT'))
  assert(hasWarning(validateOrder(order(), context()), 'NO_MARKET_QUOTE'))
  assert(hasWarning(validateOrder(order(), context()), 'SIMULATION_ONLY'))
})

test('规则函数纯净：冻结输入可复用、无突变、默认配置不可改', () => {
  const inputOrder = frozenCopy(order())
  const inputContext = frozenCopy(context())
  const config = frozenCopy({ slippageBps: 5 })
  assert.deepEqual(validateOrder(inputOrder, inputContext, config), validateOrder(inputOrder, inputContext, config))
  assert(Object.isFrozen(DEFAULT_TRADING_CONFIG))
  const bad = validateOrder(order(), context(), { tickSize: -1 })
  assert(hasError(bad, 'INVALID_CONFIG'))
})

test('极端费用和价格不溢出；卖出零股费用超额不得产生无资金支持的负余额', () => {
  assert.throws(() => estimateFees({ side: 'buy', price: 10, quantity: 100 }, { minCommission: 1e308 }))
  assert.throws(() => applySlippage(Number.MAX_VALUE, 'buy', { slippageBps: 5 }))
  assert.throws(() => getPriceLimits(Number.MAX_VALUE))
  const small = order({ side: 'sell', quantity: 1, price: 0.01 })
  const smallContext = context({ previousClose: 0.01, availableCash: 0, position: { quantity: 1, todayBoughtQuantity: 0 } })
  assert(hasError(validateOrder(small, smallContext), 'INSUFFICIENT_CASH_FOR_SELL_FEES'))
  assert.equal(validateOrder(small, { ...smallContext, availableCash: 5 }).valid, true)
})
