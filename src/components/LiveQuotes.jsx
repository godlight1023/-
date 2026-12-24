import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Activity, AlertTriangle, Database, RefreshCw, ShieldCheck } from 'lucide-react'
import { fetchQuotes } from '../domain/quoteClient.js'
import { normalizeQuote } from '../domain/quoteNormalizer.js'
import './LiveQuotes.css'

const DEFAULT_CODES = '000001,600519'
const ETF_CODES = new Set(['159609','159752','159770','159915','513330','588000'])
const quoteDecimals = code => ETF_CODES.has(code) ? 3 : 2
const POLL_MS = 30_000
const MIN_REQUEST_GAP = 10_000
const START_COMMAND = 'npm run quotes'
const number = (value, digits = 2) => value === null || value === undefined || !Number.isFinite(value) ? '—' : new Intl.NumberFormat('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value)
const beijing = value => {
  if (value === null || value === undefined || !Number.isFinite(typeof value === 'number' ? value : Date.parse(value))) return '—'
  return new Intl.DateTimeFormat('zh-CN', { timeZone:'Asia/Shanghai', year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false }).format(new Date(value))
}
function validateCodes(text) {
  const parts = text.split(/[,，\s]+/).filter(Boolean)
  if (!parts.length || parts.length > 30) throw new Error('请输入 1—30 个沪深股票代码，以逗号或空格分隔')
  const codes = parts.map(raw=>{
    const match = raw.toLowerCase().match(/^(?:(sh|sz))?(\d{6})$/)
    if (!match) throw new Error(`代码格式不正确：${raw}`)
    const [,prefix,code]=match
    if (!ETF_CODES.has(code) && !/^(600|601|603|605|000|001|002|003|300|301|688|689)/.test(code)) throw new Error(`暂不支持此行情代码：${raw}`)
    if (prefix && prefix !== (code.startsWith('6')||code==='513330'||code==='588000'?'sh':'sz')) throw new Error(`交易所与代码不匹配：${raw}`)
    return code
  })
  return [...new Set(codes)]
}
export default function LiveQuotes({ holdingCodes = [], initialCodes = null }) {
  const [input, setInput] = useState(initialCodes?.length ? initialCodes.join(',') : DEFAULT_CODES)
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [auto, setAuto] = useState(false)
  const [now, setNow] = useState(Date.now())
  const [lastAttempt, setLastAttempt] = useState(0)
  const [hidden, setHidden] = useState(document.hidden)
  const inFlight = useRef(false)
  const lastStarted = useRef(0)
  const abort = useRef(null)
  const mounted = useRef(true)
  const generation = useRef(0)
  const readCodes = useRef([])
  useEffect(()=>{
    mounted.current=true
    const tick=setInterval(()=>setNow(Date.now()),1000)
    const visibility=()=>{setHidden(document.hidden);if(document.hidden) {setAuto(false);abort.current?.abort()}}
    document.addEventListener('visibilitychange',visibility)
    return ()=>{mounted.current=false;generation.current++;abort.current?.abort();clearInterval(tick);document.removeEventListener('visibilitychange',visibility)}
  },[])
  const cooldown = Math.max(0,Math.ceil((MIN_REQUEST_GAP-(now-lastAttempt))/1000))
  const quotes = useMemo(()=> (result?.quotes||[]).map(quote=>normalizeQuote(quote,{ nowMs:now })),[result,now])
  const freshCount = quotes.filter(q=>!q.error&&!q.stale).length
  const ageLabel = q => q.ageMs === null ? '时间未知' : q.ageMs < 60_000 ? `${Math.floor(q.ageMs/1000)} 秒前` : q.ageMs < 3_600_000 ? `${Math.floor(q.ageMs/60_000)} 分钟前` : `${number(q.ageMs/3_600_000,1)} 小时前`

  async function request(codes) {
    if (inFlight.current || document.hidden || Date.now()-lastStarted.current<MIN_REQUEST_GAP) return
    inFlight.current=true;lastStarted.current=Date.now();setLastAttempt(lastStarted.current);setBusy(true);setError('')
    const token=++generation.current
    const controller=new AbortController();abort.current=controller
    try {
      const response=await fetchQuotes(codes,{signal:controller.signal})
      if (!mounted.current || token!==generation.current) return
      if (!response.ok) {
        setError(`行情请求失败：${response.error?.message || '本机服务未响应'}。未使用合成价格补位；若有旧结果，只供历史参考。`)
        setAuto(false)
      } else {
        readCodes.current=codes
        // Preserve absent/error rows explicitly rather than silently hiding bad symbols.
        const rows=codes.map(code=>response.quotes.find(q=>q.code===code)||{code,source:response.source,status:'error',error:'数据源没有返回该证券',price:null,stale:true})
        setResult({...response,quotes:rows})
        if(rows.every(q=>q.error)) {setError('所有代码均未获得有效报价；自动刷新已停止。');setAuto(false)}
      }
    } catch(e) {
      if(mounted.current&&token===generation.current){setError(`行情连接异常：${e.message}`);setAuto(false)}
    } finally {
      inFlight.current=false
      if(mounted.current&&token===generation.current)setBusy(false)
    }
  }
  function submit(event) {
    event?.preventDefault()
    try {const codes=validateCodes(input);setAuto(false);request(codes)}catch(e){setError(e.message);setAuto(false)}
  }
  useEffect(()=>{
    if(!auto || busy || hidden || !result) return
    const wait=Math.max(0,POLL_MS-(Date.now()-lastStarted.current))
    const timer=setTimeout(()=>request(readCodes.current),wait)
    return ()=>clearTimeout(timer)
  },[auto,busy,lastAttempt,hidden,result])
  return <div className="live-quotes" data-testid="live-quotes">
    <div className="callout amber"><AlertTriangle size={22}/><div><strong>公开行情快照 · 非交易所授权实时流</strong><p>腾讯公开页面快照，经本机只读适配器获取。免费源可能延迟、限流或停止；“本次请求成功”不等于报价是当前时刻。盘前或无量时可能沿用昨收，更新时间新也不等于已有成交。只发送股票代码，不发送持仓、成本或现金。数据不参与历史净值或模拟撮合。</p></div></div>
    <section className="panel"><div className="panel-heading"><div><div className="eyebrow">READ-ONLY / PUBLIC SNAPSHOTS</div><h2>行情订阅与连接</h2></div><span className="tag">本机 8765 · 腾讯</span></div>
      <form className="quotes-controls" onSubmit={submit}>
        <label className="field"><span>行情代码（最多30只）</span><input aria-label="行情代码" value={input} maxLength={500} onChange={e=>{setInput(e.target.value);setAuto(false)}} placeholder="000001,600519"/><small>支持沪深股票及截图中的6只ETF；ETF行情保留三位小数。可观察行情不代表已支持该标的模拟成交。</small></label>
        <button className="button primary" type="submit" disabled={busy||cooldown>0||hidden}><RefreshCw size={15} className={busy?'spinning':''}/>{busy?'读取中…':cooldown>0?`${cooldown}秒后可刷新`:'获取行情快照'}</button>
        <button className="button" type="button" disabled={!holdingCodes.length||busy} onClick={()=>{setInput([...new Set(holdingCodes)].join(','));setAuto(false)}}>填入当前持仓代码</button>
      </form>
      <div className="quotes-options"><label className="check-row compact"><input aria-label="每30秒刷新行情" type="checkbox" checked={auto} disabled={!result||busy||!!error||hidden} onChange={e=>setAuto(e.target.checked)}/>每30秒刷新已查询代码（仅当前可见页）</label><span className="muted">切换页面、后台隐藏、失败或刷新网页即停止；不自动下单。</span></div>
      {error&&<div className="notice error quotes-notice" role="alert"><span>{error}</span></div>}
      {!result&&<div className="quotes-setup"><Database size={20}/><div><strong>先启动本机行情服务，再点击获取</strong><p>项目目录另开终端执行 <code>{START_COMMAND}</code>（需要 Python 3）。不需要API密钥，无额外Python依赖。只监听127.0.0.1；默认10秒缓存，前端最短10秒间隔，无失败重试风暴。</p><p>页面尚未请求行情。交易所节假日、停牌和数据授权状态不由本系统认证。</p></div></div>}
    </section>
    {result&&<>
      <div className="metrics three"><div className="metric"><span>当前结果状态</span><strong className={error||freshCount!==quotes.length?'negative':'positive'}>{error?'上次结果 / 已断开':freshCount===quotes.length?'时间阈值内快照':'含陈旧 / 异常报价'}</strong><small>报价不超过120秒才通过新鲜度检查；不是实时延迟保证</small></div><div className="metric"><span>适配器获取上游时间 · 北京时间</span><strong className="quote-time-value">{beijing(result.fetchedAt)}</strong><small>缓存命中不改写获取时间；不冒充数据源报价时间</small></div><div className="metric"><span>本页轮询状态</span><strong>{auto?'30秒 / 前台':'已停止'}</strong><small>来源 {result.source} · 当前浏览器时间 {beijing(now)}</small></div></div>
      <section className="panel"><div className="panel-heading"><div><div className="eyebrow">SOURCE TIME ≠ FETCH TIME</div><h2>报价快照</h2></div><span className="tag">不写入模拟账本</span></div><div className="table-scroll"><table><thead><tr><th>证券</th><th>快照价格</th><th>涨跌 / 幅度</th><th>昨收</th><th>成交量（股/份）</th><th>成交额（元）</th><th>数据源时间 · 北京时间</th><th>状态 / 原因</th></tr></thead><tbody>{quotes.map(q=><tr key={q.code} data-testid={`quote-${q.code}`} className={q.error||q.stale||error?'quote-stale':''}><td><strong>{q.name||'未知证券'}</strong><small>{q.code} · {q.source}</small></td><td className="quote-price">{number(q.price,quoteDecimals(q.code))}</td><td className={q.change>=0?'positive':'negative'}>{number(q.change,quoteDecimals(q.code))}<small>{q.changePct===null?'—':`${q.changePct>0?'+':''}${number(q.changePct)}%`}</small></td><td>{number(q.prevClose,quoteDecimals(q.code))}</td><td>{number(q.volume,0)}</td><td>{number(q.amount,0)}</td><td>{beijing(q.timestamp)}<small>{ageLabel(q)}</small></td><td className="wrap-cell"><span className={`tag ${q.error||q.stale||error?'expired':'filled'}`}>{q.error?'异常':error?'连接失败 / 旧快照':q.stale?'陈旧 / 历史快照':q.volume===0?'无量快照 / 非成交确认':'阈值内快照'}</span>{q.error&&<small>{typeof q.error==='string'?q.error:q.error.message}</small>}{q.volume===0&&!q.error&&!q.stale&&<small>成交量为0，价格可能仅为参考或昨收</small>}{q.stale&&!q.error&&<small>可能是盘前、收盘、停牌或延迟，不能据此认证原因</small>}</td></tr>)}</tbody></table></div><p className="panel-note">不把上游市场标识当作开市/停牌保证。北京时间交易窗口仅作粗略提示，未核对节假日或停牌。每行数据源时间才是判断新鲜度的依据；旧结果即使请求成功也不会改标为实时。</p></section>
    </>}
    <section className="panel"><div className="panel-heading"><div><div className="eyebrow">ISOLATION FIRST</div><h2>行情与交易严格隔离</h2></div><ShieldCheck size={20}/></div><div className="prose"><p>该面板不使用合成价格补缺、不将行情快照写回日线、不重新估值你的历史账户、不调用委托接口。历史回放仍使用原来的CSV或合成数据。当前只启用腾讯来源；新浪、东方财富不自动切换为成功来源。</p><p>免费公开接口不是稳定性或数据许可承诺；仅个人本机研究，不提供转售、公开转发或商用授权。若来源拒绝访问，请停止使用，不绕过限制。更可靠的持续行情需要另行评估有授权的数据服务。</p></div></section>
  </div>
}
