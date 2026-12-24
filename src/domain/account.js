import { estimateFees, validateOrder, getSellableQuantity, getPriceLimits, applySlippage } from './tradingRules.js'

export const DEFAULT_FEES = Object.freeze({ commissionRate: .0003, minCommission: 5, stampDutyRate: .0005, transferFeeRate: .00001, slippageBps: 5 })
const round = n => Math.round((n + Number.EPSILON) * 100) / 100
export const emptyPosition = code => ({ code, quantity: 0, costBasis: 0, lots: [], frozenQuantity: 0 })
export function createAccount(cash = 100000) {
  if (!Number.isFinite(cash) || cash < 0 || cash > 1e10) throw new Error('初始现金必须介于 0 和 100 亿元')
  return { cash: round(cash), startingCapital: round(cash), positions: [], orders: [], trades: [], history: [], nextId: 1, realizedPnl: 0 }
}
export function instrumentRules(instrument) {
  return { symbol: instrument.code, name: instrument.name, board: instrument.board === 'CHINEXT' ? 'chinext' : 'main', isST: instrument.isST ?? false, riskWarning: instrument.riskWarning === true, isDelisting: instrument.isDelisting === true, listingTradingDays: instrument.listingTradingDays ?? 100, isSuspended: instrument.isSuspended === true, type: instrument.type ?? 'stock' }
}
export function reservedCash(account, config = DEFAULT_FEES) {
  return round(account.orders.filter(o => o.status === 'pending' && o.side === 'buy').reduce((sum, o) => sum + estimateFees(o, config).cashRequired, 0))
}
export function availableCash(account, config = DEFAULT_FEES) { return round(account.cash - reservedCash(account, config)) }
export function getPosition(account, code, includeFrozen = true) {
  const position = structuredClone(account.positions.find(p => p.code === code) || emptyPosition(code))
  position.frozenQuantity = includeFrozen ? account.orders.filter(o => o.status === 'pending' && o.side === 'sell' && o.code === code).reduce((n, o) => n + o.quantity, 0) : 0
  return position
}
export function accountEquity(account, prices) {
  for (const position of account.positions) if (!Number.isFinite(prices?.[position.code]) || prices[position.code] <= 0) throw new Error(`缺少 ${position.code} 的有效估值，拒绝按零价计入净值`)
  return round(account.cash + account.positions.reduce((sum, p) => sum + p.quantity * prices[p.code], 0))
}
export function seedPosition(account, { code, quantity, cost, acquiredDate }, { date, price }) {
  if (account.trades.length || account.orders.length || account.history.length > 1) throw new Error('已有交易或回放记录；请新建账户后录入期初持仓，避免扭曲收益')
  if (!/^\d{6}$/.test(code) || !Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 10000000 || !Number.isFinite(cost) || cost <= 0 || !Number.isFinite(price) || price <= 0) throw new Error('持仓代码、股数或成本无效')
  const parsedDate = new Date(`${acquiredDate}T00:00:00Z`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(acquiredDate) || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0,10) !== acquiredDate || acquiredDate >= date) throw new Error('期初持仓必须在回放日期之前取得')
  const next = structuredClone(account)
  if (next.positions.some(p => p.code === code)) throw new Error('该证券已存在期初持仓，请新建账户后重新录入')
  next.positions.push({ code, quantity, costBasis: round(cost * quantity), lots: [{ quantity, acquiredDate }], frozenQuantity: 0 })
  // Opening holdings are contributed capital at the replay reference mark, NOT a purchase from cash.
  // Historical cost is only used for unrealized P&L; account returns start from mark-to-market.
  next.startingCapital = round(next.startingCapital + price * quantity)
  next.history = []
  return next
}
export function submitOrder(account, order, { date, instrument, close, config = DEFAULT_FEES }) {
  const code = instrument.code
  const result = validateOrder({ ...order, symbol: code, type: 'limit' }, {
    tradeDate: date, instrument: instrumentRules(instrument), previousClose: close,
    marketPrice: close, availableCash: availableCash(account, config), position: getPosition(account, code),
  }, config)
  if (!result.valid) throw new Error(result.errors.map(e => e.message).join('；'))
  const next = structuredClone(account)
  next.orders.unshift({ id: `O${String(next.nextId++).padStart(5, '0')}`, code, side: order.side, price: order.price, quantity: order.quantity, submittedDate: date, status: 'pending', reason: order.reason || '手动模拟委托', policy: 'next-open-only' })
  return next
}
export function cancelOrder(account, id) {
  const next = structuredClone(account)
  const order = next.orders.find(o => o.id === id)
  if (!order || order.status !== 'pending') throw new Error('仅待撮合委托可以撤销')
  order.status = 'cancelled'
  order.message = '用户撤销，已释放冻结'
  return next
}

/** Match ONLY next observed bar OPEN; never read high/low to select an execution. */
export function advanceAccount(account, { date, markets, config = DEFAULT_FEES }) {
  const parsedDate = new Date(`${date}T00:00:00Z`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) throw new Error('回放日期无效')
  if (!markets || typeof markets !== 'object') throw new Error('缺少回放行情集合')
  const lastHistory = account.history.at(-1)?.date
  if (lastHistory && date <= lastHistory) throw new Error('回放日期必须严格晚于上一估值日期')
  for (const [code, market] of Object.entries(markets)) {
    if (market?.bar?.date !== date || !market.previous?.date || market.previous.date >= date) throw new Error(`${code} 行情日期不匹配或不是严格递增序列`)
    if (![market.bar.open, market.bar.high, market.bar.low, market.bar.close, market.previous.close, market.bar.volume].every(Number.isFinite) || market.bar.open <= 0 || market.bar.high < Math.max(market.bar.open, market.bar.close) || market.bar.low > Math.min(market.bar.open, market.bar.close) || market.bar.low > market.bar.high || market.bar.volume < 0) throw new Error(`${code} OHLCV 无效`)
  }
  const requiredCodes = new Set([...account.positions.map(p => p.code), ...account.orders.filter(o => o.status === 'pending').map(o => o.code)])
  for (const code of requiredCodes) if (!markets[code]) throw new Error(`缺少 ${code} 的行情，拒绝推进账户`)
  const next = structuredClone(account)
  const pendingIds = next.orders.filter(o => o.status === 'pending' && o.submittedDate < date).map(o => o.id).reverse()
  for (const id of pendingIds) {
    const order = next.orders.find(o => o.id === id)
    const market = markets[order.code]
    const reject = message => { order.status = 'expired'; order.message = message; order.resolvedDate = date }
    if (!market?.bar || !market.previous) throw new Error(`缺少 ${order.code} 下一条观测日数据，委托保持待撮合`)
    const { instrument, bar, previous } = market
    if (bar.volume <= 0) { reject('无成交量，按不可成交处理'); continue }
    const limits = getPriceLimits(previous.close, { board: instrument.board === 'CHINEXT' ? 'chinext' : 'main' })
    const price = applySlippage(bar.open, order.side, config)
    // Daily OHLC cannot prove open execution; reject adverse slippage outside the supplied session range.
    if (price < bar.low || price > bar.high) { reject('滑点价格超出整日日线高低范围，保守不成交'); continue }
    // Conservative rejection at the opening price limit: no queue/depth data available.
    if (bar.open >= limits.upper || bar.open <= limits.lower || price >= limits.upper || price <= limits.lower) { reject('开盘处于涨跌停附近；无盘口队列，保守不成交'); continue }
    if ((order.side === 'buy' && price > order.price) || (order.side === 'sell' && price < order.price)) { reject('下一日开盘含滑点价格未满足限价，委托到期'); continue }
    // Release this order's own reservation before validation; retain all other reservations.
    order.status = 'matching'
    const validated = validateOrder({ ...order, symbol: order.code, type: 'limit' }, {
      tradeDate: date, instrument: instrumentRules(instrument), previousClose: previous.close,
      marketPrice: price, availableCash: availableCash(next, config), position: getPosition(next, order.code),
    }, { ...config, slippageBps: 0 })
    if (!validated.valid) { reject(validated.errors.map(e => e.message).join('；')); continue }
    const fees = estimateFees({ ...order, price }, config)
    let position = next.positions.find(p => p.code === order.code)
    let realizedPnl = 0
    if (order.side === 'buy') {
      if (next.cash < fees.cashRequired) { reject('成交时现金不足'); continue }
      next.cash = round(next.cash - fees.cashRequired)
      if (!position) { position = emptyPosition(order.code); next.positions.push(position) }
      position.quantity += order.quantity
      position.costBasis = round(position.costBasis + fees.cashRequired)
      position.lots.push({ acquiredDate: date, quantity: order.quantity })
    } else {
      const costRemoved = round(position.costBasis / position.quantity * order.quantity)
      realizedPnl = round(fees.netProceeds - costRemoved)
      next.realizedPnl = round(next.realizedPnl + realizedPnl)
      next.cash = round(next.cash + fees.netProceeds)
      position.quantity -= order.quantity
      position.costBasis = round(position.costBasis - costRemoved)
      let remaining = order.quantity
      for (const lot of position.lots) {
        if (lot.acquiredDate >= date) continue
        const sold = Math.min(remaining, lot.quantity)
        lot.quantity -= sold; remaining -= sold
      }
      position.lots = position.lots.filter(l => l.quantity > 0)
      next.positions = next.positions.filter(p => p.quantity > 0)
    }
    order.status = 'filled'; order.resolvedDate = date; order.fillPrice = price; order.message = '次观察日开盘撮合（模拟）'
    next.trades.unshift({ id: `T${String(next.nextId++).padStart(5,'0')}`, orderId: id, date, code: order.code, side: order.side, quantity: order.quantity, price, fees: fees.total, commission: fees.commission, stampDuty: fees.stampDuty, transferFee: fees.transferFee, realizedPnl, cashAfter: next.cash, reason: order.reason })
  }
  const prices = Object.fromEntries(Object.entries(markets).map(([code, m]) => [code, m.bar.close]))
  next.history.push({ date, equity: accountEquity(next, prices) })
  return next
}

export function assertAccount(account) {
  if (!account || !Number.isFinite(account.cash) || account.cash < 0 || !Number.isFinite(account.startingCapital) || account.startingCapital < 0 || !Number.isSafeInteger(account.nextId) || account.nextId < 1) throw new Error('账户余额或序号损坏')
  for (const key of ['positions','orders','trades','history']) if (!Array.isArray(account[key])) throw new Error('账户结构损坏')
  const codes = new Set()
  for (const p of account.positions) {
    if (!/^\d{6}$/.test(p.code) || codes.has(p.code) || !Number.isSafeInteger(p.quantity) || p.quantity <= 0 || !Number.isFinite(p.costBasis) || p.costBasis < 0 || !Array.isArray(p.lots) || p.lots.reduce((s,l)=>s+l.quantity,0) !== p.quantity) throw new Error('持仓账本损坏')
    codes.add(p.code)
    for (const lot of p.lots) if (!Number.isSafeInteger(lot.quantity) || lot.quantity <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(lot.acquiredDate)) throw new Error('持仓批次损坏')
  }
  if (new Set(account.orders.map(o=>o.id)).size !== account.orders.length) throw new Error('委托ID重复')
  for (const o of account.orders) if (!['pending','filled','cancelled','expired'].includes(o.status) || !['buy','sell'].includes(o.side) || !Number.isSafeInteger(o.quantity) || o.quantity <= 0 || !Number.isFinite(o.price) || o.price <= 0) throw new Error('委托账本损坏')
  return true
}
export { getSellableQuantity }
