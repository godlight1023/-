import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tmpdir, hostname } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { createPaperRunner, readRunnerState, recoverRunnerLock, replaySnapshotRun, digest } from './paper_runner.mjs'
import { createOpeningPortfolio } from '../src/domain/openingPortfolio.js'
import { createPaperPortfolio, runDailyPaperStrategy } from '../src/domain/paperPortfolio.js'

const exec = promisify(execFile)
const INITIAL = Date.parse('2026-12-18T10:00:00+08:00')
function fixture(ms = INITIAL) {
  const date = new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)
  const opening = createOpeningPortfolio(), quotes = {}, history = {}
  for (const p of opening.holdings) {
    quotes[p.code] = { code: p.code, source: 'tencent-qt', name: p.name, price: p.snapshotPrice, prevClose: p.snapshotPrice, open: p.snapshotPrice, high: p.snapshotPrice * 1.01, low: p.snapshotPrice * .99, volume: 10000, amount: 10000, timestamp: new Date(ms).toISOString() }
    const dates = []
    for (let day = Date.parse(`${date}T00:00:00Z`) - 86400_000; dates.length < 30; day -= 86400_000) if (![0, 6].includes(new Date(day).getUTCDay())) dates.unshift(new Date(day).toISOString().slice(0, 10))
    history[p.code] = { code: p.code, signalOnly: true, priceBasis: p.type === 'etf' ? 'unadjusted-etf-daily' : 'qfq-indicator-only', source: 'tencent-kline', error: null, bars: dates.map((date, i) => { const close = p.snapshotPrice * (1.4 - i * .01); return { date, open: close, high: close, low: close, close, volume: 10000 } }) }
  }
  return { opening, quotes, history }
}
async function setup(t, options = {}) {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), 'qinghe-runner-'))
  let ms = INITIAL, calls = [], transform = null
  const fetchImpl = async (url, opts) => {
    url = new URL(url); calls.push(url)
    const f = fixture(ms)
    const payload = url.pathname.endsWith('/history') ? { ok: true, source: 'tencent-kline', fetchedAt: new Date(ms).toISOString(), history: f.history } : { ok: true, source: 'tencent-qt', fetchedAt: new Date(ms).toISOString(), quotes: f.quotes }
    const changed = transform ? await transform(payload, url, opts) : payload
    return { ok: true, status: 200, json: async () => changed }
  }
  const params = { dataDir, now: () => ms, fetchImpl, ...options }
  const runner = await createPaperRunner(params)
  const runners = [runner]
  t.after(async () => { for (const r of runners) await r.stop(); await fs.rm(dataDir, { recursive: true, force: true }) })
  return { runner, dataDir, calls, params, runners, setTime(value) { ms = typeof value === 'number' ? value : Date.parse(value) }, setTransform(fn) { transform = fn }, snapshot: async () => JSON.parse(await fs.readFile(path.join(dataDir, 'state.json'), 'utf8')) }
}

test('default blocks creation and network until explicit migration; undefined is not null', async t => {
  const x = await setup(t)
  const s = await x.runner.tick()
  assert.equal(s.status.phase, 'migration-pending'); assert.equal(s.account, null); assert.equal(x.calls.length, 0)
  await assert.rejects(x.runner.adoptAccount(), /explicit null/)
  assert.equal((await x.snapshot()).migration, null)
})

test('null handshake: one cash injection, one daily run, atomic inputs, exact replay and restart', async t => {
  const x = await setup(t)
  await x.runner.adoptAccount(null)
  const s = await x.runner.tick(), saved = await x.snapshot()
  assert.equal(s.status.phase, 'done'); assert.equal(s.account.initialExtraCash, 10000); assert.equal(s.account.reports.length, 1)
  assert.ok(s.account.trades.length > 0)
  assert.equal(saved.runs.length, 1); assert.equal(saved.runs[0].inputs.accountBefore.cash, 10000)
  assert.equal(Object.keys(saved.runs[0].inputs.history).length, 9); assert.equal(saved.runs[0].inputs.quotes.length, 9)
  assert.equal(saved.runs[0].inputs.history['300274'].bars.length, 30)
  assert.equal(saved.runs[0].inputDigest, digest(saved.runs[0].inputs)); assert.match(saved.runs[0].strategyDigest, /^[a-f0-9]{64}$/)
  assert.deepEqual(replaySnapshotRun(saved, '2026-12-18').account, s.account)
  assert.equal('runs' in s, false); assert.equal('inputs' in s, false)
  const count = x.calls.length
  await Promise.all([x.runner.tick(), x.runner.tick(), x.runner.adoptAccount(null)])
  assert.deepEqual((await x.runner.readState()).account, s.account); assert.equal(x.calls.length, count)
  await x.runner.stop()
  const restarted = await createPaperRunner(x.params); x.runners.push(restarted)
  await restarted.adoptAccount(null); await restarted.tick()
  assert.deepEqual((await restarted.readState()).account, s.account)
  const migration = JSON.parse(await fs.readFile(path.join(x.dataDir, 'migration.json'), 'utf8'))
  assert.equal(migration.kind, 'confirmed-empty')
  const report = JSON.parse(await fs.readFile(path.join(x.dataDir, 'reports', '2026-12-18.json'), 'utf8'))
  assert.deepEqual(report, s.account.reports[0])
  x.setTime('2026-12-21T10:00:00+08:00')
  const next = await restarted.tick()
  assert.equal(next.account.reports.length, 2); assert.equal(next.account.initialExtraCash, 10000)
  assert.notEqual((await x.snapshot()).runs[1].inputs.accountBefore.cash, 10000, 'preserve previous cash, do not inject again')
})

test('existing account adopted byte-for-byte logically, retry original after progress, reject conflicts', async t => {
  const x = await setup(t), f = fixture(), q = Object.values(f.quotes).map(q => ({ ...q, status: 'fresh', stale: false }))
  const account = createPaperPortfolio(f.opening, q, f.history, { startedAt: '2026-12-18T09:31:00+08:00' })
  const before = structuredClone(account)
  await x.runner.adoptAccount(account, f.opening)
  assert.deepEqual((await x.runner.readState()).account, before)
  const result = await x.runner.tick()
  await x.runner.adoptAccount(before, f.opening)
  assert.deepEqual((await x.runner.readState()).account, result.account)
  await assert.rejects(x.runner.adoptAccount(null), e => e.code === 'MIGRATION_CONFLICT')
  const different = structuredClone(before); different.notice = 'a different valid historical ledger'
  await assert.rejects(x.runner.adoptAccount(different), e => e.code === 'MIGRATION_CONFLICT')
  assert.deepEqual((await x.runner.readState()).account, result.account)
})

test('already processed browser report is preserved; no requests or new fills', async t => {
  const x = await setup(t), f = fixture(), q = Object.values(f.quotes).map(q => ({ ...q, status: 'fresh', stale: false }))
  const base = createPaperPortfolio(f.opening, q, f.history, { startedAt: '2026-12-18T09:31:00+08:00' })
  const account = runDailyPaperStrategy(base, q, f.history, { runAt: '2026-12-18T09:32:00+08:00' })
  await x.runner.adoptAccount(account)
  const s = await x.runner.tick()
  assert.deepEqual(s.account, account); assert.equal(s.status.phase, 'done'); assert.equal(x.calls.length, 0)
})

for (const [name, change] of [
  ['stale', p => { for (const q of Object.values(p.quotes)) q.timestamp = '2026-12-18T09:57:59+08:00' }],
  ['future', p => { p.quotes['300274'].timestamp = '2026-12-18T10:00:01+08:00' }],
  ['zero volume', p => { p.quotes['300274'].volume = 0 }],
  ['missing quote', p => { delete p.quotes['300274'] }],
  ['previous day', p => { p.quotes['300274'].timestamp = '2026-12-17T10:00:00+08:00' }],
  ['duplicate quote', p => { p.quotes = [...Object.values(p.quotes), p.quotes['300274']] }],
]) test(`fail closed on ${name}; no account or run committed`, async t => {
  const x = await setup(t); await x.runner.adoptAccount(null)
  x.setTransform(p => { if (p.quotes) change(p); return p })
  const s = await x.runner.tick(), snapshot = await x.snapshot()
  assert.equal(s.status.phase, 'data-blocked'); assert.equal(s.account, null); assert.equal(snapshot.runs.length, 0)
  assert.equal(snapshot.days['2026-12-18'].executed, false)
})

for (const [name, change] of [
  ['short history', p => { p.history['300274'].bars = p.history['300274'].bars.slice(-20) }],
  ['future history', p => { p.history['300274'].bars.at(-1).date = '2026-12-21' }],
  ['invalid OHLC', p => { p.history['300274'].bars[0].low = 1e8 }],
  ['network', () => { throw new Error('ECONNREFUSED') }],
  ['partial upstream failure', p => { p.ok = false; p.error = 'one symbol unavailable' }],
]) test(`fail closed on ${name}; retain previous ledger`, async t => {
  const x = await setup(t); await x.runner.adoptAccount(null); await x.runner.tick()
  const before = (await x.runner.readState()).account
  x.setTime('2026-12-21T10:00:00+08:00')
  x.setTransform(p => { if (p.history) change(p); return p })
  const s = await x.runner.tick()
  assert.equal(s.status.phase, 'data-blocked'); assert.deepEqual(s.account, before)
  assert.equal((await x.snapshot()).runs.length, 1)
})

test('closed/lunch/weekend and gaps record state only, without reports', async t => {
  const x = await setup(t); await x.runner.adoptAccount(null)
  for (const time of ['2026-12-18T11:30:00+08:00', '2026-12-18T12:00:00+08:00', '2026-12-19T10:00:00+08:00', '2026-12-22T15:00:00+08:00']) {
    x.setTime(time); assert.equal((await x.runner.tick()).status.phase, 'closed')
  }
  const saved = await x.snapshot()
  assert.equal(saved.account, null); assert.equal(saved.runs.length, 0); assert.equal(x.calls.length, 0)
  assert.equal(saved.days['2026-12-21'].phase, 'offline')
})

test('history completes into lunch: no quotes, no funding, no report', async t => {
  const x = await setup(t); await x.runner.adoptAccount(null)
  x.setTransform((p, url) => { if (url.pathname === '/history') x.setTime('2026-12-18T12:00:00+08:00'); return p })
  const s = await x.runner.tick()
  assert.equal(s.status.phase, 'closed'); assert.equal(s.account, null); assert.equal(x.calls.length, 1)
})

test('pause persists across restart and suppresses requests', async t => {
  const x = await setup(t); await x.runner.adoptAccount(null); await x.runner.setPaused(true, { reason: 'operator pause' })
  await x.runner.stop()
  const r = await createPaperRunner(x.params); x.runners.push(r)
  assert.equal((await r.tick()).status.phase, 'paused'); assert.equal(x.calls.length, 0)
  await r.setPaused(false); assert.equal((await r.tick()).status.phase, 'done')
})

test('stop aborts an in-flight request and releases lock after it finishes', async t => {
  const x = await setup(t); await x.runner.adoptAccount(null)
  let notify
  const entered = new Promise(resolve => { notify = resolve })
  x.setTransform(async (p, url, opts) => { notify(); return await new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })) })
  const tick = x.runner.tick(); await entered
  await x.runner.stop(); await tick
  assert.equal((await x.snapshot()).account, null)
  await assert.rejects(fs.access(path.join(x.dataDir, 'runner.lock')), { code: 'ENOENT' })
})

test('pause aborts in-flight request, without creating account', async t => {
  const x = await setup(t); await x.runner.adoptAccount(null)
  let notify
  const entered = new Promise(resolve => { notify = resolve })
  x.setTransform(async (p, url, opts) => { notify(); return await new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })) })
  const tick = x.runner.tick(); await entered
  await x.runner.setPaused(true); await tick
  assert.equal((await x.runner.readState()).status.phase, 'paused'); assert.equal((await x.snapshot()).account, null)
})

test('process lock rejects a second writer and live-owner recovery', async t => {
  const x = await setup(t)
  await assert.rejects(createPaperRunner(x.params), e => e.code === 'RUNNER_LOCKED')
  await assert.rejects(recoverRunnerLock(x.dataDir), e => e.code === 'RUNNER_LOCKED')
  const health = await readRunnerState({ dataDir: x.dataDir })
  assert.equal(health.runtime.locked, true); assert.equal(health.runtime.pid, process.pid)
})

test('explicit recovery of a terminated child process lock', async t => {
  const x = await setup(t); await x.runner.stop()
  const moduleUrl = new URL('./paper_runner.mjs', import.meta.url).href
  const script = `const {createPaperRunner}=await import(${JSON.stringify(moduleUrl)}); await createPaperRunner({dataDir:${JSON.stringify(x.dataDir)}}); process.exit(0)`
  const child = await exec(process.execPath, ['--input-type=module', '-e', script])
  assert.equal(child.stderr, '')
  await assert.rejects(createPaperRunner(x.params), e => e.code === 'RUNNER_LOCKED')
  assert.equal((await recoverRunnerLock(x.dataDir)).recovered, true)
  const r = await createPaperRunner(x.params); x.runners.push(r)
  assert.equal((await r.readState()).status.phase, 'migration-pending')
})

test('corrupt canonical snapshot remains visible as fatal and is never reset', async t => {
  const x = await setup(t); await x.runner.stop()
  await fs.writeFile(path.join(x.dataDir, 'state.json'), '{broken')
  const r = await createPaperRunner(x.params); x.runners.push(r)
  assert.equal((await r.readState()).status.phase, 'fatal')
  r.start()
  assert.equal((await r.tick()).status.phase, 'fatal')
  await assert.rejects(r.adoptAccount(null), e => e.code === 'FATAL_STATE_READ')
  assert.equal(await fs.readFile(path.join(x.dataDir, 'state.json'), 'utf8'), '{broken')
  assert.equal((await readRunnerState({ dataDir: x.dataDir })).status.phase, 'fatal')
})

test('damaged input digest blocks restart/replay rather than reset', async t => {
  const x = await setup(t); await x.runner.adoptAccount(null); await x.runner.tick(); await x.runner.stop()
  const s = await x.snapshot(); s.runs[0].inputs.quotes[0].price += 1
  assert.throws(() => replaySnapshotRun(s, '2026-12-18'), /mismatch/)
  await fs.writeFile(path.join(x.dataDir, 'state.json'), JSON.stringify(s))
  const r = await createPaperRunner(x.params); x.runners.push(r)
  assert.equal((await r.readState()).status.phase, 'fatal')
})

test('isolated bootstrap is opt-in and uses an explicit receipt', async t => {
  const x = await setup(t, { adoptionRequired: false })
  assert.equal((await x.runner.readState()).migration.kind, 'isolated')
  assert.equal((await x.runner.tick()).account.initialExtraCash, 10000)
})

test('CLI --health is read-only and omits full run inputs', async t => {
  const x = await setup(t); await x.runner.adoptAccount(null); await x.runner.tick()
  const output = await exec(process.execPath, [fileURLToPath(new URL('./paper_runner.mjs', import.meta.url)), '--health', '--data-dir', x.dataDir])
  const state = JSON.parse(output.stdout)
  assert.equal(state.runtime.locked, true); assert.equal(state.account.reports.length, 1)
  assert.equal('runs' in state, false); assert.equal('inputs' in state, false)
})

test('JSON null and structurally incomplete snapshots are fatal, not empty accounts', async t => {
  for (const raw of ['null', '{}']) {
    const x = await setup(t); await x.runner.stop()
    await fs.writeFile(path.join(x.dataDir, 'state.json'), raw)
    const r = await createPaperRunner(x.params); x.runners.push(r)
    assert.equal((await r.readState()).status.phase, 'fatal')
    assert.equal((await readRunnerState({ dataDir: x.dataDir })).status.phase, 'fatal')
    assert.equal(await fs.readFile(path.join(x.dataDir, 'state.json'), 'utf8'), raw)
  }
})

test('handshake retry can omit the identical original opening after progress', async t => {
  const x = await setup(t), f = fixture()
  await x.runner.adoptAccount(null, f.opening)
  await x.runner.tick()
  await x.runner.adoptAccount(null)
  assert.equal((await x.runner.readState()).account.reports.length, 1)
  const other = structuredClone(f.opening); other.sourceNote = 'different opening'
  await assert.rejects(x.runner.adoptAccount(null, other), e => e.code === 'MIGRATION_CONFLICT')
})

test('request timeout fails closed even when injected transport ignores abort', async t => {
  const x = await setup(t, { timeoutMs: 20 })
  await x.runner.adoptAccount(null)
  x.setTransform(() => new Promise(() => {}))
  const result = await x.runner.tick()
  assert.equal(result.status.phase, 'data-blocked')
  assert.equal(result.account, null)
  assert.equal((await x.snapshot()).runs.length, 0)
})

test('timer start repeatedly checks without duplicate reports and stop clears the timer', async t => {
  const x = await setup(t, { intervalMs: 20 })
  await x.runner.adoptAccount(null)
  x.runner.start(); x.runner.start()
  const deadline = Date.now() + 5000
  while ((await x.runner.readState()).account?.reports.length !== 1) {
    if (Date.now() > deadline) throw new Error('timer did not execute')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await new Promise(resolve => setTimeout(resolve, 60))
  await x.runner.stop()
  const result = await x.runner.readState()
  assert.equal(result.account.reports.length, 1); assert.equal(result.runtime.running, false); assert.equal(result.runtime.locked, false)
  assert.equal(x.calls.length, 2)
})
