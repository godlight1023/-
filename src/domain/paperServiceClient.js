import { PAPER_PORTFOLIO_KEY, assertPaperPortfolio } from './paperPortfolio.js'
import { OPENING_PORTFOLIO_KEY, createOpeningPortfolio, validateOpeningPortfolio } from './openingPortfolio.js'

export const PAPER_SERVICE_URL = 'http://127.0.0.1:8766'
export const PAPER_AUTHORITY = 'local-paper-runner'
export const PAPER_AUTO_STATUS_KEY = 'qinghe.paper-auto-status.v1'
export const PAPER_AUTO_EVENT = 'qinghe-paper-auto-update'
const REFRESH_EVENT = 'qinghe-paper-runner-refresh'
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value))

/** Only a validated, explicit report-time summary may enter the UI/cache. */
export function normalizePaperReview(value) {
 if (!value || typeof value !== 'object' || Array.isArray(value) ||
     !Number.isSafeInteger(value.reports) || value.reports < 0 || !validTime(value.asOf) ||
     !Number.isFinite(value.fees) || value.fees < 0 || !Number.isFinite(value.realizedPnl) ||
     !Number.isFinite(value.observedReportMaxDrawdownPct) || value.observedReportMaxDrawdownPct < 0 || value.observedReportMaxDrawdownPct > 100 ||
     typeof value.notice !== 'string' || !value.notice.trim() ||
     !['observations','nextSteps'].every(key => Array.isArray(value[key]) && value[key].every(item => typeof item === 'string')) ||
     (value.reports > 0 ? !Number.isFinite(value.markedEquity) || value.markedEquity <= 0 || !Number.isFinite(value.pnlSinceStart)
       : value.markedEquity !== null || value.pnlSinceStart !== null)) return null
 return {asOf:value.asOf, reports:value.reports, markedEquity:value.markedEquity,
  pnlSinceStart:value.pnlSinceStart, fees:value.fees, realizedPnl:value.realizedPnl,
  observedReportMaxDrawdownPct:value.observedReportMaxDrawdownPct,
  observations:[...value.observations], nextSteps:[...value.nextSteps], notice:value.notice}
}

export class PaperServiceError extends Error {
 constructor(message, code = 'SERVICE_ERROR', online = false) {
  super(message)
  this.name = 'PaperServiceError'
  this.code = code
  this.online = online
 }
}
function failure(message, code, online = true) { return new PaperServiceError(message, code, online) }
function errorText(body) {
 return typeof body?.error === 'string' ? body.error : body?.error?.message || body?.message || '后台模拟服务拒绝请求'
}
async function request(path, {baseUrl = PAPER_SERVICE_URL, fetchImpl = globalThis.fetch, timeoutMs = 5000, signal, ...init} = {}) {
 const controller = new AbortController()
 const abort = () => controller.abort()
 if (signal?.aborted) abort()
 signal?.addEventListener('abort', abort, {once:true})
 const timer = setTimeout(abort, timeoutMs)
 try {
  const response = await fetchImpl(`${baseUrl}${path}`, {...init, signal:controller.signal, cache:'no-store', credentials:'omit'})
  let body
  try { body = await response.json() } catch (error) { if (controller.signal.aborted) throw error; throw failure('后台响应不是有效 JSON', 'INVALID_RESPONSE') }
  if (!response.ok || body?.ok !== true) throw failure(errorText(body), body?.error?.code || body?.code || `HTTP_${response.status}`)
  return body
 } catch (error) {
  if (error instanceof PaperServiceError) throw error
  throw failure(controller.signal.aborted ? '后台模拟服务连接超时或已取消' : `后台模拟服务无法连接：${error.message}`, 'OFFLINE', false)
 } finally {
  clearTimeout(timer)
  signal?.removeEventListener('abort', abort)
 }
}
function validateLedger(account) {
 assertPaperPortfolio(account)
 for (const report of account.reports) {
  if (typeof report.date !== 'string' || !Array.isArray(report.trades) || !Array.isArray(report.decisions) ||
      !report.quoteAsOf || typeof report.quoteAsOf !== 'object' ||
      !['equity','dailyPnl','pnlSinceStart','cashAfter','exposurePct'].every(key=>Number.isFinite(report[key])) ||
      report.decisions.some(item=>!item || typeof item.code!=='string' || typeof item.reason!=='string'))
   throw new Error('模拟报告结构无效')
 }
}
function validateState(body) {
 const quotes = Object.hasOwn(body, 'quotes') ? body.quotes : body.latestQuotes
 if (body?.authority !== PAPER_AUTHORITY || !body.status || typeof body.status.phase !== 'string' ||
     typeof body.status.message !== 'string' || !validTime(body.status.updatedAt) ||
     !Object.hasOwn(body, 'account') || !Array.isArray(quotes)) throw failure('后台状态协议不兼容，保留原账本', 'INVALID_STATE')
 if (body.account !== null) {
  try { validateLedger(body.account) } catch (error) { throw failure(`后台账本无效：${error.message}`, 'INVALID_LEDGER') }
 }
 return {...body, quotes, review:normalizePaperReview(body.review)}
}

/** GET the authoritative, validated runner snapshot. Never changes browser storage. */
export async function getPaperState(options = {}) {
 return validateState(await request('/paper/state', options))
}
/** The session token is intentionally short-lived in memory, never persisted. */
export async function getPaperSession(options = {}) {
 const body = await request('/paper/session', options)
 if (typeof body.token !== 'string' || !body.token.trim() || body.token.length > 1024)
  throw failure('后台会话令牌无效；未提交迁移或控制请求', 'INVALID_SESSION')
 return body
}
async function postPaper(path, body, options) {
 // Refresh for every mutation, including after a service restart. Browser fetch
 // supplies Origin; no token, account or opening data is ever put in a URL.
 const {token} = await getPaperSession(options)
 return request(path, {...options, method:'POST', headers:{'Content-Type':'application/json', 'X-Paper-Token':token}, body:JSON.stringify(body)})
}
/** Acknowledge this browser's OLD ledger, including an explicit null only when absent. */
export async function adoptPaperAccount({account, opening}, options = {}) {
 if (account !== null) validateLedger(account)
 validateOpeningPortfolio(opening)
 return postPaper('/paper/adopt', {account, opening}, options)
}
/** Pause/resume only on the server. The next GET remains the source of truth. */
export async function setPaperPaused(paused, options = {}) {
 if (typeof paused !== 'boolean') throw new TypeError('paused 必须为布尔值')
 const response = await postPaper('/paper/pause', {paused}, options)
 globalThis.window?.dispatchEvent(new Event(REFRESH_EVENT))
 return response
}

// One bridge per JS module, even if more than one React owner starts it.
let sharedBridge = null
let latestBridgeSnapshot = null
// Let a lazily mounted read-only view consume the already-published snapshot.
// Quotes remain in memory; localStorage contains the validated review cache.
export function getPaperBridgeSnapshot() { return latestBridgeSnapshot }
/**
 * Poll every 15s, adopt before mirroring, never run a trading strategy here.
 * Returns a cleanup function. Injection points make migration/races testable.
 */
export function startPaperBridge({storage = globalThis.localStorage, eventTarget = globalThis.window,
 pollMs = 15000, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout,
 ...requestOptions} = {}) {
 if (sharedBridge) {
  sharedBridge.owners++
  return release(sharedBridge)
 }
 const bridge = {owners:1, stopped:false, timer:null, running:false, queued:false, controller:new AbortController()}
 sharedBridge = bridge
 let acknowledged = false
 let trustedRaw
 let heartbeatAt = null
 let lastStatus = null
 let receipt = null
 let cachedReview = null
 try {
  const cached = JSON.parse(storage.getItem(PAPER_AUTO_STATUS_KEY))
  if (cached?.authority === PAPER_AUTHORITY) cachedReview = normalizePaperReview(cached.review)
  if (cached?.authority === PAPER_AUTHORITY && cached.mirror?.migrationKey && cached.mirror?.accountHash) receipt = cached.mirror
 } catch { /* An invalid receipt requires a new handshake, never permission to overwrite. */ }
 const hash = async raw => {
  const bytes = new TextEncoder().encode(raw === null ? '@absent' : raw)
  return Array.from(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes)), n=>n.toString(16).padStart(2,'0')).join('')
 }
 const migrationKey = state => typeof state.migration?.requestDigest === 'string' ? state.migration.requestDigest : null
 const emit = (status, quotes = []) => {
  if (bridge.stopped) return
  const detail = {...status, review:cachedReview, mirror:receipt, authority:PAPER_AUTHORITY, heartbeatAt, bridgeUpdatedAt:new Date(now()).toISOString(), quotes}
  latestBridgeSnapshot = detail
  try { storage.setItem(PAPER_AUTO_STATUS_KEY, JSON.stringify({...detail, quotes:undefined})) } catch { /* notify even if storage is unavailable */ }
  const event = new Event(PAPER_AUTO_EVENT)
  Object.defineProperty(event, 'detail', {value:detail})
  eventTarget?.dispatchEvent(event)
 }
 const readLocal = () => {
  try {
   const raw = storage.getItem(PAPER_PORTFOLIO_KEY)
   const account = raw === null ? null : JSON.parse(raw)
   if (raw !== null) validateLedger(account) // JSON null is corrupt, not an absent account.
   const openingRaw = storage.getItem(OPENING_PORTFOLIO_KEY)
   const opening = openingRaw === null ? createOpeningPortfolio() : JSON.parse(openingRaw)
   validateOpeningPortfolio(opening)
   return {raw, openingRaw, account, opening}
  } catch (error) {
   throw failure(`本浏览器旧账或期初持仓无法验证：${error.message}；保留原数据，未确认无账，等待自动接管。`, 'LOCAL_LEDGER_INVALID')
  }
 }
 const unchanged = local => {
  if (storage.getItem(PAPER_PORTFOLIO_KEY) !== local.raw || storage.getItem(OPENING_PORTFOLIO_KEY) !== local.openingRaw)
   throw failure('迁移/取数期间本浏览器账本变化，保留原账，下一轮重新握手', 'LOCAL_LEDGER_CHANGED')
 }
 const tick = async () => {
  if (bridge.stopped) return
  if (bridge.running) { bridge.queued = true; return }
  bridge.running = true
  clearTimer(bridge.timer)
  try {
   let state = await getPaperState({...requestOptions, signal:bridge.controller.signal})
   if (bridge.stopped) return
   heartbeatAt = new Date(now()).toISOString()
   lastStatus = state.status
   const local = readLocal()
   if (receipt && migrationKey(state) !== receipt.migrationKey) acknowledged = false
   // A browser that has already mirrored this exact ledger may reconnect after
   // the runner advances while its page is closed. Match both the immutable
   // migration identity and the local bytes; a different/modified old ledger
   // must still pass backend adoption and conflict checks.
   if ((!acknowledged || local.raw !== trustedRaw) && receipt && state.status.phase !== 'migration-pending' && migrationKey(state) === receipt.migrationKey && await hash(local.raw) === receipt.accountHash) {
    unchanged(local)
    acknowledged = true
    trustedRaw = local.raw
   }
   if (!acknowledged || state.status.phase === 'migration-pending' || local.raw !== trustedRaw) {
    acknowledged = false
    emit({...state.status, phase:'migration-pending', online:true, migrated:false,
     message:'等待自动接管：正在验证并提交本浏览器旧账；后台确认前保留原账本。'})
    await adoptPaperAccount({account:local.account, opening:local.opening}, {...requestOptions, signal:bridge.controller.signal})
    if (bridge.stopped) return
    unchanged(local)
    state = await getPaperState({...requestOptions, signal:bridge.controller.signal})
    if (bridge.stopped) return
    heartbeatAt = new Date(now()).toISOString()
    lastStatus = state.status
    unchanged(local)
    if (state.status.phase === 'migration-pending') {
     emit({...state.status, online:true, migrated:false})
     return
    }
    acknowledged = true
   }
   unchanged(local)
   if (local.account !== null && state.account === null) {
    acknowledged = false
    throw failure('后台未返回已接管的账本，保留本浏览器原账，不以空账覆盖', 'MISSING_ADOPTED_LEDGER')
   }
   const nextRaw = state.account === null ? null : JSON.stringify(state.account)
   const nextReceipt = migrationKey(state) ? {migrationKey:migrationKey(state),accountHash:await hash(nextRaw)} : null
   if (bridge.stopped) return
   unchanged(local)
   if (state.account !== null) {
    // A failed setItem leaves the old ledger untouched and is surfaced below.
    storage.setItem(PAPER_PORTFOLIO_KEY, nextRaw)
    trustedRaw = nextRaw
   } else trustedRaw = null
   receipt = nextReceipt
   cachedReview = normalizePaperReview(state.review)
   emit({...state.status, paused:state.paused ?? state.status.paused, online:true, migrated:true}, state.quotes)
  } catch (error) {
   if (error.online === true) heartbeatAt = new Date(now()).toISOString()
   if (!bridge.stopped) emit({...lastStatus, migrated:false, phase:error.online === false ? 'offline' : 'error', online:error.online !== false, message:`${error.message}；不会退回前台交易。`, code:error.code || 'BRIDGE_ERROR'})
  } finally {
   bridge.running = false
   if (!bridge.stopped) {
    const delay = bridge.queued ? 0 : pollMs
    bridge.queued = false
    bridge.timer = setTimer(tick, delay)
   }
  }
 }
 bridge.cleanup = () => {
  bridge.stopped = true
  clearTimer(bridge.timer)
  bridge.controller.abort()
  eventTarget?.removeEventListener(REFRESH_EVENT, tick)
 }
 eventTarget?.addEventListener(REFRESH_EVENT, tick)
 void tick()
 return release(bridge)
}
function release(bridge) {
 let released = false
 return () => {
  if (released) return
  released = true
  if (--bridge.owners === 0) {
   bridge.cleanup()
   if (sharedBridge === bridge) sharedBridge = null
  }
 }
}
