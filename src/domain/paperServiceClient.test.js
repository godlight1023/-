import test from 'node:test'
import assert from 'node:assert/strict'
import { createOpeningPortfolio, OPENING_PORTFOLIO_KEY } from './openingPortfolio.js'
import { createPaperPortfolio, PAPER_PORTFOLIO_KEY } from './paperPortfolio.js'
import { normalizePaperReview, getPaperState, getPaperSession, adoptPaperAccount, setPaperPaused, startPaperBridge,
 PAPER_AUTHORITY, PAPER_AUTO_EVENT, PAPER_AUTO_STATUS_KEY } from './paperServiceClient.js'

const STAMP='2026-12-17T10:00:00+08:00'
function fixture(){
 const opening=createOpeningPortfolio()
 const quotes=opening.holdings.map(p=>({code:p.code,price:p.snapshotPrice,source:'tencent-qt',status:'fresh',stale:false,volume:10000,timestamp:STAMP}))
 const bars=Array.from({length:30},(_,i)=>({date:new Date(Date.UTC(2026,9,1+i)).toISOString().slice(0,10),open:10,close:10,high:11,low:9,volume:10000}))
 const history=Object.fromEntries(quotes.map(q=>[q.code,{code:q.code,signalOnly:true,priceBasis:'qfq-indicator-only',bars}]))
 return {opening,quotes,account:createPaperPortfolio(opening,quotes,history,{startedAt:STAMP})}
}
const state=(account=null,phase='waiting')=>({ok:true,authority:PAPER_AUTHORITY,status:{phase,message:'后台状态',updatedAt:STAMP,date:'2026-12-17'},account,quotes:[]})
const response=(body,status=200)=>({ok:status<400,status,json:async()=>body})
async function settle(predicate){for(let i=0;i<100;i++){if(predicate())return;await new Promise(resolve=>setImmediate(resolve))}throw new Error('bridge did not settle')}
function harness(t,{initial={},handler,clock=Date.parse(STAMP)}={}){
 const values=new Map(Object.entries(initial)),events=[],calls=[],timers=[]
 const storage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value)}
 const target=new EventTarget()
 target.addEventListener(PAPER_AUTO_EVENT,event=>events.push(event.detail))
 const fetchImpl=async(url,init)=>{if(url.endsWith('/paper/session'))return response({ok:true,token:'test-session-token'});if(init.method==='POST')assert.equal(init.headers['X-Paper-Token'],'test-session-token');calls.push({url,init});return handler(url,init,calls)}
 const options={storage,eventTarget:target,fetchImpl,now:()=>clock,setTimer:(fn,ms)=>{timers.push({fn,ms});return timers.length},clearTimer:()=>{}}
 const stop=startPaperBridge(options)
 t.after(stop)
 return {values,events,calls,timers,storage,stop,target,options}
}

test('state GET validates authority, uses no-store and never includes credentials',async()=>{
 let init
 const result=await getPaperState({fetchImpl:async(url,opts)=>{assert.equal(url,'http://127.0.0.1:8766/paper/state');init=opts;return response(state())}})
 assert.equal(result.authority,PAPER_AUTHORITY);assert.equal(init.cache,'no-store');assert.equal(init.credentials,'omit')
 for(const bad of [{...state(),authority:'other'}, {...state(),account:{}}, {...state(),quotes:null}, {...state(),status:{phase:'waiting',message:'x',updatedAt:'bad'}}]){
  await assert.rejects(()=>getPaperState({fetchImpl:async()=>response(bad)}))
 }
})
test('client reports server conflicts, malformed JSON and offline distinctly',async()=>{
 await assert.rejects(()=>getPaperState({fetchImpl:async()=>response({ok:false,error:{code:'MIGRATION_CONFLICT',message:'其他浏览器账本冲突'}},409)}),error=>error.code==='MIGRATION_CONFLICT'&&error.online&&error.message.includes('冲突'))
 await assert.rejects(()=>getPaperState({fetchImpl:async()=>({ok:true,json:async()=>{throw new Error('json')}})}),error=>error.code==='INVALID_RESPONSE'&&error.online)
 await assert.rejects(()=>getPaperState({fetchImpl:async()=>{throw new Error('network')}}),error=>error.code==='OFFLINE'&&!error.online)
})
test('request timeout aborts the fetch',async()=>{
 await assert.rejects(()=>getPaperState({timeoutMs:5,fetchImpl:async(url,{signal})=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('abort'))))}),error=>error.code==='OFFLINE')
})
test('adopt validates old data and sends explicit null only for absent account',async()=>{
 const {opening,account}=fixture();const sent=[]
 const options={fetchImpl:async(url,init)=>{if(url.endsWith('/paper/session'))return response({ok:true,token:'token'});sent.push({url,body:JSON.parse(init.body)});return response({ok:true})}}
 await adoptPaperAccount({account,opening},options);await adoptPaperAccount({account:null,opening},options)
 assert.equal(sent[0].url,'http://127.0.0.1:8766/paper/adopt');assert.deepEqual(sent[0].body,{account,opening});assert.equal(sent[1].body.account,null)
 await assert.rejects(()=>adoptPaperAccount({account:{},opening},options));await assert.rejects(()=>adoptPaperAccount({account:null,opening:{}},options));assert.equal(sent.length,2)
})
test('pause method sends boolean without mutating any ledger',async()=>{
 await setPaperPaused(true,{fetchImpl:async(url,init)=>{if(url.endsWith('/paper/session'))return response({ok:true,token:'token'});assert.equal(init.headers['X-Paper-Token'],'token');assert.equal(url,'http://127.0.0.1:8766/paper/pause');assert.deepEqual(JSON.parse(init.body),{paused:true});return response({ok:true})}})
 await assert.rejects(()=>setPaperPaused('true'),TypeError)
})
test('pending migration adopts verified local ledger before first mirror and polls after 15s',async t=>{
 const {account,opening,quotes}=fixture();let adopted=false;const old=JSON.stringify(account)
 const next={...account,notice:'后台镜像版本'}
 const h=harness(t,{initial:{[PAPER_PORTFOLIO_KEY]:old,[OPENING_PORTFOLIO_KEY]:JSON.stringify(opening)},handler:async(url,init)=>{
  if(url.endsWith('/adopt')){assert.equal(h.values.get(PAPER_PORTFOLIO_KEY),old);assert.deepEqual(JSON.parse(init.body),{account,opening});adopted=true;return response({ok:true})}
  return response({...state(adopted?next:account,adopted?'done':'migration-pending'),quotes})
 }})
 await settle(()=>h.events.at(-1)?.migrated)
 assert.deepEqual(JSON.parse(h.values.get(PAPER_PORTFOLIO_KEY)),next)
 assert.equal(h.events[0].phase,'migration-pending');assert.equal(h.events.at(-1).authority,PAPER_AUTHORITY);assert.equal(h.events.at(-1).heartbeatAt,new Date(STAMP).toISOString())
 assert.equal(h.timers.at(-1).ms,15000)
 h.timers.at(-1).fn();await settle(()=>h.calls.length===4&&h.timers.length===2)
 assert.equal(h.calls.filter(c=>c.url.endsWith('/adopt')).length,1)
 assert.equal(JSON.parse(h.values.get(PAPER_AUTO_STATUS_KEY)).authority,PAPER_AUTHORITY)
})
test('already-active server still requires first browser handshake; rejects conflicting old ledger',async t=>{
 const {account}=fixture();const raw=JSON.stringify(account)
 const h=harness(t,{initial:{[PAPER_PORTFOLIO_KEY]:raw},handler:async url=>url.endsWith('/adopt')?response({ok:false,error:{code:'MIGRATION_CONFLICT',message:'多浏览器冲突'}},409):response(state({...account,notice:'后台另一个账本'}))})
 await settle(()=>h.events.at(-1)?.phase==='error')
 assert.equal(h.values.get(PAPER_PORTFOLIO_KEY),raw);assert.match(h.events.at(-1).message,/多浏览器冲突/);assert.equal(h.events.at(-1).migrated,false)
})
for(const [label,raw] of [['malformed JSON','{broken'],['JSON null','null'],['invalid ledger','{}']]){
 test(`corrupt local ${label} never sends null adoption or overwrites ledger`,async t=>{
  const h=harness(t,{initial:{[PAPER_PORTFOLIO_KEY]:raw},handler:async()=>response(state(fixture().account,'migration-pending'))})
  await settle(()=>h.events.at(-1)?.phase==='error')
  assert.equal(h.calls.length,1);assert.equal(h.values.get(PAPER_PORTFOLIO_KEY),raw);assert.match(h.events.at(-1).message,/未确认无账/)
 })
}
test('corrupt opening stops adoption and preserves old ledger',async t=>{
 const raw=JSON.stringify(fixture().account)
 const h=harness(t,{initial:{[PAPER_PORTFOLIO_KEY]:raw,[OPENING_PORTFOLIO_KEY]:'broken'},handler:async()=>response(state())})
 await settle(()=>h.events.at(-1)?.phase==='error');assert.equal(h.calls.length,1);assert.equal(h.values.get(PAPER_PORTFOLIO_KEY),raw)
})
test('absent local account is automatically adopted without requiring user to import opening',async t=>{
 let adopted=false
 const h=harness(t,{handler:async(url,init)=>{if(url.endsWith('/adopt')){const body=JSON.parse(init.body);assert.equal(body.account,null);assert.equal(body.opening.holdings.length,9);adopted=true;return response({ok:true})}return response(state(null,adopted?'waiting':'migration-pending'))}})
 await settle(()=>h.events.at(-1)?.migrated)
 assert.equal(h.values.has(PAPER_PORTFOLIO_KEY),false);assert.equal(h.calls.length,3)
})
test('pending after adopt acknowledgement does not mirror server ledger',async t=>{
 const raw=JSON.stringify(fixture().account)
 const h=harness(t,{initial:{[PAPER_PORTFOLIO_KEY]:raw},handler:async url=>response(url.endsWith('/adopt')?{ok:true}:state({...fixture().account,notice:'后台待接管'},'migration-pending'))})
 await settle(()=>h.calls.length===3&&h.timers.length===1)
 assert.equal(h.values.get(PAPER_PORTFOLIO_KEY),raw);assert.equal(h.events.at(-1).migrated,false)
})
test('null server ledger after adopting existing account never erases existing account',async t=>{
 const raw=JSON.stringify(fixture().account)
 const h=harness(t,{initial:{[PAPER_PORTFOLIO_KEY]:raw},handler:async url=>response(url.endsWith('/adopt')?{ok:true}:state())})
 await settle(()=>h.events.at(-1)?.phase==='error');assert.equal(h.values.get(PAPER_PORTFOLIO_KEY),raw);assert.equal(h.events.at(-1).code,'MISSING_ADOPTED_LEDGER')
})
test('ledger changes during handshake are preserved and force retry',async t=>{
 const raw=JSON.stringify(fixture().account)
 const h=harness(t,{initial:{[PAPER_PORTFOLIO_KEY]:raw},handler:async url=>{
  if(url.endsWith('/adopt')){h.values.set(PAPER_PORTFOLIO_KEY,'concurrent edit');return response({ok:true})}return response(state(fixture().account))
 }})
 await settle(()=>h.events.at(-1)?.phase==='error');assert.equal(h.values.get(PAPER_PORTFOLIO_KEY),'concurrent edit');assert.equal(h.events.at(-1).code,'LOCAL_LEDGER_CHANGED')
})
test('offline preserves mirror, drops quotes, never posts a strategy/run request',async t=>{
 let offline=false
 const {account,quotes}=fixture()
 const h=harness(t,{handler:async url=>{if(offline)throw new Error('offline');return response(url.endsWith('/adopt')?{ok:true}:{...state(account),quotes})}})
 await settle(()=>h.events.at(-1)?.migrated)
 const raw=h.values.get(PAPER_PORTFOLIO_KEY);offline=true;h.timers.at(-1).fn()
 await settle(()=>h.events.at(-1)?.phase==='offline')
 assert.equal(h.values.get(PAPER_PORTFOLIO_KEY),raw);assert.deepEqual(h.events.at(-1).quotes,[]);assert.match(h.events.at(-1).message,/不会退回前台交易/)
 assert.ok(h.calls.every(c=>/\/paper\/(state|adopt)$/.test(c.url)))
})
test('invalid backend report cannot be mirrored',async t=>{
 const account={...fixture().account,reports:[{date:'2026-12-17'}]}
 const raw=JSON.stringify(fixture().account)
 const h=harness(t,{initial:{[PAPER_PORTFOLIO_KEY]:raw},handler:async()=>response(state(account))})
 await settle(()=>h.events.at(-1)?.phase==='error');assert.equal(h.values.get(PAPER_PORTFOLIO_KEY),raw);assert.equal(h.calls.length,1)
})
test('cleanup aborts in-flight IO and prevents late storage writes/events',async t=>{
 let resolve
 const h=harness(t,{handler:async()=>new Promise(done=>{resolve=done})})
 h.stop();resolve(response(state()))
 await new Promise(done=>setImmediate(done))
 assert.equal(h.events.length,0);assert.equal(h.timers.length,0);assert.equal(h.values.size,0);assert.equal(h.calls[0].init.signal.aborted,true)
})
test('duplicate starts share one poller and release independently',async t=>{
 const h=harness(t,{handler:async url=>response(url.endsWith('/adopt')?{ok:true}:state())})
 const stop=startPaperBridge();t.after(stop)
 await settle(()=>h.events.at(-1)?.migrated)
 assert.equal(h.calls.length,3);h.stop();h.timers.at(-1).fn();await settle(()=>h.calls.length===4&&h.timers.length===2);stop();h.timers.at(-1).fn();await new Promise(done=>setImmediate(done));assert.equal(h.calls.length,4)
})


test('session token is validated and reacquired for each mutation after server restart',async()=>{
 const {account,opening}=fixture()
 let token='first-session',sessions=0,posts=0
 const fetchImpl=async(url,init)=>{
  if(url.endsWith('/paper/session')){sessions++;return response({ok:true,token})}
  assert.equal(init.headers['X-Paper-Token'],token);posts++;return response({ok:true})
 }
 await adoptPaperAccount({account,opening},{fetchImpl});token='new-session';await setPaperPaused(true,{fetchImpl})
 assert.equal(sessions,2);assert.equal(posts,2)
 for(const body of [{ok:true},{ok:true,token:''},{ok:true,token:42}])await assert.rejects(()=>getPaperSession({fetchImpl:async()=>response(body)}),error=>error.code==='INVALID_SESSION')
 let calls=0
 await assert.rejects(()=>adoptPaperAccount({account,opening},{fetchImpl:async()=>{calls++;throw new Error('session offline')}}))
 assert.equal(calls,1)
})

test('receipt lets a migrated browser reconnect to an advanced runner without re-adopting',async t=>{
 const {account}=fixture()
 let server=state(account);server.migration={requestDigest:'stable-migration-identity'}
 const h=harness(t,{handler:async url=>response(url.endsWith('/adopt')?{ok:true}:server)})
 await settle(()=>h.events.at(-1)?.migrated)
 const receipt=JSON.parse(h.values.get(PAPER_AUTO_STATUS_KEY)).mirror
 assert.equal(receipt.migrationKey,'stable-migration-identity');assert.equal(receipt.accountHash.length,64)
 h.stop()
 server={...server,account:{...account,notice:'advanced-while-closed'}}
 const stop=startPaperBridge(h.options);t.after(stop)
 await settle(()=>JSON.parse(h.values.get(PAPER_PORTFOLIO_KEY)).notice==='advanced-while-closed')
 assert.equal(h.calls.filter(c=>c.url.endsWith('/adopt')).length,1)
 assert.equal([...h.values.values()].join('').includes('test-session-token'),false)
})

test('real local HTTP service accepts session-authenticated client adopt and pause',async t=>{
 const {createPaperApiServer,listenLocal}=await import('../../tools/paper_service.mjs')
 const {account,opening,quotes}=fixture()
 let current={...state(null,'migration-pending'),latestQuotes:quotes};delete current.quotes
 const runner={readState:async()=>current,adoptAccount:async(a,o)=>{assert.deepEqual(o,opening);current={...current,account:a,status:{...current.status,phase:'ready'}};return current},setPaused:async paused=>{current={...current,paused};return current}}
 const server=createPaperApiServer({runner})
 const address=await listenLocal(server,0)
 t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections()}))
 const options={baseUrl:`http://127.0.0.1:${address.port}`,fetchImpl:(url,init)=>fetch(url,{...init,headers:{...init.headers,Origin:'http://127.0.0.1:5173'}})}
 const first=await getPaperState(options);assert.equal(first.quotes.length,9)
 await adoptPaperAccount({account,opening},options)
 assert.deepEqual((await getPaperState(options)).account,account)
 await setPaperPaused(true,options);assert.equal((await getPaperState(options)).paused,true)
})


test('changed local bytes or changed runner migration identity must re-adopt; conflict never overwrites',async t=>{
 const {account}=fixture()
 let reject=false
 let server={...state(account),migration:{requestDigest:'initial-migration'}}
 const h=harness(t,{handler:async url=>response(url.endsWith('/adopt')?(reject?{ok:false,error:{code:'MIGRATION_CONFLICT',message:'冲突'}}:{ok:true}):server)})
 await settle(()=>h.events.at(-1)?.migrated)
 reject=true
 const changedRaw=JSON.stringify({...account,notice:'本浏览器修改'})
 h.values.set(PAPER_PORTFOLIO_KEY,changedRaw)
 h.timers.at(-1).fn();await settle(()=>h.events.at(-1)?.phase==='error')
 assert.equal(h.values.get(PAPER_PORTFOLIO_KEY),changedRaw)
 assert.equal(h.events.at(-1).code,'MIGRATION_CONFLICT')
 // Matching local bytes are not enough if another runner replaced the service.
 h.values.set(PAPER_PORTFOLIO_KEY,JSON.stringify(account))
 server={...server,migration:{requestDigest:'replacement-runner'}}
 const before=h.calls.filter(c=>c.url.endsWith('/adopt')).length
 h.timers.at(-1).fn();await settle(()=>h.calls.filter(c=>c.url.endsWith('/adopt')).length>before)
 await settle(()=>h.timers.length===3)
 assert.equal(h.values.get(PAPER_PORTFOLIO_KEY),JSON.stringify(account))
 assert.equal(h.events.at(-1).code,'MIGRATION_CONFLICT')
})

test('session denial in bridge never mirrors an active server ledger over old local data',async t=>{
 const raw=JSON.stringify(fixture().account)
 const values=new Map([[PAPER_PORTFOLIO_KEY,raw]])
 const storage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value)}
 const events=[],eventTarget=new EventTarget();eventTarget.addEventListener(PAPER_AUTO_EVENT,e=>events.push(e.detail))
 let posts=0
 const stop=startPaperBridge({storage,eventTarget,setTimer:()=>1,clearTimer:()=>{},fetchImpl:async(url,init)=>{
  if(init.method==='POST')posts++
  return response(url.endsWith('/session')?{ok:true,token:''}:state({...fixture().account,notice:'must-not-overwrite'}))
 }})
 t.after(stop)
 await settle(()=>events.at(-1)?.phase==='error')
 assert.equal(events.at(-1).code,'INVALID_SESSION');assert.equal(posts,0);assert.equal(values.get(PAPER_PORTFOLIO_KEY),raw)
})


test('review validation drops invalid fields without blocking the authoritative state',async()=>{
 const {buildPaperReview}=await import('../../tools/paper_review.mjs')
 const review=buildPaperReview(fixture().account)
 assert.ok(normalizePaperReview(review))
 for(const change of [{observations:[{}]},{nextSteps:'invalid'},{asOf:'invalid'},{fees:-1},{realizedPnl:Infinity},{reports:1.5},{observedReportMaxDrawdownPct:101},{markedEquity:100},{notice:null}]){
  assert.equal(normalizePaperReview({...review,...change}),null)
 }
 const payload=state(fixture().account)
 assert.equal((await getPaperState({fetchImpl:async()=>response({...payload,review:{...review,fees:'NaN'}})})).review,null)
})

test('bridge caches validated review in events and status, keeps it offline and clears invalid replacement',async t=>{
 const {buildPaperReview}=await import('../../tools/paper_review.mjs')
 const account=fixture().account,review=buildPaperReview(account)
 let offline=false,payload={...state(account),review}
 const h=harness(t,{handler:async url=>{if(offline)throw new Error('offline');return response(url.endsWith('/adopt')?{ok:true}:payload)}})
 await settle(()=>h.events.at(-1)?.migrated)
 assert.deepEqual(h.events.at(-1).review,normalizePaperReview(review))
 assert.deepEqual(JSON.parse(h.values.get(PAPER_AUTO_STATUS_KEY)).review,normalizePaperReview(review))
 const raw=h.values.get(PAPER_PORTFOLIO_KEY)
 offline=true;h.timers.at(-1).fn();await settle(()=>h.events.at(-1)?.phase==='offline')
 assert.deepEqual(h.events.at(-1).review,normalizePaperReview(review))
 offline=false;payload={...payload,review:{...review,observations:[{}]}}
 h.timers.at(-1).fn();await settle(()=>h.events.at(-1)?.migrated)
 assert.equal(h.events.at(-1).review,null)
 assert.equal(h.values.get(PAPER_PORTFOLIO_KEY),raw)
})
