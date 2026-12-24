import test from 'node:test'
import assert from 'node:assert/strict'
import { createAccount, seedPosition, submitOrder, advanceAccount, availableCash, getPosition, getSellableQuantity, cancelOrder, assertAccount, accountEquity } from '../src/domain/account.js'
const instrument = { code:'000001',name:'平安银行',board:'MAIN' }
const config = {slippageBps:0}
const submit = (a, side, quantity, price=10) => submitOrder(a,{side,quantity,price},{date:'2026-12-14',instrument,close:10,config})
const market = (date='2026-12-15',open=10,volume=100000,overrides={}) => ({date,config,markets:{'000001':{instrument,previous:{date:'2026-12-14',close:10},bar:{date,open,close:10,high:Math.max(open,10.5),low:Math.min(open,9.5),volume,...overrides}}}})

test('account starts empty; seed is contributed market capital not a cash purchase',()=>{
 const a=seedPosition(createAccount(),{code:'000001',quantity:150,cost:8,acquiredDate:'2026-12-11'},{date:'2026-12-14',price:10})
 assert.equal(a.cash,100000);assert.equal(a.startingCapital,101500);assert.equal(a.positions[0].costBasis,1200)
 assert.equal(accountEquity(a,{'000001':10}),101500)
 assert.equal(getSellableQuantity(getPosition(a,'000001'),'2026-12-14'),150)
 assert.equal(assertAccount(a),true)
 assert.throws(()=>accountEquity(a,{}),/缺少.*估值/)
})
test('buy commission + transfer reserved; cancellation releases exactly',()=>{
 const a=submit(createAccount(10000),'buy',100)
 assert.equal(a.cash,10000);assert.equal(availableCash(a,config),8994.99)
 const b=cancelOrder(a,a.orders[0].id)
 assert.equal(availableCash(b,config),10000);assert.equal(b.orders[0].status,'cancelled')
 assert.equal(a.orders[0].status,'pending','input is immutable')
})
test('reject invalid lots, insufficient cash and T+1; reject duplicate sell freeze',()=>{
 assert.throws(()=>submit(createAccount(),'buy',101),/100/)
 assert.throws(()=>submit(createAccount(1000),'buy',100),/现金不足/)
 assert.throws(()=>submit(createAccount(),'sell',100),/可卖数量/)
 const a=seedPosition(createAccount(),{code:'000001',quantity:100,cost:10,acquiredDate:'2026-12-11'},{date:'2026-12-14',price:10})
 const b=submit(a,'sell',100)
 assert.throws(()=>submit(b,'sell',100),/可卖数量/)
})
test('buy fills once on following open, debits fees and locks same-day shares',()=>{
 const a=submit(createAccount(10000),'buy',100)
 const b=advanceAccount(a,market())
 assert.equal(b.trades.length,1);assert.equal(b.cash,8994.99);assert.equal(b.positions[0].costBasis,1005.01)
 assert.equal(b.orders[0].status,'filled');assert.equal(b.trades[0].orderId,a.orders[0].id)
 assert.equal(getSellableQuantity(getPosition(b,'000001'),'2026-12-15'),0)
 assert.equal(getSellableQuantity(getPosition(b,'000001'),'2026-12-16'),100)
 assert.equal(assertAccount(b),true)
 const c=advanceAccount(b,market('2026-12-16'))
 assert.equal(c.trades.length,1,'replaying cannot fill old order twice')
})
test('sell debits cost basis, tax and fees; cash/position reconcile',()=>{
 const a=seedPosition(createAccount(10000),{code:'000001',quantity:200,cost:8,acquiredDate:'2026-12-11'},{date:'2026-12-14',price:10})
 const b=advanceAccount(submit(a,'sell',100),market())
 assert.equal(b.positions[0].quantity,100);assert.equal(b.positions[0].costBasis,800)
 assert.equal(b.cash,10994.49);assert.equal(b.realizedPnl,194.49)
 assert.equal(b.trades[0].stampDuty,.5);assert.equal(b.trades[0].fees,5.51)
 assert.equal(b.positions[0].lots[0].quantity,100)
 assert.equal(assertAccount(b),true)
})
test('nonmarketable, no volume, and open-at-limit expire instead of fictional fills',()=>{
 for(const params of [market('2026-12-15',10.2),market('2026-12-15',10,0),market('2026-12-15',11)]) {
  const a=submit(createAccount(10000),'buy',100)
  const b=advanceAccount(a,params)
  assert.equal(b.trades.length,0);assert.equal(b.orders[0].status,'expired');assert.equal(b.cash,10000)
  assert.equal(availableCash(b,config),10000)
 }
})
test('two buy reservations are honored and account remains nonnegative',()=>{
 let a=createAccount(2011)
 a=submit(a,'buy',100);a=submit(a,'buy',100)
 assert.throws(()=>submit(a,'buy',100),/现金不足/)
 const b=advanceAccount(a,market())
 assert.equal(b.trades.length,2);assert.equal(b.cash,.98);assert.equal(b.positions[0].quantity,200)
 assert.equal(assertAccount(b),true)
})
test('opening positions cannot be silently injected after trading started',()=>{
 const a=submit(createAccount(),'buy',100)
 assert.throws(()=>seedPosition(a,{code:'000001',quantity:100,cost:10,acquiredDate:'2026-12-11'},{date:'2026-12-14',price:10}),/已有交易/)
})
test('advancement rejects missing position quotes instead of recording a zero mark',()=>{
 const a=seedPosition(createAccount(),{code:'000001',quantity:100,cost:10,acquiredDate:'2026-12-11'},{date:'2026-12-14',price:10})
 assert.throws(()=>advanceAccount(a,{date:'2026-12-15',markets:{}}),/缺少 000001 的行情/)
 assert.equal(a.orders.length,0);assert.equal(a.history.length,0)
})
test('slippage outside daily OHLC range expires rather than creating impossible fills',()=>{
 const a=submit(createAccount(10000),'buy',100,10.5)
 const {markets,...params}=market('2026-12-15',10)
 markets['000001'].bar={date:'2026-12-15',open:10,high:10,low:10,close:10,volume:100000}
 const b=advanceAccount(a,{...params,markets,config:{slippageBps:5}})
 assert.equal(b.trades.length,0);assert.equal(b.orders[0].status,'expired');assert.equal(b.cash,10000)
})
test('advancement rejects mismatched, duplicate, and backwards bar dates atomically',()=>{
 const a=submit(createAccount(10000),'buy',100)
 for(const scenario of [
  {date:'2026-12-15',markets:{'000001':{instrument,previous:{date:'2026-12-14',close:10},bar:{...market().markets['000001'].bar,date:'2026-12-16'}}}},
  {date:'2026-12-13',markets:market('2026-12-13').markets},
 ]) {
  assert.throws(()=>advanceAccount(a,scenario))
  assert.equal(a.orders[0].status,'pending');assert.equal(a.cash,10000)
 }
})
test('suspension metadata is propagated to order validation',()=>{
 const a=submit(createAccount(10000),'buy',100)
 const {markets,...params}=market()
 markets['000001'].instrument={...instrument,isSuspended:true}
 const b=advanceAccount(a,{...params,markets})
 assert.equal(b.trades.length,0);assert.equal(b.orders[0].status,'expired');assert.match(b.orders[0].message,/停牌/)
})
test('duplicate same-day valuation cannot expire or release a newly submitted order',()=>{
 const base=createAccount(10000);base.history=[{date:'2026-12-14',equity:10000}]
 const a=submit(base,'buy',100)
 const same={date:'2026-12-14',markets:market('2026-12-14').markets}
 assert.throws(()=>advanceAccount(a,same),/严格晚于/)
 assert.equal(a.orders[0].status,'pending');assert.equal(availableCash(a,config),8994.99)
})
