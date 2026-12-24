import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchQuotes } from './quoteClient.js'

test('quote client requests loopback adapter and normalizes response', async () => {
  const original = globalThis.fetch
  let called
  globalThis.fetch = async (url, options) => {
    called = { url: String(url), options }
    return new Response(JSON.stringify({ ok: true, source: 'tencent-qt', fetchedAt: '2026-12-17T02:00:00.000Z', quotes: {
      '000001': { code: '000001', name: '平安银行', timestamp: '2026-12-17T02:00:00+08:00', price: 10, prevClose: 9.9, change: .1, changePct: 1.01, volume: 100, amount: 1000 }
    }}), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const result = await fetchQuotes(['000001'], { baseUrl: 'http://127.0.0.1:8765', timeoutMs: 1000 })
    assert.equal(result.ok, true)
    assert.equal(result.quotes[0].code, '000001')
    assert.equal(result.quotes[0].price, 10)
    assert.equal(result.quotes[0].timestamp, '2026-12-17T02:00:00+08:00')
    assert.match(called.url, /127\.0\.0\.1:8765\/quote\?codes=000001/)
    assert.equal(called.options.credentials, 'omit')
  } finally { globalThis.fetch = original }
})

test('quote client rejects public/non-loopback URLs and does not fetch', async () => {
  const original = globalThis.fetch; let called = false; globalThis.fetch = async () => { called = true; throw new Error('must not call') }
  try {
    const result = await fetchQuotes(['000001'], { baseUrl: 'https://example.com/quote' })
    assert.equal(result.ok, false); assert.equal(result.error.code, 'NON_LOOPBACK_URL'); assert.equal(called, false)
  } finally { globalThis.fetch = original }
})

test('quote client does not silently strip the wrong stock or ETF market',async()=>{
 const original=globalThis.fetch;let calls=0
 globalThis.fetch=async()=>{calls++;throw new Error('must not fetch')}
 try {
  for(const bad of ['sh000001','000001.SH','sz600519','sz513330','sh159609','SH159915.SZ'])assert.equal((await fetchQuotes([bad])).error.code,'INVALID_CODE')
  assert.equal(calls,0)
 }finally{globalThis.fetch=original}
})
test('quote client accepts all six screenshot ETF codes and preserves three-decimal prices',async()=>{
 const original=globalThis.fetch
 globalThis.fetch=async()=>new Response(JSON.stringify({ok:true,source:'tencent-qt',fetchedAt:new Date().toISOString(),quotes:{'159609':{code:'159609',name:'光伏ETF浦银',timestamp:new Date().toISOString(),price:.384,prevClose:.385,volume:100,amount:38.4}}}),{status:200})
 try{
  const result=await fetchQuotes(['SZ159609','SZ159752','SZ159770','159915.SZ','SH513330','SH588000'])
  assert.equal(result.ok,true);assert.equal(result.quotes.length,6);assert.equal(result.quotes[0].price,.384)
  assert.equal(result.quotes[4].code,'513330');assert.equal(result.quotes[4].status,'error')
 }finally{globalThis.fetch=original}
})
