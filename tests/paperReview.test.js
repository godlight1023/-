import test from 'node:test'
import assert from 'node:assert/strict'
import { createOpeningPortfolio } from '../src/domain/openingPortfolio.js'
import { createPaperPortfolio, runDailyPaperStrategy } from '../src/domain/paperPortfolio.js'
import { buildPaperReview } from '../tools/paper_review.mjs'

function fixture() {
  const opening = createOpeningPortfolio(), date = '2026-12-18'
  const quotes = opening.holdings.map(p=>({code:p.code,price:p.snapshotPrice,volume:100000,status:'fresh',stale:false,error:null,timestamp:`${date}T10:00:00+08:00`}))
  const history = Object.fromEntries(quotes.map(q=>[q.code,{code:q.code,signalOnly:true,priceBasis:'qfq-indicator-only',bars:Array.from({length:30},(_,i)=>({date:new Date(Date.UTC(2026,9,i+1)).toISOString().slice(0,10),open:q.price,high:q.price,low:q.price,close:q.price}))}]))
  return { quotes, history, account:createPaperPortfolio(opening,quotes,history,{startedAt:`${date}T10:00:00+08:00`}) }
}
test('review never fabricates PnL or trades before account/report creation',()=>{
  assert.equal(buildPaperReview(null).state,'awaiting-baseline')
  const {account}=fixture(), review=buildPaperReview(account)
  assert.equal(review.pnlSinceStart,null);assert.equal(review.markedEquity,null);assert.equal(review.reports,0)
})
test('review reconciles observed reports, trades and fees without mutating the ledger',()=>{
  const {account,quotes,history}=fixture()
  const next=runDailyPaperStrategy(account,quotes,history,{runAt:'2026-12-18T10:00:00+08:00'})
  const frozen=JSON.stringify(next),review=buildPaperReview(next)
  assert.equal(review.state,'review-ready');assert.equal(review.reports,1)
  assert.equal(review.markedEquity,next.reports[0].equity)
  assert.equal(review.pnlSinceStart,next.reports[0].pnlSinceStart)
  assert.equal(review.fees,next.trades.reduce((s,t)=>s+t.fees,0))
  assert.ok(Math.abs(review.observedReportMaxDrawdownPct - Math.max(0,(next.startingEquity-next.reports[0].equity)/next.startingEquity*100)) < 1e-9)
  assert.equal(JSON.stringify(next),frozen)
  assert.match(review.nextSteps[0],/不足20份/)
})
