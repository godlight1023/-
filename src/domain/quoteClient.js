import { normalizeQuote, normalizeQuotes } from './quoteNormalizer.js'

export const DEFAULT_BASE_URL = 'http://127.0.0.1:8765'
export const DEFAULT_TIMEOUT_MS = 12_000
const SOURCE = 'tencent-qt'
const MAX_CODES = 30
const errorObject = (code, message, details) => ({ code, message, ...(details ? { details } : {}) })
const failure = (error, source = SOURCE, fetchedAt = new Date().toISOString()) => ({ ok: false, source, fetchedAt, quotes: [], error })

function inputCodes(codes) {
  const list = Array.isArray(codes) ? codes : typeof codes === 'string' ? codes.split(',') : []
  const result = []
  for (const raw of list) {
    if (typeof raw !== 'string') return { error: errorObject('INVALID_CODE', 'codes must be six-digit strings, not numbers') }
    const match = /^(?:(SH|SZ))?(\d{6})(?:\.(SH|SZ))?$/i.exec(raw.trim())
    if (!match) return { error: errorObject('INVALID_CODE', `invalid A-share code: ${raw}`) }
    const [,prefix,code,suffix] = match
    const expected = code.startsWith('6') || code === '513330' || code === '588000' ? 'SH' : 'SZ'
    if ((prefix && prefix.toUpperCase() !== expected) || (suffix && suffix.toUpperCase() !== expected)) return { error:errorObject('INVALID_CODE', `exchange does not match stock/ETF code: ${raw}`) }
    if (!result.includes(code)) result.push(code)
  }
  if (!result.length || result.length > MAX_CODES) return { error: errorObject('INVALID_CODES', `codes must contain 1-${MAX_CODES} distinct symbols`) }
  return { codes: result }
}

function endpoint(baseUrl, codes, route='quote') {
  let url
  try { url = new URL(baseUrl) } catch { return { error: errorObject('INVALID_BASE_URL', 'baseUrl must be an absolute local adapter URL') } }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return { error: errorObject('INVALID_BASE_URL', 'adapter URL requires HTTP(S), without credentials') }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname.toLowerCase())) return { error: errorObject('NON_LOOPBACK_URL', 'only a loopback adapter URL is allowed') }
  url.pathname = `${url.pathname.replace(/\/+$/, '').replace(/\/(?:quote|history)$/, '')}/${route}`
  url.search = ''; url.hash = ''
  url.searchParams.set('codes', codes.join(','))
  return { url }
}

function fetchedAtOf(value) {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/**
 * One read-only request, no automatic retries, cache fallback, or provider calls.
 * fetchQuotes(codes, { baseUrl='http://127.0.0.1:8765', signal,
 *   timeoutMs=12000 }={}) -> Promise<{ ok, source, fetchedAt, quotes, error? }>
 * ok describes the envelope; each quote can still have status:'error'.
 */
export async function fetchQuotes(codes, { baseUrl = DEFAULT_BASE_URL, signal, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const input = inputCodes(codes)
  if (input.error) return failure(input.error)
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) return failure(errorObject('INVALID_TIMEOUT', 'timeoutMs must be an integer from 1 to 2147483647'))
  const checked = endpoint(baseUrl, input.codes)
  if (checked.error) return failure(checked.error)
  if (signal && (typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) return failure(errorObject('INVALID_SIGNAL', 'signal must be an AbortSignal'))
  if (signal?.aborted) return failure(errorObject('ABORTED', 'quote request was aborted'))

  const controller = new AbortController()
  let timer; let rejectStop; let stopped = null
  const stopPromise = new Promise((_, reject) => { rejectStop = reject })
  const stop = code => {
    if (stopped) return
    stopped = code; controller.abort(); rejectStop(new Error(code))
  }
  const onAbort = () => stop('ABORTED')
  signal?.addEventListener('abort', onAbort, { once: true })
  timer = setTimeout(() => stop('TIMEOUT'), timeoutMs)
  try {
    const request = (async () => {
      const response = await globalThis.fetch(checked.url.href, {
        method: 'GET', signal: controller.signal, headers: { Accept: 'application/json' },
        redirect: 'error', credentials: 'omit', cache: 'no-store',
      })
      let payload
      try { payload = await response.json() } catch (error) {
        if (controller.signal.aborted) throw error
        return failure(errorObject('INVALID_JSON', 'adapter did not return JSON', { httpStatus: response.status }))
      }
      const source = typeof payload?.source === 'string' && payload.source ? payload.source : SOURCE
      const fetchedAt = fetchedAtOf(payload?.fetchedAt)
      if (!response.ok || payload?.ok === false) {
        const message = typeof payload?.error === 'string' ? payload.error : typeof payload?.error?.message === 'string' ? payload.error.message : `adapter HTTP ${response.status}`
        return failure(errorObject(response.ok ? 'ADAPTER_ERROR' : 'ADAPTER_HTTP_ERROR', message, { httpStatus: response.status }), source, fetchedAt)
      }
      if (payload?.ok !== true || !payload.quotes || typeof payload.quotes !== 'object') return failure(errorObject('INVALID_RESPONSE', 'adapter requires ok:true and a quotes object or array'), source, fetchedAt)
      const nowMs = Date.now()
      const quotes = normalizeQuotes(payload.quotes, { source, nowMs })
      const byCode = new Map(); const duplicateCodes = new Set()
      for (const quote of quotes) {
        if (byCode.has(quote.code)) duplicateCodes.add(quote.code)
        byCode.set(quote.code, quote)
      }
      return {
        ok: true, source, fetchedAt,
        // Keep requested order; never omit missing codes or inject unexpected ones.
        quotes: input.codes.map(code => duplicateCodes.has(code)
          ? normalizeQuote({ code, error: 'duplicate quote in adapter response' }, { source, nowMs })
          : byCode.get(code) ?? normalizeQuote({ code, error: 'code missing from adapter response' }, { source, nowMs })),
      }
    })()
    return await Promise.race([request, stopPromise])
  } catch (error) {
    if (stopped === 'TIMEOUT') return failure(errorObject('TIMEOUT', `adapter request exceeded ${timeoutMs} ms`))
    if (stopped === 'ABORTED' || signal?.aborted) return failure(errorObject('ABORTED', 'quote request was aborted'))
    return failure(errorObject('NETWORK_ERROR', error instanceof Error ? error.message : 'local adapter request failed'))
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}


function beijingToday() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit' }).formatToParts(new Date())
  const map = Object.fromEntries(parts.map(part=>[part.type,part.value]))
  return `${map.year}-${map.month}-${map.day}`
}

/** Fetch completed Tencent daily bars through the local read-only adapter. Bars are for indicators only. */
export async function fetchDailyHistory(codes,{baseUrl=DEFAULT_BASE_URL,count=30,signal,timeoutMs=DEFAULT_TIMEOUT_MS}={}) {
  const input=inputCodes(codes)
  if(input.error)return failure(input.error,'tencent-kline')
  if(!Number.isInteger(count)||count<20||count>60)return failure(errorObject('INVALID_COUNT','count must be an integer from 20 to 60'),'tencent-kline')
  if(!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>2147483647)return failure(errorObject('INVALID_TIMEOUT','timeoutMs is invalid'),'tencent-kline')
  const checked=endpoint(baseUrl,input.codes,'history')
  if(checked.error)return failure(checked.error,'tencent-kline')
  if(signal&&(typeof signal.aborted!=='boolean'||typeof signal.addEventListener!=='function'||typeof signal.removeEventListener!=='function'))return failure(errorObject('INVALID_SIGNAL','signal must be an AbortSignal'),'tencent-kline')
  if(signal?.aborted)return failure(errorObject('ABORTED','history request was aborted'),'tencent-kline')
  checked.url.searchParams.set('count',String(count))
  const controller=new AbortController();let timer;let stopReason=null;let rejectStop
  const stopPromise=new Promise((_,reject)=>{rejectStop=reject})
  const stop=reason=>{if(stopReason)return;stopReason=reason;controller.abort();rejectStop(new Error(reason))}
  const onAbort=()=>stop('ABORTED')
  signal?.addEventListener('abort',onAbort,{once:true});timer=setTimeout(()=>stop('TIMEOUT'),timeoutMs)
  try {
    const request=(async()=>{
      const response=await globalThis.fetch(checked.url.href,{method:'GET',signal:controller.signal,headers:{Accept:'application/json'},redirect:'error',credentials:'omit',cache:'no-store'})
      let payload
      try{payload=await response.json()}catch(error){if(controller.signal.aborted)throw error;return failure(errorObject('INVALID_JSON','history adapter returned invalid JSON',{httpStatus:response.status}),'tencent-kline')}
      const fetchedAt=fetchedAtOf(payload?.fetchedAt)
      if(!response.ok||payload?.ok!==true||!payload.history||typeof payload.history!=='object'){
        const message=typeof payload?.error==='string'?payload.error:`history adapter HTTP ${response.status}`
        return failure(errorObject(response.ok?'ADAPTER_ERROR':'ADAPTER_HTTP_ERROR',message,{httpStatus:response.status}),'tencent-kline',fetchedAt||new Date().toISOString())
      }
      const today=beijingToday(), result={}
      for(const code of input.codes){
        const item=payload.history[code]
        const error=item?.error || (!Array.isArray(item?.bars)?'history missing from adapter':'')
        if(error){result[code]={code,bars:[],source:'tencent-kline',priceBasis:item?.priceBasis||null,signalOnly:true,error};continue}
        const bars=[];let previous='';let invalid=''
        for(const bar of item.bars){
          const date=typeof bar?.date==='string'?bar.date:''
          const values=['open','high','low','close'].map(key=>bar?.[key])
          if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||date<=previous||date>=today){invalid='daily bars must have unique ascending completed dates';break}
          const parsed=new Date(`${date}T00:00:00Z`)
          if(!Number.isFinite(parsed.getTime())||parsed.toISOString().slice(0,10)!==date){invalid='daily bar date is invalid';break}
          if(values.some(value=>typeof value!=='number'||!Number.isFinite(value)||value<=0)||bar.low>Math.min(bar.open,bar.close)||bar.high<Math.max(bar.open,bar.close)||bar.low>bar.high){invalid='daily bar OHLC is invalid';break}
          if(bar.volume!=null&&(typeof bar.volume!=='number'||!Number.isFinite(bar.volume)||bar.volume<0)){invalid='daily bar volume is invalid';break}
          previous=date;bars.push({...bar})
        }
        result[code]={code,bars:invalid?[]:bars,source:'tencent-kline',priceBasis:item.priceBasis||'unknown',signalOnly:true,error:invalid|| (bars.length<20?'fewer than 20 completed daily bars':null)}
      }
      return {ok:Object.values(result).some(item=>!item.error),source:'tencent-kline',fetchedAt,history:result,error:null,notice:'Daily bars are indicator-only. They are not current quotes or fill prices.'}
    })()
    return await Promise.race([request,stopPromise])
  }catch(error){
    const code=stopReason==='TIMEOUT'?'TIMEOUT':stopReason==='ABORTED'||signal?.aborted?'ABORTED':'NETWORK_ERROR'
    return failure(errorObject(code,error instanceof Error?error.message:'history request failed'),'tencent-kline')
  }finally{clearTimeout(timer);signal?.removeEventListener('abort',onAbort)}
}
