/** File-backed, simulation-only orchestration. No HTTP server or broker integration. */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { createOpeningPortfolio, validateOpeningPortfolio } from '../src/domain/openingPortfolio.js'
import { assertPaperPortfolio, createPaperPortfolio, runDailyPaperStrategy } from '../src/domain/paperPortfolio.js'
import { normalizeQuotes } from '../src/domain/quoteNormalizer.js'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
export const DEFAULT_DATA_DIR = path.join(ROOT, 'data', 'paper-runner')
const SOURCE_FILES = ['src/domain/paperPortfolio.js', 'src/domain/openingPortfolio.js', 'src/domain/quoteNormalizer.js', 'tools/paper_runner.mjs']
const SOURCE_HASHES = Object.fromEntries(await Promise.all(SOURCE_FILES.map(async name => [name, sha256(await fs.readFile(path.join(ROOT, name), 'utf8'))])))
const STRATEGY_DIGEST = digest(SOURCE_HASHES)
const clone = value => structuredClone(value)
const error = (code, message) => Object.assign(new Error(message), { code })
function sha256(text) { return createHash('sha256').update(text).digest('hex') }
function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  throw error('INVALID_JSON', 'Snapshot must contain only finite JSON values')
}
export function digest(value) { return sha256(canonical(value)) }
function clockParts(ms) {
  if (!Number.isFinite(ms)) throw error('INVALID_CLOCK', 'now() must return a finite millisecond timestamp')
  const iso = new Date(ms + 8 * 3600_000).toISOString()
  const date = iso.slice(0, 10), time = iso.slice(11, 23)
  const day = new Date(`${date}T00:00:00Z`).getUTCDay()
  return { date, runAt: `${iso.slice(0, 23)}+08:00`, window: day > 0 && day < 6 && ((time >= '09:30:00.000' && time < '11:30:00.000') || (time >= '13:00:00.000' && time < '15:00:00.000')) }
}
function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return true // Unknown ownership is never auto-reclaimed.
  try { process.kill(pid, 0); return true } catch (e) { return e.code !== 'ESRCH' }
}
async function readJson(filename) {
  try { return JSON.parse(await fs.readFile(filename, 'utf8')) } catch (e) { if (e.code === 'ENOENT') return null; throw e }
}
async function loadSnapshot(dataDir) {
  const filename = path.join(dataDir, 'state.json')
  let raw
  try { raw = await fs.readFile(filename, 'utf8') } catch (e) { if (e.code === 'ENOENT') return null; throw e }
  const value = JSON.parse(raw)
  if (value === null) throw error('INVALID_SNAPSHOT', 'state.json is JSON null, not an absent file')
  return value
}
async function atomicJson(filename, value, guard) {
  await fs.mkdir(path.dirname(filename), { recursive: true })
  const temp = `${filename}.${process.pid}.${randomUUID()}.tmp`
  let handle
  try {
    handle = await fs.open(temp, 'wx', 0o600)
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await handle.sync(); await handle.close(); handle = null
    guard?.() // Recheck market/stop/freshness after writing, immediately before publication.
    await fs.rename(temp, filename)
  } finally {
    await handle?.close()
    await fs.rm(temp, { force: true }).catch(() => {})
  }
}
async function acquireLock(dataDir) {
  await fs.mkdir(dataDir, { recursive: true })
  const filename = path.join(dataDir, 'runner.lock')
  const owner = { version: 1, pid: process.pid, hostname: hostname(), token: randomUUID(), acquiredAt: new Date().toISOString() }
  let handle
  try { handle = await fs.open(filename, 'wx', 0o600) }
  catch (e) {
    if (e.code === 'EEXIST') throw error('RUNNER_LOCKED', `Runner lock exists: ${filename}; do not run a second writer. Explicit --recover-lock only after the owner exits.`)
    throw e
  }
  try { await handle.writeFile(JSON.stringify(owner)); await handle.sync() }
  catch (e) { await handle.close(); await fs.rm(filename, { force: true }); throw e }
  await handle.close()
  return { owner, async release() {
    const current = await readJson(filename)
    if (current?.token !== owner.token) throw error('LOCK_CHANGED', 'Lock ownership changed; refusing to remove it')
    await fs.unlink(filename)
  } }
}
/** Explicit stale-lock recovery; no timeout-based takeover of an alive/unknown owner. */
export async function recoverRunnerLock(dataDir = DEFAULT_DATA_DIR) {
  dataDir = path.resolve(dataDir)
  await fs.mkdir(dataDir, { recursive: true })
  const recoveryPath = path.join(dataDir, 'recovery.lock')
  const recovery = await fs.open(recoveryPath, 'wx', 0o600)
  try {
    const filename = path.join(dataDir, 'runner.lock'), owner = await readJson(filename)
    if (!owner) return { recovered: false }
    if (!owner.token || owner.hostname !== hostname() || processAlive(owner.pid)) throw error('RUNNER_LOCKED', 'Cannot recover a live, foreign-host, or unknown lock owner')
    if ((await readJson(filename))?.token !== owner.token) throw error('LOCK_CHANGED', 'Lock changed during recovery')
    await fs.unlink(filename)
    return { recovered: true, previousPid: owner.pid }
  } finally { await recovery.close(); await fs.unlink(recoveryPath) }
}
function validateSnapshot(s) {
  if (!s || s.version !== 1 || s.mode !== 'paper-only' || !s.status || !s.days || !Array.isArray(s.runs) || !Array.isArray(s.latestQuotes) || !s.control || typeof s.control.paused !== 'boolean') throw error('INVALID_SNAPSHOT', 'Invalid runner snapshot; refusing to reset it')
  validateOpeningPortfolio(s.opening)
  if (s.account !== null) assertPaperPortfolio(s.account)
  if (s.account && !s.migration) throw error('INVALID_SNAPSHOT', 'Account exists without migration receipt')
  if (s.migration && (!/^[a-f0-9]{64}$/.test(s.migration.requestDigest) || !['existing-account', 'confirmed-empty', 'isolated'].includes(s.migration.kind))) throw error('INVALID_SNAPSHOT', 'Invalid migration receipt')
  const dates = new Set()
  for (const run of s.runs) {
    if (dates.has(run.date) || digest(run.inputs) !== run.inputDigest || digest(run.sourceHashes) !== run.strategyDigest || !s.account?.reports.some(r => r.date === run.date)) throw error('INVALID_SNAPSHOT', 'Run input/digest/report mismatch')
    dates.add(run.date)
  }
  if (s.runs.length && digest(s.account) !== s.runs.at(-1).accountAfterDigest) throw error('INVALID_SNAPSHOT', 'Latest run account digest does not match snapshot account')
  if (!s.runs.length && s.account && s.migration?.accountDigest !== digest(s.account)) throw error('INVALID_SNAPSHOT', 'Adopted account digest mismatch')
  return s
}
async function materialize(dataDir, snapshot) {
  // These are disposable views. The single state.json is the only commit point.
  await atomicJson(path.join(dataDir, 'status.json'), { ...snapshot.status, days: snapshot.days })
  await atomicJson(path.join(dataDir, 'migration.json'), snapshot.migration)
  await atomicJson(path.join(dataDir, 'account.json'), snapshot.account)
  await atomicJson(path.join(dataDir, 'opening.json'), snapshot.opening)
  for (const report of snapshot.account?.reports ?? []) await atomicJson(path.join(dataDir, 'reports', `${report.date}.json`), report)
}
function publicState(s, { dataDir, running = false, locked = false, pid = null, fatal = null, nowMs = Date.now(), viewError = null } = {}) {
  return clone({
    status: fatal ? { phase: 'fatal', date: clockParts(nowMs).date, updatedAt: new Date(nowMs).toISOString(), message: fatal, code: 'FATAL_STATE_READ' } : { ...s.status, ...(viewError ? { viewError } : {}) },
    account: fatal ? null : s.account,
    latestQuotes: fatal ? [] : normalizeQuotes(s.latestQuotes, { nowMs, futureToleranceMs: 0 }),
    migration: fatal ? null : s.migration,
    paused: s?.control?.paused ?? false,
    runtime: { running, locked, pid, dataDir },
  })
}
/** Read-only health access, even when another process owns the writer lock. */
export async function readRunnerState({ dataDir = DEFAULT_DATA_DIR } = {}) {
  dataDir = path.resolve(dataDir)
  let owner = null
  try { owner = await readJson(path.join(dataDir, 'runner.lock')) } catch { /* Corruption is exposed below. */ }
  const alive = Boolean(owner && owner.hostname === hostname() && processAlive(owner.pid))
  try {
    const s = await loadSnapshot(dataDir)
    if (!s) throw error('MISSING_SNAPSHOT', 'Runner snapshot does not exist yet')
    validateSnapshot(s)
    return publicState(s, { dataDir, running: alive, locked: Boolean(owner), pid: owner?.pid ?? null })
  } catch (e) { return publicState(null, { dataDir, running: alive, locked: Boolean(owner), pid: owner?.pid ?? null, fatal: e.message }) }
}
function adapterUrl(baseUrl, route, codes) {
  const url = new URL(baseUrl)
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password) throw error('INVALID_ADAPTER', 'Only a loopback HTTP(S) quote adapter is permitted')
  url.pathname = `${url.pathname.replace(/\/+$/, '').replace(/\/(?:quote|history)$/, '')}/${route}`
  url.search = ''; url.hash = ''; url.searchParams.set('codes', codes.join(','))
  if (route === 'history') url.searchParams.set('count', '30')
  return url
}
function validateQuotes(raw, codes, nowMs) {
  const quotes = normalizeQuotes(raw, { nowMs, staleAgeMs: 120_000, futureToleranceMs: 0 })
  const today = clockParts(nowMs).date
  if (quotes.length !== codes.length || new Set(quotes.map(q => q.code)).size !== codes.length) throw error('INVALID_QUOTES', 'Quote set is incomplete or duplicated')
  for (const code of codes) {
    const q = quotes.find(item => item.code === code)
    if (!q || q.source !== 'tencent-qt' || q.status !== 'fresh' || q.stale || q.error || !(q.volume > 0) || !(q.price > 0) || q.timestamp?.slice(0, 10) !== today || Date.parse(q.timestamp) > nowMs) throw error('INVALID_QUOTES', `${code}: stale, future, zero-volume, missing or invalid quote; no simulated trade`)
  }
  return quotes
}
function validateHistoryRecency(history, codes, nowMs) {
  const today = clockParts(nowMs).date
  for (const code of codes) {
    const item = history?.[code], bars = item?.bars, last = bars?.at(-1)?.date
    if (!item || item.code !== code || item.error || !item.signalOnly || !Array.isArray(bars) || bars.length < 21 || !last || last >= today || Date.parse(`${today}T00:00:00Z`) - Date.parse(`${last}T00:00:00Z`) > 14 * 86400_000) throw error('INVALID_HISTORY', `${code}: incomplete or old daily history; no simulated trade`)
  }
}
async function assertSourcesUnchanged() {
  for (const name of SOURCE_FILES) if (sha256(await fs.readFile(path.join(ROOT, name), 'utf8')) !== SOURCE_HASHES[name]) throw error('SOURCE_CHANGED', 'Strategy/runner source changed since import; restart the process before trading')
}
/** Replay one committed run. Exact source and input digests must match. No network. */
export function replaySnapshotRun(snapshot, date) {
  validateSnapshot(snapshot)
  const run = snapshot.runs.find(item => item.date === date)
  if (!run) throw error('RUN_NOT_FOUND', 'No runner input snapshot for that date (migrated reports may lack inputs)')
  if (run.strategyDigest !== STRATEGY_DIGEST) throw error('SOURCE_CHANGED', 'Current source differs from the committed run; use the original source revision')
  const { accountBefore, quotes, history, config, runAt } = run.inputs
  if (digest(config) !== digest(accountBefore.config)) throw error('INVALID_INPUTS', 'Config differs from pre-run account')
  const account = runDailyPaperStrategy(accountBefore, quotes, history, { runAt })
  if (digest(account) !== run.accountAfterDigest) throw error('REPLAY_MISMATCH', 'Recomputed account differs from committed result')
  return { ok: true, date, inputDigest: run.inputDigest, strategyDigest: run.strategyDigest, account }
}

export async function createPaperRunner({ dataDir = DEFAULT_DATA_DIR, now = Date.now, adoptionRequired = true, baseUrl = 'http://127.0.0.1:8765', intervalMs = 60_000, timeoutMs = 30_000, fetchImpl = globalThis.fetch } = {}) {
  if (typeof now !== 'function' || typeof fetchImpl !== 'function' || typeof adoptionRequired !== 'boolean' || !Number.isSafeInteger(intervalMs) || intervalMs < 10 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) throw error('INVALID_OPTIONS', 'Invalid runner options')
  clockParts(now()); adapterUrl(baseUrl, 'quote', ['300274'])
  dataDir = path.resolve(dataDir)
  const lock = await acquireLock(dataDir)
  let snapshot = null, fatal = null, viewError = null, running = false, stopping = false, closed = false, timer = null, controller = null, pauseRequested = false, tail = Promise.resolve(), stopPromise = null
  const state = () => publicState(snapshot, { dataDir, running, locked: !closed, pid: process.pid, fatal, nowMs: now(), viewError })
  const enqueue = fn => { const result = tail.then(fn); tail = result.catch(() => {}); return result }
  const requireWritable = () => {
    if (stopping || closed) throw error('RUNNER_STOPPED', 'Runner is stopping or stopped')
    if (fatal) throw error('FATAL_STATE_READ', fatal)
  }
  async function commit(next, guard) {
    validateSnapshot(next)
    // Serialization/digest validation runs before publication; inputs and account share this write.
    canonical(next)
    await atomicJson(path.join(dataDir, 'state.json'), next, guard)
    snapshot = next
    try { await materialize(dataDir, snapshot); viewError = null }
    catch (e) { viewError = `Committed state.json; derived JSON view repair required: ${e.message}` }
  }
  function updateStatus(next, phase, message, code = null) {
    const ms = now(), { date } = clockParts(ms), updatedAt = new Date(ms).toISOString()
    // Do not imply execution for intervals when this process was not checking.
    const last = next.status?.date
    if (last && last < date) {
      for (let day = Date.parse(`${last}T00:00:00Z`) + 86400_000; day < Date.parse(`${date}T00:00:00Z`); day += 86400_000) {
        const key = new Date(day).toISOString().slice(0, 10)
        if (!next.days[key]) next.days[key] = { date: key, phase: 'offline', message: 'No runner check recorded for this date; no retroactive trade/report', executed: Boolean(next.account?.reports.some(r => r.date === key)), checks: 0 }
      }
    }
    next.status = { phase, date, updatedAt, message, code, lastProcessedDate: next.account?.lastProcessedDate ?? null, mode: 'paper-only' }
    next.days[date] = { date, phase, message, code, lastCheckedAt: updatedAt, checks: (next.days[date]?.checks ?? 0) + 1, executed: Boolean(next.account?.reports.some(r => r.date === date)) }
  }
  async function phase(phaseName, message, code = null) {
    const next = clone(snapshot); updateStatus(next, phaseName, message, code); await commit(next); return state()
  }
  try {
    snapshot = await loadSnapshot(dataDir)
    if (!snapshot) {
      const entries = await fs.readdir(dataDir)
      if (entries.some(name => ['account.json', 'migration.json', 'status.json', 'opening.json', 'reports'].includes(name))) throw error('ORPHANED_STATE', 'Derived files exist without state.json; refusing to recreate an account')
      snapshot = { version: 1, mode: 'paper-only', opening: createOpeningPortfolio(), account: null, migration: null, latestQuotes: [], runs: [], days: {}, control: { paused: false }, status: {} }
      updateStatus(snapshot, 'migration-pending', 'Waiting for browser migration handshake; no account creation or funding')
      await commit(snapshot)
    } else { validateSnapshot(snapshot); await materialize(dataDir, snapshot) }
    pauseRequested = snapshot.control.paused
  } catch (e) {
    fatal = `Cannot load runner snapshot: ${e.message}; source files preserved; automatic reset disabled`
    await atomicJson(path.join(dataDir, 'status.json'), { phase: 'fatal', message: fatal, updatedAt: new Date(now()).toISOString() }).catch(() => {})
  }
  async function adoptInternal(account, opening, isolated = false) {
    requireWritable()
    if (account !== null && (!account || typeof account !== 'object')) throw error('INVALID_ADOPTION', 'Pass an account object or explicit null; undefined is not confirmation')
    if (account !== null) { assertPaperPortfolio(account); canonical(account) }
    if (opening !== undefined) { validateOpeningPortfolio(opening); canonical(opening) }
    const requestDigest = digest({ account, opening: opening ?? null })
    if (snapshot.migration) {
      const receipt = snapshot.migration
      const sameOpening = opening === undefined || digest(opening) === digest(snapshot.opening)
      const sameMode = (receipt.kind === 'isolated') === isolated
      const sameOriginal = account === null
        ? ['confirmed-empty', 'isolated'].includes(receipt.kind)
        : receipt.accountDigest === digest(account)
      const sameCurrent = account !== null && snapshot.account && digest(snapshot.account) === digest(account)
      if (sameOpening && sameMode && (sameOriginal || sameCurrent)) return state()
      throw error('MIGRATION_CONFLICT', 'A different migration/account is already committed; refusing overwrite or additional funding')
    }
    if (snapshot.account && (!account || digest(snapshot.account) !== digest(account))) throw error('MIGRATION_CONFLICT', 'Existing file account differs; refusing overwrite')
    const next = clone(snapshot)
    if (opening) next.opening = clone(opening)
    if (account) next.account = clone(account) // Preserve old cash, costs, dates and reports exactly. Never add cash.
    next.migration = { version: 1, kind: isolated ? 'isolated' : account ? 'existing-account' : 'confirmed-empty', adoptedAt: new Date(now()).toISOString(), requestDigest, accountDigest: account ? digest(account) : null, extraCashPolicy: account ? 'preserve-existing-no-injection' : 'one-time-10000-at-first-valid-run', browserWriterDisabledRequired: true }
    updateStatus(next, 'migration-ready', account ? 'Existing browser account adopted without adding cash' : 'Confirmed no old account; awaiting valid market data for one-time simulation initialization')
    await commit(next)
    return state()
  }
  async function request(route, codes) {
    const requestController = new AbortController()
    const onAbort = () => requestController.abort(controller?.signal.reason)
    controller.signal.addEventListener('abort', onAbort, { once: true })
    let timeout
    const deadline = new Promise((_, reject) => { timeout = setTimeout(() => { requestController.abort(); reject(error('NETWORK_TIMEOUT', `${route} request exceeded ${timeoutMs}ms`)) }, timeoutMs) })
    const aborted = new Promise((_, reject) => requestController.signal.addEventListener('abort', () => reject(error('REQUEST_ABORTED', 'Request aborted')), { once: true }))
    try {
      const task = (async () => {
        const response = await fetchImpl(adapterUrl(baseUrl, route, codes), { method: 'GET', signal: requestController.signal, headers: { Accept: 'application/json' }, redirect: 'error', cache: 'no-store', credentials: 'omit' })
        if (!response.ok) throw error('ADAPTER_HTTP', `${route} adapter HTTP ${response.status}`)
        const payload = await response.json()
        if (payload?.ok !== true || !payload[route === 'quote' ? 'quotes' : 'history']) throw error('ADAPTER_ERROR', `${route}: ${typeof payload?.error === 'string' ? payload.error : 'invalid adapter response'}`)
        return payload
      })()
      return await Promise.race([task, deadline, aborted])
    } finally { clearTimeout(timeout); controller.signal.removeEventListener('abort', onAbort) }
  }
  function assertRunAllowed(date, rawQuotes) {
    const ms = now(), clock = clockParts(ms)
    if (stopping || pauseRequested || controller?.signal.aborted) throw error('REQUEST_ABORTED', 'Runner paused or stopping; no simulated trade')
    if (!clock.window || clock.date !== date) throw error('MARKET_CLOSED', 'Market observation window ended while loading data')
    return validateQuotes(rawQuotes, snapshot.opening.holdings.map(h => h.code), ms)
  }
  async function tickInternal() {
    if (fatal) return state()
    requireWritable()
    if (!snapshot.migration) return phase('migration-pending', 'Waiting for browser migration handshake; no funding, market request or simulated trade')
    if (pauseRequested || snapshot.control.paused) return phase('paused', snapshot.control.reason || 'Runner paused; no simulated trade')
    const clock = clockParts(now()), date = clock.date
    if (snapshot.account?.reports.some(r => r.date === date)) return phase('done', `${date}: daily strategy already committed; no repeated execution`)
    if (!clock.window) return phase('closed', 'Outside weekday 09:30–11:30 / 13:00–15:00 Asia/Shanghai; no simulated trade')
    if (snapshot.account && date < (snapshot.account.lastProcessedDate || snapshot.account.startedDate)) return phase('data-blocked', 'Clock precedes the persisted account date; no simulated trade', 'CLOCK_ROLLBACK')
    await phase('checking', 'Loading completed daily history and fresh public quote snapshots')
    controller = new AbortController()
    try {
      if (stopping || pauseRequested) throw error('REQUEST_ABORTED', 'Runner paused or stopping before request')
      const codes = snapshot.opening.holdings.map(h => h.code)
      // Fetch slow history first; obtain the execution reference snapshot afterwards.
      const historyResponse = await request('history', codes)
      if (!clockParts(now()).window || clockParts(now()).date !== date || stopping || pauseRequested) throw error('MARKET_CLOSED', 'Stopped, paused or outside window after history request')
      validateHistoryRecency(historyResponse.history, codes, now())
      const quoteResponse = await request('quote', codes)
      const quotes = assertRunAllowed(date, quoteResponse.quotes), history = historyResponse.history
      await assertSourcesUnchanged()
      const runAt = clockParts(now()).runAt
      let accountBefore = snapshot.account
      if (!accountBefore) accountBefore = createPaperPortfolio(snapshot.opening, quotes, history, { extraCash: 10_000, startedAt: runAt })
      const account = runDailyPaperStrategy(accountBefore, quotes, history, { runAt })
      const inputs = clone({ quotes, history, config: accountBefore.config, accountBefore, runAt })
      const run = { date, committedAt: new Date(now()).toISOString(), inputs, inputDigest: digest(inputs), sourceHashes: clone(SOURCE_HASHES), strategyDigest: STRATEGY_DIGEST, accountAfterDigest: digest(account) }
      const next = clone(snapshot)
      next.account = account; next.latestQuotes = quotes; next.runs.push(run)
      updateStatus(next, 'done', `${date}: ${account.reports.at(-1).trades.length} assumed simulated fills; inputs and ledger committed together`)
      await commit(next, () => assertRunAllowed(date, quoteResponse.quotes))
      return state()
    } catch (e) {
      if (fatal) return state()
      const p = pauseRequested ? 'paused' : stopping ? 'stopped' : e.code === 'MARKET_CLOSED' ? 'closed' : 'data-blocked'
      return await phase(p, `${e.message}; no new strategy report or trade`, e.code || 'NETWORK_OR_DATA_ERROR')
    } finally { controller = null }
  }
  const runner = {
    dataDir,
    readState: async () => state(),
    tick: () => enqueue(tickInternal),
    // Clone at API admission, before async queuing; callers cannot change the handshake in flight.
    adoptAccount(account, opening) { const a = clone(account), o = clone(opening); return enqueue(() => adoptInternal(a, o)) },
    setPaused(paused, { reason = '' } = {}) {
      if (typeof paused !== 'boolean' || typeof reason !== 'string') return Promise.reject(error('INVALID_PAUSE', 'paused must be boolean and reason must be a string'))
      pauseRequested = paused
      if (paused) controller?.abort()
      return enqueue(async () => {
        requireWritable()
        const next = clone(snapshot); next.control = { paused, reason }
        updateStatus(next, paused ? 'paused' : next.migration ? 'ready' : 'migration-pending', paused ? reason || 'Runner paused' : 'Runner resumed; awaiting next check')
        await commit(next); return state()
      })
    },
    start() {
      if (stopping || closed) throw error('RUNNER_STOPPED', 'Runner is stopping or stopped')
      if (running) return
      running = true
      const schedule = () => { if (!stopping) timer = setTimeout(run, intervalMs) }
      const run = () => {
        if (stopping) return
        runner.tick().catch(e => { fatal = `Runner fatal: ${e.message}`; console.error(fatal) }).finally(schedule)
      }
      run()
    },
    stop() {
      if (stopPromise) return stopPromise
      stopping = true; running = false; clearTimeout(timer); controller?.abort()
      stopPromise = (async () => {
        await tail
        try { if (snapshot && !fatal) { const next = clone(snapshot); next.status.stoppedAt = new Date(now()).toISOString(); await commit(next) } }
        finally { await lock.release(); closed = true }
      })()
      return stopPromise
    },
  }
  if (!fatal && !adoptionRequired && !snapshot.migration) await enqueue(() => adoptInternal(null, undefined, true))
  return runner
}
export const openPaperRunner = createPaperRunner

async function cli() {
  const args = process.argv.slice(2), allowed = new Set(['--data-dir', '--base-url', '--interval-ms', '--timeout-ms', '--once', '--health', '--recover-lock', '--bootstrap-isolated', '--replay', '--help'])
  const opts = {}, flags = new Set()
  for (let i = 0; i < args.length; i++) {
    const name = args[i]
    if (!allowed.has(name)) throw error('INVALID_ARGUMENT', `Unknown argument: ${name}`)
    if (['--data-dir', '--base-url', '--interval-ms', '--timeout-ms', '--replay'].includes(name)) {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw error('INVALID_ARGUMENT', `Missing value: ${name}`)
      opts[name] = args[++i]
    } else flags.add(name)
  }
  if (flags.has('--help')) { console.log('node tools/paper_runner.mjs [--data-dir PATH] [--once|--health|--recover-lock|--replay YYYY-MM-DD] [--bootstrap-isolated] [--base-url URL] [--interval-ms 60000] [--timeout-ms 30000]\nDefault: migration required; no broker; no silent reset. Ctrl+C stops and releases the process lock.'); return }
  const isolated = flags.has('--bootstrap-isolated')
  const dataDir = path.resolve(opts['--data-dir'] || (isolated ? `${DEFAULT_DATA_DIR}-isolated` : DEFAULT_DATA_DIR))
  if (isolated && dataDir.toLowerCase() === DEFAULT_DATA_DIR.toLowerCase()) throw error('ISOLATION_REQUIRED', '--bootstrap-isolated must use a separate data directory')
  if (flags.has('--health')) { const state = await readRunnerState({ dataDir }); console.log(JSON.stringify(state, null, 2)); if (state.status.phase === 'fatal') process.exitCode = 1; return }
  if (flags.has('--recover-lock')) { console.log(JSON.stringify(await recoverRunnerLock(dataDir))); return }
  if (opts['--replay']) { const result = replaySnapshotRun(await readJson(path.join(dataDir, 'state.json')), opts['--replay']); console.log(JSON.stringify({ ...result, account: undefined }, null, 2)); return }
  const runner = await createPaperRunner({ dataDir, baseUrl: opts['--base-url'] || 'http://127.0.0.1:8765', adoptionRequired: !isolated, ...(opts['--interval-ms'] ? { intervalMs: Number(opts['--interval-ms']) } : {}), ...(opts['--timeout-ms'] ? { timeoutMs: Number(opts['--timeout-ms']) } : {}) })
  const initial = await runner.readState()
  console.log(JSON.stringify({ dataDir, status: initial.status, pid: process.pid }))
  if (initial.status.phase === 'fatal') console.error(initial.status.message)
  if (flags.has('--once')) {
    try { const result = await runner.tick(); console.log(JSON.stringify(result, null, 2)); if (['fatal', 'data-blocked'].includes(result.status.phase)) process.exitCode = 1 }
    finally { await runner.stop() }
    return
  }
  let shuttingDown = false
  const shutdown = async () => { if (shuttingDown) return; shuttingDown = true; try { await runner.stop() } catch (e) { console.error(e); process.exitCode = 1 } }
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown)
  if (initial.status.phase === 'fatal') {
    // Keep fatal health visible until explicitly stopped, instead of exiting silently.
    const keepAlive = setInterval(() => {}, 60_000)
    process.once('SIGINT', () => clearInterval(keepAlive)); process.once('SIGTERM', () => clearInterval(keepAlive))
  } else runner.start()
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) cli().catch(e => { console.error(`${e.code || 'RUNNER_ERROR'}: ${e.message}`); process.exitCode = 1 })
