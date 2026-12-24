import { test, expect } from '@playwright/test'
import { buildPaperReview } from '../tools/paper_review.mjs'
import { createOpeningPortfolio } from '../src/domain/openingPortfolio.js'
import { createPaperPortfolio, runDailyPaperStrategy } from '../src/domain/paperPortfolio.js'

const PAPER_KEY='qinghe.paper-trading.v1'
const AUTO_KEY='qinghe.paper-auto-status.v1'
const OPENING_KEY='qinghe.opening-portfolio.v1'
const AUTHORITY='local-paper-runner'
const NOW='2026-12-17T11:31:00+08:00'
const AS_OF='2026-12-17T11:30:00+08:00'
function fixture(){
 const opening=createOpeningPortfolio()
 const quotes=opening.holdings.map(p=>({code:p.code,source:'tencent-qt',name:p.name,price:20,prevClose:20,open:20,high:20.2,low:19.8,volume:100000,amount:2000000,timestamp:AS_OF,status:'fresh',stale:false,error:null}))
 const bars=Array.from({length:30},(_,i)=>{const close=50-i*.4;return{date:new Date(Date.UTC(2026,9,1+i)).toISOString().slice(0,10),open:close,close,high:close*1.01,low:close*.99,volume:10000}})
 const history=Object.fromEntries(quotes.map(q=>[q.code,{code:q.code,source:'tencent-kline',priceBasis:'qfq-indicator-only',signalOnly:true,bars,error:null}]))
 const account=runDailyPaperStrategy(createPaperPortfolio(opening,quotes,history,{startedAt:AS_OF}),quotes,history,{runAt:AS_OF})
 return {opening,quotes,account}
}
function envelope(account=null,quotes=[],phase='waiting'){
 return{ok:true,authority:AUTHORITY,status:{phase,message:'后台等待市场观察窗口',date:'2026-12-17',updatedAt:NOW},account,quotes}
}
// Exercise the single bridge started by main.jsx, using mocked HTTP only.
async function boot(page,{raw=null,opening=createOpeningPortfolio(),state=envelope(),adoptError=null,holdPending=false,adoptWait=null,offline=false}={}){
 const api={state,adoptError,holdPending,adoptWait,offline,token:'paper-test-session-token',sessionError:null,calls:[],quoteCalls:[]}
 await page.route('http://127.0.0.1:8765/**',async route=>{api.quoteCalls.push(route.request().url());await route.abort('failed')})
 await page.route('http://127.0.0.1:8766/**',async route=>{
  const req=route.request()
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET, POST, OPTIONS'}
  if(req.method()==='OPTIONS'){await route.fulfill({status:204,headers});return}
  api.calls.push({path:new URL(req.url()).pathname,method:req.method(),body:req.method()==='POST'?req.postDataJSON():null})
  if(api.offline){await route.abort('connectionrefused');return}
  const path=new URL(req.url()).pathname
  let body=api.state,status=200
  if(path==='/paper/session')body=api.sessionError||{ok:true,token:api.token}
  if(req.method()==='POST')expect(req.headers()['x-paper-token']).toBe(api.token)
  if(path==='/paper/adopt'){
   if(api.adoptWait)await api.adoptWait
   if(api.adoptError){body={ok:false,error:{code:'MIGRATION_CONFLICT',message:api.adoptError}};status=409}
   else{body={ok:true};if(api.state.status.phase==='migration-pending'&&!api.holdPending)api.state.status.phase='waiting'}
  }
  if(path==='/paper/pause'){
   const paused=req.postDataJSON().paused
   api.state.status={...api.state.status,paused,phase:paused?'paused':'waiting',message:paused?'后台已按请求暂停':'后台已恢复'}
   body={ok:true}
  }
  await route.fulfill({status,headers,contentType:'application/json',body:JSON.stringify(body)})
 })
 await page.addInitScript(({raw,opening,keys})=>{
  if(!sessionStorage.getItem('paper-ui-seeded')){
   if(raw===null)localStorage.removeItem(keys[0]);else localStorage.setItem(keys[0],raw)
   localStorage.removeItem(keys[1]);localStorage.setItem(keys[2],JSON.stringify(opening))
   sessionStorage.setItem('paper-ui-seeded','yes')
  }
 },{raw,opening,keys:[PAPER_KEY,AUTO_KEY,OPENING_KEY]})
 await page.goto('/')
 await page.getByRole('button',{name:'模拟策略',exact:true}).click()
 await page.clock.runFor(1000)
 await expect(page.getByTestId('simulated-strategy')).toBeVisible()
 return api
}
async function tick(page,api){const before=api.calls.length;await page.clock.runFor(15001);await expect.poll(()=>api.calls.length).toBeGreaterThan(before)}
test.beforeEach(async({page})=>{
 await page.clock.install({time:new Date(NOW)})
 await page.clock.pauseAt(new Date(NOW))
})

test('adopts old browser ledger automatically, displays authority, today report and preserves opening',async({page})=>{
 const {account,opening,quotes}=fixture()
 const api=await boot(page,{raw:JSON.stringify(account),opening,state:envelope(account,quotes,'migration-pending')})
 const view=page.getByTestId('simulated-strategy')
 await expect(page.getByTestId('paper-runner-online')).toHaveText('后台在线')
 await expect(page.getByRole('heading',{name:'后台模拟账本 · 非实盘'})).toBeVisible()
 await expect(page.getByTestId('paper-today-report')).toContainText(`${account.reports[0].trades.length} 笔模拟成交`)
 await expect(view).toContainText('电脑开机联网即可关闭页面继续模拟')
 await expect(view).toContainText('不主动推送聊天消息')
 await expect(view.getByRole('textbox')).toHaveCount(0)
 await expect(view.getByRole('button',{name:/启动|运行今日|追加/})).toHaveCount(0)
 const adoption=api.calls.find(c=>c.path==='/paper/adopt')
 expect(adoption.body).toEqual({account,opening})
 expect(await page.evaluate(key=>JSON.parse(localStorage.getItem(key)),OPENING_KEY)).toEqual(opening)
 expect(await page.evaluate(key=>JSON.parse(localStorage.getItem(key)).authority,AUTO_KEY)).toBe(AUTHORITY)
 await tick(page,api)
 expect(api.calls.filter(c=>c.path==='/paper/adopt')).toHaveLength(1)
 expect(api.quoteCalls).toEqual([])
})

test('no mirror before acknowledgement; pending takeover is explicit',async({page})=>{
 const {account}=fixture(),raw=JSON.stringify(account)
 let resolveAdopt
 const adoptWait=new Promise(resolve=>{resolveAdopt=resolve})
 const api=await boot(page,{raw,state:envelope({...account,notice:'后台已更新'},[],'migration-pending'),adoptWait})
 await expect(page.getByTestId('paper-auto-status')).toContainText('等待后台自动接管')
 expect(await page.evaluate(key=>localStorage.getItem(key),PAPER_KEY)).toBe(raw)
 await expect(page.getByRole('heading',{name:'本浏览器账本缓存 · 等待后台确认'})).toBeVisible()
 await expect(page.getByRole('button',{name:'暂停后台模拟'})).toBeDisabled()
 resolveAdopt()
 await expect(page.getByRole('heading',{name:'后台模拟账本 · 非实盘'})).toBeVisible()
 expect(JSON.parse(await page.evaluate(key=>localStorage.getItem(key),PAPER_KEY)).notice).toBe('后台已更新')
 expect(api.calls.filter(c=>c.path==='/paper/adopt')).toHaveLength(1)
})

test('active runner rejects a different browser ledger without silent overwrite',async({page})=>{
 const {account}=fixture(),raw=JSON.stringify(account)
 const api=await boot(page,{raw,state:envelope({...account,notice:'其他浏览器账本'}),adoptError:'另一浏览器旧账与后台冲突，拒绝接管'})
 await expect(page.getByTestId('paper-auto-status')).toHaveAttribute('data-phase','error')
 await expect(page.getByTestId('paper-auto-status')).toContainText('另一浏览器旧账与后台冲突')
 expect(await page.evaluate(key=>localStorage.getItem(key),PAPER_KEY)).toBe(raw)
 await expect(page.getByRole('button',{name:'暂停后台模拟'})).toBeDisabled()
 expect(api.calls.filter(c=>c.path==='/paper/adopt')).toHaveLength(1)
})

for(const raw of ['{broken-ledger','null','{}']){
 test(`corrupt old ledger ${raw} is never acknowledged as no account`,async({page})=>{
  const api=await boot(page,{raw,state:envelope(fixture().account,[],'migration-pending')})
  await expect(page.getByTestId('paper-auto-status')).toHaveAttribute('data-phase','error')
  await expect(page.getByTestId('paper-auto-status')).toContainText('未确认无账')
  expect(api.calls.filter(c=>c.path==='/paper/adopt')).toHaveLength(0)
  expect(await page.evaluate(key=>localStorage.getItem(key),PAPER_KEY)).toBe(raw)
 })
}

test('offline preserves report cache, hides current estimates and never falls back to front-end trading',async({page})=>{
 const {account,quotes}=fixture()
 const api=await boot(page,{raw:JSON.stringify(account),state:envelope(account,quotes,'done')})
 await expect(page.getByTestId('paper-live-valuation')).toBeVisible()
 const cached=await page.evaluate(key=>localStorage.getItem(key),PAPER_KEY)
 const report=await page.getByTestId('paper-report-valuation').textContent()
 api.offline=true
 await tick(page,api)
 await expect(page.getByTestId('paper-runner-online')).toHaveText('offline')
 await expect(page.getByTestId('paper-live-valuation')).toHaveCount(0)
 await expect(page.getByTestId('paper-today-report')).toContainText('尚未从后台确认')
 await expect(page.getByTestId('paper-report-valuation')).toHaveText(report)
 expect(await page.evaluate(key=>localStorage.getItem(key),PAPER_KEY)).toBe(cached)
 expect(api.quoteCalls).toEqual([])
 expect(api.calls.every(c=>['/paper/state','/paper/session','/paper/adopt'].includes(c.path))).toBe(true)
 api.offline=false
 await tick(page,api)
 await expect(page.getByTestId('paper-runner-online')).toHaveText('后台在线')
})

test('no-account adoption, pending state, stop reason and last-check time are honest',async({page})=>{
 const state=envelope(null,[],'migration-pending')
 state.status.stopReason='等待旧账迁移确认'
 const api=await boot(page,{state,holdPending:true})
 await expect(page.getByTestId('paper-auto-status')).toContainText('等待后台自动接管')
 await expect(page.getByTestId('paper-stop-reason')).toContainText('等待旧账迁移确认')
 await expect(page.getByTestId('paper-auto-status')).toContainText('最后检查（北京时间）')
 await expect(page.getByTestId('paper-today-report')).toContainText('尚未从后台确认')
 expect(api.calls.find(c=>c.path==='/paper/adopt').body.account).toBeNull()
 expect(await page.evaluate(key=>localStorage.getItem(key),PAPER_KEY)).toBeNull()
})

test('pause/resume waits for server acknowledgement and never writes a local trading command',async({page})=>{
 const {account}=fixture()
 const api=await boot(page,{state:envelope(account)})
 const button=page.getByRole('button',{name:'暂停后台模拟'})
 await expect(button).toBeEnabled();api.token='rotated-after-restart';await button.click()
 await page.clock.runFor(1)
 await expect(page.getByTestId('paper-auto-status')).toHaveAttribute('data-phase','paused')
 await page.getByRole('button',{name:'恢复后台模拟'}).click()
 await page.clock.runFor(1)
 await expect(page.getByTestId('paper-auto-status')).toHaveAttribute('data-phase','waiting')
 expect(api.calls.filter(c=>c.path==='/paper/pause').map(c=>c.body)).toEqual([{paused:true},{paused:false}])
 expect(JSON.parse(await page.evaluate(key=>localStorage.getItem(key),PAPER_KEY))).toEqual(account)
})

test('stale quotes disappear while historical report is retained, and incomplete quotes never value account',async({page})=>{
 const {account,quotes}=fixture()
 const api=await boot(page,{state:envelope(account,quotes,'done')})
 await expect(page.getByTestId('paper-live-valuation')).toBeVisible()
 const report=await page.getByTestId('paper-report-valuation').textContent()
 await page.clock.runFor(62000)
 await expect(page.getByTestId('paper-live-valuation')).toHaveCount(0)
 await expect(page.getByTestId('paper-report-valuation')).toHaveText(report)
 for(const bad of [quotes.slice(1),quotes.map(q=>({...q,volume:0})),Array(9).fill(quotes[0])]){
  api.state.quotes=bad
  await tick(page,api)
  await expect(page.getByTestId('paper-live-valuation')).toHaveCount(0)
 }
})

test('unexpected legacy events cannot claim runner online or restore valuations',async({page})=>{
 const {account,quotes}=fixture()
 await boot(page,{raw:JSON.stringify(account),offline:true})
 await expect(page.getByTestId('paper-runner-online')).toHaveText('offline')
 await page.evaluate(({quotes})=>window.dispatchEvent(new CustomEvent('qinghe-paper-auto-update',{detail:{phase:'done',online:true,migrated:true,heartbeatAt:new Date().toISOString(),quotes}})),{quotes})
 await expect(page.getByTestId('paper-runner-online')).toHaveText('offline')
 await expect(page.getByTestId('paper-live-valuation')).toHaveCount(0)
})


test('invalid session token leaves old ledger untouched and sends no adoption',async({page})=>{
 const {account}=fixture(),raw=JSON.stringify(account)
 let allowSession
 // Hold the first session response until the test replaces its response shape.
 const wait=new Promise(resolve=>{allowSession=resolve})
 const api=await boot(page,{raw,state:envelope({...account,notice:'not-yet-authorized'},[],'migration-pending'),adoptWait:wait})
 // The first attempt has an authenticated POST in flight; make it fail before
 // any mirror, then the next polling cycle must reject the missing token.
 api.adoptError='拒绝本次迁移';allowSession()
 await expect(page.getByTestId('paper-auto-status')).toHaveAttribute('data-phase','error')
 api.sessionError={ok:true}
 const postsBefore=api.calls.filter(c=>c.path==='/paper/adopt').length
 await tick(page,api)
 await expect(page.getByTestId('paper-auto-status')).toContainText('后台会话令牌无效')
 expect(api.calls.filter(c=>c.path==='/paper/adopt')).toHaveLength(postsBefore)
 expect(await page.evaluate(key=>localStorage.getItem(key),PAPER_KEY)).toBe(raw)
 const stored=await page.evaluate(()=>JSON.stringify({...localStorage}))
 expect(stored).not.toContain('paper-test-session-token')
})


test('automatic review shows report-time metrics, retains historical cache offline and hides invalid review',async({page})=>{
 const {account}=fixture()
 const review=buildPaperReview(account)
 const api=await boot(page,{state:{...envelope(account,[],'done'),review}})
 const panel=page.getByTestId('paper-auto-review')
 await expect(panel).toBeVisible()
 await expect(panel).toHaveAttribute('data-historical','false')
 await expect(panel).toContainText('报告时点（北京时间）')
 await expect(panel).toContainText('非当前资产或收盘结算')
 await expect(panel).toContainText('样本不足不自动改参数')
 await expect(panel).toContainText(review.nextSteps[0])
 await expect(panel).toContainText('报告观测点最大回撤')
 await expect(panel.locator('.sim-review-grid > div').nth(0)).toContainText(new Intl.NumberFormat('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2}).format(review.markedEquity))
 const ledger=await page.evaluate(key=>localStorage.getItem(key),PAPER_KEY)
 expect(await page.evaluate(key=>JSON.parse(localStorage.getItem(key)).review,AUTO_KEY)).toMatchObject({asOf:review.asOf,fees:review.fees,reports:1})
 api.offline=true
 await tick(page,api)
 await expect(panel).toHaveAttribute('data-historical','true')
 await expect(panel).toContainText('历史缓存 · 后台未确认')
 await expect(panel).toContainText('不代表今天已执行或当前行情')
 // Remount the UI while disconnected to verify the validated persistent cache.
 await page.getByRole('button',{name:'期初持仓',exact:true}).click()
 await page.getByRole('button',{name:'模拟策略',exact:true}).click()
 await page.clock.runFor(1000)
 await expect(panel).toHaveAttribute('data-historical','true')
 for(const bad of [{...review,observations:[{}]},{...review,asOf:'invalid'},{...review,fees:'NaN'},{...review,markedEquity:null}]){
  api.offline=false;api.state.review=bad
  await tick(page,api)
  await expect(panel).toHaveCount(0)
  expect(await page.evaluate(key=>JSON.parse(localStorage.getItem(key)).review,AUTO_KEY)).toBeNull()
 }
 expect(await page.evaluate(key=>localStorage.getItem(key),PAPER_KEY)).toBe(ledger)
 expect(api.calls.filter(call=>call.path==='/paper/adopt')).toHaveLength(1)
})
