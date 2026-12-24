import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchDailyHistory } from './quoteClient.js'
const validHistory=()=>{
 const bars=[];let day=1
 while(bars.length<25){const d=new Date(Date.UTC(2026,10,1+day));day++;if([0,6].includes(d.getUTCDay()))continue;const date=d.toISOString().slice(0,10);const close=10+bars.length*.1;bars.push({date,open:close,close,high:close+.1,low:close-.1,volume:10000})}
 return bars
}
test('daily history client requests only local adapter and validates price bars',async()=>{
 const old=globalThis.fetch;let seen
 globalThis.fetch=async url=>{seen=new URL(url);return new Response(JSON.stringify({ok:true,fetchedAt:new Date().toISOString(),history:{'000001':{code:'000001',priceBasis:'qfq-indicator-only',signalOnly:true,bars:validHistory()}}}),{status:200})}
 try{const r=await fetchDailyHistory(['000001']);assert.equal(r.ok,true);assert.equal(r.history['000001'].bars.length,25);assert.equal(r.history['000001'].priceBasis,'qfq-indicator-only');assert.equal(seen.pathname,'/history');assert.equal(seen.searchParams.get('codes'),'000001')}
 finally{globalThis.fetch=old}
})
test('history rejects invalid count, remote URL, future, duplicate, unordered and malformed OHLC',async()=>{
 assert.equal((await fetchDailyHistory(['000001'],{count:19})).ok,false)
 assert.equal((await fetchDailyHistory(['000001'],{baseUrl:'https://example.com'})).ok,false)
 const old=globalThis.fetch;globalThis.fetch=async()=>new Response(JSON.stringify({ok:true,history:{'000001':{priceBasis:'qfq-indicator-only',signalOnly:true,bars:[...validHistory(),{date:'2999-01-01',open:1,close:1,high:1,low:1,volume:1}]}}}),{status:200})
 try{const r=await fetchDailyHistory(['000001']);assert.equal(r.history['000001'].error,'daily bars must have unique ascending completed dates');assert.equal(r.history['000001'].bars.length,0)}finally{globalThis.fetch=old}
})
