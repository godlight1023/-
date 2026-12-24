/**
 * A 股模拟规则（不是实盘撮合/合规引擎）。所有函数均同步、无 I/O、无副作用。
 * MVP 仅支持普通沪深主板与创业板；ST、科创板、北交所等主动拒绝。
 * 金额单位：人民币元；数量：股；费率：小数（5 bps = 0.0005）。
 */
export const DEFAULT_TRADING_CONFIG = Object.freeze({
  lotSize: 100,
  tickSize: 0.01,
  mainLimitRate: 0.10,
  chinextLimitRate: 0.20,
  commissionRate: 0.0003,
  minCommission: 5,
  stampDutyRate: 0.0005,
  transferFeeRate: 0.00001,
  slippageBps: 0,
  tPlusOne: true,
  allowOddLotSell: true,
  maxOrderQuantity: 1_000_000,
})

const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key)
const issue = (code, message) => ({ code, message })
const money = value => Math.round((value + Number.EPSILON * Math.max(1, Math.abs(value))) * 100) / 100

function finite(value, name, minimum = 0, strict = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || (strict ? value <= minimum : value < minimum)) {
    throw new RangeError(`${name} 必须是${strict ? '大于' : '不小于'} ${minimum} 的有限数字`)
  }
  return value
}

function integer(value, name, minimum = 0) {
  finite(value, name, minimum)
  if (!Number.isSafeInteger(value)) throw new RangeError(`${name} 必须是安全整数`)
  return value
}

function day(value, name = 'tradeDate') {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new TypeError(`${name} 必须为 YYYY-MM-DD`)
  }
  const parsed = new Date(`${value}T00:00:00.000Z`)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new RangeError(`${name} 不是有效日期`)
  }
  return value
}

function sideOf(side) {
  if (side !== 'buy' && side !== 'sell') throw new TypeError('side 仅支持 buy / sell')
  return side
}

function settings(config) {
  const result = { ...DEFAULT_TRADING_CONFIG, ...config }
  integer(result.lotSize, 'lotSize', 1)
  integer(result.maxOrderQuantity, 'maxOrderQuantity', 1)
  finite(result.tickSize, 'tickSize', 0, true)
  // 价格精度至多八位小数，避免不受控浮点误差；MVP A 股默认 0.01 元。
  if (result.tickSize < 1e-8 || Math.abs(result.tickSize * 1e8 - Math.round(result.tickSize * 1e8)) > 1e-6) {
    throw new RangeError('tickSize 最多支持八位小数')
  }
  for (const name of ['mainLimitRate', 'chinextLimitRate', 'commissionRate', 'stampDutyRate', 'transferFeeRate']) {
    finite(result[name], name)
    if (result[name] >= 1) throw new RangeError(`${name} 必须小于 1`)
  }
  finite(result.minCommission, 'minCommission')
  finite(result.slippageBps, 'slippageBps')
  if (result.slippageBps >= 10_000) throw new RangeError('slippageBps 必须小于 10000')
  for (const name of ['tPlusOne', 'allowOddLotSell']) {
    if (typeof result[name] !== 'boolean') throw new TypeError(`${name} 必须是布尔值`)
  }
  return result
}

const roundTick = (value, tick) => Number((Math.round(value / tick + 1e-9) * tick).toFixed(8))
const floorTick = (value, tick) => Number((Math.floor(value / tick + 1e-9) * tick).toFixed(8))
const ceilTick = (value, tick) => Number((Math.ceil(value / tick - 1e-9) * tick).toFixed(8))
const onTick = (value, tick) => Math.abs(value / tick - Math.round(value / tick)) < 1e-7

/**
 * T+1 可卖数量：批次中 acquiredDate < tradeDate 的部分减冻结量。
 * 无批次时必须显式提供 todayBoughtQuantity，禁止把未知的当日买入默认为 0。
 * frozenQuantity 是已冻结的「可卖股份」，不是冻结现金，不再重复从账户扣除。
 * 日期不推断节假日；tradeDate 必须由交易日历提供。异常输入抛错。
 */
export function getSellableQuantity(position, tradeDate, config = {}) {
  const cfg = settings(config)
  day(tradeDate)
  if (!position || typeof position !== 'object') throw new TypeError('position 必须为对象')
  const quantity = integer(position.quantity, 'position.quantity')
  const frozen = integer(position.frozenQuantity ?? 0, 'position.frozenQuantity')
  if (frozen > quantity) throw new RangeError('冻结数量不能大于总持仓')
  let todayBought
  if (own(position, 'lots')) {
    if (!Array.isArray(position.lots)) throw new TypeError('position.lots 必须为数组')
    let sum = 0
    todayBought = 0
    for (const lot of position.lots) {
      if (!lot || typeof lot !== 'object') throw new TypeError('持仓批次必须为对象')
      integer(lot.quantity, 'lot.quantity')
      day(lot.acquiredDate, 'lot.acquiredDate')
      if (lot.acquiredDate > tradeDate) throw new RangeError('持仓批次不能来自未来')
      sum += lot.quantity
      if (!Number.isSafeInteger(sum)) throw new RangeError('批次数量合计超出安全整数')
      if (lot.acquiredDate === tradeDate) todayBought += lot.quantity
    }
    if (sum !== quantity) throw new RangeError('lots 数量之和必须等于 position.quantity')
    if (own(position, 'todayBoughtQuantity') && position.todayBoughtQuantity !== todayBought) {
      throw new RangeError('todayBoughtQuantity 与批次记录不一致')
    }
  } else {
    todayBought = integer(position.todayBoughtQuantity, 'position.todayBoughtQuantity')
    if (todayBought > quantity) throw new RangeError('当日买入数量不能大于总持仓')
  }
  const eligible = cfg.tPlusOne ? quantity - todayBought : quantity
  if (frozen > eligible) throw new RangeError('冻结可卖数量不能大于已解锁数量')
  return eligible - frozen
}

/** 显式数量建议工具；仅向下取整为整手（可返回 0），不修改订单、不负责零股卖出。 */
export function normalizeOrderQuantity(quantity, config = {}) {
  const cfg = settings(config)
  finite(quantity, 'quantity')
  if (quantity > Number.MAX_SAFE_INTEGER) throw new RangeError('quantity 超出安全整数')
  return Math.floor(quantity / cfg.lotSize) * cfg.lotSize
}

/**
 * 涨跌停按前收盘参考价四舍五入至 tick，低价股至少相差一个 tick。
 * config.board: main（默认）/chinext；config.limitRate 可覆盖；
 * config.priceLimitExempt: true 返回 upper/lower = null（不代表价格申报无约束）。
 */
export function getPriceLimits(previousClose, config = {}) {
  const cfg = settings(config)
  const board = config.board ?? 'main'
  if (!['main', 'chinext'].includes(board)) throw new RangeError('不支持该板块的涨跌停规则')
  const limitRate = config.limitRate ?? (board === 'chinext' ? cfg.chinextLimitRate : cfg.mainLimitRate)
  finite(limitRate, 'limitRate', 0, true)
  if (limitRate >= 1) throw new RangeError('limitRate 必须小于 1')
  if (config.priceLimitExempt === true) return { upper: null, lower: null, limitRate: null, tickSize: cfg.tickSize }
  finite(previousClose, 'previousClose', 0, true)
  if (previousClose < cfg.tickSize) throw new RangeError('previousClose 不能小于 tickSize')
  const tick = cfg.tickSize
  if (previousClose * (1 + limitRate) / tick > Number.MAX_SAFE_INTEGER) throw new RangeError('涨跌停价格超出安全计算范围')
  let upper = roundTick(previousClose * (1 + limitRate), tick)
  let lower = roundTick(previousClose * (1 - limitRate), tick)
  if (upper - previousClose < tick - 1e-9) upper = ceilTick(previousClose + tick, tick)
  if (previousClose - lower < tick - 1e-9) lower = floorTick(previousClose - tick, tick)
  return { upper, lower: Math.max(tick, lower), limitRate, tickSize: tick }
}

/** 每笔完整成交估费；各费用按分四舍五入。零股数不收最低佣金。 */
export function estimateFees({ side, price, quantity }, config = {}) {
  const cfg = settings(config)
  sideOf(side)
  finite(price, 'price', 0, true)
  integer(quantity, 'quantity')
  const rawTurnover = price * quantity
  if (!Number.isFinite(rawTurnover) || rawTurnover * 100 > Number.MAX_SAFE_INTEGER) {
    throw new RangeError('成交金额超出按分计算的安全范围')
  }
  const turnover = money(rawTurnover)
  const commission = quantity === 0 ? 0 : money(Math.max(cfg.minCommission, turnover * cfg.commissionRate))
  const stampDuty = side === 'sell' ? money(turnover * cfg.stampDutyRate) : 0
  const transferFee = money(turnover * cfg.transferFeeRate)
  const total = money(commission + stampDuty + transferFee)
  if (![turnover, commission, stampDuty, transferFee, total, turnover + total].every(value => Number.isFinite(value) && value * 100 <= Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('费用或现金变动超出按分计算的安全范围')
  }
  return {
    turnover, commission, stampDuty, transferFee, total,
    cashRequired: side === 'buy' ? money(turnover + total) : 0,
    netProceeds: side === 'sell' ? money(turnover - total) : 0,
  }
}

/** 不利滑点：买入向上、卖出向下取 tick；不自动截断至委托价或涨跌停。 */
export function applySlippage(price, side, config = {}) {
  const cfg = settings(config)
  finite(price, 'price', 0, true)
  sideOf(side)
  const raw = price * (1 + (side === 'buy' ? 1 : -1) * cfg.slippageBps / 10_000)
  if (!Number.isFinite(raw) || raw / cfg.tickSize > Number.MAX_SAFE_INTEGER) throw new RangeError('滑点价格超出安全计算范围')
  return Math.max(cfg.tickSize, side === 'buy' ? ceilTick(raw, cfg.tickSize) : floorTick(raw, cfg.tickSize))
}

/**
 * 限价订单校验，不执行订单。errors/warnings 为 { code, message }[]。
 * context: { tradeDate, instrument, previousClose, availableCash, position, marketPrice? }。
 * availableCash 必须已扣除其他在途买单冻结现金；卖出冻结量由 position 提供。
 * executionPrice 仅为限制在委托价/日价格区间内的费用估价，不是成交承诺。
 * 资金检查保守地按买入委托上限计费，不以较低的估计成交价放大购买力。
 */
export function validateOrder(order, context = {}, config = {}) {
  const errors = []
  const warnings = [issue('SIMULATION_ONLY', '仅校验模拟委托；不代表可成交或真实盈利')]
  const result = { valid: false, errors, warnings, estimatedFees: null, executionPrice: null, sellableQuantity: null, priceLimits: null }
  let cfg
  try { cfg = settings(config) } catch (error) {
    errors.push(issue('INVALID_CONFIG', error.message)); return result
  }
  if (!order || typeof order !== 'object' || !context || typeof context !== 'object') {
    errors.push(issue('INVALID_INPUT', 'order/context 必须为对象')); return result
  }
  try { day(context.tradeDate) } catch (error) { errors.push(issue('INVALID_TRADE_DATE', error.message)) }
  const instrument = context.instrument
  if (!instrument || typeof instrument !== 'object') errors.push(issue('INSTRUMENT_REQUIRED', '需要证券板块及风险元数据'))
  else {
    if (!['main', 'chinext'].includes(instrument.board)) errors.push(issue('UNSUPPORTED_BOARD', 'MVP 仅支持沪深主板和创业板'))
    if (instrument.isST !== false || instrument.riskWarning === true || /ST|退/.test(instrument.name ?? '') || instrument.isDelisting === true) {
      errors.push(issue('UNSUPPORTED_RISK_STATUS', '不支持 ST/风险警示/退市整理；isST 必须明确为 false'))
    }
    if (instrument.type && instrument.type !== 'stock') errors.push(issue('UNSUPPORTED_SECURITY', '仅支持普通 A 股股票'))
    if (instrument.isSuspended === true || context.isSuspended === true) errors.push(issue('SUSPENDED', '停牌证券不可模拟成交'))
    if (instrument.symbol && instrument.symbol !== order.symbol) errors.push(issue('SYMBOL_MISMATCH', '证券元数据与委托代码不一致'))
    if (instrument.priceLimitExempt != null && typeof instrument.priceLimitExempt !== 'boolean') errors.push(issue('INVALID_LIMIT_STATUS', 'priceLimitExempt 必须为布尔值'))
    if (instrument.priceLimitExempt === true) errors.push(issue('UNSUPPORTED_LIMIT_EXEMPT', 'MVP 拒绝不限涨跌幅阶段，避免遗漏申报价格笼子等规则'))
    if (own(instrument, 'listingTradingDays') && (!Number.isSafeInteger(instrument.listingTradingDays) || instrument.listingTradingDays < 1)) {
      errors.push(issue('INVALID_LISTING_AGE', 'listingTradingDays 必须为正整数'))
    } else if (instrument.listingTradingDays <= 5) errors.push(issue('UNSUPPORTED_NEW_LISTING', 'MVP 不支持上市前五个交易日'))
  }
  const prefix = typeof order.symbol === 'string' && /^\d{6}$/.test(order.symbol) ? order.symbol.slice(0, 3) : ''
  const expectedBoard = ['600', '601', '603', '605', '000', '001', '002', '003'].includes(prefix) ? 'main' : ['300', '301'].includes(prefix) ? 'chinext' : null
  if (!expectedBoard || (instrument && expectedBoard !== instrument.board)) errors.push(issue('UNSUPPORTED_SYMBOL', '代码格式/板块不在当前支持范围'))
  if (order.type != null && order.type !== 'limit') errors.push(issue('UNSUPPORTED_ORDER_TYPE', 'MVP 仅支持限价单'))
  try { sideOf(order.side) } catch (error) { errors.push(issue('INVALID_SIDE', error.message)) }
  let quantityOK = true
  try { integer(order.quantity, 'quantity', 1) } catch (error) { quantityOK = false; errors.push(issue('INVALID_QUANTITY', error.message)) }
  if (quantityOK && order.quantity > cfg.maxOrderQuantity) errors.push(issue('ORDER_TOO_LARGE', '超过配置的单笔数量上限'))
  let priceOK = true
  try { finite(order.price, 'price', 0, true) } catch (error) { priceOK = false; errors.push(issue('INVALID_PRICE', error.message)) }
  if (priceOK && !onTick(order.price, cfg.tickSize)) errors.push(issue('INVALID_PRICE_TICK', '委托价不符合最小价格变动单位'))
  if (instrument && ['main', 'chinext'].includes(instrument.board)) {
    try {
      result.priceLimits = getPriceLimits(context.previousClose, { ...cfg, board: instrument.board, priceLimitExempt: instrument.priceLimitExempt })
      if (priceOK && result.priceLimits.upper !== null && (order.price > result.priceLimits.upper + 1e-9 || order.price < result.priceLimits.lower - 1e-9)) {
        errors.push(issue('PRICE_OUT_OF_LIMIT', '委托价超过当日涨跌停范围'))
      }
    } catch (error) { errors.push(issue('INVALID_PREVIOUS_CLOSE', error.message)) }
  }
  if (order.side === 'sell') {
    try {
      result.sellableQuantity = getSellableQuantity(context.position, context.tradeDate, cfg)
      if (quantityOK && order.quantity > result.sellableQuantity) errors.push(issue('INSUFFICIENT_SELLABLE', '可卖数量不足（含 T+1 和冻结限制）'))
      // 零股必须完全卖出持仓的零股余额，且无当日锁定/冻结余额；保守防止拆单绕过。
      if (quantityOK && order.quantity % cfg.lotSize !== 0) {
        const odd = context.position.quantity % cfg.lotSize
        const allUnlocked = result.sellableQuantity === context.position.quantity
        if (!cfg.allowOddLotSell || !allUnlocked || odd === 0 || order.quantity % cfg.lotSize !== odd) {
          errors.push(issue('INVALID_ODD_LOT_SELL', '卖出须整手，或在全部解锁时一次性卖完剩余零股'))
        }
      }
    } catch (error) { errors.push(issue('INVALID_POSITION', error.message)) }
  } else if (order.side === 'buy' && quantityOK && order.quantity % cfg.lotSize !== 0) {
    errors.push(issue('INVALID_BUY_LOT', `买入数量须为 ${cfg.lotSize} 股的整数倍`))
  }
  if (order.side === 'buy') {
    try { finite(context.availableCash, 'availableCash') } catch (error) { errors.push(issue('INVALID_CASH', error.message)) }
  }
  if (own(context, 'marketPrice')) {
    try { finite(context.marketPrice, 'marketPrice', 0, true) } catch (error) { errors.push(issue('INVALID_MARKET_PRICE', error.message)) }
  }
  if (errors.length) return result
  try {
    const reference = context.marketPrice ?? order.price
    let estimated = applySlippage(reference, order.side, cfg)
    if ((order.side === 'buy' && estimated > order.price) || (order.side === 'sell' && estimated < order.price)) {
      warnings.push(issue('LIMIT_NOT_MARKETABLE', '滑点估价越过限价；仅保留委托价估费，订单可能排队或完全不成交'))
    }
    estimated = order.side === 'buy' ? Math.min(estimated, order.price) : Math.max(estimated, order.price)
    if (result.priceLimits.upper !== null) estimated = Math.max(result.priceLimits.lower, Math.min(estimated, result.priceLimits.upper))
    result.executionPrice = estimated
    result.estimatedFees = estimateFees({ ...order, price: estimated }, cfg)
    if (order.side === 'buy') {
      const reserved = estimateFees(order, cfg).cashRequired
      if (context.availableCash + 1e-9 < reserved) errors.push(issue('INSUFFICIENT_CASH', '现金不足以覆盖委托上限成交额及全部估计费用'))
    }
    if (order.side === 'sell' && result.estimatedFees.netProceeds < 0) {
      if (typeof context.availableCash !== 'number' || !Number.isFinite(context.availableCash) || context.availableCash < -result.estimatedFees.netProceeds) {
        errors.push(issue('INSUFFICIENT_CASH_FOR_SELL_FEES', '卖出净收入为负，可用现金不足以支付超出成交额的费用'))
      }
    }
    if (order.price === result.priceLimits.upper || order.price === result.priceLimits.lower) warnings.push(issue('AT_PRICE_LIMIT', '涨跌停价委托不保证成交，未模拟封单队列'))
    if (context.marketPrice == null) warnings.push(issue('NO_MARKET_QUOTE', '缺少可成交报价，仅按委托价估费，不可直接认定已成交'))
  } catch (error) { errors.push(issue('ESTIMATION_FAILED', error.message)) }
  result.valid = errors.length === 0
  return result
}
