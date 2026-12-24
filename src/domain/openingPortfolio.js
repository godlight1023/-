/** User-supplied opening snapshot. No invented date/cash and no synthetic prices.
 * Keep this personal data local; do not commit/publish this file with holdings.
 * Screenshot displays cost to 3dp; source P&L retains 2dp. We reconcile total
 * cost as screenshot market value minus screenshot P&L, not rounded unit cost.
 */
export const OPENING_PORTFOLIO_KEY = 'qinghe.opening-portfolio.v1'
const cents = value => Math.round((value + Number.EPSILON) * 100)
const money = value => cents(value) / 100
const sourceRows = [
  ['300274','阳光电源','SZ','stock',100,67.370,82.050,-1468.00,6737.00],
  ['300682','朗新科技','SZ','stock',800,8.160,10.478,-1854.00,6528.00],
  ['600703','三安光电','SH','stock',400,8.010,12.863,-1941.05,3204.00],
  ['159609','光伏ETF浦银','SZ','etf',10000,0.384,0.513,-1290.86,3840.00],
  ['159752','新能源ETF申万菱信','SZ','etf',14000,0.441,0.583,-1988.04,6174.00],
  ['159770','机器人ETF天弘','SZ','etf',4000,0.935,0.972,-148.97,3740.00],
  ['159915','创业板ETF易方达','SZ','etf',3500,2.378,3.444,-3730.01,8323.00],
  ['513330','恒生互联网ETF华夏','SH','etf',10500,0.288,0.436,-1554.15,3024.00],
  ['588000','科创50ETF华夏','SH','etf',4000,1.419,1.718,-1197.72,5676.00],
]
export const SCREENSHOT_HOLDINGS = Object.freeze(sourceRows.map(([code,name,exchange,type,quantity,snapshotPrice,displayedCost,sourcePnl,snapshotMarketValue]) => Object.freeze({
  code, name, exchange, type, quantity, availableQuantity: quantity,
  snapshotPrice, displayedCost, sourcePnl, snapshotMarketValue,
  costBasis: (cents(snapshotMarketValue) - cents(sourcePnl)) / 100,
  costBasisMethod: 'screenshot-market-value-minus-pnl',
  // Not an execution permission: original acquisition date and ETF trading rules are unknown.
  availabilitySource: 'screenshot', acquiredDate: null,
})))

export function createOpeningPortfolio() {
  const portfolio = {
    version: 1, source: 'user-screenshot', snapshotDate: null,
    importedAt: new Date().toISOString(), cash: null, cashConfirmed: false,
    holdings: structuredClone(SCREENSHOT_HOLDINGS),
    sourceNote: '用户上传的持仓截图；日期与可用现金未显示。代码经名称核对；截图价格不代表当前行情。',
    tradingEnabled: false,
  }
  validateOpeningPortfolio(portfolio)
  return portfolio
}

export function validateOpeningPortfolio(p) {
  if (!p || p.version !== 1 || p.source !== 'user-screenshot' || !Array.isArray(p.holdings) || p.holdings.length !== SCREENSHOT_HOLDINGS.length) throw new Error('期初账户结构无效')
  if (typeof p.cashConfirmed !== 'boolean' || (p.cashConfirmed ? !Number.isFinite(p.cash) || p.cash < 0 || p.cash > 1e10 || cents(p.cash) / 100 !== p.cash : p.cash !== null)) throw new Error('期初现金必须明确确认，未知现金不能默认为0或10万')
  if (p.snapshotDate !== null) throw new Error('此截图未提供日期，不能补造历史日期')
  if (typeof p.importedAt !== 'string' || !Number.isFinite(Date.parse(p.importedAt))) throw new Error('期初账户导入时间无效')
  if (p.tradingEnabled !== false) throw new Error('截图账户仅作期初记录，未接入ETF撮合，不能启用交易')
  const codes = new Set()
  for (const row of p.holdings) {
    const ref = SCREENSHOT_HOLDINGS.find(r => r.code === row.code)
    if (!ref || codes.has(row.code)) throw new Error('期初证券未知或重复')
    codes.add(row.code)
    // Strictly retain the authorized screenshot snapshot, including source precision.
    for (const key of ['name','exchange','type','quantity','availableQuantity','snapshotPrice','displayedCost','sourcePnl','snapshotMarketValue','costBasis']) if (row[key] !== ref[key]) throw new Error(`${row.code} ${key} 与已核对截图不符，拒绝静默修改`)
    if (!Number.isSafeInteger(row.quantity) || row.quantity <= 0 || !Number.isSafeInteger(row.availableQuantity) || row.availableQuantity < 0 || row.availableQuantity > row.quantity) throw new Error('期初数量或可用数量无效')
    if (cents(row.snapshotPrice * row.quantity) !== cents(row.snapshotMarketValue) || cents(row.costBasis) !== cents(row.snapshotMarketValue) - cents(row.sourcePnl)) throw new Error('截图价格、市值与成本盈亏不一致')
    if (row.acquiredDate !== null) throw new Error('不能虚构持仓取得日期')
  }
  return true
}

export function openingSummary(portfolio) {
  validateOpeningPortfolio(portfolio)
  const sum = field => portfolio.holdings.reduce((total,row) => total + cents(row[field]),0) / 100
  const marketValue = sum('snapshotMarketValue')
  const costBasis = sum('costBasis')
  const historicalPnl = sum('sourcePnl')
  return {
    positionCount: portfolio.holdings.length, marketValue, costBasis, historicalPnl,
    cash: portfolio.cash, cashConfirmed: portfolio.cashConfirmed,
    totalAssets: portfolio.cashConfirmed ? money(marketValue + portfolio.cash) : null,
    simulationPnl: 0,
  }
}

export function updateOpeningCash(portfolio, value) {
  validateOpeningPortfolio(portfolio)
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1e10 || Math.abs(value*100-Math.round(value*100)) > 1e-5) throw new Error('请输入0到100亿元、最多两位小数的可用现金；空值不是0')
  const next = { ...structuredClone(portfolio), cash:money(value), cashConfirmed:true }
  validateOpeningPortfolio(next)
  return next
}
