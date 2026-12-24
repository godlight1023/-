import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_STALE_AGE_MS,
  normalizeQuote,
  normalizeQuotes,
  parseEastmoneyResponse,
  parseSinaResponse,
  parseTencentResponse,
} from './quoteNormalizer.js'

const NOW = Date.parse('2026-12-17T02:00:00.000Z') // 10:00 Beijing

test('Tencent parser treats field 30 as Beijing time, vol as lots, amount as ten-thousand yuan', () => {
  const fields = Array(40).fill('')
  fields[0] = '1' // exchange marker, not market status
  fields[1] = '平安银行'
  fields[3] = '10.50'
  fields[4] = '10.00'
  fields[5] = '10.10'
  fields[6] = '1234'
  fields[30] = '20261217100000'
  fields[31] = '0.50'
  fields[32] = '5.00'
  fields[33] = '10.60'
  fields[34] = '9.90'
  fields[37] = '88.8'
  const result = parseTencentResponse(`v_sz000001="${fields.join('~')}";`, { nowMs: NOW })['000001']
  assert.equal(result.timestamp, '2026-12-17T10:00:00+08:00')
  assert.equal(result.rawTimestamp, '20261217100000')
  assert.equal(result.volume, 123400)
  assert.equal(result.amount, 888000)
  assert.equal(result.change, 0.5)
  assert.equal(result.changePct, 5)
  assert.equal(result.status, 'fresh')
  assert.equal(result.sessionHint, 'within-configured-window')
})

test('market marker is not copied into status', () => {
  const quote = normalizeQuote({
    code: '000001', source: 'tencent-qt', marketStatus: '1',
    timestamp: '2026-12-17T02:00:00.000Z', price: 10, prevClose: 10,
  }, { nowMs: NOW })
  assert.equal(quote.status, 'fresh')
  assert.notEqual(quote.status, '1')
})

test('Sina minimum parser returns yuan/share units and derived changes', () => {
  const fields = Array(32).fill('')
  fields[0] = '平安银行'; fields[1] = '10.10'; fields[2] = '10.00'; fields[3] = '10.50'
  fields[4] = '10.60'; fields[5] = '9.90'; fields[8] = '20000'; fields[9] = '210000'
  fields[30] = '2026-12-17'; fields[31] = '10:00:00'
  const quote = parseSinaResponse(`var hq_str_sz000001="${fields.join(',')}";`, { nowMs: NOW })['000001']
  assert.equal(quote.price, 10.5)
  assert.equal(quote.volume, 20000)
  assert.equal(quote.amount, 210000)
  assert.equal(quote.timestamp, '2026-12-17T10:00:00+08:00')
  assert.equal(quote.change, 0.5)
  assert.equal(quote.changePct, 5)
})

test('Eastmoney f-fields are scaled to price/yuan snapshot values', () => {
  const quote = parseEastmoneyResponse({ data: {
    f57: '000001', f58: '平安银行', f43: 1050, f60: 1000,
    f46: 1010, f44: 1060, f45: 990, f169: 50, f170: 500,
    f47: 200, f48: 210000, timestamp: '2026-12-17T02:00:00Z',
  } }, { nowMs: NOW })['000001']
  assert.equal(quote.price, 10.5)
  assert.equal(quote.prevClose, 10)
  assert.equal(quote.high, 10.6)
  assert.equal(quote.volume, 20000)
  assert.equal(quote.amount, 210000)
  assert.equal(quote.changePct, 5)
})

test('adapter quote objects can be normalized and stale state can be recalculated', () => {
  const raw = {
    code: 'SZ000001', source: 'tencent-qt', name: '平安银行',
    timestamp: '2026-12-17T01:55:00Z', rawTimestamp: '20261217095500',
    price: 10, prevClose: 10, open: 10, high: 10.1, low: 9.9,
    volume: 10000, amount: 100000, volumeUnit: 'share', amountUnit: 'yuan',
  }
  const quote = normalizeQuote(raw, { nowMs: NOW })
  assert.equal(quote.code, '000001')
  assert.equal(quote.ageMs, 300000)
  assert.equal(quote.stale, true)
  assert.equal(quote.status, 'stale')
  assert.equal(quote.timestamp, '2026-12-17T09:55:00+08:00')
  const refreshed = normalizeQuote(raw, { nowMs: NOW, staleAgeMs: 600000 })
  assert.equal(refreshed.stale, false)
  assert.equal(refreshed.status, 'fresh')
})

test('NaN and negative prices are rejected; negative change is allowed', () => {
  const quote = normalizeQuote({ code: '600519', source: 'tencent-qt', price: 'NaN', prevClose: -1, change: -0.5 })
  assert.equal(quote.status, 'error')
  assert.match(quote.error, /price must be a positive/)
  assert.match(quote.error, /prevClose must be a non-negative/)
})

test('default stale age and configurable session windows are explicit', () => {
  assert.equal(DEFAULT_STALE_AGE_MS, 120000)
  const quote = normalizeQuote({ code: '000001', price: 10, prevClose: 10, timestamp: '2026-12-17T02:00:00Z' }, {
    nowMs: NOW,
    staleAgeMs: 120000,
    tradingWindows: [['10:00', '10:01']],
  })
  assert.equal(quote.isTradingWindow, true)
  assert.equal(quote.sessionHint, 'within-configured-window')
})

test('normalizeQuotes accepts adapter object maps and preserves per-code errors', () => {
  const quotes = normalizeQuotes({
    '000001': { source: 'tencent-qt', price: 10, prevClose: 10, timestamp: '2026-12-17T02:00:00Z' },
    '600519': { source: 'tencent-qt', error: 'code missing from response' },
  }, { nowMs: NOW })
  assert.equal(quotes.length, 2)
  assert.equal(quotes[0].code, '000001')
  assert.equal(quotes[1].status, 'error')
  assert.equal(quotes[1].error, 'code missing from response')
})


import { fetchQuotes } from './quoteClient.js'

const sample = (overrides = {}) => ({
  code: '000001', source: 'tencent-qt', name: '平安银行',
  timestamp: '2026-12-17T10:00:00+08:00', price: 10.5, prevClose: 10,
  open: 10, high: 10.6, low: 9.9, volume: 1000, amount: 10500, ...overrides,
})
const envelope = (quotes, overrides = {}) => ({
  ok: true, source: 'tencent-qt', fetchedAt: '2026-12-17T02:00:00Z', quotes, ...overrides,
})
const jsonResponse = (payload, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => payload })

for (const [input, expected] of [
  ['20261217100000', '2026-12-17T10:00:00+08:00'],
  ['2026-12-17 10:00:00', '2026-12-17T10:00:00+08:00'],
  ['2026-12-17T02:00:00Z', '2026-12-17T10:00:00+08:00'],
  ['2026-12-17T02:00:00.123Z', '2026-12-17T10:00:00.123+08:00'],
  ['2026-12-16T21:00:00-05:00', '2026-12-17T10:00:00+08:00'],
  [NOW, '2026-12-17T10:00:00+08:00'],
  [NOW / 1000, '2026-12-17T10:00:00+08:00'],
]) {
  test(`timestamp normalizes without host timezone: ${input}`, () => {
    const quote = normalizeQuote(sample({ timestamp: input }), { nowMs: NOW })
    assert.equal(quote.timestamp, expected)
    assert.equal(quote.error, null)
  })
}

for (const input of [undefined, '', 'bad', '20260230095500', '2026-02-30T10:00:00Z', '2026-12-17', '2026-12-17T25:00:00Z', '2026-12-17T10:00:00+25:00', NaN, Infinity, 1e300]) {
  test(`invalid/missing timestamp fails closed: ${String(input)}`, () => {
    const quote = normalizeQuote(sample({ timestamp: input }), { nowMs: NOW })
    assert.equal(quote.timestamp, null)
    assert.equal(quote.status, 'error')
    assert.equal(quote.stale, true)
    assert.match(quote.error, /timestamp/)
  })
}

test('Tencent raw timestamp overrides a legacy adapter timestamp mislabeled as UTC', () => {
  const quote = normalizeQuote(sample({ timestamp: '2026-12-17T10:00:00Z', rawTimestamp: '20261217100000' }), { nowMs: NOW })
  assert.equal(quote.timestamp, '2026-12-17T10:00:00+08:00')
  assert.equal(quote.ageMs, 0)
  assert.equal(quote.status, 'fresh')
})

test('future timestamp beyond tolerance is an error, not fresh with clamped age', () => {
  const quote = normalizeQuote(sample({ timestamp: '2026-12-17T10:02:00+08:00' }), { nowMs: NOW })
  assert.equal(quote.status, 'error')
  assert.match(quote.error, /future/)
  assert.equal(quote.stale, true)
})

test('stale boundary, future tolerance and re-aging are configurable', () => {
  const atBoundary = normalizeQuote(sample(), { nowMs: NOW + 120000 })
  assert.equal(atBoundary.stale, false)
  const later = normalizeQuote(atBoundary, { nowMs: NOW + 120001 })
  assert.equal(later.status, 'stale')
  assert.equal(later.ageMs, 120001)
  const tolerant = normalizeQuote(sample({ timestamp: '2026-12-17T10:01:00+08:00' }), { nowMs: NOW })
  assert.equal(tolerant.status, 'fresh')
  const strict = normalizeQuote(sample({ timestamp: '2026-12-17T10:01:00+08:00' }), { nowMs: NOW, futureToleranceMs: 0 })
  assert.equal(strict.status, 'error')
})

test('unknown age is explicitly unknown/stale, regardless of provider stale:false', () => {
  const quote = normalizeQuote(sample({ stale: false }))
  assert.equal(quote.ageMs, null)
  assert.equal(quote.status, 'unknown')
  assert.equal(quote.stale, true)
  assert.equal(normalizeQuote(sample({ ageMs: 180000 })).status, 'stale')
})

test('invalid age configuration fails closed', () => {
  for (const options of [{ staleAgeMs: -1 }, { staleAgeMs: '120000' }, { nowMs: NaN }, { futureToleranceMs: -1 }]) {
    assert.equal(normalizeQuote(sample(), { nowMs: NOW, ...options }).status, 'error')
  }
})

for (const [wallTime, inside] of [['09:14:59', false], ['09:15:00', true], ['11:35:59', true], ['11:36:00', false], ['12:00:00', false], ['13:00:00', true], ['15:05:59', true], ['15:06:00', false]]) {
  test(`configured Beijing window hint at ${wallTime}`, () => {
    const quote = normalizeQuote(sample({ timestamp: `2026-12-17T${wallTime}+08:00` }))
    assert.equal(quote.isTradingWindow, inside)
  })
}

test('session hint uses caller nowMs, not an old quote, and only approximates weekdays', () => {
  const quote = normalizeQuote(sample(), { nowMs: Date.parse('2026-12-17T12:00:00+08:00') })
  assert.equal(quote.isTradingWindow, false)
  assert.equal(quote.status, 'stale')
  const weekend = sample({ timestamp: '2026-12-19T10:00:00+08:00' })
  assert.equal(normalizeQuote(weekend).isTradingWindow, false)
  assert.equal(normalizeQuote(weekend, { tradingWeekdays: [6] }).isTradingWindow, true)
  assert.equal(normalizeQuote(sample(), { tradingWindows: [['09:99', '15:00']] }).isTradingWindow, null)
  assert.equal(normalizeQuote(sample(), { tradingWindows: [] }).isTradingWindow, false)
})

test('invalid prices/volumes cannot leak NaN/Infinity; zero last price is unavailable', () => {
  for (const value of [NaN, Infinity, -1, 0, 'NaN', 'Infinity', '', false, {}, '0x10']) {
    const quote = normalizeQuote(sample({ price: value }), { nowMs: NOW })
    assert.equal(quote.price, null)
    assert.equal(quote.status, 'error')
    assert.equal(quote.stale, true)
  }
  for (const key of ['volume', 'amount', 'high', 'low', 'open']) {
    const quote = normalizeQuote(sample({ [key]: -1 }), { nowMs: NOW })
    assert.equal(quote[key], null)
    assert.equal(quote.status, 'error')
  }
  const negativeChange = normalizeQuote(sample({ price: 9 }), { nowMs: NOW })
  assert.equal(negativeChange.change, -1)
  assert.equal(negativeChange.changePct, -10)
})

test('already normalized quotes do not double-convert shares/yuan', () => {
  const quote = normalizeQuote(sample({ volume: 123400, amount: 888000 }), { nowMs: NOW })
  const again = normalizeQuote(quote, { nowMs: NOW + 10 })
  assert.equal(again.volume, 123400)
  assert.equal(again.amount, 888000)
  assert.equal(again.ageMs, 10)
})

test('Tencent truncated response never treats field36 as amount', () => {
  const fields = Array(37).fill('0')
  fields[36] = '999999'
  const quote = parseTencentResponse(`v_sz000001="${fields.join('~')}";`, { nowMs: NOW })['000001']
  assert.equal(quote.status, 'error')
  assert.equal(quote.amount, null)
  assert.match(quote.error, /field 37/)
})

test('Eastmoney JSONP supports f59 precision, f86 epoch timestamp, lots -> shares', () => {
  const quote = parseEastmoneyResponse(`callback(${JSON.stringify({ data: {
    f57: '000001', f58: '测试', f59: 3, f43: 10500, f60: 10000,
    f47: 123, f48: 8888, f86: NOW / 1000,
  } })});`, { nowMs: NOW })['000001']
  assert.equal(quote.price, 10.5)
  assert.equal(quote.volume, 12300)
  assert.equal(quote.amount, 8888)
  assert.equal(quote.timestamp, '2026-12-17T10:00:00+08:00')
  assert.equal(quote.status, 'fresh')
  assert.equal(normalizeQuote({ data: { f57: '000001', f43: '-', f86: NOW / 1000 } }, { nowMs: NOW }).status, 'error')
  assert.deepEqual(parseEastmoneyResponse('callback(notJson);'), {})
})

test('pure functions preserve frozen objects/options and deterministic outputs', () => {
  const raw = Object.freeze(sample())
  const options = Object.freeze({ nowMs: NOW, tradingWindows: Object.freeze([Object.freeze(['09:15', '11:35'])]) })
  const before = JSON.stringify(raw)
  assert.deepEqual(normalizeQuote(raw, options), normalizeQuote(raw, options))
  const mapping = Object.freeze({ '000001': raw })
  assert.equal(normalizeQuotes(mapping, options)[0].status, 'fresh')
  assert.equal(JSON.stringify(raw), before)
  assert.equal(normalizeQuotes({ '600519': sample() }, options)[0].status, 'error')
  assert.equal(normalizeQuote(null).status, 'error')
})

test('client converts adapter map into requested order and normalizes with actual client time', async t => {
  t.mock.method(Date, 'now', () => NOW)
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls++
    const parsed = new URL(url)
    assert.equal(parsed.origin, 'http://127.0.0.1:8765')
    assert.equal(parsed.pathname, '/quote')
    assert.equal(parsed.searchParams.get('codes'), '600519,000001')
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'omit')
    assert.equal(init.cache, 'no-store')
    assert.equal(init.signal instanceof AbortSignal, true)
    return jsonResponse(envelope({ '000001': sample(), '600519': sample({ code: '600519' }) }))
  })
  const result = await fetchQuotes(['SH600519', '000001.SZ', 'SH600519'])
  assert.equal(calls, 1)
  assert.equal(result.ok, true)
  assert.equal(result.source, 'tencent-qt')
  assert.equal(result.fetchedAt, '2026-12-17T02:00:00.000Z')
  assert.deepEqual(result.quotes.map(quote => quote.code), ['600519', '000001'])
  assert.equal(result.quotes[0].status, 'fresh')
})

test('client accepts array response; missing/duplicate quotes become per-code errors', async t => {
  t.mock.method(Date, 'now', () => NOW)
  t.mock.method(globalThis, 'fetch', async () => jsonResponse(envelope([sample(), sample(), sample({ code: '600000' })])))
  const result = await fetchQuotes(['000001', '600519'])
  assert.equal(result.ok, true)
  assert.equal(result.quotes.length, 2)
  assert.match(result.quotes[0].error, /duplicate/)
  assert.match(result.quotes[1].error, /missing/)
})

test('client preserves provider per-symbol errors without treating the envelope as failed', async t => {
  t.mock.method(globalThis, 'fetch', async () => jsonResponse(envelope({ '000001': { code: '000001', error: 'no quote' } })))
  const result = await fetchQuotes(['000001'])
  assert.equal(result.ok, true)
  assert.equal(result.quotes[0].status, 'error')
  assert.equal(result.quotes[0].error, 'no quote')
})

test('client rejects remote/credential URLs, invalid codes/timeouts/signals without any request', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('must not fetch') })
  for (const baseUrl of ['https://qt.gtimg.cn', 'http://localhost.evil.com', 'http://127.0.0.1.evil.com', 'http://127.0.0.1@evil.com', 'http://user:password@127.0.0.1', 'file:///quote', 'not a url']) {
    assert.equal((await fetchQuotes(['000001'], { baseUrl })).ok, false)
  }
  for (const codes of [[], undefined, [1], ['wrong'], ['000001&x=1'], Array.from({ length: 31 }, (_, i) => String(600000 + i))]) {
    assert.equal((await fetchQuotes(codes)).ok, false)
  }
  for (const timeoutMs of [0, -1, NaN, Infinity, '100', 0.5, 2147483648]) {
    assert.equal((await fetchQuotes(['000001'], { timeoutMs })).error.code, 'INVALID_TIMEOUT')
  }
  assert.equal((await fetchQuotes(['000001'], { signal: {} })).error.code, 'INVALID_SIGNAL')
  assert.equal(calls, 0)
})

test('client supports explicit /quote URL, localhost/IPv6 and safe path base', async t => {
  const seen = []
  t.mock.method(globalThis, 'fetch', async url => { seen.push(new URL(url)); return jsonResponse(envelope({})) })
  await fetchQuotes(['000001'], { baseUrl: 'http://localhost:8765/quote?old=1#anchor' })
  await fetchQuotes(['000001'], { baseUrl: 'http://[::1]:8765' })
  await fetchQuotes(['000001'], { baseUrl: 'http://127.0.0.1:8765/api/' })
  assert.deepEqual(seen.map(url => url.pathname), ['/quote', '/quote', '/api/quote'])
  assert.equal(seen[0].searchParams.has('old'), false)
  assert.equal(seen[0].hash, '')
})

test('HTTP and adapter errors return structured failures with no retries', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { calls++; return jsonResponse(envelope(null, { ok: false, error: 'upstream unavailable' }), 502) })
  const result = await fetchQuotes(['000001'])
  assert.equal(calls, 1)
  assert.equal(result.ok, false)
  assert.deepEqual(result.quotes, [])
  assert.equal(result.error.code, 'ADAPTER_HTTP_ERROR')
  assert.equal(result.error.message, 'upstream unavailable')
  assert.equal(result.error.details.httpStatus, 502)
})

test('adapter ok:false over HTTP200 is ADAPTER_ERROR; network failure is NETWORK_ERROR', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => jsonResponse(envelope(null, { ok: false, error: { message: 'rate limited' } })))
  assert.equal((await fetchQuotes(['000001'])).error.code, 'ADAPTER_ERROR')
  fetchMock.mock.mockImplementation(async () => { throw new Error('offline') })
  const result = await fetchQuotes(['000001'])
  assert.equal(result.error.code, 'NETWORK_ERROR')
  assert.equal(result.error.message, 'offline')
})

test('invalid JSON and malformed success envelopes are failures, not empty fresh data', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad JSON') } }))
  assert.equal((await fetchQuotes(['000001'])).error.code, 'INVALID_JSON')
  for (const payload of [null, {}, { ok: true }, { ok: true, quotes: 'wrong' }]) {
    fetchMock.mock.mockImplementation(async () => jsonResponse(payload))
    assert.equal((await fetchQuotes(['000001'])).error.code, 'INVALID_RESPONSE')
  }
})

test('timeout covers response body and returns once even if transport ignores abort', async t => {
  let calls = 0; let transportSignal
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    calls++; transportSignal = init.signal
    return { ok: true, status: 200, json: () => new Promise(() => {}) }
  })
  const result = await fetchQuotes(['000001'], { timeoutMs: 15 })
  assert.equal(result.error.code, 'TIMEOUT')
  assert.equal(transportSignal.aborted, true)
  assert.equal(calls, 1)
})

test('pre-aborted signal never fetches; caller abort cancels one in-flight request', async t => {
  const before = new AbortController(); before.abort()
  let calls = 0; let transportSignal
  t.mock.method(globalThis, 'fetch', (_, init) => { calls++; transportSignal = init.signal; return new Promise(() => {}) })
  assert.equal((await fetchQuotes(['000001'], { signal: before.signal })).error.code, 'ABORTED')
  assert.equal(calls, 0)
  const controller = new AbortController()
  const pending = fetchQuotes(['000001'], { signal: controller.signal })
  controller.abort()
  const result = await pending
  assert.equal(result.error.code, 'ABORTED')
  assert.equal(calls, 1)
  assert.equal(transportSignal.aborted, true)
})

test('client does not replace missing or invalid adapter fetchedAt with current time', async t => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => jsonResponse(envelope({}, { fetchedAt: undefined })))
  for (const fetchedAt of [undefined, null, '', 'bad', '2026-12-17']) {
    fetchMock.mock.mockImplementation(async () => jsonResponse(envelope({}, { fetchedAt })))
    assert.equal((await fetchQuotes(['000001'])).fetchedAt, null)
  }
})

test('future quote has no displayable price', () => {
  const quote = normalizeQuote(sample({ timestamp: '2026-12-17T11:00:00+08:00' }), { nowMs: NOW })
  assert.equal(quote.price, null)
  assert.equal(quote.status, 'error')
  assert.equal(quote.stale, true)
})

test('Tencent amount prefers field35 yuan summary over field37 rounded ten-thousand yuan', () => {
  const fields = Array(40).fill('')
  fields[1] = '测试'; fields[3] = '10'; fields[4] = '10'; fields[6] = '100'
  fields[30] = '20261217100000'; fields[35] = '10/100/123456.78'; fields[37] = '12.35'
  const quote = parseTencentResponse(`v_sz000001="${fields.join('~')}";`, { nowMs: NOW })['000001']
  assert.equal(quote.amount, 123456.78)
  assert.equal(quote.volume, 10000)
})
