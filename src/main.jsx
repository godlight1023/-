import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Activity, ArrowRight, BarChart3, BookOpen, ChevronRight, Database, Download, FlaskConical, LayoutDashboard, Leaf, ListOrdered, Plus, RotateCcw, Settings2, ShieldCheck, Wallet, X } from 'lucide-react'
import { Area, AreaChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { INSTRUMENTS, MAX_DATE, DATA_NOTICE, generateDailyBars } from './domain/marketData.js'
import { DEFAULT_FEES, createAccount, seedPosition, submitOrder, cancelOrder, advanceAccount, accountEquity, availableCash, reservedCash, getPosition, assertAccount } from './domain/account.js'
import { estimateFees, getSellableQuantity, getPriceLimits, validateOrder } from './domain/tradingRules.js'
import { DEFAULT_STRATEGY_CONFIG, generateTrendSignal } from './domain/strategyEngine.js'
import { runBacktest } from './domain/backtest.js'
import { parseBarsCsv, toCsv } from './domain/csv.js'
import { startPaperBridge } from './domain/paperServiceClient.js'
import { PAPER_PORTFOLIO_KEY } from './domain/paperPortfolio.js'
import { OPENING_PORTFOLIO_KEY, createOpeningPortfolio, validateOpeningPortfolio } from './domain/openingPortfolio.js'
import OpeningPortfolio from './components/OpeningPortfolio.jsx'
const LiveQuotes = lazy(() => import('./components/LiveQuotes.jsx'))
const SimulatedStrategy = lazy(() => import('./components/SimulatedStrategy.jsx'))
import './mvp.css'

export const DEFAULT_STORAGE_KEY = 'a-share-simulation-mvp-v1'
const STORAGE_KEY = DEFAULT_STORAGE_KEY
const VERSION = 1
const DEMO_DATA = Object.fromEntries(INSTRUMENTS.map(stock => [stock.code, generateDailyBars(stock.code, { count: 180, endDate: MAX_DATE })]))
const NAV = [ ['期初持仓', Wallet], ['总览', LayoutDashboard], ['持仓', Wallet], ['委托与成交', ListOrdered], ['策略实验室', FlaskConical], ['策略回测', BarChart3], ['数据中心', Database], ['行情快照', Activity], ['模拟策略', FlaskConical], ['设置', Settings2] ]
const TEMPLATE_NAMES = { trend: '趋势 · SMA 5 / 20', conservative: '稳健 · SMA 10 / 30', momentum: '动量 · 20 期' }
const STATUS = { pending: '待撮合', filled: '已成交', cancelled: '已撤销', expired: '已到期' }
const fmt = (value, digits = 2) => new Intl.NumberFormat('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value)
const yuan = value => `¥${fmt(value)}`
const pct = value => `${value > 0 ? '+' : ''}${fmt(value)}%`
const priorDate = date => new Date(Date.parse(`${date}T00:00:00Z`) - 86400000).toISOString().slice(0, 10)
const stockByCode = code => INSTRUMENTS.find(stock => stock.code === code)
const humanSide = side => side === 'buy' ? '买入' : '卖出'

function download(name, content, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([content], { type: `${type};charset=utf-8` }))
  const anchor = document.createElement('a')
  anchor.href = url; anchor.download = name; document.body.appendChild(anchor); anchor.click(); anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
function dataFor(session) { return session.mode === 'csv' ? { [session.imported.code]: session.imported.bars } : DEMO_DATA }
function instrumentsFor(session) { return session.mode === 'csv' ? INSTRUMENTS.filter(stock => stock.code === session.imported.code) : INSTRUMENTS }
function pricesAt(data, cursor) { return Object.fromEntries(Object.entries(data).map(([code, bars]) => [code, bars[cursor].close])) }
function baseline(account, data, cursor) {
  const date = Object.values(data)[0][cursor].date
  return { ...account, history: [{ date, equity: accountEquity(account, pricesAt(data, cursor)) }] }
}
function freshSession({ example = false, fees = DEFAULT_FEES } = {}) {
  const cursor = 40
  let account = createAccount(100000)
  if (example) {
    for (const [code, quantity] of [['000001', 500], ['601318', 200]]) {
      const bar = DEMO_DATA[code][cursor]
      account = seedPosition(account, { code, quantity, cost: bar.close, acquiredDate: priorDate(bar.date) }, { date: bar.date, price: bar.close })
    }
  }
  return { version: VERSION, mode: 'synthetic', imported: null, cursor, account: baseline(account, DEMO_DATA, cursor), fees: { ...fees }, strategy: { ...DEFAULT_STRATEGY_CONFIG } }
}
function loadSession() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { session: freshSession(), notice: null }
    const saved = JSON.parse(raw)
    if (saved.version !== VERSION || !['synthetic', 'csv'].includes(saved.mode)) throw new Error('备份版本或数据模式不兼容')
    if (saved.mode === 'csv') {
      if (!stockByCode(saved.imported?.code) || !saved.imported.source?.trim() || !saved.imported.verified || !saved.imported.priceBasis) throw new Error('CSV 来源信息缺失')
      const bars = parseBarsCsv(toCsv(saved.imported.bars), { maxDate: MAX_DATE })
      if (bars.length < 31) throw new Error('CSV 数据不足 31 行')
      saved.imported.bars = bars
    }
    const data = dataFor(saved)
    const length = Object.values(data)[0].length
    if (!Number.isSafeInteger(saved.cursor) || saved.cursor < 0 || saved.cursor >= length) throw new Error('数据游标损坏')
    assertAccount(saved.account)
    const allowed = Object.keys(data)
    if ([...saved.account.positions, ...saved.account.orders, ...saved.account.trades].some(item => !allowed.includes(item.code))) throw new Error('账户存在不属于当前数据集的证券')
    const date = Object.values(data)[0][saved.cursor].date
    if (saved.account.history.some(item => item.date > date || !Number.isFinite(item.equity)) || saved.account.positions.some(p => p.lots.some(lot => lot.acquiredDate > date))) throw new Error('账户日期超出游标')
    estimateFees({ side: 'buy', quantity: 100, price: 10 }, saved.fees)
    generateTrendSignal([], {}, saved.strategy)
    return { session: saved, notice: { type: 'info', text: '已恢复本机账户与数据游标。自动策略保持关闭。' } }
  } catch (error) {
    return { session: freshSession(), notice: { type: 'error', text: `本机存档无法恢复，已建立空仓账户：${error.message}。原始存档不会在操作前覆盖，可在设置导出。` }, damaged: true }
  }
}
function Panel({ title, eyebrow, action, children, className = '' }) {
  return <section className={`panel ${className}`}><div className="panel-heading"><div>{eyebrow && <div className="eyebrow">{eyebrow}</div>}<h2>{title}</h2></div>{action}</div>{children}</section>
}
function Empty({ children }) { return <div className="empty"><BookOpen size={24} /><p>{children}</p></div> }
function Metric({ label, value, detail, tone = '' }) { return <div className="metric"><span>{label}</span><strong className={tone}>{value}</strong><small>{detail}</small></div> }
function Field({ label, children, help }) { return <label className="field"><span>{label}</span>{children}{help && <small>{help}</small>}</label> }
function Table({ headers, children, empty, count }) { return count === 0 ? <Empty>{empty}</Empty> : <div className="table-scroll"><table><thead><tr>{headers.map(label => <th key={label}>{label}</th>)}</tr></thead><tbody>{children}</tbody></table></div> }
function StockSelect({ value, onChange, instruments = INSTRUMENTS, label = '股票' }) {
  return <select aria-label={label} value={value} onChange={event => onChange(event.target.value)}>{instruments.map(stock => <option key={stock.code} value={stock.code}>{stock.code} · {stock.name}</option>)}</select>
}
function EquityChart({ data, benchmark = false }) {
  if (!data?.length) return <Empty>暂无净值记录</Empty>
  return <div className="chart" role="img" aria-label={benchmark ? '策略净值与买入持有基准曲线' : '账户历史净值曲线'}><ResponsiveContainer width="100%" height="100%"><AreaChart data={data} margin={{ top: 10, right: 15, left: 10, bottom: 0 }}><defs><linearGradient id={benchmark ? 'bt-fill' : 'eq-fill'} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#168566" stopOpacity={0.22} /><stop offset="100%" stopColor="#168566" stopOpacity={0.01} /></linearGradient></defs><CartesianGrid stroke="#e7eeea" vertical={false} /><XAxis dataKey="date" tick={{ fontSize: 10 }} minTickGap={50} tickFormatter={date => date.slice(5)} axisLine={false} tickLine={false} /><YAxis domain={['auto', 'auto']} tick={{ fontSize: 10 }} tickFormatter={value => `${fmt(value / 10000, 1)}万`} axisLine={false} tickLine={false} width={65} /><Tooltip formatter={value => yuan(value)} /><Area type="linear" dataKey="equity" name="净值" stroke="#168566" fill={`url(#${benchmark ? 'bt-fill' : 'eq-fill'})`} strokeWidth={2} dot={data.length === 1} isAnimationActive={false} />{benchmark && <Area type="linear" dataKey="benchmark" name="买入持有基准" stroke="#ac9a6c" fill="none" strokeDasharray="5 4" isAnimationActive={false} />}</AreaChart></ResponsiveContainer></div>
}

function loadOpeningPortfolio() {
  let raw = null
  try {
    raw = localStorage.getItem(OPENING_PORTFOLIO_KEY)
    if (!raw) { const portfolio=createOpeningPortfolio(); localStorage.setItem(OPENING_PORTFOLIO_KEY,JSON.stringify(portfolio)); return { portfolio, error:null, raw:null } }
    const portfolio = JSON.parse(raw)
    validateOpeningPortfolio(portfolio)
    return { portfolio, error:null, raw:null }
  } catch (error) {
    return { portfolio:createOpeningPortfolio(), error:`期初账户存档无法恢复：${error.message}。以下显示截图副本，原存档未覆盖。`, raw }
  }
}

function App() {
  const [openingBoot] = useState(loadOpeningPortfolio)
  const [opening, setOpening] = useState(openingBoot.portfolio)
  const [openingStorageError, setOpeningStorageError] = useState(openingBoot.error || '')
  const [quoteInitialCodes, setQuoteInitialCodes] = useState(null)
  useEffect(() => {
    if (openingBoot.error) return
    try { localStorage.setItem(OPENING_PORTFOLIO_KEY, JSON.stringify(opening)); setOpeningStorageError('') }
    catch { setOpeningStorageError('期初持仓未能保存到浏览器，请先下载JSON备份；不要关闭页面。') }
  }, [opening, openingBoot.error])
  // The local runner owns all paper executions. Browser polls/adopts only;
  // an unavailable backend must never restart the former browser trader.
  useEffect(() => startPaperBridge(), [])
  function changeOpening(next) {
    try {
      if (openingBoot.error) throw new Error('旧期初存档异常，先下载原始存档再处理，未覆盖原数据')
      validateOpeningPortfolio(next);setOpening(next)
    } catch (error) { setOpeningStorageError(error.message); throw error }
  }
  function observeOpeningQuotes() { setQuoteInitialCodes(opening.holdings.map(row => row.code)); setPage('行情快照') }
  const [boot] = useState(loadSession)
  const [session, setSession] = useState(boot.session)
  const [notice, setNotice] = useState(boot.notice)
  const [storageError, setStorageError] = useState('')
  const [hasChanges, setHasChanges] = useState(false)
  const [page, setPage] = useState('模拟策略')
  const [selected, setSelected] = useState(instrumentsFor(boot.session)[0].code)
  const [auto, setAuto] = useState(false)
  const [modal, setModal] = useState(null)
  const [orderForm, setOrderForm] = useState({ code: selected, side: 'buy', quantity: '100', price: '' })
  const [seedForm, setSeedForm] = useState({ code: selected, quantity: '100', cost: '', acquiredDate: '' })
  const [modalError, setModalError] = useState('')
  const [batchLog, setBatchLog] = useState([])
  const [strategyDraft, setStrategyDraft] = useState(session.strategy)
  const [feesDraft, setFeesDraft] = useState(session.fees)
  const [btCode, setBtCode] = useState(selected)
  const [btTemplate, setBtTemplate] = useState('trend')
  const [btCash, setBtCash] = useState('100000')
  const [btResult, setBtResult] = useState(null)
  const [importForm, setImportForm] = useState({ code: '000001', source: '', priceBasis: '未复权（已核对企业行动）', verified: false })
  const [csvFile, setCsvFile] = useState(null)
  const fileRef = useRef(null)
  const busy = useRef(false)
  const data = useMemo(() => dataFor(session), [session.mode, session.imported])
  const instruments = instrumentsFor(session)
  const dates = Object.values(data)[0]
  const { cursor, account, fees } = session
  const date = dates[cursor].date
  const prices = pricesAt(data, cursor)
  const equity = accountEquity(account, prices)
  const marketValue = equity - account.cash
  const frozenCash = reservedCash(account, fees)
  const freeCash = availableCash(account, fees)
  const pending = account.orders.filter(order => order.status === 'pending')
  const selectedStock = stockByCode(selected)
  const selectedBars = data[selected].slice(0, cursor + 1)
  const sourceName = session.mode === 'csv' ? '用户 CSV · 待用户负责核验' : 'SYNTHETIC · 合成演示'
  const totalFees = account.trades.reduce((sum, trade) => sum + trade.fees, 0)
  const accountReturn = account.startingCapital ? (equity / account.startingCapital - 1) * 100 : 0
  const commit = next => { assertAccount(next.account); setSession(next); setHasChanges(true) }
  const act = callback => { try { callback() } catch (error) { setNotice({ type: 'error', text: error.message }) } }

  useEffect(() => {
    if (boot.damaged && !hasChanges) return
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(session)); setStorageError('') }
    catch { setStorageError('本机存储不可用或容量不足；当前操作仅保存在内存，请导出 JSON 备份。') }
  }, [session, hasChanges, boot.damaged])
  useEffect(() => {
    if (!modal) return
    const handleKey = event => { if (event.key === 'Escape') setModal(null) }
    document.addEventListener('keydown', handleKey)
    const previous = document.activeElement
    const dialog = document.querySelector('[role="dialog"]')
    dialog?.querySelector('input,select,button')?.focus()
    return () => { document.removeEventListener('keydown', handleKey); previous?.focus?.() }
  }, [modal])

  const sellable = (code, currentAccount = account, atDate = date) => getSellableQuantity(getPosition(currentAccount, code), atDate, fees)
  function openOrder(code = selected, side = 'buy') {
    setOrderForm({ code, side, quantity: '100', price: String(prices[code]) }); setModalError(''); setModal('order')
  }
  function openSeed() {
    setSeedForm({ code: selected, quantity: '100', cost: String(prices[selected]), acquiredDate: priorDate(date) }); setModalError(''); setModal('seed')
  }
  function saveOrder(event) {
    event.preventDefault()
    try {
      const nextAccount = submitOrder(account, { side: orderForm.side, quantity: Number(orderForm.quantity), price: Number(orderForm.price), reason: '手动限价模拟委托' }, { date, instrument: stockByCode(orderForm.code), close: prices[orderForm.code], config: fees })
      commit({ ...session, account: nextAccount }); setModal(null); setNotice({ type: 'success', text: '委托已进入待撮合队列。点击“推进下一交易日”后仅尝试下一条已提供日线开盘价；这不保证是交易所下一交易日，也并非立即成交。' })
    } catch (error) { setModalError(error.message) }
  }
  function saveSeed(event) {
    event.preventDefault()
    try {
      let next = seedPosition(account, { ...seedForm, quantity: Number(seedForm.quantity), cost: Number(seedForm.cost) }, { date, price: prices[seedForm.code] })
      next = baseline(next, data, cursor)
      commit({ ...session, account: next }); setModal(null); setNotice({ type: 'success', text: '期初持仓已录入。投入资本按当前游标收盘市值增加；历史成本不计作本轮账户收益。' })
    } catch (error) { setModalError(error.message) }
  }
  function makeBatch(base) {
    let next = base.account
    const logs = []
    const currentData = dataFor(base)
    const currentPrices = pricesAt(currentData, base.cursor)
    const atDate = Object.values(currentData)[0][base.cursor].date
    if (base.cursor >= Object.values(currentData)[0].length - 1) return { account: next, logs: ['数据已到末尾，无下一条日线可撮合，未生成委托。'] }
    // Deterministic sell-first order, never inspect tomorrow's bars or signals.
    const candidates = instrumentsFor(base).map(stock => {
      const p = getPosition(next, stock.code)
      const priorPeak = p.quantity ? Math.max(...currentData[stock.code].slice(0, base.cursor + 1).filter(bar => bar.date >= p.lots.reduce((min, lot) => lot.acquiredDate < min ? lot.acquiredDate : min, atDate)).map(bar => bar.high), currentPrices[stock.code]) : undefined
      return { stock, signal: generateTrendSignal(currentData[stock.code].slice(0, base.cursor + 1), { asOf: atDate, position: { quantity: p.quantity, averageCost: p.quantity ? p.costBasis / p.quantity : undefined, peakPrice: priorPeak } }, base.strategy) }
    }).sort((a, b) => (a.signal.signal === 'sell' ? -1 : 1) - (b.signal.signal === 'sell' ? -1 : 1))
    for (const { stock, signal } of candidates) {
      if (next.orders.some(order => order.code === stock.code && order.status === 'pending')) { logs.push(`${stock.code}：已有待撮合委托，跳过。`); continue }
      if (signal.signal === 'hold') { logs.push(`${stock.code}：观望 / 持有，未生成委托。`); continue }
      const limits = getPriceLimits(currentPrices[stock.code], { board: stock.board === 'CHINEXT' ? 'chinext' : 'main' })
      const price = signal.signal === 'buy' ? limits.upper : limits.lower
      let quantity = 0
      if (signal.signal === 'sell') {
        const p = getPosition(next, stock.code)
        const unlocked = getSellableQuantity(p, atDate, base.fees)
        quantity = unlocked === p.quantity ? unlocked : Math.floor(unlocked / 100) * 100
      } else {
        const net = accountEquity(next, currentPrices)
        const exposure = next.positions.reduce((sum, p) => sum + p.quantity * currentPrices[p.code], 0)
        const reserved = reservedCash(next, base.fees)
        const budget = Math.min(net * .2, net * .7 - exposure - reserved, availableCash(next, base.fees))
        quantity = Math.max(0, Math.floor(budget / price / 100) * 100)
        while (quantity > 0 && estimateFees({ side: 'buy', price, quantity }, base.fees).cashRequired > budget) quantity -= 100
      }
      if (!quantity) { logs.push(`${stock.code}：${signal.signal === 'buy' ? '20% 单笔 / 70% 总仓约束或资金不足整手' : 'T+1 / 冻结约束无可卖数量'}，跳过。`); continue }
      try {
        next = submitOrder(next, { side: signal.signal, quantity, price, reason: `趋势候选：${signal.reasons.join(' ')}` }, { date: atDate, instrument: stock, close: currentPrices[stock.code], config: base.fees })
        logs.push(`${stock.code}：生成${humanSide(signal.signal)} ${quantity} 股，限价 ${fmt(price)}；仅待下一观察日撮合。`)
      } catch (error) { logs.push(`${stock.code}：拒绝，${error.message}`) }
    }
    return { account: next, logs }
  }
  function batchOrders() { act(() => {
    const batch = makeBatch(session)
    commit({ ...session, account: batch.account }); setBatchLog(batch.logs)
    setNotice({ type: 'info', text: `策略处理完成：新增 ${batch.account.orders.length - account.orders.length} 笔待撮合委托；详情见策略实验室。` })
  }) }
  function advance() {
    if (busy.current || cursor >= dates.length - 1) return
    busy.current = true
    try {
      const index = cursor + 1
      const markets = Object.fromEntries(instruments.map(stock => [stock.code, { instrument: stock, bar: data[stock.code][index], previous: data[stock.code][cursor] }]))
      let next = { ...session, cursor: index, account: advanceAccount(account, { date: dates[index].date, markets, config: fees }) }
      if (auto) { const batch = makeBatch(next); next.account = batch.account; setBatchLog(batch.logs) }
      commit(next)
      setNotice({ type: 'success', text: `已推进到 ${dates[index].date}，已处理 ${pending.length} 笔待撮合委托。${auto ? '本次推进后已根据新收盘数据生成候选。' : ''}` })
    } catch (error) { setNotice({ type: 'error', text: error.message }) }
    finally { busy.current = false }
  }
  function replaceSession(next, text) {
    commit(next); setSelected(instrumentsFor(next)[0].code); setBtCode(instrumentsFor(next)[0].code)
    setAuto(false); setBatchLog([]); setBtResult(null); setStrategyDraft(next.strategy); setFeesDraft(next.fees); setModal(null)
    setNotice({ type: 'success', text })
  }
  function reset(example = false) {
    if (!window.confirm(`确认${example ? '新建合成数据示例账户' : '重置为 10 万元空仓合成账户'}？当前账户、委托、成交及 CSV 数据将被替换，请先备份。`)) return
    act(() => replaceSession(freshSession({ example, fees }), example ? '示例账户已建立：10 万现金及两笔按游标市价计入资本的期初持仓。' : '已新建 10 万元空仓账户，数据游标回到第 41 条。'))
  }
  function saveFees(event) {
    event.preventDefault()
    act(() => {
      if (pending.length) throw new Error('存在待撮合委托，请先撤单或推进处理，再修改费用。')
      const nextFees = Object.fromEntries(Object.entries(feesDraft).map(([key, value]) => [key, Number(value)]))
      estimateFees({ side: 'sell', price: 10, quantity: 100 }, nextFees)
      validateOrder({}, {}, nextFees).errors.forEach(error => { if (error.code === 'INVALID_CONFIG') throw new Error(error.message) })
      commit({ ...session, fees: nextFees }); setNotice({ type: 'success', text: '模拟费用已保存，仅影响之后的委托和回测；历史成交不重算。' })
    })
  }
  function saveStrategy(event) {
    event.preventDefault()
    act(() => {
      const next = { ...strategyDraft }
      for (const key of Object.keys(next)) if (typeof DEFAULT_STRATEGY_CONFIG[key] === 'number') next[key] = Number(next[key])
      generateTrendSignal([], {}, next)
      commit({ ...session, strategy: next }); setNotice({ type: 'success', text: '趋势参数已保存。既有委托不会追溯改变。' })
    })
  }
  function backtest() { act(() => {
    const stock = stockByCode(btCode)
    const options = { initialCash: Number(btCash), strategy: btTemplate, commissionRate: fees.commissionRate, commissionMinimum: fees.minCommission, stampTaxRate: fees.stampDutyRate, transferRate: fees.transferFeeRate, slippageBps: fees.slippageBps, limitRate: stock.board === 'CHINEXT' ? .2 : .1 }
    const bars = structuredClone(data[btCode])
    const result = runBacktest({ bars, ...options })
    setBtResult({ code: btCode, source: session.mode, metadata: session.imported ? { ...session.imported, bars: undefined } : { source: 'synthetic', notice: DATA_NOTICE }, options, bars, result, snapshotDate: MAX_DATE })
    setNotice({ type: 'info', text: '完整区间回测完成，与当前账户及游标独立；不构成未来收益预测。' })
  }) }
  async function importCsv(event) {
    event.preventDefault()
    try {
      if (!csvFile) throw new Error('请先选择 UTF-8 CSV 文件')
      if (!importForm.source.trim() || !importForm.verified) throw new Error('请填写来源，并确认已核对证券、单位、日期和企业行动')
      if (csvFile.size > 8_000_000) throw new Error('CSV 文件不得超过 8MB')
      const bars = parseBarsCsv(await csvFile.text(), { maxDate: MAX_DATE })
      if (bars.length < 31) throw new Error('至少需要 31 行日线，保证策略热身及下一观察日回放')
      for (const bar of bars) for (const field of ['open', 'high', 'low', 'close']) if (Math.abs(bar[field] * 100 - Math.round(bar[field] * 100)) > 1e-6) throw new Error('MVP 成交价格仅支持 0.01 元精度；请先核对数据口径，不要直接将多位小数复权价作为可成交价')
      if (!window.confirm(`确认导入 ${stockByCode(importForm.code).name} 的 ${bars.length} 行 CSV 并新建 10 万元单股账户？当前账户将被替换，绝不会混入合成数据。`)) return
      const imported = { ...importForm, source: importForm.source.trim(), fileName: csvFile.name, bars, synthetic: false, notice: '用户提供数据，非本系统核验的真实行情' }
      const index = Math.min(40, bars.length - 2)
      const next = { version: VERSION, mode: 'csv', imported, cursor: index, fees: { ...fees }, strategy: { ...session.strategy } }
      next.account = baseline(createAccount(100000), { [importForm.code]: bars }, index)
      replaceSession(next, 'CSV 已导入至隔离单股账户。来源为用户声明，并非系统真实性认证。'); setImportForm({ ...importForm, verified: false })
    } catch (error) { setNotice({ type: 'error', text: error.message }) }
  }
  function exportBackup() { download(`模拟账户-${session.mode}-${date}.json`, JSON.stringify({ ...session, exportedAtCursor: date, disclaimer: '仅用于模拟，不保证收益；费用为模拟假设。' }, null, 2)) }
  const orderPreview = useMemo(() => {
    try { return { fees: estimateFees({ side: orderForm.side, price: Number(orderForm.price), quantity: Number(orderForm.quantity) }, fees), sellable: sellable(orderForm.code) } }
    catch (error) { return { error: error.message } }
  }, [orderForm, session])
  const seedLocked = account.orders.length > 0 || account.trades.length > 0 || account.history.length > 1
  const canAdvance = cursor < dates.length - 1
  const renderHoldings = () => <Panel title="账户持仓" eyebrow="POSITIONS / T+1" action={<button className="button primary" onClick={openSeed} disabled={seedLocked}><Plus size={15} />录入期初持仓</button>}>
    <p className="panel-note">期初持仓仅可在任何委托或推进前录入，取得日须早于 {date}。投入资本按游标市值计算，历史浮盈不充作本轮策略收益。</p>
    <Table headers={['证券', '持有 / 可卖', '冻结股份', '含费均摊成本', '游标收盘价', '市值', '持仓浮动盈亏', '操作']} count={account.positions.length} empty="账户当前空仓。可录入期初持仓，或提交一笔模拟限价委托。">
      {account.positions.map(position => {
        const stock = stockByCode(position.code)
        const frozen = getPosition(account, position.code).frozenQuantity
        const unrealized = position.quantity * prices[position.code] - position.costBasis
        return <tr key={position.code}><td><strong>{stock.name}</strong><small>{position.code}</small></td><td>{fmt(position.quantity, 0)} / {fmt(sellable(position.code), 0)}</td><td>{fmt(frozen, 0)}</td><td>{fmt(position.costBasis / position.quantity)}</td><td>{fmt(prices[position.code])}</td><td>{yuan(position.quantity * prices[position.code])}</td><td className={unrealized >= 0 ? 'positive' : 'negative'}>{yuan(unrealized)}</td><td><button className="button small" onClick={() => openOrder(position.code, 'sell')}>卖出</button></td></tr>
      })}
    </Table>
  </Panel>
  const renderOrders = () => <>
    <div className="metrics three"><Metric label="待撮合委托" value={pending.length} detail="只在下一观察日开盘尝试一次" /><Metric label="买入冻结现金" value={yuan(frozenCash)} detail="按限价及全部估算费用冻结" /><Metric label="实际成交累计费用" value={yuan(totalFees)} detail="来自真实模拟成交流水，非静态数据" /></div>
    <Panel title="委托队列" eyebrow="LIMIT ORDERS" action={<button className="button primary" onClick={() => openOrder()} disabled={!canAdvance}><Plus size={15} />新建委托</button>}>
      <p className="panel-note">收盘后提交 → 下一条日线开盘含不利滑点撮合；限价不满足、无成交量或涨跌停等情况到期，不读取日内最优价格。不是券商委托。</p>
      <Table headers={['编号 / 提交日', '证券', '方向', '数量', '限价 / 成交价', '状态', '说明', '操作']} count={account.orders.length} empty="暂无委托。新建委托后，推进到下一条观察日线时尝试撮合（非精确交易日历）。">
        {account.orders.map(order => <tr key={order.id}><td><strong>{order.id}</strong><small>{order.submittedDate}</small></td><td>{stockByCode(order.code).name}<small>{order.code}</small></td><td><span className={`tag ${order.side}`}>{humanSide(order.side)}</span></td><td>{fmt(order.quantity, 0)}</td><td>{fmt(order.price)} / {order.fillPrice == null ? '—' : fmt(order.fillPrice)}</td><td><span className={`tag ${order.status}`}>{STATUS[order.status] || order.status}</span></td><td className="wrap-cell">{order.message || '等待下一观察日开盘'}<small>{order.resolvedDate || ''}</small></td><td>{order.status === 'pending' && <button className="button small" aria-label="撤销" onClick={() => act(() => { commit({ ...session, account: cancelOrder(account, order.id) }); setNotice({ type: 'success', text: `${order.id} 已撤销，冻结现金或股份已释放。` }) })}>撤销</button>}</td></tr>)}
      </Table>
    </Panel>
    <Panel title="成交流水" eyebrow="EXECUTIONS" action={<button className="button" onClick={() => download(`模拟成交-${date}.csv`, toCsv(account.trades), 'text/csv')}><Download size={15} />下载成交CSV</button>}>
      <Table headers={['成交日', '证券', '方向', '股数', '成交价', '佣金', '印花税', '过户费', '费用合计', '卖出实现盈亏', '成交后现金']} count={account.trades.length} empty="暂无实际模拟成交。待撮合委托不计入成交与盈亏。">
        {account.trades.map(trade => <tr key={trade.id}><td>{trade.date}</td><td>{trade.code}</td><td>{humanSide(trade.side)}</td><td>{fmt(trade.quantity, 0)}</td><td>{fmt(trade.price)}</td><td>{fmt(trade.commission)}</td><td>{fmt(trade.stampDuty)}</td><td>{fmt(trade.transferFee)}</td><td>{fmt(trade.fees)}</td><td>{trade.side === 'sell' ? yuan(trade.realizedPnl) : '—'}</td><td>{yuan(trade.cashAfter)}</td></tr>)}
      </Table>
    </Panel>
  </>
  const renderOverview = () => <>
    <div className="hero"><div><div className="eyebrow">YOUR SIMULATION, AUDITABLE.</div><h2>先验证规则，再讨论策略。</h2><p>从你的持仓出发，逐日回放每一笔决策。没有实时 AI，没有后台交易。行情快照与历史回放隔离。</p><div className="hero-actions"><button className="button primary" onClick={openSeed} disabled={seedLocked}><Plus size={15} />录入期初持仓</button><button className="button" onClick={() => openOrder()} disabled={!canAdvance}>新建委托<ArrowRight size={15} /></button></div></div><div className="hero-terminal"><span className="terminal-dot" /> REPLAY SESSION<strong>{page === '期初持仓' ? '日期待确认' : date}</strong><small>{page === '期初持仓' ? '截图期初账户 · 9笔记录' : session.mode === 'csv' ? 'USER CSV / ISOLATED' : 'SYNTHETIC / DETERMINISTIC'}</small><span>OBSERVATION {cursor + 1} / {dates.length}</span></div></div>
    <div className="metrics"><Metric label="账户总净值" value={yuan(equity)} detail={`期初投入资本 ${yuan(account.startingCapital)}`} /><Metric label="本轮账户收益" value={pct(accountReturn)} tone={accountReturn >= 0 ? 'positive' : 'negative'} detail={`较投入资本 ${yuan(equity - account.startingCapital)}`} /><Metric label="可用 / 冻结现金" value={yuan(freeCash)} detail={`冻结 ${yuan(frozenCash)} · 总现金 ${yuan(account.cash)}`} /><Metric label="持仓市值 / 总仓位" value={yuan(marketValue)} detail={`${fmt(equity ? marketValue / equity * 100 : 0)}% 仓位 · 累计成交费用 ${yuan(totalFees)}`} /></div>
    <div className="split"><Panel title="账户净值轨迹" eyebrow="REPLAY EQUITY" action={<span className="tag">{account.history.length} 个观察点</span>}><EquityChart data={account.history} /><div className="panel-foot">从当前账户期初开始；与完整区间回测独立。已实现盈亏 {yuan(account.realizedPnl)}。</div></Panel><Panel title="执行纪律" eyebrow="GUARDRAILS"><ul className="check-list"><li><ShieldCheck /><div><strong>T+1 与冻结控制</strong><span>当日买入不可卖；挂单占用现金 / 股份。</span></div></li><li><ShieldCheck /><div><strong>下一观察日执行</strong><span>信号仅看游标及以前，不使用未来价格挑选买卖点。</span></div></li><li><ShieldCheck /><div><strong>策略仓位上限</strong><span>自动候选单次不超过净值 20%，总仓不超过 70%。手动交易由你控制。</span></div></li><li><ShieldCheck /><div><strong>非实时 / 无收益承诺</strong><span>无券商连接；公开行情快照独立只读，无后台交易。</span></div></li></ul></Panel></div>
    <Panel title="观察池" eyebrow={sourceName} action={<span className="muted">截至游标收盘 · 非实时行情</span>}><div className="stock-grid">{instruments.map(stock => {
      const bar = data[stock.code][cursor]
      const previous = data[stock.code][Math.max(0, cursor - 1)]
      const change = (bar.close / previous.close - 1) * 100
      return <button className={`stock-card ${selected === stock.code ? 'selected' : ''}`} key={stock.code} onClick={() => setSelected(stock.code)} aria-label={`查看${stock.name}`}><span>{stock.name}<small>{stock.code} / {stock.board === 'CHINEXT' ? '创业板' : '主板'}</small></span><strong>{fmt(bar.close)}</strong><em className={change >= 0 ? 'positive' : 'negative'}>{pct(change)}</em></button>
    })}</div></Panel>
    <Panel title={`${selectedStock.name} · 收盘序列`} eyebrow={`ONLY THROUGH ${date}`} action={<button className="button small" onClick={() => openOrder(selected)} disabled={!canAdvance}>委托该股</button>}><div className="chart short"><ResponsiveContainer width="100%" height="100%"><LineChart data={selectedBars}><CartesianGrid stroke="#e7eeea" vertical={false} /><XAxis dataKey="date" tickFormatter={value => value.slice(5)} minTickGap={40} tick={{ fontSize: 10 }} /><YAxis domain={['auto', 'auto']} tick={{ fontSize: 10 }} width={70} /><Tooltip /><Line dataKey="close" name="收盘价" stroke="#168566" dot={false} strokeWidth={2} isAnimationActive={false} /></LineChart></ResponsiveContainer></div></Panel>
  </>
  const renderStrategy = () => {
    const signalRows = instruments.map(stock => {
      const p = getPosition(account, stock.code)
      const firstDate = p.lots.reduce((minimum, lot) => lot.acquiredDate < minimum ? lot.acquiredDate : minimum, date)
      const observed = data[stock.code].slice(0, cursor + 1)
      const peak = p.quantity ? Math.max(prices[stock.code], ...observed.filter(bar => bar.date >= firstDate).map(bar => bar.high)) : undefined
      return { stock, result: generateTrendSignal(observed, { asOf: date, position: { quantity: p.quantity, averageCost: p.quantity ? p.costBasis / p.quantity : undefined, peakPrice: peak } }, session.strategy) }
    })
    return <>
      <div className="callout"><FlaskConical size={22} /><div><strong>可解释趋势跟踪，不是预测“最佳盈利点”</strong><p>只读取截至 {date} 的已完成日线；入场需满足均线、动量、波动率及可选突破条件。持仓先检查保护止损。所有候选还要通过账户规则。</p></div></div>
      <Panel title="策略编排" eyebrow="MANUAL OR STEP-DRIVEN" action={<button className="button primary" onClick={batchOrders} disabled={!canAdvance}>批量生成次日委托</button>}>
        <label className="check-row"><input type="checkbox" aria-label="推进后自动生成策略委托" checked={auto} onChange={event => setAuto(event.target.checked)} /><span><strong>每次推进后自动生成候选委托</strong><small>仅响应本页点击推进；不后台运行，刷新后关闭。开启不会立即提交订单。</small></span><span className={`tag ${auto ? 'pending' : ''}`}>{auto ? '本次会话已开启' : '已关闭'}</span></label>
        <div className="rule-grid"><div><b>20%</b><span>单笔买入预算 / 净值</span></div><div><b>70%</b><span>总持仓 + 待买冻结 / 净值</span></div><div><b>T+1</b><span>卖出只使用已解锁股数</span></div><div><b>次日开盘</b><span>限价不满足则到期</span></div></div>
        <p className="panel-note">策略买单用游标价的涨停价作限价上限，卖单用跌停价作下限，实际仍按下一观察日开盘 + 滑点尝试成交。待卖仓不提前释放买入预算；同股已有待撮合单跳过；不自动加仓。移动止损参考目前剩余批次最早取得日起、已观察到的最高价，部分卖出后会重算，不等同完整策略持仓周期峰值。</p>
      </Panel>
      <Panel title="当前游标信号" eyebrow={`AS OF ${date}`}><div className="signal-grid">{signalRows.map(({ stock, result }) => <article className="signal-card" key={stock.code}><div className="row-between"><div><strong>{stock.name}</strong><small>{stock.code} · {result.indicators.barsUsed} 根已知日线</small></div><span className={`tag ${result.signal}`}>{result.signal === 'hold' ? '观望 / 持有' : humanSide(result.signal) + '候选'}</span></div><ul>{result.reasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul><div className="signal-indicators">短均线 {result.indicators.smaShort == null ? '—' : fmt(result.indicators.smaShort)} / 长均线 {result.indicators.smaLong == null ? '—' : fmt(result.indicators.smaLong)}<br />历史年化波动 {result.indicators.annualizedVolatility == null ? '—' : pct(result.indicators.annualizedVolatility * 100)}</div></article>)}</div></Panel>
      <Panel title="趋势参数" eyebrow="EXPLAINABLE CONFIG"><form onSubmit={saveStrategy}><div className="form-grid">{[
        ['shortPeriod', '短均线周期'], ['longPeriod', '长均线周期'], ['breakoutPeriod', '突破观察周期'], ['volatilityPeriod', '波动率周期'], ['maxAnnualizedVolatility', '波动率上限（小数）'], ['stopLossPct', '成本止损（小数）'], ['trailingStopPct', '移动止损（小数）'], ['minMomentumPct', '最小动量（小数）'],
      ].map(([key, label]) => <Field label={label} key={key}><input aria-label={label} type="number" step="any" required value={strategyDraft[key]} onChange={event => setStrategyDraft({ ...strategyDraft, [key]: event.target.value })} /></Field>)}</div><div className="form-actions"><label className="check-row compact"><input type="checkbox" checked={strategyDraft.requireBreakout} onChange={event => setStrategyDraft({ ...strategyDraft, requireBreakout: event.target.checked })} />要求突破前收盘高点</label><button className="button primary" type="submit">保存趋势参数</button></div></form><p className="panel-note">以上参数只影响策略实验室，不改变回测的三个固定模板。比例以小数输入，例如 0.08 = 8%。</p></Panel>
      <Panel title="最近一次策略生成记录" eyebrow="DECISION LOG">{batchLog.length ? <ul className="log-list">{batchLog.map((line, index) => <li key={index}>{line}</li>)}</ul> : <Empty>尚未执行批量生成。只查看信号不会自动下单。</Empty>}</Panel>
    </>
  }
  const renderBacktest = () => <>
    <div className="callout amber"><BarChart3 size={22} /><div><strong>独立的单股全区间实验 · 不是当前账户业绩</strong><p>使用当前数据集的完整区间（包含账户游标之后的数据），三种固定模板全仓 / 空仓切换，不应用策略实验室的 20% / 70% 约束。基准为首日收盘买入持有同一股票，忽略费用，可分数股，不是市场指数。</p></div></div>
    <Panel title="回测工作台" eyebrow="SINGLE-ASSET RESEARCH"><div className="form-grid four"><Field label="回测股票"><StockSelect label="回测股票" value={btCode} onChange={setBtCode} instruments={instruments} /></Field><Field label="回测模板"><select aria-label="回测模板" value={btTemplate} onChange={event => setBtTemplate(event.target.value)}>{Object.entries(TEMPLATE_NAMES).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></Field><Field label="回测初始现金"><input aria-label="回测初始现金" type="number" min="0" step="100" value={btCash} onChange={event => setBtCash(event.target.value)} /></Field><div className="field button-field"><span>独立运行，不影响账户</span><button className="button primary" onClick={backtest}>运行完整区间回测<ArrowRight size={15} /></button></div></div><p className="panel-note">样本 {data[btCode][0].date} → {data[btCode].at(-1).date}，共 {data[btCode].length} 条。费用取当前设置并在运行时快照；收盘信号仅在下一观察日开盘尝试成交，期末不强制平仓。仅有日线，流动性和盘口队列无法验证。</p></Panel>
    {btResult ? <>
      <div className="results-caption"><span>{stockByCode(btResult.code).name} · {TEMPLATE_NAMES[btResult.options.strategy]} · {btResult.bars[0].date} — {btResult.bars.at(-1).date}</span><span className="tag">{btResult.source === 'csv' ? '用户 CSV 快照' : '合成数据快照'}</span></div>
      <div className="metrics"><Metric label="区间策略收益" value={pct(btResult.result.metrics.totalReturn)} detail={`期末净值 ${yuan(btResult.result.metrics.finalEquity)}`} /><Metric label="买入持有基准" value={pct(btResult.result.metrics.benchmarkReturn)} detail="同股首日收盘至末日收盘 · 无费用" /><Metric label="最大回撤" value={`${fmt(btResult.result.metrics.maxDrawdown)}%`} detail="包含现金热身期的净值峰谷回撤" /><Metric label="总费用 / 成交次数" value={yuan(btResult.result.metrics.fees)} detail={`${btResult.result.metrics.tradeCount} 次成交 · 已闭合回合胜率 ${fmt(btResult.result.metrics.winRate)}%`} /></div>
      <Panel title="回测净值与基准" action={<button className="button" onClick={() => download(`回测快照-${btResult.code}-${btResult.options.strategy}.json`, JSON.stringify({ ...btResult, disclaimer: '模拟历史结果不是未来收益承诺；完整数据及参数仅供复核。' }, null, 2))}><Download size={15} />导出回测JSON快照</button>}><EquityChart data={btResult.result.equity} benchmark /><p className="panel-note">快照包含完整 OHLCV、数据来源、模板、初始现金、费率、滑点和结果。调整表单或设置后，旧结果保持原快照，需重新运行更新。</p></Panel>
      <Panel title="回测交易明细" eyebrow="INDEPENDENT FILLS"><Table headers={['信号日', '成交日', '方向', '数量', '价格', '费用', '卖出实现盈亏', '剩余现金', '持仓股数']} count={btResult.result.trades.length} empty="该区间没有满足条件的可成交记录，费用为零并不代表策略有效。">{btResult.result.trades.map((trade, index) => <tr key={index}><td>{trade.signalDate}</td><td>{trade.date}</td><td>{humanSide(trade.side)}</td><td>{fmt(trade.quantity, 0)}</td><td>{fmt(trade.price)}</td><td>{fmt(trade.fees)}</td><td>{trade.realizedPnl == null ? '—' : yuan(trade.realizedPnl)}</td><td>{yuan(trade.cashAfter)}</td><td>{fmt(trade.positionAfter, 0)}</td></tr>)}</Table></Panel>
    </> : <Panel title="回测结果"><Empty>选择股票及模板，运行完整区间回测。没有预先填入的收益曲线。</Empty></Panel>}
  </>
  const renderData = () => <>
    <Panel title="当前数据集" eyebrow="DATA PROVENANCE" action={<span className="tag">非实时</span>}><div className="metadata-grid"><div><span>模式</span><strong>{sourceName}</strong></div><div><span>证券范围</span><strong>{instruments.length} 只 · {session.mode === 'csv' ? '单股隔离账户' : '仅沪深主板 / 创业板六股'}</strong></div><div><span>完整区间</span><strong>{dates[0].date} → {dates.at(-1).date}</strong></div><div><span>数据游标</span><strong>{date} · 第 {cursor + 1} / {dates.length} 条</strong></div><div><span>声明来源</span><strong>{session.mode === 'csv' ? session.imported.source : '本地确定性日线生成器 synthetic'}</strong></div><div><span>价格口径</span><strong>{session.mode === 'csv' ? session.imported.priceBasis : '虚构价格 / 无企业行动模型'}</strong></div></div><div className="callout inset"><Database size={20} /><p>{session.mode === 'csv' ? `文件：${session.imported.fileName}。核验为用户声明，不是本系统真实性认证。没有自动补入其他股票或合成价格。` : DATA_NOTICE} 历史回放不接行情 API，页面日期来自日线游标。独立“行情快照”面板可读取公开报价，不会混入历史数据。</p></div></Panel>
    <Panel title="导入用户日线 CSV" eyebrow="IMPORT / NEW ISOLATED ACCOUNT"><form onSubmit={importCsv}><div className="form-grid"><Field label="CSV股票"><StockSelect label="CSV股票" value={importForm.code} onChange={code => setImportForm({ ...importForm, code })} /></Field><Field label="CSV文件" help="UTF-8、至少 31 行、最多 10,000 行；文件上限 8MB。"><input ref={fileRef} aria-label="CSV文件" type="file" accept=".csv,text/csv" onChange={event => setCsvFile(event.target.files?.[0] || null)} /></Field><Field label="数据来源" help="填写提供方、下载位置或授权来源，不能留空。"><input aria-label="数据来源" required value={importForm.source} onChange={event => setImportForm({ ...importForm, source: event.target.value })} placeholder="例如：本人获授权的历史日线导出" maxLength={500} /></Field><Field label="价格口径"><select aria-label="价格口径" value={importForm.priceBasis} onChange={event => setImportForm({ ...importForm, priceBasis: event.target.value })}><option>未复权（已核对企业行动）</option><option>前复权（仅供研究，成交价非真实）</option><option>后复权（仅供研究，成交价非真实）</option><option>其他一致口径（用户自行核验）</option></select></Field></div><label className="check-row"><input aria-label="已核验数据" type="checkbox" required checked={importForm.verified} onChange={event => setImportForm({ ...importForm, verified: event.target.checked })} /><span>我已核对股票身份、日期、价格与成交量单位、ST / 停牌状态及企业行动影响，并有权使用此数据；理解系统不认证其真实性。</span></label><div className="form-actions"><span className="muted">导入成功会清除当前账户并新建 10 万元单股账户，必须二次确认。</span><button className="button primary" type="submit">导入CSV并新建单股账户</button></div></form></Panel>
    <Panel title="数据格式与研究边界" eyebrow="READ BEFORE IMPORT"><div className="prose"><h3>必需字段</h3><pre>date,open,high,low,close,volume{'\n'}2026-01-05,10.00,10.20,9.90,10.10,100000</pre><p>支持中文表头“日期、开盘、最高、最低、收盘、成交量”，以及 trade_date / vol。日期为 YYYY-MM-DD 或 YYYYMMDD，自动按日期排序，拒绝重复、空值、非法 OHLC 和超过 <strong>{MAX_DATE}</strong> 的记录。价格人民币元、成交量股，不是手。MVP 可成交价只支持 0.01 元精度。</p><h3>企业行动与复权限制</h3><p>不处理分红、送转、配股、除权参考价或复权因子。复权价格不是历史真实申报价，跨企业行动的未复权缺口也可能制造虚假趋势或止损。必须先确认口径和样本可比性；普通 10% / 创业板 20% 的恒定涨跌幅近似不覆盖所有历史规则。导入阶段不会自动识别 ST、新股、停牌或交易所节假日。</p><h3>数据隔离</h3><p>合成数据六股票默认各 180 条，截止 {MAX_DATE}，初始游标索引 40。CSV 模式只允许导入所选股票，绝不以合成行情补缺。少于 42 行时游标置于倒数第二条，否则索引 40。推进按钮在 CSV 中意为“下一条用户日线”，不保证是精确下一交易日。</p></div></Panel>
  </>
  const renderSettings = () => <>
    <div className="split"><Panel title="模拟费用设置" eyebrow="CONFIGURABLE ASSUMPTIONS"><form onSubmit={saveFees}><div className="form-grid">{[['commissionRate', '佣金率'], ['minCommission', '最低佣金（元）'], ['stampDutyRate', '卖出印花税率'], ['transferFeeRate', '双向过户费率'], ['slippageBps', '不利滑点（bps）']].map(([key, label]) => <Field label={label} key={key}><input aria-label={label} type="number" required min="0" step="any" value={feesDraft[key]} onChange={event => setFeesDraft({ ...feesDraft, [key]: event.target.value })} /></Field>)}</div><p className="panel-note">费率按小数输入；0.0005 = 0.05%。每笔最低佣金，双向过户费，印花税仅卖出。均为可配置模拟假设，不是全市场或真实券商收费承诺。存在待撮合委托时不可改费率。</p><button type="submit" className="button primary" disabled={pending.length > 0}>保存模拟费用</button></form></Panel><Panel title="账户与本机存档" eyebrow="LOCAL ONLY"><div className="settings-stack"><div><h3>新建空仓账户</h3><p>10 万元现金，六股合成数据，从索引 40 开始。替换现有 CSV、委托和成交流水。</p><button className="button" onClick={() => reset(false)}><RotateCcw size={15} />新建空仓账户</button></div><div><h3>新建示例账户</h3><p>10 万元现金，另含平安银行 500 股、中国平安 200 股。持仓按游标市价计入资本，不伪造收益。</p><button className="button" onClick={() => reset(true)}>新建示例账户</button></div><div><h3>备份与下载</h3><p>账户、数据模式、CSV 来源、游标及参数保存在本浏览器 localStorage；清理浏览器会丢失。自动策略开关不保存。</p><div className="button-row"><button className="button" onClick={exportBackup}><Download size={15} />导出账户JSON备份</button><button className="button" onClick={() => download(`模拟成交-${date}.csv`, toCsv(account.trades), 'text/csv')}>下载成交CSV</button></div>{boot.damaged && <button className="button small" onClick={() => download('无法恢复的原始存档.txt', localStorage.getItem(STORAGE_KEY) || '', 'text/plain')}>导出原始存档</button>}</div></div></Panel></div>
    <Panel title="系统边界" eyebrow="SIMULATION, NOT A BROKER"><div className="prose"><p>仅支持页面列出的六只普通 A 股，不覆盖 ST、科创板、北交所、基金、融资融券或卖空。没有券商连接，历史回放不连接外部行情；独立行情快照经本机适配器只读获取。没有后台交易或真实盈利承诺。</p><p>策略实验室的手动批量与每次推进后的自动候选只使用游标及以前数据；回测使用全区间，结果单独展示。日线模拟不等于盘口成交，涨跌停队列、部分成交、真实交易日历与完整公司行动未覆盖。保护止损无法保证成交。</p><p>存储键：<code>{STORAGE_KEY}</code>。账户 JSON 下载供核对和备份，本 MVP 不提供任意 JSON 回灌，避免绕过账本校验。成交 CSV 仅导出已经完成的模拟成交，不把挂单写成成交。</p></div></Panel>
  </>

  return <div className="app-shell">
    <aside className="sidebar"><div className="brand"><div className="brand-mark"><Leaf size={24} /></div><div>青禾交易研究室<small>ASHARE / PAPER TERMINAL</small></div></div><div className="sidebar-label">WORKSPACE / 模拟工作台</div><nav aria-label="主导航">{NAV.map(([label, Icon]) => <button type="button" key={label} className={`nav-item ${page === label ? 'active' : ''}`} aria-current={page === label ? 'page' : undefined} onClick={() => { setPage(label); setNotice(null) }}><Icon size={18} /><span>{label}</span>{page === label && <ChevronRight size={14} />}</button>)}</nav><div className="sidebar-bottom"><div className="session-card"><span><i />{page === '模拟策略' ? '后台自动模拟' : '本地逐日回放'}</span><strong>{page === '模拟策略' ? '持仓 + ¥10,000' : page === '期初持仓' ? '日期待确认' : date}</strong><small>{page === '模拟策略' ? '自动获取行情与日线' : page === '期初持仓' ? '截图期初账户 · 9笔记录' : session.mode === 'csv' ? 'CSV 单股隔离模式' : '合成数据演示模式'}</small><small>{page === '模拟策略' ? '本机后台 · 无实盘连接' : '无后台任务 · 无实盘连接'}</small></div><div className="sidebar-footer"><ShieldCheck size={17} /><span>规则先行，风险自知<small>模拟不等于真实收益</small></span></div></div></aside>
    <main className="main-content"><header className="topbar"><div className="breadcrumbs">工作台<ChevronRight size={13} /><strong>{page}</strong></div><div className="top-meta"><span className={`source-badge ${session.mode === 'csv' ? 'csv' : ''}`}>{page === '期初持仓' ? 'USER SCREENSHOT' : page === '行情快照' ? 'READ ONLY' : page === '模拟策略' ? 'PAPER ONLY' : session.mode === 'csv' ? 'USER CSV' : 'SYNTHETIC'}</span><span>{page === '期初持仓' ? '截图账户 · 未开通交易' : page === '行情快照' ? '只读观察' : '仅限模拟'}</span></div></header>
      <div className="page-heading"><div><div className="eyebrow">{page === '期初持仓' ? 'USER-PROVIDED HOLDINGS / NOT A BROKER ACCOUNT' : page === '行情快照' ? 'READ-ONLY PUBLIC SNAPSHOT' : 'A-SHARE PAPER TRADING / MVP'}</div><h1>{page}<span> / {page === '总览' ? 'Overview' : page === '持仓' ? 'Positions' : page === '策略回测' ? 'Backtest' : 'Workspace'}</span></h1><p>{page === '期初持仓' ? `已按你提供的截图建立 · 3只股票 + 6只ETF · 持仓市值 ¥47,246.00 · 历史浮亏 −¥15,172.80 · 现金与截图日期待确认`  : page === '行情快照' ? '独立只读公开快照 · 以数据源时间为准 · 不影响历史回放' : page === '模拟策略' ? '独立虚拟账户 · 自动获取行情与日线 · 后台按可验证数据生成假设成交与日报' : `${sourceName} · 截至 ${MAX_DATE} · 数据非实时，不保证盈利`}</p></div><button className="button" onClick={() => page === '期初持仓' ? download('我的期初持仓.json',JSON.stringify(opening,null,2)) : page === '模拟策略' ? download('qinghe-paper-backup.json',localStorage.getItem(PAPER_PORTFOLIO_KEY)||JSON.stringify({status:'waiting',message:'等待新鲜行情后自动建立模拟账本'})) : exportBackup()}><Download size={15} />备份账户</button></div>
      {!['期初持仓','行情快照','模拟策略'].includes(page) && <section className="replay-bar" aria-label="回放控制"><div><Activity size={18} /><span>数据游标<strong data-testid="cursor-date">{date}</strong></span><span className="replay-index">{cursor + 1} / {dates.length} 条日线</span></div><div className="progress"><i style={{ width: `${(cursor + 1) / dates.length * 100}%` }} /></div><div><span className="replay-status" title="按当前数据集顺序前进，不代表交易所精确交易日历">{pending.length} 笔待撮合{auto ? ' · 推进后策略开启' : ''}<small className="replay-disclaimer">推进至下一条观察日线 · 非精确交易日历</small></span><button className="button primary" onClick={advance} disabled={!canAdvance}>推进下一交易日<ArrowRight size={16} /></button></div></section>}
      {!canAdvance && !['期初持仓','行情快照','模拟策略'].includes(page) && <div className="notice info" role="status">已到当前数据集末尾。可以撤销残余委托、运行全区间回测或在设置新建账户。</div>}
      {storageError && <div className="notice error" role="alert">{storageError}</div>}
      {notice && <div className={`notice ${notice.type}`} role={notice.type === 'error' ? 'alert' : 'status'}><span>{notice.text}</span><button className="icon-button" aria-label="关闭提示" onClick={() => setNotice(null)}><X size={16} /></button></div>}
      {openingStorageError && <div className="notice error" role="alert"><span>{openingStorageError}</span>{openingBoot.raw && <button className="button small" onClick={() => download('期初账户原存档.txt',openingBoot.raw,'text/plain')}>下载原始存档</button>}</div>}
      {!['期初持仓','行情快照','模拟策略'].includes(page) && <div className="notice"><span>历史实验账户（{session.mode === 'csv' ? '用户CSV' : '合成数据'}）：这里的现金、持仓与收益不是你的截图账户。截图的9笔真实期初记录请进入“期初持仓”，不会把旧演示10万元混入。</span><button className="button small" onClick={() => setPage('期初持仓')}>返回我的期初持仓</button></div>}
      <div className="page-body">{page === '期初持仓' ? <OpeningPortfolio portfolio={opening} onChange={changeOpening} onObserveQuotes={observeOpeningQuotes} /> : page === '总览' ? renderOverview() : page === '持仓' ? renderHoldings() : page === '委托与成交' ? renderOrders() : page === '策略实验室' ? renderStrategy() : page === '策略回测' ? renderBacktest() : page === '数据中心' ? renderData() : page === '行情快照' ? <Suspense fallback={<div className="notice">正在加载只读行情面板…</div>}><LiveQuotes holdingCodes={opening.holdings.map(position => position.code)} initialCodes={quoteInitialCodes} /></Suspense> : page === '模拟策略' ? <Suspense fallback={<div className="notice">正在加载独立模拟账户…</div>}><SimulatedStrategy /></Suspense> : renderSettings()}</div>
      <footer className="main-footer"><span>青禾 / 可复现的 A 股模拟实验</span><span>{page === '模拟策略' ? '公开快照驱动假设成交 · 无券商连接 · 无收益保证' : '行情快照独立只读 · 无券商连接 · 无收益保证'}</span></footer>
    </main>
    {modal && <div className="modal-overlay" onMouseDown={event => { if (event.target === event.currentTarget) setModal(null) }}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><header><div><div className="eyebrow">PAPER TRADING ONLY</div><h2 id="modal-title">{modal === 'order' ? '提交模拟委托' : '录入期初持仓'}</h2></div><button type="button" className="icon-button" aria-label="关闭弹窗" onClick={() => setModal(null)}><X size={20} /></button></header>
      {modal === 'order' ? <form onSubmit={saveOrder}><div className="form-grid"><Field label="委托股票"><StockSelect label="委托股票" instruments={instruments} value={orderForm.code} onChange={code => setOrderForm({ ...orderForm, code, price: String(prices[code]) })} /></Field><Field label="委托方向"><select aria-label="委托方向" value={orderForm.side} onChange={event => setOrderForm({ ...orderForm, side: event.target.value })}><option value="buy">买入</option><option value="sell">卖出</option></select></Field><Field label="委托数量" help="买入 100 股整数倍；卖出零股需按规则一次处理。"><input aria-label="委托数量" type="number" min="1" step="1" required value={orderForm.quantity} onChange={event => setOrderForm({ ...orderForm, quantity: event.target.value })} /></Field><Field label="委托限价" help={`游标收盘 ${fmt(prices[orderForm.code])} 元 · 最小价位 0.01 元`}><input aria-label="委托限价" type="number" min="0.01" step="0.01" required value={orderForm.price} onChange={event => setOrderForm({ ...orderForm, price: event.target.value })} /></Field></div>
        <div className="order-summary"><div><span>可用现金</span><strong>{yuan(freeCash)}</strong></div><div><span>冻结现金</span><strong>{yuan(frozenCash)}</strong></div><div><span>T+1 可卖股数</span><strong>{orderPreview.sellable ?? '—'}</strong></div>{orderPreview.fees && <><div><span>委托金额</span><strong>{yuan(orderPreview.fees.turnover)}</strong></div><div><span>估计费用合计</span><strong>{yuan(orderPreview.fees.total)}</strong></div><div><span>{orderForm.side === 'buy' ? '预计冻结总额' : '预计卖出净收入'}</span><strong>{yuan(orderForm.side === 'buy' ? orderPreview.fees.cashRequired : orderPreview.fees.netProceeds)}</strong></div></>}</div>
        {orderPreview.fees && <p className="panel-note">佣金 {yuan(orderPreview.fees.commission)} / 印花税 {yuan(orderPreview.fees.stampDuty)} / 过户费 {yuan(orderPreview.fees.transferFee)}。按委托价估算，最终按模拟成交价重新计费。</p>}<div className="callout inset"><p>提交只冻结资金或股份，不立即成交；仅在下一条日线开盘尝试。游标日期 {date}，非实时交易。</p></div>
        {modalError && <div className="notice error" role="alert">{modalError}</div>}<div className="form-actions"><button type="button" className="button" onClick={() => setModal(null)}>取消</button><button type="submit" className="button primary" disabled={!canAdvance}>提交限价委托</button></div>
      </form> : <form onSubmit={saveSeed}><div className="form-grid"><Field label="期初股票"><StockSelect label="期初股票" instruments={instruments} value={seedForm.code} onChange={code => setSeedForm({ ...seedForm, code, cost: String(prices[code]) })} /></Field><Field label="期初数量"><input aria-label="期初数量" type="number" required min="1" max="10000000" step="1" value={seedForm.quantity} onChange={event => setSeedForm({ ...seedForm, quantity: event.target.value })} /></Field><Field label="历史每股成本"><input aria-label="历史每股成本" type="number" required min="0.01" step="any" value={seedForm.cost} onChange={event => setSeedForm({ ...seedForm, cost: event.target.value })} /></Field><Field label="持仓取得日" help={`须早于游标 ${date}，历史取得日仅用于 T+1。`}><input aria-label="持仓取得日" type="date" required max={priorDate(date)} value={seedForm.acquiredDate} onChange={event => setSeedForm({ ...seedForm, acquiredDate: event.target.value })} /></Field></div><div className="callout inset"><p>期初资本按 {date} 收盘价 {fmt(prices[seedForm.code])} 元 × 股数计入，不消耗现金。历史成本只用于持仓盈亏，不把历史浮盈计为本轮账户收益。</p></div>{modalError && <div className="notice error" role="alert">{modalError}</div>}<div className="form-actions"><button type="button" className="button" onClick={() => setModal(null)}>取消</button><button className="button primary" type="submit">保存期初持仓</button></div></form>}
    </section></div>}
  </div>
}

export { STORAGE_KEY }
createRoot(document.getElementById('root')).render(<App />)

