import test from 'node:test'
import assert from 'node:assert/strict'
import { createOpeningPortfolio } from './openingPortfolio.js'
import { PAPER_CONFIG, createPaperPortfolio, runDailyPaperStrategy, paperEquity, dailyPaperSummary, assertPaperPortfolio, paperFees } from './paperPortfolio.js'
const codes=['300274','300682','600703','159609','159752','159770','159915','513330','588000']
const prices=[67.37,8.16,8.01,.384,.441,.935,2.378,.288,1.419]
const today='2026-12-17'
function quotes(date=today){return Object.fromEntries(codes.map((code,i)=>[code,{code,name:code,source:'tencent-qt',status:'fresh',stale:false,error:null,price:prices[i],prevClose:prices[i],volume:100000,timestamp:`${date}T10:00:00+08:00`}]))}
function history(date=today,direction='down'){
 let bars=[],d=new Date('2026-11-01T00:00:00Z'),n=0
 while(bars.length<30){const day=d.getUTCDay();const stamp=d.toISOString().slice(0,10);d.setUTCDate(d.getUTCDate()+1);if(day===0||day===6||stamp>=date)continue;const base=direction==='down'?50-n*.4:40+n*.5;bars.push({date:stamp,open:base,close:base,high:base*1.01,low:base*.99,volume:10000});n++}
 return Object.fromEntries(codes.map(code=>[code,{code,source:'tencent-kline',priceBasis:'qfq-indicator-only',signalOnly:true,bars,error:null}]))
}
test('paper account seeds screenshot holdings from fresh live marks and exactly 10k virtual cash',()=>{
 const a=createPaperPortfolio(createOpeningPortfolio(),quotes(),history(),{startedAt:'2026-12-17T10:00:00+08:00'})
 assert.equal(a.cash,10000);assert.equal(a.initialExtraCash,10000);assert.equal(a.startingMarketValue,47246);assert.equal(a.startingEquity,57246)
 assert.equal(a.trades.length,0);assert.equal(a.reports.length,0)
 assert.equal(a.positions.find(p=>p.code==='300274').screenshotHistoricalPnl,-1468)
 assert.equal(dailyPaperSummary(a,quotes()).pnlSinceStart,0);assert.equal(assertPaperPortfolio(a),true)
})
test('paper account refuses stale, zero-volume, missing-date or incomplete daily history',()=>{
 for(const mutate of [q=>q['300274'].status='stale',q=>q['159609'].volume=0,q=>q['600703'].timestamp='2026-12-16T15:00:00+08:00']){const q=quotes();mutate(q);assert.throws(()=>createPaperPortfolio(createOpeningPortfolio(),q,history(),{startedAt:'2026-12-17T10:00:00+08:00'}))}
 const h=history();h['159609'].bars=h['159609'].bars.slice(0,20);assert.throws(()=>createPaperPortfolio(createOpeningPortfolio(),quotes(),h,{startedAt:'2026-12-17T10:00:00+08:00'}))
})
test('risk strategy trims broken trends first, preserves holdings ledger, reports P&L and prevents duplicate date execution',()=>{
 const q=quotes();for(const code of codes)q[code].price=20
 let a=createPaperPortfolio(createOpeningPortfolio(),q,history('2026-12-17','down'),{startedAt:'2026-12-17T10:00:00+08:00'})
 a=runDailyPaperStrategy(a,q,history('2026-12-17','down'),{runAt:'2026-12-17T10:01:00+08:00'})
 const report=a.reports[0]
 assert.equal(report.date,'2026-12-17');assert.ok(report.trades.length>0);assert.ok(report.trades.every(t=>t.side==='sell'))
 assert.ok(report.exposurePct<83);assert.ok(Math.abs(report.pnlSinceStart-(report.equity-a.startingEquity))<.01)
 assert.ok(a.cash>10000);assert.equal(a.positions.find(p=>p.code==='300274').quantity,0)
 assert.equal(a.positions.find(p=>p.code==='600703').quantity,300)
 assert.equal(assertPaperPortfolio(a),true)
 assert.throws(()=>runDailyPaperStrategy(a,quotes(),history(),{runAt:'2026-12-17T15:00:00+08:00'}),/已运行/)
})
test('rising trends can buy only inside portfolio guardrails; buys are T+1 locked',()=>{
 const q=quotes(),h=history(today,'up')
 let a=createPaperPortfolio(createOpeningPortfolio(),q,h,{extraCash:100000,startedAt:'2026-12-17T10:00:00+08:00'})
 a=runDailyPaperStrategy(a,q,h,{runAt:'2026-12-17T10:01:00+08:00'})
 const buys=a.trades.filter(t=>t.side==='buy')
 assert.ok(buys.length>0)
 assert.ok(buys.every(t=>t.quantity%100===0))
 assert.ok(a.reports[0].exposurePct<=80.01)
 for(const t of buys){const p=a.positions.find(x=>x.code===t.code);assert.ok(p.lots.some(l=>l.acquiredDate==='2026-12-17'&&!l.opening))}
 assert.ok(a.cash>=0);assert.equal(assertPaperPortfolio(a),true)
})
test('paper fees distinguish stocks and ETFs; opening screenshot losses are not re-counted',()=>{
 assert.ok(paperFees({side:'sell',price:10,quantity:100,type:'stock'}).total>paperFees({side:'sell',price:10,quantity:100,type:'etf'}).total)
 const q=quotes(),h=history();let a=createPaperPortfolio(createOpeningPortfolio(),q,h,{startedAt:'2026-12-17T10:00:00+08:00'})
 a=runDailyPaperStrategy(a,q,history(today,'up'),{runAt:'2026-12-17T10:01:00+08:00'})
 assert.ok(Math.abs(a.reports[0].dailyPnl-(a.reports[0].equity-a.startingEquity))<.01)
 assert.equal(a.reports[0].startingEquity,57246)
})


// Cost protection must be independent of the historical trend signal.
function costStopFixture(direction='flat',price=10,{baselinePrice=12,extraCash=1_000_000}={}){
 const code='300682',q=quotes(),h=history()
 for(const item of Object.values(q))item.price=price
 for(const record of Object.values(h))record.bars=record.bars.map(bar=>({...bar,open:Math.floor(price),high:Math.floor(price),low:Math.floor(price),close:Math.floor(price)}))
 if(direction==='up')h[code].bars=h[code].bars.map((bar,i)=>{const close=7+i*.07;return{...bar,open:close,high:close,low:close,close}})
 const baseline=structuredClone(q);baseline[code].price=baselinePrice
 const account=createPaperPortfolio(createOpeningPortfolio(),baseline,h,{extraCash,startedAt:`${today}T09:30:00+08:00`})
 return{code,q,h,account}
}
for(const direction of ['flat','up']){
 test(`8% cost stop exits all sellable units in a ${direction} trend without same-run repurchase`,()=>{
  const{code,q,h,account}=costStopFixture(direction)
  const before=structuredClone(account),initialQuantity=account.positions.find(p=>p.code===code).quantity
  const next=runDailyPaperStrategy(account,q,h,{runAt:`${today}T10:00:00+08:00`})
  const trades=next.trades.filter(t=>t.code===code)
  assert.equal(trades.length,1);assert.equal(trades[0].side,'sell');assert.equal(trades[0].quantity,initialQuantity)
  assert.match(trades[0].reason,/8%/)
  assert.equal(next.positions.find(p=>p.code===code).quantity,0)
  assert.equal(next.trades.some(t=>t.code===code&&t.side==='buy'),false)
  assert.deepEqual(account,before,'strategy must not mutate the source ledger')
  assert.equal(assertPaperPortfolio(next),true)
  if(direction==='up'){
   // Prove the fixture would be bought if the cost-stop exclusion were removed.
   const control=createPaperPortfolio(createOpeningPortfolio(),q,h,{extraCash:account.initialExtraCash,startedAt:account.startedAt})
   const withoutLoss=runDailyPaperStrategy(control,q,h,{runAt:`${today}T10:00:00+08:00`})
   assert.ok(withoutLoss.trades.some(t=>t.code===code&&t.side==='buy'))
  }
 })
}
test('cost stop honors T+1 and cannot buy back after a partial available-quantity exit',()=>{
 const{code,q,h,account}=costStopFixture('up')
 const p=account.positions.find(p=>p.code===code)
 p.lots=[{quantity:500,acquiredDate:'2026-12-16',opening:false},{quantity:300,acquiredDate:today,opening:false}]
 const next=runDailyPaperStrategy(account,q,h,{runAt:`${today}T10:00:00+08:00`})
 const remaining=next.positions.find(p=>p.code===code),trades=next.trades.filter(t=>t.code===code)
 assert.equal(trades.length,1);assert.equal(trades[0].side,'sell');assert.equal(trades[0].quantity,500)
 assert.equal(remaining.quantity,300);assert.equal(remaining.bookCost,3600)
 assert.deepEqual(remaining.lots,[{quantity:300,acquiredDate:today,opening:false}])
})
test('cost stop with no T+1 sellable units still prevents same-run buying',()=>{
 const{code,q,h,account}=costStopFixture('up')
 const p=account.positions.find(p=>p.code===code)
 p.lots=[{quantity:p.quantity,acquiredDate:today,opening:false}]
 const next=runDailyPaperStrategy(account,q,h,{runAt:`${today}T10:00:00+08:00`})
 assert.equal(next.trades.some(t=>t.code===code),false)
 assert.equal(next.positions.find(p=>p.code===code).quantity,p.quantity)
})
test('cost stop includes the exact configured threshold but not a price just above it',()=>{
 for(const [price,stopLossPct,shouldSell] of [[11.5,8,true],[11.51,8,false],[11.8,5,true],[11.4,10,false]]){
  const{code,q,h,account}=costStopFixture('flat',price,{baselinePrice:12.5})
  account.config.stopLossPct=stopLossPct
  const next=runDailyPaperStrategy(account,q,h,{runAt:`${today}T10:00:00+08:00`})
  assert.equal(next.trades.some(t=>t.code===code&&t.side==='sell'),shouldSell,`price=${price}, stopLossPct=${stopLossPct}`)
  if(shouldSell)assert.match(next.trades.find(t=>t.code===code).reason,new RegExp(`${stopLossPct}%`))
 }
})
test('report labels exposure caps as new-buy constraints without forcing existing holdings down to caps',()=>{
 const{q,h,account}=costStopFixture('flat',10,{baselinePrice:10,extraCash:10000})
 const next=runDailyPaperStrategy(account,q,h,{runAt:`${today}T10:00:00+08:00`})
 assert.equal(next.trades.length,0)
 assert.ok(next.reports[0].exposurePct>80)
 assert.match(next.reports[0].strategy,/新增买入约束/)
 assert.match(next.reports[0].strategy,/不强制调减/)
})


// Migration fixtures use JSON round trips, as the HTTP import does; report copies
// must be independently checked rather than relying on shared in-memory objects.
function migrationLedger(kind='empty') {
 const q=quotes();for(const item of Object.values(q))item.price=20
 let a=createPaperPortfolio(createOpeningPortfolio(),q,history(),{startedAt:today+'T09:30:00+08:00'})
 if(kind!=='empty')a=runDailyPaperStrategy(a,q,history(),{runAt:today+'T10:00:00+08:00'})
 if(kind==='multi'){
  const date='2026-12-18',nextQuotes=quotes(date);for(const item of Object.values(nextQuotes))item.price=18
  a=runDailyPaperStrategy(a,nextQuotes,history(date),{runAt:date+'T10:00:00+08:00'})
 }
 return JSON.parse(JSON.stringify(a))
}

test('migration validation accepts current empty, sold, bought and multiple-date ledgers without mutation',()=>{
 const q=quotes(),h=history(today,'up')
 const bought=runDailyPaperStrategy(createPaperPortfolio(createOpeningPortfolio(),q,h,{extraCash:100000,startedAt:today+'T09:30:00+08:00'}),q,h,{runAt:today+'T10:00:00+08:00'})
 assert.ok(bought.trades.some(t=>t.side==='buy'))
 for(const a of [migrationLedger(),migrationLedger('sold'),migrationLedger('multi'),JSON.parse(JSON.stringify(bought))]){
  const before=structuredClone(a)
  assert.equal(assertPaperPortfolio(a),true)
  assert.deepEqual(a,before,'validation must never repair/mutate an import')
 }
})
test('migration keeps optional legacy metadata optional and uses recorded fees rather than current configuration',()=>{
 const a=migrationLedger('sold')
 for(const key of ['startedAt','startingMarketValue','orders','notice','quoteSource','sourceKey'])delete a[key]
 delete a.config.initialExtraCash
 for(const p of a.positions)for(const key of ['name','screenshotPrice','screenshotDisplayedCost','screenshotCostBasis','screenshotHistoricalPnl'])delete p[key]
 for(const t of a.trades)for(const key of ['name','type','referencePrice','commission','stampDuty','transferFee','realizedPnl','reason','assumedFill'])delete t[key]
 for(const r of a.reports){
  for(const key of ['generatedAt','source','quoteAsOf','decisions','strategy','notice'])delete r[key]
  for(const t of r.trades)for(const key of ['name','type','referencePrice','commission','stampDuty','transferFee','realizedPnl','reason','assumedFill'])delete t[key]
 }
 a.config.commissionRate=.001;a.config.minCommission=0
 assert.equal(assertPaperPortfolio(a),true)
})
test('migration accepts historical configurable initial cash and safe fee/risk values',()=>{
 for(const extraCash of [0,10000,1000000]){
  const a=createPaperPortfolio(createOpeningPortfolio(),quotes(),history(),{extraCash,startedAt:today+'T09:30:00+08:00'})
  Object.assign(a.config,{commissionRate:0,minCommission:0,stockStampRate:0,stockTransferRate:0,slippageBps:0,maxExposurePct:0,maxPositionPct:0,maxBuyOrderPct:0,minBuyMomentumPct:0,stopLossPct:0})
  assert.equal(assertPaperPortfolio(a),true)
 }
})
test('migration accepts signed historical/realized/report losses but not negative financial balances',()=>{
 const a=migrationLedger('multi')
 assert.ok(a.reports.some(r=>r.dailyPnl<0))
 assert.ok(a.positions.some(p=>p.screenshotHistoricalPnl<0))
 assert.equal(assertPaperPortfolio(a),true)
})
test('migration accepts reordered identity-complete positions and non-mutating failed validation',()=>{
 const a=migrationLedger();a.positions.reverse()
 assert.equal(assertPaperPortfolio(a),true)
 a.cash+=10000
 const before=structuredClone(a)
 assert.throws(()=>assertPaperPortfolio(a),/现金/)
 assert.deepEqual(a,before)
})

const invalidOpeningLedgers=[
 ['missing config',a=>delete a.config],
 ['config array',a=>a.config=[]],
 ['missing strategy config value',a=>delete a.config.commissionRate],
 ['unknown config key',a=>a.config.executor='broker'],
 ['prototype-polluting config key',a=>a.config=JSON.parse('{"__proto__":{"commissionRate":0}}')],
 ['constructor config key',a=>a.config.constructor=0],
 ['inherited config',a=>a.config=Object.assign(Object.create({commissionRate:0}),a.config)],
 ['config number string',a=>a.config.stopLossPct='8'],
 ['oversized fee rate',a=>a.config.commissionRate=1.01],
 ['oversized commission',a=>a.config.minCommission=1e9],
 ['oversized slippage',a=>a.config.slippageBps=1001],
 ['oversized exposure',a=>a.config.maxExposurePct=101],
 ['unsupported lot size',a=>a.config.lotSize=0],
 ['changed stock code',a=>a.positions[0].code='600519'],
 ['duplicate identity',a=>a.positions[0]=structuredClone(a.positions[1])],
 ['missing position',a=>a.positions.pop()],
 ['stock masquerading as ETF',a=>a.positions[0].type='etf'],
 ['wrong exchange',a=>a.positions[0].exchange='SH'],
 ['wrong security name',a=>a.positions[0].name='another stock'],
 ['changed opening quantity',a=>a.positions[0].openingQuantity+=100],
 ['negative cash',a=>a.cash=-1],
 ['non-finite cash',a=>a.cash=NaN],
 ['unsafe cash',a=>a.cash=Number.MAX_SAFE_INTEGER],
 ['fractional cents',a=>a.cash+=.001],
 ['negative initial contribution',a=>a.initialExtraCash=-1],
 ['duplicate 10k cash injection',a=>a.cash+=10000],
 ['duplicate contribution in starting equity',a=>a.startingEquity+=10000],
 ['wrong starting market value',a=>a.startingMarketValue+=.01],
 ['altered baseline mark',a=>a.positions[0].baselinePrice+=1],
 ['zero baseline mark',a=>a.positions[0].baselinePrice=0],
 ['infinite baseline mark',a=>a.positions[0].baselinePrice=Infinity],
 ['negative book cost',a=>a.positions[0].bookCost=-.01],
 ['unrecorded book cost change',a=>a.positions[0].bookCost+=.01],
 ['unrecorded quantity change',a=>{a.positions[0].quantity+=100;a.positions[0].lots[0].quantity+=100}],
 ['negative quantity',a=>a.positions[0].quantity=-100],
 ['non-integer quantity',a=>a.positions[0].quantity=.5],
 ['unsafe quantity',a=>a.positions[0].quantity=Number.MAX_SAFE_INTEGER+1],
 ['missing lots',a=>delete a.positions[0].lots],
 ['null lot',a=>a.positions[0].lots=[null]],
 ['negative lot',a=>a.positions[0].lots[0].quantity=-100],
 ['zero lot',a=>a.positions[0].lots[0].quantity=0],
 ['lot quantity mismatch',a=>a.positions[0].lots[0].quantity+=100],
 ['string opening flag',a=>a.positions[0].lots[0].opening='true'],
 ['invented opening acquisition date',a=>a.positions[0].lots[0].acquiredDate=today],
 ['future acquisition date',a=>{a.positions[0].lots[0].opening=false;a.positions[0].lots[0].acquiredDate='2026-12-18'}],
 ['impossible acquisition date',a=>{a.positions[0].lots[0].opening=false;a.positions[0].lots[0].acquiredDate='2026-02-30'}],
 ['impossible start date',a=>a.startedDate='2026-02-30'],
 ['start timestamp/date mismatch',a=>a.startedAt='2026-12-16T10:00:00+08:00'],
 ['invalid timestamp hour',a=>a.startedAt=today+'T24:00:00+08:00'],
 ['processed date without report',a=>a.lastProcessedDate=today],
 ['unsupported outstanding orders',a=>a.orders=[{id:'order1'}]],
 ['nested NaN metadata',a=>a.positions[0].extra={value:NaN}],
]
for(const [label,mutate] of invalidOpeningLedgers)test('migration rejects '+label,()=>{
 const a=migrationLedger();mutate(a)
 assert.throws(()=>assertPaperPortfolio(a),/模拟账本校验失败/)
})
for(const key of Object.keys(PAPER_CONFIG))for(const bad of [-1,NaN,Infinity])test('migration rejects unsafe config '+key+' = '+String(bad),()=>{
 const a=migrationLedger();a.config[key]=bad
 assert.throws(()=>assertPaperPortfolio(a),/模拟账本校验失败/)
})
const invalidExecutedLedgers=[
 ['duplicate trade ID',a=>a.trades[1].id=a.trades[0].id],
 ['trade ID gap',a=>a.trades[0].id='PT00002'],
 ['non-canonical trade ID',a=>a.trades[0].id='PT1'],
 ['unknown traded security',a=>a.trades[0].code='600519'],
 ['wrong trade type',a=>a.trades[0].type='etf'],
 ['wrong trade exchange',a=>a.trades[0].exchange='XX'],
 ['negative trade price',a=>a.trades[0].price=-1],
 ['zero trade price',a=>a.trades[0].price=0],
 ['NaN trade price',a=>a.trades[0].price=NaN],
 ['negative fees',a=>a.trades[0].fees=-1],
 ['negative fee component',a=>a.trades[0].commission=-1],
 ['mismatched fee components',a=>a.trades[0].fees+=.01],
 ['fractional trade quantity',a=>a.trades[0].quantity=1.5],
 ['non-lot trade quantity',a=>a.trades[0].quantity=101],
 ['negative trade quantity',a=>a.trades[0].quantity=-100],
 ['wrong trade side',a=>a.trades[0].side='short'],
 ['trade preceding account start',a=>a.trades[0].date='2026-12-16'],
 ['trade without report date',a=>a.trades[0].date='2026-12-18'],
 ['infinite realized P&L',a=>a.trades[0].realizedPnl=-Infinity],
 ['wrong realized P&L',a=>a.trades[0].realizedPnl+=.01],
 ['non-simulated trade',a=>a.trades[0].assumedFill=false],
 ['non-finite reference price',a=>a.trades[0].referencePrice=Infinity],
 ['missing lastProcessedDate',a=>delete a.lastProcessedDate],
 ['lastProcessedDate differing from report',a=>a.lastProcessedDate='2026-12-18'],
 ['duplicate report date',a=>a.reports.push(structuredClone(a.reports[0]))],
 ['impossible report date',a=>a.reports[0].date='2026-02-30'],
 ['missing report trades',a=>delete a.reports[0].trades],
 ['missing report trade',a=>a.reports[0].trades.pop()],
 ['duplicate report trade',a=>a.reports[0].trades[1]=structuredClone(a.reports[0].trades[0])],
 ['forged report trade quantity',a=>a.reports[0].trades[0].quantity+=100],
 ['forged report trade detail',a=>a.reports[0].trades[0].realizedPnl+=1],
 ['extra report trade',a=>a.reports[0].trades.push(structuredClone(a.trades[0]))],
 ['report with wrong starting equity',a=>a.reports[0].startingEquity+=10000],
 ['report with wrong initial cash',a=>a.reports[0].cashBefore+=10000],
 ['report with wrong closing cash',a=>a.reports[0].cashAfter+=10000],
 ['report with wrong daily P&L',a=>a.reports[0].dailyPnl+=.01],
 ['report with wrong cumulative P&L',a=>a.reports[0].pnlSinceStart+=.01],
 ['report with negative equity',a=>a.reports[0].equity=-1],
 ['report with negative cash',a=>a.reports[0].cashAfter=-1],
 ['report with wrong pretrade equity',a=>a.reports[0].equityBefore+=1],
 ['report with NaN exposure',a=>a.reports[0].exposurePct=NaN],
 ['report with wrong exposure',a=>a.reports[0].exposurePct+=1],
 ['report with incomplete quote timestamps',a=>delete a.reports[0].quoteAsOf[codes[0]]],
 ['report with inconsistent quote date',a=>a.reports[0].quoteAsOf[codes[0]]='2026-12-16T10:00:00+08:00'],
 ['report with unknown decision code',a=>a.reports[0].decisions[0].code='600519'],
 ['report with invalid generated time',a=>a.reports[0].generatedAt='bad time'],
 ['unreported trades',a=>{a.reports=[];a.lastProcessedDate=null}],
 ['unrecorded cash deposit',a=>a.cash+=10000],
 ['unrecorded current quantity',a=>{a.positions[2].quantity+=100;a.positions[2].lots[0].quantity+=100}],
 ['unrecorded cost increase',a=>a.positions[2].bookCost+=.01],
 ['cost on closed position',a=>a.positions.find(p=>p.quantity===0).bookCost=.01],
]
for(const [label,mutate] of invalidExecutedLedgers)test('migration rejects '+label,()=>{
 const a=migrationLedger('sold');mutate(a)
 assert.throws(()=>assertPaperPortfolio(a),/模拟账本校验失败/)
})
for(const [label,mutate] of [
 ['reverse report order',a=>a.reports.reverse()],
 ['reverse trade order',a=>{a.trades.reverse();a.trades.forEach((t,i)=>t.id='PT'+String(i+1).padStart(5,'0'))}],
 ['processed date points to older report',a=>a.lastProcessedDate=a.reports[0].date],
 ['duplicate report IDs',a=>{for(const r of a.reports)r.id='R1'}],
])test('migration rejects '+label,()=>{
 const a=migrationLedger('multi');mutate(a)
 assert.throws(()=>assertPaperPortfolio(a),/模拟账本校验失败/)
})

for(const value of [null,[],{},'ledger'])test('migration rejects invalid root '+JSON.stringify(value),()=>{
 assert.throws(()=>assertPaperPortfolio(value),/模拟账本校验失败/)
})
for(const key of ['screenshotPrice','screenshotDisplayedCost','screenshotCostBasis'])test('migration rejects negative optional '+key,()=>{
 const a=migrationLedger();a.positions[0][key]=-1
 assert.throws(()=>assertPaperPortfolio(a),/模拟账本校验失败/)
})
function migrationBuyLedger(){
 const q=quotes(),h=history(today,'up')
 return JSON.parse(JSON.stringify(runDailyPaperStrategy(createPaperPortfolio(createOpeningPortfolio(),q,h,{extraCash:100000,startedAt:today+'T09:30:00+08:00'}),q,h,{runAt:today+'T10:00:00+08:00'})))
}
test('migration rejects moving bought lots to an earlier date to bypass T+1',()=>{
 const a=migrationBuyLedger(),p=a.positions.find(p=>p.lots.some(l=>!l.opening))
 p.lots.find(l=>!l.opening).acquiredDate='2026-12-16'
 assert.throws(()=>assertPaperPortfolio(a),/提前释放/)
})
test('migration accepts conservative later availability of historical opening units',()=>{
 const a=migrationLedger('sold'),p=a.positions.find(p=>p.quantity>0)
 p.lots=p.lots.map(l=>({...l,opening:false,acquiredDate:today}))
 assert.equal(assertPaperPortfolio(a),true)
})
test('migration rejects a same-day sale that exceeds replayed T+1-available units',()=>{
 const a=migrationBuyLedger(),p=a.positions.find(p=>p.lots.some(l=>!l.opening))
 const original=a.trades.find(t=>t.code===p.code&&t.side==='buy')
 const forged={...original,id:'PT'+String(a.trades.length+1).padStart(5,'0'),side:'sell',quantity:p.quantity,fees:0,commission:0,stampDuty:0,transferFee:0}
 delete forged.realizedPnl
 a.trades.push(forged);a.reports[0].trades.push(structuredClone(forged))
 assert.throws(()=>assertPaperPortfolio(a),/违反 T\+1/)
})

test('migration validates all-cash exits and rejects fabricated assets on an empty portfolio',()=>{
 const initial=quotes(),h=history(),marks=quotes()
 for(const item of Object.values(marks))item.price=.1
 const a=runDailyPaperStrategy(createPaperPortfolio(createOpeningPortfolio(),initial,h,{startedAt:today+'T09:30:00+08:00'}),marks,h,{runAt:today+'T10:00:00+08:00'})
 assert.ok(a.positions.every(p=>p.quantity===0))
 assert.equal(assertPaperPortfolio(JSON.parse(JSON.stringify(a))),true)
 const r=a.reports[0];r.equity+=1;r.equityBefore+=1;r.dailyPnl+=1;r.pnlSinceStart+=1
 r.exposurePct=(r.equity-r.cashAfter)/r.equity*100
 assert.throws(()=>assertPaperPortfolio(a),/空仓报告期末净值/)
})
test('migration preserves rounding and reconciliation across repeated multi-day buy/sell rotations',()=>{
 const h=history(),initial=quotes()
 for(const item of Object.values(initial))item.price=20
 let a=createPaperPortfolio(createOpeningPortfolio(),initial,h,{extraCash:100000,startedAt:today+'T09:30:00+08:00'})
 for(let day=0;day<18;day++){
  const date=new Date(Date.parse(today+'T00:00:00Z')+day*86400000).toISOString().slice(0,10)
  const marks=quotes(date),bars=history(date,day%4===3?'down':'up')
  for(let i=0;i<codes.length;i++){
   const price=Number(((day%4===3?13.1:20.123)+i*.017).toFixed(3));marks[codes[i]].price=price
   bars[codes[i]].bars=bars[codes[i]].bars.map((bar,j)=>{const close=price*(day%4===3?1.5-j*.005:.6+j*.01);return{...bar,open:close,close,high:close,low:close}})
  }
  a=runDailyPaperStrategy(a,marks,bars,{runAt:date+'T10:00:00+08:00'})
 }
 assert.ok(a.trades.filter(t=>t.side==='buy').length>9)
 assert.ok(a.trades.filter(t=>t.side==='sell').length>9)
 assert.equal(a.reports.length,18)
 assert.equal(assertPaperPortfolio(JSON.parse(JSON.stringify(a))),true)
})
for(const [key,value] of [['quantity',-1],['sma5',-1],['momentumPct','3']])test('migration rejects malformed decision '+key,()=>{
 const a=migrationLedger('sold');a.reports[0].decisions[0][key]=value
 assert.throws(()=>assertPaperPortfolio(a),/报告/)
})
