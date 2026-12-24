import test from 'node:test'
import assert from 'node:assert/strict'
import { OPENING_PORTFOLIO_KEY, SCREENSHOT_HOLDINGS, createOpeningPortfolio, validateOpeningPortfolio, openingSummary, updateOpeningCash } from '../src/domain/openingPortfolio.js'

test('screenshot imports all 3 stocks and 6 ETF with exact quantities and available balances',()=>{
 const p=createOpeningPortfolio()
 assert.equal(p.holdings.length,9)
 assert.deepEqual(p.holdings.map(r=>r.quantity),[100,800,400,10000,14000,4000,3500,10500,4000])
 assert.deepEqual(p.holdings.map(r=>r.code),['300274','300682','600703','159609','159752','159770','159915','513330','588000'])
 assert.equal(p.holdings.filter(r=>r.type==='stock').length,3)
 for(const r of p.holdings){assert.equal(r.quantity,r.availableQuantity);assert.equal(r.acquiredDate,null)}
 assert.equal(p.snapshotDate,null);assert.equal(p.tradingEnabled,false)
 assert.equal(OPENING_PORTFOLIO_KEY,'qinghe.opening-portfolio.v1')
})
test('costs reconcile using screenshot market value/P&L, rather than rounded display cost',()=>{
 const p=createOpeningPortfolio(),sum=openingSummary(p)
 assert.equal(sum.marketValue,47246);assert.equal(sum.costBasis,62418.80);assert.equal(sum.historicalPnl,-15172.80)
 assert.equal(sum.simulationPnl,0);assert.equal(sum.cash,null);assert.equal(sum.totalAssets,null)
 const langxin=p.holdings.find(r=>r.code==='300682')
 assert.equal(langxin.displayedCost,10.478);assert.equal(langxin.costBasis,8382)
 const robot=p.holdings.find(r=>r.code==='159770')
 assert.equal(robot.snapshotPrice,.935);assert.equal(robot.displayedCost,.972);assert.equal(robot.costBasis,3888.97)
})
test('unknown cash is not silently zero or demonstration cash; explicit confirmation changes only capital',()=>{
 const p=createOpeningPortfolio(),confirmed=updateOpeningCash(p,1234.56)
 const sum=openingSummary(confirmed)
 assert.equal(sum.totalAssets,48480.56);assert.equal(sum.cashConfirmed,true)
 assert.equal(sum.historicalPnl,-15172.80);assert.equal(sum.simulationPnl,0)
 assert.equal(p.cash,null);assert.deepEqual(confirmed.holdings,p.holdings)
 assert.equal(openingSummary(updateOpeningCash(p,0)).totalAssets,47246)
 for(const bad of [null,'',NaN,Infinity,-1,1.001,1e11])assert.throws(()=>updateOpeningCash(p,bad))
})
test('snapshot serialization restores exactly and does not alter baseline source rows',()=>{
 const p=createOpeningPortfolio(),copy=JSON.parse(JSON.stringify(p))
 assert.equal(validateOpeningPortfolio(copy),true)
 assert.deepEqual(openingSummary(copy),openingSummary(p))
 p.holdings[0].quantity=1
 assert.equal(SCREENSHOT_HOLDINGS[0].quantity,100)
 assert.throws(()=>validateOpeningPortfolio(p))
})
test('reject duplicate, missing positions, forged cash, unknown date or trading permission',()=>{
 for(const modify of [p=>p.holdings.push(p.holdings[0]),p=>p.holdings[1].code=p.holdings[0].code,p=>p.holdings.pop(),p=>p.cash=100000,p=>p.snapshotDate='2026-12-17',p=>p.tradingEnabled=true,p=>p.holdings[0].acquiredDate='2020-01-01',p=>p.holdings[0].costBasis=1]){
  const p=createOpeningPortfolio();modify(p);assert.throws(()=>validateOpeningPortfolio(p))
 }
})
