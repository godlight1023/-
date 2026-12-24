import React, { useEffect, useMemo, useState } from 'react'
import { Activity, AlertTriangle, BookOpen, Download, RefreshCw, ShieldCheck, Wallet } from 'lucide-react'
import { normalizeQuotes } from '../domain/quoteNormalizer.js'
import { PAPER_PORTFOLIO_KEY, assertPaperPortfolio, dailyPaperSummary } from '../domain/paperPortfolio.js'
import { PAPER_AUTHORITY, PAPER_AUTO_STATUS_KEY, PAPER_AUTO_EVENT, setPaperPaused, normalizePaperReview, getPaperBridgeSnapshot } from '../domain/paperServiceClient.js'
import { toCsv } from '../domain/csv.js'
import './SimulatedStrategy.css'

const CODES=['300274','300682','600703','159609','159752','159770','159915','513330','588000']
const ETF=new Set(['159609','159752','159770','159915','513330','588000'])
const fmt=(v,d=2)=>Number.isFinite(v)?new Intl.NumberFormat('zh-CN',{minimumFractionDigits:d,maximumFractionDigits:d}).format(v):'—'
const money=v=>Number.isFinite(v)?`¥${fmt(v)}`:'—'
const signed=v=>`${v>=0?'+':'−'}${money(Math.abs(v))}`
const beijingDate=t=>t?new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(t)):''
function download(name,body,type='application/json'){const u=URL.createObjectURL(new Blob([body],{type:`${type};charset=utf-8`}));const a=document.createElement('a');a.href=u;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(u),1000)}
function loadAccount(){try{const raw=localStorage.getItem(PAPER_PORTFOLIO_KEY);if(!raw)return{account:null,error:''};const a=JSON.parse(raw);assertPaperPortfolio(a);return{account:a,error:''}}catch(e){return{account:null,error:`模拟账户存档无法读取：${e.message}。为避免损坏账本，不会自动覆盖原数据。`}}}
// Runner events carry connectivity; localStorage contains only a ledger mirror/legacy cache.
function normalizeAutoStatus(value){
 if(!value||typeof value!=='object'||typeof value.phase!=='string')return null
 return {...value,message:typeof value.message==='string'?value.message:''}
}
function loadAutoStatus(){try{return normalizeAutoStatus(JSON.parse(localStorage.getItem(PAPER_AUTO_STATUS_KEY)))}catch{return null}}
function displayCheckTime(value){
 const time=typeof value==='string'?Date.parse(value):NaN
 return Number.isFinite(time)?new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'medium',hour12:false}).format(time):'尚无有效检查时间'
}
const AUTO_PHASE_META={
 closed:{label:'后台等待开市',tone:'waiting',icon:Activity},
 ready:{label:'后台已就绪',tone:'checking',icon:ShieldCheck},
 'migration-ready':{label:'后台已完成接管',tone:'done',icon:ShieldCheck},
 'data-blocked':{label:'后台数据检查未通过',tone:'error',icon:AlertTriangle},
 fatal:{label:'后台模拟已停机',tone:'error',icon:AlertTriangle},
 'migration-pending':{label:'等待后台自动接管',tone:'waiting',icon:RefreshCw},
 offline:{label:'后台模拟服务离线 / 未连接',tone:'offline',icon:AlertTriangle},
 checking:{label:'后台检查中',tone:'checking',icon:RefreshCw},
 waiting:{label:'后台等待可交易条件',tone:'waiting',icon:Activity},
 paused:{label:'后台模拟已暂停',tone:'paused',icon:AlertTriangle},
 done:{label:'今日策略已完成',tone:'done',icon:ShieldCheck},
 error:{label:'后台接管 / 模拟异常',tone:'error',icon:AlertTriangle},
}
export default function SimulatedStrategy(){
 const [boot]=useState(loadAccount)
 const [account,setAccount]=useState(boot.account)
 const [loadError,setLoadError]=useState(boot.error)
 const [latest,setLatest]=useState(null)
 const [now,setNow]=useState(Date.now)
 const [autoStatus,setAutoStatus]=useState(loadAutoStatus)
 const [pauseBusy,setPauseBusy]=useState(false)
 const [pauseError,setPauseError]=useState('')
 useEffect(()=>{
  // This component is a read-only mirror. Never persist React state over a
  // newer scheduler write; malformed/removed ledgers must not be auto-recreated.
  const syncAccount=()=>{
   const next=loadAccount()
   setAccount(next.account)
   setLoadError(next.error)
  }
  const syncAuto=event=>{
   if(event?.detail && event.detail.authority!==PAPER_AUTHORITY)return
   const detail=event?.detail||getPaperBridgeSnapshot()
   const status=normalizeAutoStatus(detail)||loadAutoStatus()
   setAutoStatus(status)
   syncAccount()
   setLatest(status?.authority===PAPER_AUTHORITY&&status.online&&status.migrated&&Array.isArray(detail?.quotes)?detail.quotes:null)
   setNow(Date.now())
  }
  const syncStorage=event=>{
   if(event.storageArea&&event.storageArea!==localStorage)return
   if(event.key===null||event.key===PAPER_AUTO_STATUS_KEY)setAutoStatus(loadAutoStatus())
   if(event.key===null||event.key===PAPER_PORTFOLIO_KEY){syncAccount();setLatest(null)}
   setNow(Date.now())
  }
  const tick=()=>setNow(Date.now())
  window.addEventListener(PAPER_AUTO_EVENT,syncAuto)
  window.addEventListener('storage',syncStorage)
  window.addEventListener('focus',tick)
  document.addEventListener('visibilitychange',tick)
  const timer=window.setInterval(tick,1000)
  // Catch writes between the initial render and listener registration.
  syncAuto()
  return()=>{
   window.removeEventListener(PAPER_AUTO_EVENT,syncAuto)
   window.removeEventListener('storage',syncStorage)
   window.removeEventListener('focus',tick)
   document.removeEventListener('visibilitychange',tick)
   window.clearInterval(timer)
  }
 },[])
 const heartbeatMs=Date.parse(autoStatus?.heartbeatAt)
 const online=autoStatus?.authority===PAPER_AUTHORITY&&autoStatus.online===true&&Number.isFinite(heartbeatMs)&&now-heartbeatMs<=45000&&heartbeatMs<=now+60000
 const phase=online?autoStatus.phase:'offline'
 const adopted=online&&autoStatus.migrated===true
 const autoMeta=Object.hasOwn(AUTO_PHASE_META,phase)?AUTO_PHASE_META[phase]:{label:'后台模拟服务在线',tone:'checking',icon:Activity}
 const AutoIcon=autoMeta.icon
 const autoLabel=phase==='done'&&autoStatus.date!==beijingDate(now)?'最近策略已完成':autoMeta.label
 const statusMessage=online?autoStatus.message:(autoStatus?.authority===PAPER_AUTHORITY&&autoStatus.phase==='offline'?autoStatus.message:'尚未连接后台，或桥接心跳已过期；保留账本缓存，不会退回前台交易。')
 const pauseReason=autoStatus?.stopReason||autoStatus?.pauseReason||autoStatus?.reason
 const review=autoStatus?.authority===PAPER_AUTHORITY?normalizePaperReview(autoStatus.review):null
 const reviewHistorical=!adopted||autoMeta.tone==='error'
 const today=beijingDate(now)
 const togglePause=async()=>{
  setPauseBusy(true);setPauseError('')
  try{await setPaperPaused(!(autoStatus?.paused===true||phase==='paused'))}
  catch(error){setPauseError(`后台暂停状态未确认：${error.message}`)}
  finally{setPauseBusy(false)}
 }
 const holdings=account?.positions||[]
 const active=holdings.filter(p=>p.quantity>0)
 // Normalize from the original event payload on every clock tick, not from an
 // already-normalized stale quote (and never trust the supplied fresh flag).
 const liveQuotes=useMemo(()=>normalizeQuotes(latest,{nowMs:now}),[latest,now])
 const usableQuote=q=>q?.status==='fresh'&&!q.stale&&!q.error&&Number.isFinite(q.price)&&q.price>0&&q.volume>0&&Date.parse(q.timestamp)<=now&&beijingDate(q.timestamp)===beijingDate(now)
 const completeQuotes=liveQuotes.length===CODES.length&&new Set(liveQuotes.map(q=>q.code)).size===CODES.length&&CODES.every(code=>liveQuotes.some(q=>q.code===code&&usableQuote(q)))
 const currentSummary=adopted&&autoMeta.tone!=='error'&&account&&completeQuotes?(()=>{try{return dailyPaperSummary(account,liveQuotes)}catch{return null}})():null
 const quoteTimes=liveQuotes.map(q=>q.timestamp).filter(Boolean).sort()
 const lastReport=account?.reports?.at(-1)
 const todayReport=account?.reports?.find(report=>report.date===today)
 const sortedTrades=useMemo(()=>account?.trades?.slice().reverse()||[],[account])
 return <div className="sim-strategy" data-testid="simulated-strategy">
  <div className="callout amber"><AlertTriangle size={21}/><div><strong>只运行历史/公开行情驱动的个人模拟账户，不连接券商</strong><p>公开快照不是可成交保证。本工具按完整成交 + 5bp 不利滑点做假设，不代表队列、部分成交或实际可交易。行情与指标日线由系统自动获取，无需导入或手动运行。后台服务完成接管并持续运行后，电脑开机联网即可关闭页面继续模拟；电脑休眠、关机或服务停止期间不能运行。不主动推送聊天消息。ETF 暂按100份整手、T+1保守模拟，具体品种/规则差异不完整。</p></div></div>
  <section className="sim-auto-status" data-testid="paper-auto-status" data-phase={autoMeta.tone} role="status" aria-live="polite" aria-atomic="true">
   <AutoIcon size={21} className="sim-auto-icon" aria-hidden="true"/>
   <div className="sim-runner-body"><div className="sim-runner-title"><h2>{autoLabel}</h2><span className="tag" data-testid="paper-runner-online">{online?'后台在线':'offline'}</span></div><p>{statusMessage}</p>
    <div className="sim-runner-times"><small>最后检查（北京时间）：{displayCheckTime(autoStatus?.lastCheckAt||autoStatus?.updatedAt)}</small><small>最后成功连接：{displayCheckTime(autoStatus?.heartbeatAt)}</small></div>
    {pauseReason&&<p data-testid="paper-stop-reason">停机 / 等待原因：{typeof pauseReason==='string'?pauseReason:JSON.stringify(pauseReason)}</p>}
    <p data-testid="paper-today-report">今日报告（北京时间 {today}）：{adopted?(todayReport?`${todayReport.trades.length} 笔模拟成交 · 报告区间 ${signed(todayReport.dailyPnl)}`:'尚未生成；以后台状态为准'):'尚未从后台确认；下方缓存不作为今日执行证明'}</p>
    <p className="sim-auto-limit">后台权威账本 · 浏览器只读镜像。等待自动接管期间保留旧账；连接失败不触发前台交易。报告保存在本机后台，无实盘、无主动聊天推送。</p>
    <button className="button sim-pause" disabled={!adopted||autoMeta.tone==='error'||phase==='migration-pending'||pauseBusy} onClick={togglePause}>{pauseBusy?'等待后台确认…':autoStatus?.paused===true||phase==='paused'?'恢复后台模拟':'暂停后台模拟'}</button>
   </div>
  </section>
  {review&&<section className="panel sim-review" data-testid="paper-auto-review" data-historical={reviewHistorical?'true':'false'}>
   <div className="panel-heading"><div><div className="eyebrow">OBSERVED REPORT REVIEW</div><h2>自动复盘 · 报告时点</h2></div><span className="tag">{reviewHistorical?'历史缓存 · 后台未确认':'后台报告摘要'}</span></div>
   <p className="sim-review-asof">报告时点（北京时间）：{displayCheckTime(review.asOf)} · 已保存 {review.reports} 份报告；非当前资产或收盘结算。</p>
   <div className="sim-report-grid sim-review-grid">
    <div><small>报告时点总资产</small><b>{money(review.markedEquity)}</b></div>
    <div><small>截至报告累计模拟损益</small><b>{review.pnlSinceStart===null?'—':signed(review.pnlSinceStart)}</b></div>
    <div><small>累计模拟费用</small><b>{money(review.fees)}</b></div>
    <div><small>已实现模拟损益</small><b>{signed(review.realizedPnl)}</b></div>
    <div><small>报告观测点最大回撤</small><b>{fmt(review.observedReportMaxDrawdownPct)}%</b></div>
   </div>
   <div className="sim-review-notes">
    {reviewHistorical&&<p>后台离线或尚未确认接管；以下仅保留上次有效复盘，不代表今天已执行或当前行情。</p>}
    {review.observations.length>0&&<><h3>观测</h3><ul>{review.observations.map((text,i)=><li key={i}>{text}</li>)}</ul></>}
    {review.nextSteps.length>0&&<><h3>后续验证</h3><ul>{review.nextSteps.map((text,i)=><li key={i}>{text}</li>)}</ul></>}
    <p>样本不足不自动改参数；复盘仅用于记录与验证，不以少量盈亏调整策略。</p><p>{review.notice}</p>
   </div>
  </section>}
  {pauseError&&<div className="notice error" role="alert">{pauseError}</div>}
  {loadError&&<div className="notice error" role="alert">{loadError}</div>}
  {!account?<section className="panel"><div className="panel-heading"><div><div className="eyebrow">VIRTUAL CAPITAL · SEPARATE LEDGER</div><h2>{loadError?'模拟账本读取已停止':'等待后台自动接管并建立模拟账户'}</h2></div><Wallet size={20}/></div><div className="sim-start-body"><div className="sim-start-facts"><div><span>期初股票 + ETF</span><b>9 笔</b><small>读取截图持仓，不重置截图期初账本</small></div><div><span>本次用户明确追加虚拟现金</span><b>¥10,000</b><small>按你的要求，仅计入模拟账户</small></div><div><span>实时/历史标记</span><b>启动时重新取数</b><small>须9只行情均新鲜有量，历史日线至少21条</small></div></div><p className="panel-note">迁移握手完成后，后台会自动读取期初持仓并追加固定授权的 ¥10,000 虚拟额度；不需要导入日线、填写参数或点击启动。启动时点作为新增模拟收益起点，截图中的历史浮亏不会重复计入。行情或历史数据不完整时不创建、不成交。</p></div></section>:<>
   <section className="sim-status"><div><div className="eyebrow">INDEPENDENT PAPER LEDGER · SINCE {account.startedDate}</div><h2>{adopted?'后台模拟账本 · 非实盘':'本浏览器账本缓存 · 等待后台确认'}</h2><p>截图账户独立存档；启动后另加虚拟 ¥{fmt(account.initialExtraCash)}。原持仓按启动行情快照重置模拟成本，不继承历史截图亏损。</p></div><span className="tag">后台权威 · 前端只读 · 固定授权 ¥10,000</span></section>
   <div className="sim-rule-strip"><span>新增单次买入 ≤ 净值5%</span><span>新增买入约束：单标的 ≤15%</span><span>新增买入约束：总仓 ≤80%</span><span>原持仓超限不会仅因此强制压仓</span><span>止损/均线转弱优先减仓</span><span>每日最多运行一次</span></div>
   {currentSummary?<section className="sim-live-valuation" data-testid="paper-live-valuation" aria-label="新鲜快照估值">
    <div className="sim-valuation-head"><h2>新鲜快照估值 · 非实时行情流</h2><p>报价时间（北京时间）：{displayCheckTime(quoteTimes[0])} 至 {displayCheckTime(quoteTimes.at(-1))}；每秒重新校验，超过有效期即隐藏估值。</p></div>
    <div className="metrics"><div className="metric"><span>快照估算总资产</span><strong>{money(currentSummary.equity)}</strong><small>账本现金 + 新鲜报价持仓市值</small></div><div className="metric"><span>快照估算累计损益</span><strong className={currentSummary.pnlSinceStart>=0?'positive':'negative'}>{signed(currentSummary.pnlSinceStart)}</strong><small>启动基准 {money(account.startingEquity)}</small></div><div className="metric"><span>账本模拟现金</span><strong>{money(account.cash)}</strong><small>虚拟额度，不是真实资金</small></div><div className="metric"><span>持仓 / 快照估算仓位</span><strong>{active.length} / {fmt(currentSummary.exposurePct)}%</strong><small>共 {account.trades.length} 笔假设成交</small></div></div>
   </section>:<div className="notice" data-testid="paper-valuation-unavailable">当前未取得后台确认的新鲜、有量全量行情；下方保留账本缓存和报告时点记录，并非当前估值。后台离线或接管未完成时不会在页面执行交易。</div>}
   <section className="panel"><div className="panel-heading"><div><div className="eyebrow">ONE DAILY REPORT · ONE RUN</div><h2>策略与每日报告 · 报告时点</h2></div><span className="tag">{account.reports.length} 日</span></div>{lastReport?<><div className="sim-report-head"><span>日期 {lastReport.date} · 行情源 {lastReport.source} · 策略 {lastReport.strategy}</span><span>报告生成（北京时间）{displayCheckTime(lastReport.generatedAt)} · 报告引用报价至 {displayCheckTime(Object.values(lastReport.quoteAsOf).sort().at(-1))}</span></div><div className="sim-report-grid" data-testid="paper-report-valuation"><div><small>报告时点总资产</small><b>{money(lastReport.equity)}</b></div><div><small>报告区间模拟损益</small><b className={lastReport.dailyPnl>=0?'positive':'negative'}>{signed(lastReport.dailyPnl)}</b></div><div><small>报告时点累计模拟损益</small><b className={lastReport.pnlSinceStart>=0?'positive':'negative'}>{signed(lastReport.pnlSinceStart)}</b></div><div><small>报告时点现金</small><b>{money(lastReport.cashAfter)}</b></div><div><small>报告时点估算仓位</small><b>{fmt(lastReport.exposurePct)}%</b></div></div><div className="sim-decisions">{lastReport.decisions.map(d=><div key={d.code}><b>{d.code} {holdings.find(p=>p.code===d.code)?.name}</b><span>{d.signal}{d.quantity?` ${d.quantity}股/份`:''}</span><small>{d.reason}</small></div>)}</div><p className="panel-note">报告仅保留生成时点估值，不随当前报价变化；区间损益相对上次报告（首份相对启动时点），不是收盘结算收益。{lastReport.notice}</p></>:<div className="empty"><BookOpen size={22}/><p>还没有每日策略报告。等待后台完成自动接管后，在观察窗口获取行情并生成报告，无需手动运行。</p></div>}</section>
   <section className="panel"><div className="panel-heading"><div><div className="eyebrow">DAILY MARK-TO-MARKET POSITIONS</div><h2>模拟持仓</h2></div><span className="tag">不是你的券商余额</span></div><div className="table-scroll"><table><thead><tr><th>证券</th><th>模拟持有</th><th>新鲜报价 / 时点</th><th>模拟均价成本</th><th>新鲜快照浮动损益</th></tr></thead><tbody>{holdings.map(p=>{const q=liveQuotes.find(x=>x.code===p.code);const fresh=adopted&&autoMeta.tone!=='error'&&usableQuote(q);const pnl=fresh?roundMoney(q.price*p.quantity-p.bookCost):null;return <tr key={p.code}><td><b>{p.name}</b><small>{p.code} · {p.type==='etf'?'ETF':'股票'}</small></td><td>{fmt(p.quantity,0)}</td><td>{fresh?<>{fmt(q.price,ETF.has(p.code)?3:2)}<small>{displayCheckTime(q.timestamp)}</small></>:'—'}</td><td>{p.quantity?fmt(p.bookCost/p.quantity,ETF.has(p.code)?3:2):'—'}</td><td className={pnl===null?'':pnl>=0?'positive':'negative'}>{pnl===null?'—':signed(pnl)}</td></tr>})}</tbody></table></div></section>
   <section className="panel"><div className="panel-heading"><div><div className="eyebrow">PAPER FILLS · ASSUMPTION, NOT EXECUTION</div><h2>模拟成交流水</h2></div><button className="button" onClick={()=>download('qinghe-paper-trades.csv',toCsv(sortedTrades),'text/csv')}><Download size={14}/>导出成交</button></div>{sortedTrades.length?<div className="table-scroll"><table><thead><tr><th>日期</th><th>证券</th><th>方向</th><th>数量</th><th>参考价→模拟价</th><th>费用</th><th>已实现损益</th><th>策略理由</th></tr></thead><tbody>{sortedTrades.map(t=><tr key={t.id}><td>{t.date}</td><td>{t.code}</td><td>{t.side==='buy'?'模拟买入':'模拟卖出'}</td><td>{fmt(t.quantity,0)}</td><td>{fmt(t.referencePrice,ETF.has(t.code)?3:2)} → {fmt(t.price,ETF.has(t.code)?3:2)}</td><td>{money(t.fees)}</td><td className={t.realizedPnl>=0?'positive':'negative'}>{signed(t.realizedPnl)}</td><td>{t.reason}</td></tr>)}</tbody></table></div>:<div className="empty"><p>尚无模拟成交；持仓等待信号，不为“有额度”而强行买入。</p></div>}</section>
   <section className="panel sim-history"><div className="panel-heading"><div><div className="eyebrow">AUDITABLE DAILY HISTORY</div><h2>每日历史报告</h2></div><button className="button" onClick={()=>download('qinghe-paper-daily-reports.json',JSON.stringify(account,null,2))}><Download size={14}/>账户+日报 JSON</button></div>{account.reports.length?account.reports.slice().reverse().map(r=><details key={r.date}><summary>{r.date} · 报告区间 {signed(r.dailyPnl)} · 截至该报告累计 {signed(r.pnlSinceStart)} · {r.trades.length}笔假设成交</summary><pre>{JSON.stringify(r.decisions,null,2)}</pre></details>):<p className="panel-note">每日记录由后台写入本机权威模拟账本；后台服务持续运行时可关闭页面，不主动推送聊天消息。</p>}</section>
  </>}
 </div>
}
function roundMoney(n){return Math.round((n+Number.EPSILON)*100)/100}
