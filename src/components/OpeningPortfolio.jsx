import React, { useEffect, useMemo, useState } from 'react'
import { Activity, AlertTriangle, CheckCircle2, Download, FileText, ShieldCheck, Wallet } from 'lucide-react'
import { openingSummary, updateOpeningCash, validateOpeningPortfolio } from '../domain/openingPortfolio.js'
import { toCsv } from '../domain/csv.js'
import './OpeningPortfolio.css'

const number = (value, digits = 2) => Number.isFinite(value)
  ? new Intl.NumberFormat('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value)
  : '—'
const money = value => Number.isFinite(value) ? `¥${number(value)}` : '待确认'
const signedMoney = value => Number.isFinite(value) ? `${value > 0 ? '+' : value < 0 ? '−' : ''}¥${number(Math.abs(value))}` : '—'
const pnlClass = value => value > 0 ? 'positive' : value < 0 ? 'negative' : ''
const decimal = (value, digits = 2) => Number.isFinite(value) ? value.toFixed(digits) : ''

function downloadFile(name, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type: `${type};charset=utf-8` }))
  const link = document.createElement('a')
  try {
    link.href = url
    link.download = name
    document.body.appendChild(link)
    link.click()
  } finally {
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

/** Controlled UI only: the parent owns initialization, persistence and quote-page navigation. */
export default function OpeningPortfolio({ portfolio, onChange, onObserveQuotes }) {
  const [cashInput, setCashInput] = useState('')
  const [cashError, setCashError] = useState('')
  const [feedback, setFeedback] = useState(null)
  const checked = useMemo(() => {
    try {
      validateOpeningPortfolio(portfolio)
      return { summary: openingSummary(portfolio), error: null }
    } catch (error) {
      return { summary: null, error: error instanceof Error ? error.message : '期初记录无法校验' }
    }
  }, [portfolio])

  useEffect(() => {
    setCashInput(portfolio?.cashConfirmed && Number.isFinite(portfolio.cash) ? String(portfolio.cash) : '')
    setCashError('')
    setFeedback(null)
  }, [portfolio?.cash, portfolio?.cashConfirmed])

  if (checked.error) {
    return <div className="opening-portfolio" data-testid="opening-portfolio">
      <section className="panel">
        <div className="panel-heading"><div><div className="eyebrow">OPENING PORTFOLIO</div><h2>截图期初持仓待核对</h2></div><AlertTriangle size={21} aria-hidden="true" /></div>
        <div className="notice error opening-inset" role="alert">无法读取有效的期初账户：{checked.error}</div>
        <p className="panel-note">未重置、覆盖或合并任何历史实验账户。请先恢复或校正期初记录，再确认现金或导出。</p>
      </section>
    </div>
  }

  const { summary } = checked
  const holdings = portfolio.holdings
  const stockCount = holdings.filter(item => item.type === 'stock').length
  const etfCount = holdings.filter(item => item.type === 'etf').length
  const cashConfirmed = summary.cashConfirmed === true && Number.isFinite(summary.cash)
  const groups = [
    { type: 'stock', title: '股票', count: stockCount },
    { type: 'etf', title: '场内 ETF', count: etfCount },
  ]

  function confirmCash(event) {
    event.preventDefault()
    setCashError('')
    setFeedback(null)
    const text = cashInput.trim()
    // Empty strings must never become Number('') === 0. Accept ordinary CNY amounts only.
    if (!/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(text) || !Number.isFinite(Number(text))) {
      setCashError('请明确填写不小于 0 的期初可用现金，最多两位小数；未提供现金不能按 0 处理。')
      return
    }
    try {
      if (typeof onChange !== 'function') throw new Error('期初账户更新尚未连接，未修改现金。')
      const next = updateOpeningCash(portfolio, Number(text))
      validateOpeningPortfolio(next)
      onChange(next)
      setFeedback({ type: 'success', text: '期初现金确认已提交。仅更新截图期初账户，不生成买单，不改变历史实验账户。' })
    } catch (error) {
      setCashError(error instanceof Error ? error.message : '现金确认失败，请检查输入。')
    }
  }

  function exportPortfolio(format) {
    setFeedback(null)
    try {
      validateOpeningPortfolio(portfolio)
      if (format === 'json') {
        downloadFile('qinghe-opening-portfolio.json', JSON.stringify(portfolio, null, 2), 'application/json')
      } else {
        const rows = holdings.map(item => ({
          '代码': item.code,
          '名称': item.name,
          '类型': item.type === 'etf' ? 'ETF' : '股票',
          '交易所': item.exchange,
          '持仓数量': item.quantity,
          '截图可用数量': item.availableQuantity,
          '截图价格_非当前价': decimal(item.snapshotPrice, 3),
          '截图显示每份成本_三位舍入': decimal(item.displayedCost, 3),
          '截图市值_元': decimal(item.snapshotMarketValue),
          '重建历史成本总额_元': decimal(item.costBasis),
          '截图历史盈亏_元': decimal(item.sourcePnl),
          '新增模拟收益_元': decimal(summary.simulationPnl),
          '期初可用现金_元': cashConfirmed ? decimal(summary.cash) : '待确认',
          '现金已确认': cashConfirmed ? '是' : '否',
          '截图时点总资产_元': cashConfirmed ? decimal(summary.totalAssets) : '待确认',
          '截图日期': portfolio.snapshotDate || '未知（截图未提供）',
          '取得日期': '未知（未提供）',
          '数据来源': '用户截图；非当前行情；仅期初核对，不是成交记录',
        }))
        downloadFile('qinghe-opening-portfolio.csv', toCsv(rows), 'text/csv')
      }
      setFeedback({ type: 'success', text: `${format.toUpperCase()} 下载已发起。文件包含持仓与成本信息，请妥善保管；截图及原图路径未上传。` })
    } catch (error) {
      setFeedback({ type: 'error', text: error instanceof Error ? error.message : '导出失败，请稍后重试。' })
    }
  }

  function observeHoldings() {
    setFeedback(null)
    try {
      // Only public instrument codes cross this callback. Never send quantities, costs or cash.
      onObserveQuotes?.([...new Set(holdings.map(item => item.code))])
    } catch (error) {
      setFeedback({ type: 'error', text: error instanceof Error ? error.message : '行情观察页面暂时无法打开。' })
    }
  }

  return <div className="opening-portfolio" data-testid="opening-portfolio">
    <section className="opening-established" aria-labelledby="opening-title">
      <div className="opening-established-mark"><CheckCircle2 size={25} aria-hidden="true" /></div>
      <div className="opening-established-copy">
        <div className="eyebrow">YOUR HOLDINGS · SEPARATE OPENING ACCOUNT</div>
        <h2 id="opening-title">已按截图建立期初持仓</h2>
        <p>{stockCount} 只股票 · {etfCount} 只 ETF；仅用于录入与核对。截图日期未知，不把导入时间当作持仓日期。</p>
      </div>
      <span className="opening-date-badge">截图日期：{portfolio.snapshotDate || '未知'}</span>
    </section>

    <div className="opening-summary" aria-label="截图期初账户汇总">
      <div className="metric"><span>截图持仓市值 · {summary.positionCount} 只</span><strong>{money(summary.marketValue)}</strong><small>按截图价格，不是当前行情估值</small></div>
      <div className="metric"><span>重建历史成本总额</span><strong>{money(summary.costBasis)}</strong><small>截图市值 − 截图历史盈亏</small></div>
      <div className="metric"><span>截图历史浮动盈亏</span><strong className={pnlClass(summary.historicalPnl)}>{signedMoney(summary.historicalPnl)}</strong><small>归属历史持仓，不计入新增模拟收益</small></div>
      <div className="metric" data-testid="opening-cash"><span>期初可用现金</span><strong className={!cashConfirmed ? 'opening-pending' : ''}>{cashConfirmed ? money(summary.cash) : '待确认'}</strong><small>{cashConfirmed ? '用户已明确确认；不是默认资金' : '截图未提供，未默认 10 万元或 0 元'}</small></div>
      <div className="metric" data-testid="opening-total-assets"><span>截图时点总资产</span><strong className={!cashConfirmed ? 'opening-pending' : ''}>{cashConfirmed ? money(summary.totalAssets) : '待确认'}</strong><small>{cashConfirmed ? '截图持仓市值 + 已确认期初现金' : '现金未知，不以持仓市值冒充总资产'}</small></div>
      <div className="metric" data-testid="opening-simulation-pnl"><span>新增模拟收益</span><strong>{money(summary.simulationPnl)}</strong><small>尚未模拟成交；历史浮亏不是新增亏损</small></div>
    </div>

    {feedback && <div className={`notice ${feedback.type} opening-feedback`} role={feedback.type === 'error' ? 'alert' : 'status'}>{feedback.text}</div>}

    <section className="panel" aria-labelledby="opening-holdings-title">
      <div className="panel-heading">
        <div><div className="eyebrow">SCREENSHOT BASELINE · NOT LIVE PRICES</div><h2 id="opening-holdings-title">期初持仓核对单</h2></div>
        <span className="tag">{stockCount} 股票 / {etfCount} ETF · 单位：元</span>
      </div>
      <div className="opening-source-note"><FileText size={17} aria-hidden="true" /><p>以下价格和盈亏全部来自截图，不是当前价。图片可能模糊，证券名称、代码和识别数值请逐项核对；如有误，请提供正确数值以校正后再使用。</p></div>
      <div className="table-scroll opening-table-wrap" tabIndex={0} role="region" aria-label="9只期初持仓明细，可横向滚动">
        <table className="opening-table">
          <caption className="opening-sr-only">截图期初持仓：价格和显示成本保留三位小数，历史成本按市值减历史盈亏重建。不是当前行情或交易指令。</caption>
          <thead><tr>
            <th scope="col">证券 / 代码</th>
            <th scope="col" className="opening-number">持仓数量</th>
            <th scope="col" className="opening-number">截图可用数量</th>
            <th scope="col" className="opening-number">截图价格<small>非当前价 · 三位</small></th>
            <th scope="col" className="opening-number">截图显示成本<small>每股 / 每份 · 三位</small></th>
            <th scope="col" className="opening-number">截图市值</th>
            <th scope="col" className="opening-number">重建成本总额</th>
            <th scope="col" className="opening-number">截图历史盈亏</th>
          </tr></thead>
          {groups.filter(group => group.count > 0).map(group => <tbody key={group.type}>
            <tr className="opening-group-row"><th scope="rowgroup" colSpan={8}>{group.title}<span>{group.count} 只 · {group.type === 'etf' ? '仅核对 / 行情观察，ETF 撮合暂未开放' : '期初记录，不生成交易委托'}</span></th></tr>
            {holdings.filter(item => item.type === group.type).map(item => <tr key={`${item.exchange}-${item.code}`} data-testid={`opening-holding-${item.code}`}>
              <th scope="row" className="opening-security"><strong>{item.name}</strong><small>{item.code} · {String(item.exchange).toUpperCase()} · {item.type === 'etf' ? 'ETF' : '股票'}</small></th>
              <td className="opening-number">{number(item.quantity, 0)}</td>
              <td className="opening-number">{number(item.availableQuantity, 0)}</td>
              <td className="opening-number opening-snapshot-price">{number(item.snapshotPrice, 3)}</td>
              <td className="opening-number">{number(item.displayedCost, 3)}</td>
              <td className="opening-number">{number(item.snapshotMarketValue)}</td>
              <td className="opening-number">{number(item.costBasis)}</td>
              <td className={`opening-number ${pnlClass(item.sourcePnl)}`}>{number(item.sourcePnl)}</td>
            </tr>)}
          </tbody>)}
          <tfoot><tr><th scope="row" colSpan={5}>合计 · {summary.positionCount} 只</th><td className="opening-number">{number(summary.marketValue)}</td><td className="opening-number">{number(summary.costBasis)}</td><td className={`opening-number ${pnlClass(summary.historicalPnl)}`}>{number(summary.historicalPnl)}</td></tr></tfoot>
        </table>
      </div>
      <div className="opening-methodology">
        <p><strong>成本口径：</strong>原图每股 / 每份成本仅显示三位小数，存在显示舍入差。因此历史成本总额按“截图市值 − 截图盈亏”重建，不用三位显示成本 × 数量替代核算金额。</p>
        <p><strong>可用口径：</strong>9 只持仓的截图可用数量均等于持仓数量，仅记录截图可用余额；截图日期和实际取得日期均未提供，不伪造取得日，不据此认证今日可卖。</p>
      </div>
    </section>

    <section className="panel" aria-labelledby="opening-cash-title">
      <div className="panel-heading"><div><div className="eyebrow">CASH REQUIRES YOUR CONFIRMATION</div><h2 id="opening-cash-title">确认期初可用现金</h2></div><Wallet size={21} aria-hidden="true" /></div>
      <form className="opening-cash-form" onSubmit={confirmCash} noValidate>
        <label className="field opening-cash-field"><span>期初可用现金（元）{cashConfirmed && <span className="opening-confirmed-label">已确认</span>}</span>
          <input aria-label="期初可用现金" type="text" inputMode="decimal" autoComplete="off" value={cashInput} placeholder="请填写实际可用现金，未提供不预填" aria-invalid={cashError ? 'true' : undefined} aria-describedby={`opening-cash-help${cashError ? ' opening-cash-error' : ''}`} onChange={event => { setCashInput(event.target.value); setCashError(''); setFeedback(null) }} />
          <small id="opening-cash-help">仅接受 ≥ 0 的明确金额，最多两位小数。实际没有现金时，请输入 0 并确认。</small>
        </label>
        <button type="submit" className="button primary" disabled={typeof onChange !== 'function'}>确认期初现金</button>
      </form>
      {cashError && <div id="opening-cash-error" className="notice error opening-inset" role="alert">{cashError}</div>}
      <div className="opening-cash-state"><ShieldCheck size={17} aria-hidden="true" /><p>{cashConfirmed ? '已确认现金只用于补全期初资产口径。本页仍不生成买卖委托，也不会因确认现金自动启动策略。' : '现金尚未确认：总资产显示“待确认”，不生成买单，不自动注入任何模拟资金。'}</p></div>
    </section>

    <section className="panel" aria-labelledby="opening-next-title">
      <div className="panel-heading"><div><div className="eyebrow">VERIFY · BACK UP · OBSERVE</div><h2 id="opening-next-title">备份与持仓行情观察</h2></div><ShieldCheck size={21} aria-hidden="true" /></div>
      <div className="opening-actions">
        <button type="button" className="button primary" onClick={observeHoldings} disabled={typeof onObserveQuotes !== 'function'}><Activity size={16} aria-hidden="true" />查看这9只持仓行情</button>
        <button type="button" className="button" onClick={() => exportPortfolio('json')}><Download size={15} aria-hidden="true" />下载期初 JSON</button>
        <button type="button" className="button" onClick={() => exportPortfolio('csv')}><Download size={15} aria-hidden="true" />下载期初 CSV</button>
      </div>
      <div className="opening-boundaries">
        <p><strong>观察不等于交易。</strong>仅将这 9 只证券的代码交给行情观察页，不发送持仓数量、成本或现金。新行情不覆盖截图价格，不修改期初盈亏，也不触发买卖。</p>
        <p><strong>ETF 暂不撮合。</strong>6 只 ETF 可核对、备份和观察行情，独立 ETF 撮合规则就绪前不提供 ETF 卖单；本组件不提供任何买卖下单入口。</p>
        <p><strong>与历史实验账户隔离。</strong>期初账户独立管理，不覆盖、不重置旧历史实验。组件不上传原图、图片路径或券商账号；父页面负责本机持久化，建议下载备份。</p>
      </div>
    </section>
  </div>
}
