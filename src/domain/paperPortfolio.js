/**
 * Local-only paper portfolio seeded from the user's screenshot.
 * Tencent public snapshots are indicative marks, not executable exchange quotes.
 * Every simulated fill explicitly assumes complete execution plus adverse slippage.
 * Conservative rules: 100-share/ETF-unit lots and T+1 for all new buys, including ETFs.
 */
import { validateOpeningPortfolio, SCREENSHOT_HOLDINGS } from './openingPortfolio.js'
export const PAPER_PORTFOLIO_KEY='qinghe.paper-trading.v1'
export const PAPER_CONFIG=Object.freeze({initialExtraCash:10000,commissionRate:.0003,minCommission:5,stockStampRate:.0005,stockTransferRate:.00001,slippageBps:5,maxExposurePct:80,maxPositionPct:15,maxBuyOrderPct:5,minBuyMomentumPct:3,stopLossPct:8,lotSize:100})
const roundMoney=n=>Math.round((n+Number.EPSILON)*100)/100
const feeRound=n=>Math.round((n+Number.EPSILON)*100)/100
const validDate=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(`${s}T00:00:00Z`))&&new Date(`${s}T00:00:00Z`).toISOString().slice(0,10)===s
const getQuoteMap=quotes=>Array.isArray(quotes)?Object.fromEntries(quotes.map(q=>[q.code,q])):quotes
export function paperFees({side,price,quantity,type},config=PAPER_CONFIG){
 if(!['buy','sell'].includes(side)||!Number.isFinite(price)||price<=0||!Number.isSafeInteger(quantity)||quantity<=0)throw new Error('模拟成交参数无效')
 const turnover=roundMoney(price*quantity),commission=feeRound(Math.max(config.minCommission,turnover*config.commissionRate))
 const stampDuty=side==='sell'&&type==='stock'?feeRound(turnover*config.stockStampRate):0
 const transferFee=type==='stock'?feeRound(turnover*config.stockTransferRate):0
 const total=feeRound(commission+stampDuty+transferFee)
 return {turnover,commission,stampDuty,transferFee,total,cashRequired:side==='buy'?roundMoney(turnover+total):0,netProceeds:side==='sell'?roundMoney(turnover-total):0}
}
function normalizeQuoteSet(codes,quotes,date){
 const map=getQuoteMap(quotes)
 for(const code of codes){
  const q=map?.[code]
  if(!q||q.code!==code||q.status!=='fresh'||q.stale||q.error||!Number.isFinite(q.price)||q.price<=0||!Number.isFinite(q.volume)||q.volume<=0)throw new Error(`${code} 没有新鲜、有效且有成交量的行情；不使用旧价或截图价格交易`)
  if(!validDate(q.timestamp?.slice(0,10))||q.timestamp.slice(0,10)!==date)throw new Error(`${code} 行情不是 ${date} 当日快照`)
 }
 return map
}
function normalizeHistory(codes,history,date){
 for(const code of codes){
  const record=history?.[code]
  if(!record||record.code!==code||record.error||!record.signalOnly||!Array.isArray(record.bars)||record.bars.length<21)throw new Error(`${code} 缺少20条完整历史日线，今日策略暂不执行`)
  if(!['qfq-indicator-only','unadjusted-etf-daily'].includes(record.priceBasis))throw new Error(`${code} 历史价格口径未识别`)
  let last=''
  for(const bar of record.bars){
   if(!validDate(bar.date)||bar.date<=last||bar.date>=date||![bar.open,bar.high,bar.low,bar.close].every(v=>Number.isFinite(v)&&v>0)||bar.low>Math.min(bar.open,bar.close)||bar.high<Math.max(bar.open,bar.close)||bar.low>bar.high)throw new Error(`${code} 历史日线日期/价格无效，拒绝未来函数`)
   last=bar.date
  }
 }
 return true
}
export function createPaperPortfolio(opening,quotes,history,{extraCash=PAPER_CONFIG.initialExtraCash,startedAt=new Date().toISOString()}={}){
 validateOpeningPortfolio(opening)
 if(!Number.isFinite(extraCash)||extraCash<0||Math.round(extraCash*100)!==extraCash*100)throw new Error('模拟追加资金必须为非负两位小数金额')
 const codes=opening.holdings.map(h=>h.code)
 const date=startedAt.slice(0,10)
 if(!validDate(date))throw new Error('启动日期无效')
 const quoteMap=normalizeQuoteSet(codes,quotes,date)
 normalizeHistory(codes,history,date)
 const positions=opening.holdings.map(h=>({
  code:h.code,name:h.name,type:h.type,exchange:h.exchange,quantity:h.quantity,openingQuantity:h.quantity,
  screenshotPrice:h.snapshotPrice,screenshotDisplayedCost:h.displayedCost,screenshotCostBasis:h.costBasis,
  screenshotHistoricalPnl:h.sourcePnl,baselinePrice:quoteMap[h.code].price,
  bookCost:roundMoney(quoteMap[h.code].price*h.quantity),
  lots:[{quantity:h.quantity,acquiredDate:null,opening:true}],
 }))
 const marketValue=roundMoney(positions.reduce((sum,p)=>sum+p.quantity*p.baselinePrice,0))
 const startingEquity=roundMoney(marketValue+extraCash)
 const account={version:1,mode:'screenshot-paper',startedAt,startedDate:date,sourceKey:'qinghe.opening-portfolio.v1',quoteSource:'tencent-qt',initialExtraCash:roundMoney(extraCash),cash:roundMoney(extraCash),startingEquity,startingMarketValue:marketValue,positions,orders:[],trades:[],reports:[],lastProcessedDate:null,config:{...PAPER_CONFIG},notice:'个人模拟；公开行情快照不是可成交保证。所有成交均按报价+不利滑点假设完整成交。'}
 assertPaperPortfolio(account)
 return account
}
// Migration validation is deliberately read-only: never repair or reset an imported ledger.
const LEDGER_MAX_MONEY = 1e12
function ledgerObject(value) {
 return value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))
}
function ledgerCheck(condition, message) {
 if (!condition) throw new Error('模拟账本校验失败：' + message)
}
function ledgerMoney(value, label, signed = false) {
 ledgerCheck(typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= LEDGER_MAX_MONEY && (signed || value >= 0) && Math.abs(value - roundMoney(value)) <= 1e-6, label + ' 必须为有限、安全的分位金额')
 return Math.round(value * 100)
}
function ledgerSameMoney(actual, expected, label) {
 ledgerCheck(ledgerMoney(actual, label, true) === ledgerMoney(roundMoney(expected), label, true), label + ' 对账不一致')
}
function ledgerTimestamp(value, date, label) {
 ledgerCheck(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:[0-5]\d)$/.test(value) && Number.isFinite(Date.parse(value)) && validDate(value.slice(0, 10)) && value.slice(0, 10) === date, label + ' 时间无效或日期不一致')
}
function ledgerNumbers(value, ancestors = new Set(), depth = 0) {
 ledgerCheck(depth <= 32, '数据嵌套过深')
 if (typeof value === 'number') ledgerCheck(Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER, '存在非有限或不安全数值')
 if (!value || typeof value !== 'object') return
 ledgerCheck(!ancestors.has(value) && (Array.isArray(value) || ledgerObject(value)), '存在循环或非法对象')
 ancestors.add(value)
 for (const [key, child] of Object.entries(value)) {
  ledgerCheck(!['__proto__', 'prototype', 'constructor'].includes(key), '存在污染字段')
  ledgerNumbers(child, ancestors, depth + 1)
 }
 ancestors.delete(value)
}
export function assertPaperPortfolio(a) {
 ledgerCheck(ledgerObject(a) && a.version === 1 && a.mode === 'screenshot-paper' && validDate(a.startedDate), '账户结构或起始日期无效')
 ledgerNumbers(a)
 ledgerCheck(Array.isArray(a.positions) && a.positions.length === SCREENSHOT_HOLDINGS.length && Array.isArray(a.trades) && Array.isArray(a.reports), '持仓/成交/报告结构无效')
 ledgerCheck(a.orders === undefined || (Array.isArray(a.orders) && a.orders.length === 0), '此模拟账本不支持未处理委托')
 if (a.startedAt !== undefined) ledgerTimestamp(a.startedAt, a.startedDate, '起始')
 ledgerMoney(a.cash, '现金')
 ledgerMoney(a.initialExtraCash, '一次性虚拟注资')
 ledgerMoney(a.startingEquity, '起始净值')
 ledgerCheck(a.startingEquity > 0, '起始净值必须为正')
 // Keep historical configurable cash and fees; fixed authorization belongs to account creation.
 // Every field consumed by the strategy must be present, numeric and bounded.
 const ranges = {
  initialExtraCash: [0, LEDGER_MAX_MONEY], commissionRate: [0, 1], minCommission: [0, 1e6],
  stockStampRate: [0, 1], stockTransferRate: [0, 1], slippageBps: [0, 1000],
  maxExposurePct: [0, 100], maxPositionPct: [0, 100], maxBuyOrderPct: [0, 100],
  minBuyMomentumPct: [0, 10000], stopLossPct: [0, 100], lotSize: [100, 100],
 }
 ledgerCheck(ledgerObject(a.config), '策略配置无效')
 ledgerCheck(Object.keys(a.config).every(key => Object.hasOwn(ranges, key)), '策略配置含未知字段')
 for (const [key, [min, max]] of Object.entries(ranges)) {
  if (key === 'initialExtraCash' && a.config[key] === undefined) continue
  ledgerCheck(Object.hasOwn(a.config, key) && typeof a.config[key] === 'number' && Number.isFinite(a.config[key]) && a.config[key] >= min && a.config[key] <= max, '策略配置 ' + key + ' 超出安全范围')
 }
 const identities = new Map(SCREENSHOT_HOLDINGS.map(p => [p.code, p]))
 const replay = new Map(), seen = new Set()
 const finalDate = a.reports.at(-1)?.date ?? a.startedDate
 let baselineValue = 0
 for (const p of a.positions) {
  const ref = identities.get(p?.code)
  ledgerCheck(ledgerObject(p) && ref && !seen.has(p.code) && p.type === ref.type && p.exchange === ref.exchange, '证券身份/type/exchange 未知、重复或被替换')
  seen.add(p.code)
  if (p.name !== undefined) ledgerCheck(p.name === ref.name, '证券名称与期初身份不符')
  ledgerCheck(p.openingQuantity === ref.quantity && Number.isSafeInteger(p.quantity) && p.quantity >= 0, '期初或当前持仓数量无效')
  ledgerCheck(typeof p.baselinePrice === 'number' && Number.isFinite(p.baselinePrice) && p.baselinePrice > 0 && p.baselinePrice <= LEDGER_MAX_MONEY, '期初估值价格无效')
  ledgerMoney(p.bookCost, '持仓成本')
  for (const key of ['screenshotPrice', 'screenshotDisplayedCost']) if (p[key] !== undefined) ledgerCheck(typeof p[key] === 'number' && Number.isFinite(p[key]) && p[key] > 0 && p[key] <= LEDGER_MAX_MONEY, '截图价格/成本无效')
  if (p.screenshotCostBasis !== undefined) ledgerMoney(p.screenshotCostBasis, '截图历史成本')
  if (p.screenshotHistoricalPnl !== undefined) ledgerMoney(p.screenshotHistoricalPnl, '截图历史损益', true)
  ledgerCheck(p.quantity !== 0 || p.bookCost === 0, '空仓仍有账面成本')
  ledgerCheck(Array.isArray(p.lots), '持仓批次缺失')
  let quantity = 0, openingLeft = 0
  for (const lot of p.lots) {
   ledgerCheck(ledgerObject(lot) && Number.isSafeInteger(lot.quantity) && lot.quantity > 0 && (lot.opening === undefined || typeof lot.opening === 'boolean'), '持仓批次数量/标记无效')
   // Opening acquisition dates are genuinely unknown; never invent a date for them.
   if (lot.opening) {
    ledgerCheck(lot.acquiredDate == null, '期初批次取得日必须未知')
    openingLeft += lot.quantity
   } else ledgerCheck(validDate(lot.acquiredDate) && lot.acquiredDate <= finalDate, '持仓批次取得日期无效或在未来')
   quantity += lot.quantity
   ledgerCheck(Number.isSafeInteger(quantity), '批次数量溢出')
  }
  ledgerCheck(quantity === p.quantity && openingLeft <= ref.quantity, '持仓批次与数量不一致')
  baselineValue += p.baselinePrice * ref.quantity
  const cost = roundMoney(p.baselinePrice * ref.quantity)
  ledgerMoney(cost, '期初持仓成本')
  replay.set(p.code, {quantity: ref.quantity, cost, lots: [{quantity: ref.quantity, acquiredDate: null, opening: true}]})
 }
 baselineValue = roundMoney(baselineValue)
 ledgerMoney(baselineValue, '起始市值')
 if (a.startingMarketValue !== undefined) ledgerSameMoney(a.startingMarketValue, baselineValue, '起始市值')
 ledgerSameMoney(a.startingEquity, baselineValue + a.initialExtraCash, '起始净值/一次性注资')
 let cash = a.initialExtraCash, previousDate = '', previousReportDate = '', previousEquity = a.startingEquity
 const tradesByDate = new Map(), reportIds = new Set()
 for (let index = 0; index < a.trades.length; index++) {
  const t = a.trades[index], ref = identities.get(t?.code)
  ledgerCheck(ledgerObject(t) && ref && (t.type === undefined || t.type === ref.type) && (t.exchange === undefined || t.exchange === ref.exchange), '成交证券身份无效')
  ledgerCheck(t.id === 'PT' + String(index + 1).padStart(5, '0'), '成交 ID 顺序无效或重复')
  ledgerCheck(validDate(t.date) && t.date >= a.startedDate && t.date >= previousDate, '成交日期无效或乱序')
  ledgerCheck(['buy', 'sell'].includes(t.side) && Number.isSafeInteger(t.quantity) && t.quantity > 0 && t.quantity % 100 === 0 && typeof t.price === 'number' && Number.isFinite(t.price) && t.price > 0, '成交方向/数量/价格无效')
  ledgerMoney(t.fees, '成交费用')
  ledgerMoney(roundMoney(t.price * t.quantity), '成交金额')
  if (t.referencePrice !== undefined) ledgerCheck(typeof t.referencePrice === 'number' && Number.isFinite(t.referencePrice) && t.referencePrice > 0 && t.referencePrice <= LEDGER_MAX_MONEY, '成交参考价无效')
  if (t.realizedPnl !== undefined) ledgerMoney(t.realizedPnl, '已实现损益', true)
  if (t.assumedFill !== undefined) ledgerCheck(t.assumedFill === true, '成交必须为模拟假设')
  for (const key of ['commission', 'stampDuty', 'transferFee']) if (t[key] !== undefined) ledgerMoney(t[key], '成交费用 ' + key)
  if (['commission', 'stampDuty', 'transferFee'].every(key => t[key] !== undefined)) ledgerSameMoney(t.fees, t.commission + t.stampDuty + t.transferFee, '成交费用明细')
  previousDate = t.date
  if (!tradesByDate.has(t.date)) tradesByDate.set(t.date, [])
  tradesByDate.get(t.date).push(t)
 }
 // Replay recorded cash flows and average-cost accounting, never reprice old trades using today's config.
 for (const report of a.reports) {
  ledgerCheck(ledgerObject(report) && validDate(report.date) && report.date >= a.startedDate && report.date > previousReportDate, '报告日期无效、重复或乱序')
  previousReportDate = report.date
  if (report.generatedAt !== undefined) ledgerTimestamp(report.generatedAt, report.date, '报告生成')
  if (report.id !== undefined) {
   ledgerCheck(typeof report.id === 'string' && report.id.length > 0 && !reportIds.has(report.id), '报告 ID 无效或重复')
   reportIds.add(report.id)
  }
  for (const key of ['cashBefore', 'cashAfter', 'equityBefore', 'equity', 'startingEquity']) ledgerMoney(report[key], '报告 ' + key)
  for (const key of ['dailyPnl', 'pnlSinceStart']) ledgerMoney(report[key], '报告 ' + key, true)
  ledgerCheck(report.equityBefore >= report.cashBefore && report.equity >= report.cashAfter, '报告净值小于现金')
  ledgerSameMoney(report.cashBefore, cash, '报告期初现金')
  if ([...replay.values()].every(p => p.quantity === 0)) ledgerSameMoney(report.equityBefore, cash, '空仓报告期初净值')
  ledgerSameMoney(report.startingEquity, a.startingEquity, '报告起始净值')
  ledgerSameMoney(report.pnlSinceStart, report.equity - a.startingEquity, '报告累计损益')
  ledgerSameMoney(report.dailyPnl, report.equity - previousEquity, '报告区间损益')
  ledgerCheck(typeof report.exposurePct === 'number' && Number.isFinite(report.exposurePct) && report.exposurePct >= 0 && report.exposurePct <= 100 && Math.abs(report.exposurePct - (report.equity ? (report.equity - report.cashAfter) / report.equity * 100 : 0)) < 1e-7, '报告仓位比例不一致')
  const trades = tradesByDate.get(report.date) ?? []
  ledgerCheck(Array.isArray(report.trades) && report.trades.length === trades.length, '报告成交数量不一致')
  let executionDrag = 0
  for (let i = 0; i < trades.length; i++) {
   const t = trades[i], copy = report.trades[i], p = replay.get(t.code)
   ledgerCheck(ledgerObject(copy), '报告成交结构无效')
   for (const key of ['id', 'date', 'code', 'side', 'quantity', 'price', 'fees']) ledgerCheck(copy[key] === t[key], '报告成交镜像不一致：' + key)
   for (const key of ['type', 'exchange', 'referencePrice', 'commission', 'stampDuty', 'transferFee', 'realizedPnl', 'assumedFill']) if (copy[key] !== undefined) ledgerCheck(copy[key] === t[key], '报告成交明细不一致：' + key)
   const turnover = roundMoney(t.price * t.quantity)
   if (t.side === 'buy') {
    cash = roundMoney(cash - roundMoney(turnover + t.fees))
    p.cost = roundMoney(p.cost + roundMoney(turnover + t.fees)); p.quantity += t.quantity
    p.lots.push({quantity: t.quantity, acquiredDate: t.date, opening: false})
    if (t.realizedPnl !== undefined) ledgerSameMoney(t.realizedPnl, 0, '买入已实现损益')
   } else {
    ledgerCheck(t.quantity <= p.quantity && turnover >= t.fees, '卖出超出持仓或费用超出收入')
    let remaining = t.quantity
    for (const lot of p.lots) {
     if (!lot.opening && lot.acquiredDate >= t.date) continue
     const used = Math.min(remaining, lot.quantity)
     lot.quantity -= used; remaining -= used
     if (!remaining) break
    }
    ledgerCheck(remaining === 0, '成交流水违反 T+1 可卖批次')
    p.lots = p.lots.filter(lot => lot.quantity > 0)
    const removed = roundMoney(p.cost / p.quantity * t.quantity), proceeds = roundMoney(turnover - t.fees)
    if (t.realizedPnl !== undefined) ledgerSameMoney(t.realizedPnl, proceeds - removed, '卖出已实现损益')
    cash = roundMoney(cash + proceeds); p.cost = roundMoney(p.cost - removed); p.quantity -= t.quantity
   }
   ledgerMoney(cash, '逐笔现金余额'); ledgerMoney(p.cost, '逐笔成本')
   ledgerCheck(Number.isSafeInteger(p.quantity), '逐笔持仓数量溢出')
   if (t.referencePrice !== undefined) executionDrag += (t.side === 'buy' ? -1 : 1) * (t.price - t.referencePrice) * t.quantity - t.fees
  }
  ledgerSameMoney(report.cashAfter, cash, '报告期末现金')
  if ([...replay.values()].every(p => p.quantity === 0)) ledgerSameMoney(report.equity, cash, '空仓报告期末净值')
  // Per-position marks are absent in v1 reports. Only the same-mark execution delta is knowable.
  if (trades.every(t => t.referencePrice !== undefined)) {
   const tolerance = .01 * (trades.length + 1) + 1e-6
   ledgerCheck(Math.abs(report.equity - report.equityBefore - executionDrag) <= tolerance, '报告成交前后净值不一致')
  }
  if (report.quoteAsOf !== undefined) {
   ledgerCheck(ledgerObject(report.quoteAsOf) && Object.keys(report.quoteAsOf).length === identities.size, '报告报价时间不完整')
   for (const code of identities.keys()) ledgerTimestamp(report.quoteAsOf[code], report.date, '报告报价')
  }
  if (report.decisions !== undefined) {
   ledgerCheck(Array.isArray(report.decisions), '报告决策结构无效')
   for (const decision of report.decisions) {
    ledgerCheck(ledgerObject(decision) && identities.has(decision.code), '报告决策证券未知')
    if (decision.quantity !== undefined) ledgerCheck(Number.isSafeInteger(decision.quantity) && decision.quantity >= 0, '报告决策数量无效')
    for (const key of ['sma5', 'sma20']) if (decision[key] !== undefined) ledgerCheck(typeof decision[key] === 'number' && decision[key] > 0, '报告均线无效')
    if (decision.momentumPct !== undefined) ledgerCheck(typeof decision.momentumPct === 'number', '报告动量无效')
   }
  }
  previousEquity = report.equity
 }
 const reportDates = new Set(a.reports.map(r => r.date))
 ledgerCheck(a.trades.every(t => reportDates.has(t.date)), '存在没有日报归属的成交')
 ledgerCheck((a.reports.length === 0 && a.lastProcessedDate == null) || (a.reports.length > 0 && a.lastProcessedDate === a.reports.at(-1).date), 'lastProcessedDate 与最后日报不一致')
 ledgerSameMoney(a.cash, cash, '现金/一次性注资/流水')
 for (const p of a.positions) {
  const expected = replay.get(p.code)
  ledgerCheck(p.quantity === expected.quantity, '持仓数量与成交流水不一致')
  ledgerSameMoney(p.bookCost, expected.cost, '持仓成本与成交流水')
  // Older archives may conservatively delay availability of opening units.
  // They may never grant earlier sellability than the opening/trade history permits.
  const actualLots = p.lots.map(lot => ({quantity: lot.quantity, date: lot.opening ? '' : lot.acquiredDate})).sort((x, y) => x.date.localeCompare(y.date))
  const expectedLots = expected.lots.map(lot => ({quantity: lot.quantity, date: lot.opening ? '' : lot.acquiredDate})).sort((x, y) => x.date.localeCompare(y.date))
  let actualAvailable = 0, permittedAvailable = 0, lotIndex = 0
  for (const lot of actualLots) {
   actualAvailable += lot.quantity
   while (lotIndex < expectedLots.length && expectedLots[lotIndex].date <= lot.date) permittedAvailable += expectedLots[lotIndex++].quantity
   ledgerCheck(actualAvailable <= permittedAvailable, '持仓批次提前释放了成交流水中的 T+1 份额')
  }
 }
 return true
}
export function paperEquity(account,quotes){
 const map=getQuoteMap(quotes)
 for(const p of account.positions)if(p.quantity>0&&(!Number.isFinite(map?.[p.code]?.price)||map[p.code].price<=0))throw new Error(`${p.code} 无有效行情，不能完整估值`)
 return roundMoney(account.cash+account.positions.reduce((s,p)=>s+p.quantity*(p.quantity?map[p.code].price:0),0))
}
function indicators(bars,price){const closes=bars.map(b=>b.close);const sma5=closes.slice(-5).reduce((a,b)=>a+b,0)/5;const sma20=closes.slice(-20).reduce((a,b)=>a+b,0)/20;const momentumPct=(price/closes.at(-21)-1)*100;return{sma5,sma20,momentumPct}}
function adversePrice(price,side,type,cfg){const tick=type==='stock'?.01:.001;const raw=price*(1+(side==='buy'?1:-1)*cfg.slippageBps/10000);const units=side==='buy'?Math.ceil(raw/tick-1e-9):Math.floor(raw/tick+1e-9);return Math.max(tick,Number((units*tick).toFixed(3)))}
function sellable(p,date){return p.lots.reduce((s,l)=>s+(l.opening||l.acquiredDate<date?l.quantity:0),0)}
function fillSell(a,p,q,quote,date,reason){const price=adversePrice(quote.price,'sell',p.type,a.config),fees=paperFees({side:'sell',price,quantity:q,type:p.type},a.config);if(fees.netProceeds<0)throw new Error('费用超出卖出收入');const avg=p.bookCost/p.quantity,removed=roundMoney(avg*q),realized=roundMoney(fees.netProceeds-removed);let left=q;for(const lot of p.lots){if(!left)break;if(!lot.opening&&lot.acquiredDate>=date)continue;const n=Math.min(left,lot.quantity);lot.quantity-=n;left-=n}if(left)throw new Error('T+1可卖数量不足');p.lots=p.lots.filter(l=>l.quantity>0);p.quantity-=q;p.bookCost=roundMoney(p.bookCost-removed);a.cash=roundMoney(a.cash+fees.netProceeds);a.trades.push({id:`PT${String(a.trades.length+1).padStart(5,'0')}`,date,code:p.code,name:p.name,type:p.type,side:'sell',quantity:q,price,referencePrice:quote.price,fees:fees.total,commission:fees.commission,stampDuty:fees.stampDuty,transferFee:fees.transferFee,realizedPnl:realized,reason,assumedFill:true});return fees.netProceeds}
function fillBuy(a,p,q,quote,date,reason){const price=adversePrice(quote.price,'buy',p.type,a.config),fees=paperFees({side:'buy',price,quantity:q,type:p.type},a.config);if(fees.cashRequired>a.cash)throw new Error('模拟现金不足');a.cash=roundMoney(a.cash-fees.cashRequired);p.bookCost=roundMoney(p.bookCost+fees.cashRequired);p.quantity+=q;p.lots.push({quantity:q,acquiredDate:date,opening:false});a.trades.push({id:`PT${String(a.trades.length+1).padStart(5,'0')}`,date,code:p.code,name:p.name,type:p.type,side:'buy',quantity:q,price,referencePrice:quote.price,fees:fees.total,commission:fees.commission,stampDuty:0,transferFee:fees.transferFee,realizedPnl:0,reason,assumedFill:true});}
/** Deterministic once-per-quote-date risk-managed trend rotation. No orderbook guarantee. */
export function runDailyPaperStrategy(account,quotes,history,{runAt=new Date().toISOString()}={}){
 assertPaperPortfolio(account)
 const date=runAt.slice(0,10);if(!validDate(date)||date<account.startedDate)throw new Error('策略日期早于模拟账户起点或无效')
 if(account.lastProcessedDate===date||account.reports.some(r=>r.date===date))throw new Error(`${date} 今日策略已运行；不会重复交易`)
 const codes=account.positions.map(p=>p.code),qmap=normalizeQuoteSet(codes,quotes,date);normalizeHistory(codes,history,date)
 const a=structuredClone(account),before=paperEquity(a,qmap),cashBefore=a.cash,decisions=[]
 // Capture cost protection before any sell changes quantity/book cost; keep it for the entire run.
 const signals=a.positions.map(p=>{const q=qmap[p.code],ind=indicators(history[p.code].bars,q.price),trendUp=q.price>ind.sma5&&ind.sma5>ind.sma20,trendBroken=q.price<ind.sma20&&ind.sma5<ind.sma20,costStop=p.quantity>0&&p.bookCost>0&&q.price<=(p.bookCost/p.quantity)*(1-a.config.stopLossPct/100);return{p,q,ind,trendUp,trendBroken,costStop}})
 // Cost stops exit all T+1-sellable units; broken trends alone trim about one third.
 for(const item of signals){const{p,q,trendBroken,costStop,ind}=item;const exit=trendBroken||costStop;if(!exit||p.quantity<=0){decisions.push({code:p.code,signal:trendUpLabel(item),sma5:ind.sma5,sma20:ind.sma20,momentumPct:ind.momentumPct,reason:exit?'空仓，无需退出':`20日均线/${a.config.stopLossPct}%模拟成本止损条件未触发`});continue}const available=sellable(p,date);const target=Math.min(available,costStop?available:Math.max(100,Math.floor(p.quantity/3/100)*100));if(target<100){decisions.push({code:p.code,signal:'观望',reason:'T+1可卖数量不足一手'});continue}const reason=costStop?`跌至模拟均价成本下方${a.config.stopLossPct}%保护阈值，按T+1可卖数量退出；该规则不能保证成交`:`跌破20日均线且5日均线偏弱，减持约三分之一；5日均线${ind.sma5.toFixed(3)}，20日均线${ind.sma20.toFixed(3)}`;fillSell(a,p,target,q,date,reason);decisions.push({code:p.code,signal:'减仓',quantity:target,reason})}
 const marks=paperEquity(a,qmap), exposure=marks?((marks-a.cash)/marks*100):0
 const ranked=signals.filter(x=>x.trendUp&&!x.trendBroken&&!x.costStop).sort((x,y)=>y.ind.momentumPct-x.ind.momentumPct)
 for(const item of ranked){const{p,q,ind}=item;const currentValue=p.quantity*q.price,accountValue=paperEquity(a,qmap),positionCap=accountValue*a.config.maxPositionPct/100,exposureCap=accountValue*a.config.maxExposurePct/100;const budget=Math.min(accountValue*a.config.maxBuyOrderPct/100,Math.max(0,positionCap-currentValue),Math.max(0,exposureCap-(accountValue-a.cash)),a.cash);let qty=Math.floor(budget/(adversePrice(q.price,'buy',p.type,a.config)*100+6))/1*100;while(qty>=100&&paperFees({side:'buy',price:adversePrice(q.price,'buy',p.type,a.config),quantity:qty,type:p.type},a.config).cashRequired>budget)qty-=100;if(qty<100||ind.momentumPct<a.config.minBuyMomentumPct){decisions.push({code:p.code,signal:'趋势偏强但不买入',reason:ind.momentumPct<a.config.minBuyMomentumPct?`20日动量${ind.momentumPct.toFixed(2)}%未超过${a.config.minBuyMomentumPct}%门槛`:'已达新增买入约束（总仓80%/单标的15%/单次净值5%）或现金不足'});continue}const reason=`价格高于5日和20日均线，20日动量${ind.momentumPct.toFixed(2)}%；新增买入约束：总仓≤80%，单标的≤15%，单次预算≤净值5%（不强制调减已有超限仓位）`;fillBuy(a,p,qty,q,date,reason);decisions.push({code:p.code,signal:'买入',quantity:qty,reason})}
 const equity=paperEquity(a,qmap),prev=a.reports.at(-1)?.equity??a.startingEquity,tradeIds=a.trades.filter(t=>t.date===date).map(t=>t.id)
 const report={date,generatedAt:runAt,source:'tencent-qt',quoteAsOf:Object.fromEntries(codes.map(code=>[code,qmap[code].timestamp])),cashBefore,equityBefore:before,cashAfter:a.cash,equity,pnlSinceStart:roundMoney(equity-a.startingEquity),dailyPnl:roundMoney(equity-prev),startingEquity:a.startingEquity,exposurePct:equity?(equity-a.cash)/equity*100:0,decisions,trades:tradeIds.map(id=>a.trades.find(t=>t.id===id)),strategy:`5/20日均线 + 20日动量门槛；趋势破位减仓/成本-${a.config.stopLossPct}%退出；新增买入约束：总仓80% / 单标的15% / 单笔净值5%（不强制调减已有超限仓位）`,notice:'行情是公开快照，完整成交为模拟假设，不代表真实成交；历史截图浮亏不计入本模拟收益。'}
 a.reports.push(report);a.lastProcessedDate=date;assertPaperPortfolio(a);return a
}
function trendUpLabel(item){return item.trendUp?'趋势观察偏强':item.trendBroken?'趋势转弱':'观望'}
export function dailyPaperSummary(account,quotes){assertPaperPortfolio(account);const qmap=getQuoteMap(quotes);const equity=paperEquity(account,qmap);return{cash:account.cash,equity,pnlSinceStart:roundMoney(equity-account.startingEquity),marketValue:roundMoney(equity-account.cash),exposurePct:equity?(equity-account.cash)/equity*100:0,positionCount:account.positions.filter(p=>p.quantity>0).length,totalTrades:account.trades.length,initialExtraCash:account.initialExtraCash}}
