import { assertPaperPortfolio } from '../src/domain/paperPortfolio.js'

const money = value => Math.round((value + Number.EPSILON) * 100) / 100

/** Pure review of observed reports. No extrapolated returns or invented closing prices. */
export function buildPaperReview(account) {
  if (!account) return {
    version: 1, mode: 'paper-only', state: 'awaiting-baseline', reports: 0,
    message: '尚无已接管的模拟账本；不推算交易或收益。',
    observations: [], nextSteps: ['等待自动迁移完成及下一有效行情窗口。'],
  }
  assertPaperPortfolio(account)
  const reports = account.reports
  const last = reports.at(-1)
  let peak = account.startingEquity, drawdown = 0
  for (const report of reports) {
    peak = Math.max(peak, report.equity)
    drawdown = Math.max(drawdown, (peak - report.equity) / peak * 100)
  }
  const feeTotal = money(account.trades.reduce((sum, trade) => sum + trade.fees, 0))
  const realizedPnl = money(account.trades.reduce((sum, trade) => sum + trade.realizedPnl, 0))
  const observations = []
  if (last?.exposurePct > account.config.maxExposurePct) observations.push('报告时点仓位高于新增买入上限；现有策略只限制新增买入，原持仓不会仅因超限被强制压仓。')
  if (!reports.length) observations.push('有模拟账户，但尚无经有效行情执行的策略报告。')
  if (drawdown >= account.config.stopLossPct) observations.push('报告时点资产回撤已达到个股成本保护比例；两者口径不同，应在后续策略研究中单独评估组合回撤约束。')
  const lastSell = last?.trades.filter(trade => trade.side === 'sell').length || 0
  if (lastSell) observations.push(`最近报告有${lastSell}笔模拟卖出；后续需观察净值与风险是否改善，单次减仓不能证明策略有效。`)
  return {
    version: 1, mode: 'paper-only', state: reports.length ? 'review-ready' : 'awaiting-report',
    asOf: last?.generatedAt || account.startedAt,
    startedAt: account.startedAt, reports: reports.length,
    latestDate: last?.date || null,
    startingEquity: account.startingEquity,
    markedEquity: last?.equity ?? null,
    pnlSinceStart: last?.pnlSinceStart ?? null,
    returnPct: last ? (last.equity / account.startingEquity - 1) * 100 : null,
    observedReportMaxDrawdownPct: drawdown,
    fees: feeTotal, realizedPnl,
    trades: account.trades.length,
    buyTrades: account.trades.filter(trade => trade.side === 'buy').length,
    sellTrades: account.trades.filter(trade => trade.side === 'sell').length,
    cash: account.cash, exposurePct: last?.exposurePct ?? null,
    latestDecisions: last?.decisions || [],
    observations,
    nextSteps: reports.length < 20
      ? ['可验证报告样本不足20份，继续积累；不根据少量盈亏自动改参数。', '保留每轮输入，先离线复算与样本外验证，再发布策略版本。']
      : ['用已留存输入离线评估费用、滑点和参数敏感性；任何候选参数先通过独立验证再部署。'],
    notice: '只复盘实际保存的报告时点；最大回撤仅基于这些观测点，非盘中或收盘完整曲线。无胜率、年化收益或盈利保证。',
  }
}
