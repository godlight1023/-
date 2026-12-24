import { test as base, expect } from '@playwright/test'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { createOpeningPortfolio } from '../src/domain/openingPortfolio.js'
import { createPaperPortfolio, runDailyPaperStrategy } from '../src/domain/paperPortfolio.js'
import { createPaperRunner, replaySnapshotRun } from '../tools/paper_runner.mjs'
import { createPaperApiServer, listenLocal } from '../tools/paper_service.mjs'

const PAPER_KEY = 'qinghe.paper-trading.v1'
const OPENING_KEY = 'qinghe.opening-portfolio.v1'
const AUTO_KEY = 'qinghe.paper-auto-status.v1'
const SEED_KEY = 'paper-strategy-e2e-seeded'
const FIRST_DATE = '2026-12-18'
const NEXT_DATE = '2026-12-21'
const INITIAL_MS = Date.parse(`${FIRST_DATE}T10:00:00+08:00`)
const OPENING = { ...createOpeningPortfolio(), importedAt: '2026-12-16T02:00:00.000Z' }
const OPENING_RAW = JSON.stringify(OPENING)
// Independent expected universe: do not derive this assertion from runner requests.
const CODES = ['300274', '300682', '600703', '159609', '159752', '159770', '159915', '513330', '588000']
const PRICES = [67.37, 8.16, 8.01, 0.384, 0.441, 0.935, 2.378, 0.288, 1.419]

function marketInputs(ms) {
  const date = new Date(ms + 8 * 3600_000).toISOString().slice(0, 10)
  const days = []
  for (let cursor = Date.parse(`${date}T00:00:00Z`) - 86400_000; days.length < 30; cursor -= 86400_000) {
    if (![0, 6].includes(new Date(cursor).getUTCDay())) days.unshift(new Date(cursor).toISOString().slice(0, 10))
  }
  const quotes = {}, history = {}
  CODES.forEach((code, index) => {
    const price = PRICES[index]
    quotes[code] = {
      code, name: OPENING.holdings.find(p => p.code === code).name, source: 'tencent-qt',
      timestamp: new Date(ms).toISOString(), price, prevClose: price, open: price,
      high: price * 1.01, low: price * .99, volume: 100000, amount: 2000000,
    }
    history[code] = {
      code, source: 'tencent-kline', signalOnly: true, error: null,
      priceBasis: index >= 3 ? 'unadjusted-etf-daily' : 'qfq-indicator-only',
      bars: days.map((date, index) => {
        // Falling completed history with a lower current mark triggers real domain reductions.
        const close = price * (1.4 - index * .01)
        return { date, open: close, high: close, low: close, close, volume: 100000 }
      }),
    }
  })
  return { quotes, history }
}

function legacyAccount({ processed = false } = {}) {
  const { quotes, history } = marketInputs(INITIAL_MS)
  const normalized = Object.values(quotes).map(q => ({ ...q, status: 'fresh', stale: false }))
  const account = createPaperPortfolio(OPENING, normalized, history, { extraCash: 10000, startedAt: `${FIRST_DATE}T09:31:00+08:00` })
  return processed ? runDailyPaperStrategy(account, normalized, history, { runAt: `${FIRST_DATE}T09:32:00+08:00` }) : account
}

const rawStorage = (page, key) => page.evaluate(key => localStorage.getItem(key), key)
const stored = async (page, key) => JSON.parse(await rawStorage(page, key))

// These are integration tests, not the deleted browser scheduler's tests. Runner data
// is always under os.tmpdir(); neither file authority nor market networking is shared
// with a running user service. The browser may access local app assets on 5173 only.
const test = base.extend({
  backend: async ({ context }, use) => {
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), 'qinghe-paper-architecture-'))
    let ms = INITIAL_MS, mode = 'valid', apiOffline = false, api = null, runner = null
    const marketRequests = [], apiRequests = [], forbiddenQuoteRequests = [], unexpectedRequests = [], proxyErrors = []
    const fetchImpl = async (input, options) => {
      // This injected transport NEVER calls fetch. Even an unexpected URL fails locally.
      const url = new URL(input)
      expect(url.origin).toBe('http://127.0.0.1:8765')
      expect(['/history', '/quote']).toContain(url.pathname)
      expect(options.method).toBe('GET')
      expect(url.searchParams.get('codes').split(',').sort()).toEqual([...CODES].sort())
      if (url.pathname === '/history') expect(url.searchParams.get('count')).toBe('30')
      marketRequests.push({ path: url.pathname, date: new Date(ms + 8 * 3600_000).toISOString().slice(0, 10) })
      if (mode === 'network') throw new Error('Injected adapter offline; no real request made')
      const { quotes, history } = marketInputs(ms)
      if (mode === 'stale') quotes['300274'].timestamp = new Date(ms - 600000).toISOString()
      if (mode === 'zero-volume') quotes['300274'].volume = 0
      if (mode === 'short-history') history['300274'].bars = history['300274'].bars.slice(-20)
      return { ok: true, status: 200, json: async () => url.pathname === '/history'
        ? { ok: true, history, source: 'tencent-kline', fetchedAt: new Date(ms).toISOString() }
        : { ok: true, quotes, source: 'tencent-qt', fetchedAt: new Date(ms).toISOString() } }
    }
    const create = () => createPaperRunner({ dataDir, adoptionRequired: true, now: () => ms, fetchImpl, intervalMs: 50, timeoutMs: 500 })
    try {
      runner = await create()
      // Keep the same HTTP listener/token across a core restart. These are delegation
      // methods only; all validation, migration, persistence and fills run in the core.
      api = createPaperApiServer({ runner: {
        readState: (...args) => runner.readState(...args),
        adoptAccount: (...args) => runner.adoptAccount(...args),
        setPaused: (...args) => runner.setPaused(...args),
      } })
      const address = await listenLocal(api, 0)
      const apiOrigin = `http://127.0.0.1:${address.port}`
      expect([8765, 8766, 5173]).not.toContain(address.port)
      await context.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url())
        if (url.port === '8765') {
          forbiddenQuoteRequests.push(request.url())
          return route.abort('blockedbyclient')
        }
        if (url.port === '8766') {
          const entry = { path: url.pathname, method: request.method(), body: request.postDataJSON() }
          apiRequests.push(entry)
          if (apiOffline) return route.abort('internetdisconnected')
          try {
            const headers = await request.allHeaders()
            // Native Node fetch is allowed ONLY to this test's random-port API.
            // Preserve Origin and mutation token so the real API enforces its policy.
            const response = await fetch(`${apiOrigin}${url.pathname}${url.search}`, {
              method: request.method(), redirect: 'error', signal: AbortSignal.timeout(5000),
              headers: {
                ...(headers.origin ? { Origin: headers.origin } : {}),
                ...(headers['content-type'] ? { 'Content-Type': headers['content-type'] } : {}),
                ...(headers['x-paper-token'] ? { 'X-Paper-Token': headers['x-paper-token'] } : {}),
                ...(headers['sec-fetch-site'] ? { 'Sec-Fetch-Site': headers['sec-fetch-site'] } : {}),
              },
              ...(['GET', 'HEAD'].includes(request.method()) ? {} : { body: request.postData() }),
            })
            entry.status = response.status
            return await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() })
          } catch (error) {
            // Closing a page can cancel an in-flight route, but proxy/server errors
            // must never silently become a successful assertion about background work.
            if (!request.frame().isDetached()) proxyErrors.push(error.message)
            await route.abort('failed').catch(() => {})
          }
          return
        }
        if (url.origin === 'http://127.0.0.1:5173') return route.continue()
        unexpectedRequests.push(request.url())
        return route.abort('blockedbyclient')
      })
      const backend = {
        dataDir, marketRequests, apiRequests,
        get runner() { return runner },
        setTime(value) { ms = Date.parse(value) },
        setMode(value) { mode = value },
        setOffline(value) { apiOffline = value },
        async restart() { await runner.stop(); runner = await create() },
        async snapshot() { return JSON.parse(await fs.readFile(path.join(dataDir, 'state.json'), 'utf8')) },
        async seed(raw = null) {
          await context.addInitScript(({ raw, opening, paperKey, openingKey, seedKey }) => {
            // Seed once per browser context, not on refresh or reopening a page.
            if (localStorage.getItem(seedKey)) return
            localStorage.setItem(seedKey, 'yes')
            localStorage.setItem(openingKey, opening)
            if (raw !== null) localStorage.setItem(paperKey, raw)
          }, { raw, opening: OPENING_RAW, paperKey: PAPER_KEY, openingKey: OPENING_KEY, seedKey: SEED_KEY })
        },
      }
      await use(backend)
    } finally {
      await runner?.stop()
      if (api?.listening) {
        await new Promise((resolve, reject) => {
          api.close(error => error ? reject(error) : resolve())
          api.closeAllConnections()
        })
      }
      await fs.rm(dataDir, { recursive: true, force: true })
      expect(forbiddenQuoteRequests, 'the browser must not request a quote/history adapter').toEqual([])
      expect(unexpectedRequests, 'external networking must be blocked').toEqual([])
      expect(proxyErrors, 'temporary API proxy must remain healthy').toEqual([])
      expect(apiRequests.every(r => ['/paper/state', '/paper/session', '/paper/adopt', '/paper/pause', '/paper/review', '/health'].includes(r.path))).toBe(true)
    }
  },
})

test.use({ serviceWorkers: 'block' })

async function openStrategy(page) {
  await page.goto('/')
  await page.getByRole('button', { name: '模拟策略', exact: true }).click()
  await expect(page.getByTestId('simulated-strategy')).toBeVisible()
}
async function refreshMirror(page) {
  // Ask the real bridge for a GET; this event does not execute a strategy.
  await page.evaluate(() => window.dispatchEvent(new Event('qinghe-paper-runner-refresh')))
}
async function expectMigrated(page) {
  await expect.poll(async () => (await stored(page, AUTO_KEY))?.migrated).toBe(true)
  await expect.poll(async () => (await stored(page, AUTO_KEY))?.authority).toBe('local-paper-runner')
}
async function expectMirror(page, account) {
  await expect.poll(() => stored(page, PAPER_KEY)).toEqual(account)
  await expect(page.getByTestId('paper-report-valuation')).toBeVisible()
  await expect(page.getByTestId('simulated-strategy').locator('.sim-history summary')).toHaveCount(account.reports.length)
}

// No page is opened here: a real file authority requires explicit adoption even
// while its Node timer is running, so it cannot fund a second browser account.
test('backend stays migration-pending without a browser handshake and makes no market requests', async ({ backend }) => {
  backend.runner.start()
  await expect.poll(async () => (await backend.snapshot()).days[FIRST_DATE]?.checks).toBeGreaterThan(1)
  await backend.runner.stop()
  const snapshot = await backend.snapshot()
  expect(snapshot.status.phase).toBe('migration-pending')
  expect(snapshot.account).toBeNull()
  expect(snapshot.migration).toBeNull()
  expect(snapshot.runs).toEqual([])
  expect(backend.marketRequests).toEqual([])
})

test('automatic empty-account adoption, real daily report and mirror; refresh never injects cash or trades', async ({ page, backend }) => {
  await backend.seed()
  await openStrategy(page)
  await expectMigrated(page)
  const adopted = await backend.runner.readState()
  expect(adopted.migration.kind).toBe('confirmed-empty')
  expect(adopted.account).toBeNull()
  const adoption = backend.apiRequests.find(r => r.path === '/paper/adopt')
  expect(adoption.method).toBe('POST')
  expect(adoption.body.account).toBeNull()
  expect(adoption.body.opening).toEqual(OPENING)

  const state = await backend.runner.tick()
  expect(state.status.phase).toBe('done')
  expect(state.account.initialExtraCash).toBe(10000)
  expect(state.account.reports).toHaveLength(1)
  expect(state.account.trades.length).toBeGreaterThan(0)
  await refreshMirror(page)
  await expectMirror(page, state.account)
  expect(await rawStorage(page, OPENING_KEY)).toBe(OPENING_RAW)
  const snapshot = await backend.snapshot()
  expect(snapshot.runs).toHaveLength(1)
  expect(snapshot.runs[0].inputs.accountBefore.cash).toBe(10000)
  expect(replaySnapshotRun(snapshot, FIRST_DATE).account).toEqual(state.account)

  const requestCount = backend.marketRequests.length
  await page.reload()
  await expectMigrated(page)
  await expectMirror(page, state.account)
  await Promise.all([backend.runner.tick(), backend.runner.tick()])
  await refreshMirror(page)
  await expectMirror(page, state.account)
  expect((await backend.runner.readState()).account).toEqual(state.account)
  expect(backend.marketRequests).toHaveLength(requestCount)
  expect(backend.apiRequests.filter(r => r.path === '/paper/adopt')).toHaveLength(1)
  expect(await rawStorage(page, OPENING_KEY)).toBe(OPENING_RAW)
})

test('closing the page does not stop Node timer execution; restart restores files and reconnect mirrors without refueling', async ({ page, context, backend }) => {
  await backend.seed()
  await openStrategy(page)
  await expectMigrated(page)
  const first = await backend.runner.tick()
  await refreshMirror(page)
  await expectMirror(page, first.account)
  await page.close()
  expect(context.pages()).toHaveLength(0)

  backend.setTime(`${NEXT_DATE}T10:00:00+08:00`)
  backend.runner.start()
  // No browser, navigation, route or frontend event triggers this execution.
  await expect.poll(async () => (await backend.runner.readState()).account?.reports.length).toBe(2)
  await backend.runner.stop()
  const background = await backend.snapshot()
  expect(background.account.reports.map(r => r.date)).toEqual([FIRST_DATE, NEXT_DATE])
  expect(background.account.initialExtraCash).toBe(10000)
  expect(background.runs[1].inputs.accountBefore).toEqual(first.account)
  expect(background.runs[1].inputs.accountBefore.cash).toBe(first.account.cash)
  expect(background.days['2026-12-20'].phase).toBe('offline')
  expect(replaySnapshotRun(background, NEXT_DATE).account).toEqual(background.account)
  expect(backend.marketRequests.map(r => r.date)).toEqual([FIRST_DATE, FIRST_DATE, NEXT_DATE, NEXT_DATE])
  const requests = backend.marketRequests.length

  await backend.restart()
  expect((await backend.runner.readState()).account).toEqual(background.account)
  await backend.runner.tick()
  expect(backend.marketRequests).toHaveLength(requests)
  const reopened = await context.newPage()
  await openStrategy(reopened)
  await expectMigrated(reopened)
  await expectMirror(reopened, background.account)
  await reopened.reload()
  await expectMigrated(reopened)
  await expectMirror(reopened, background.account)
  expect(backend.apiRequests.filter(r => r.path === '/paper/adopt')).toHaveLength(1)
  expect((await backend.snapshot()).migration).toEqual(background.migration)
  expect(await rawStorage(reopened, OPENING_KEY)).toBe(OPENING_RAW)
})

test('existing browser report migrates intact and suppresses same-day execution', async ({ page, backend }) => {
  const account = legacyAccount({ processed: true })
  await backend.seed(JSON.stringify(account))
  await openStrategy(page)
  await expectMigrated(page)
  const state = await backend.runner.tick()
  expect(state.migration.kind).toBe('existing-account')
  expect(state.account).toEqual(account)
  expect(state.account.cash).toBe(account.cash)
  expect(backend.marketRequests).toEqual([])
  await expectMirror(page, account)
  await page.reload()
  await expectMigrated(page)
  await expectMirror(page, account)
  expect((await backend.snapshot()).runs).toEqual([]) // Never fabricate old report inputs.
  expect(backend.apiRequests.filter(r => r.path === '/paper/adopt')).toHaveLength(1)
})

test('backend outage preserves legacy bytes; no frontend fallback trades or funding', async ({ page, backend }) => {
  const raw = JSON.stringify(legacyAccount({ processed: true }))
  await backend.seed(raw)
  backend.setOffline(true)
  await openStrategy(page)
  await expect.poll(async () => (await stored(page, AUTO_KEY))?.phase).toBe('offline')
  await refreshMirror(page)
  await expect(page.getByTestId('paper-auto-status')).toContainText('不会退回前台交易')
  expect(await rawStorage(page, PAPER_KEY)).toBe(raw)
  expect((await backend.snapshot()).migration).toBeNull()
  expect((await backend.snapshot()).account).toBeNull()
  expect(backend.marketRequests).toEqual([])
  expect(backend.apiRequests.filter(r => r.path === '/paper/adopt')).toEqual([])

  backend.setOffline(false)
  await refreshMirror(page)
  await expectMigrated(page)
  expect((await backend.runner.readState()).account).toEqual(JSON.parse(raw))
  expect(backend.marketRequests).toEqual([])
})

test('conflicting browser ledger cannot overwrite the authoritative file account', async ({ page, backend }) => {
  const account = legacyAccount({ processed: true })
  await backend.runner.adoptAccount(account, OPENING)
  const different = { ...account, notice: 'A different valid legacy account: reject instead of overwrite' }
  const raw = JSON.stringify(different)
  await backend.seed(raw)
  await openStrategy(page)
  await expect.poll(async () => (await stored(page, AUTO_KEY))?.phase).toBe('error')
  await expect.poll(() => backend.apiRequests.find(r => r.path === '/paper/adopt')?.status).toBe(409)
  expect((await stored(page, AUTO_KEY)).migrated).toBe(false)
  expect(await rawStorage(page, PAPER_KEY)).toBe(raw)
  expect((await backend.runner.readState()).account).toEqual(account)
  expect(backend.marketRequests).toEqual([])
})

for (const [label, raw] of [['invalid JSON', '{broken'], ['JSON null', 'null']]) {
  test(`corrupt legacy ${label} never becomes an empty-account handshake`, async ({ page, backend }) => {
    await backend.seed(raw)
    await openStrategy(page)
    await expect.poll(async () => (await stored(page, AUTO_KEY))?.code).toBe('LOCAL_LEDGER_INVALID')
    expect(await rawStorage(page, PAPER_KEY)).toBe(raw)
    expect(backend.apiRequests.filter(r => r.path === '/paper/adopt')).toEqual([])
    expect((await backend.snapshot()).migration).toBeNull()
    expect((await backend.snapshot()).account).toBeNull()
    expect(backend.marketRequests).toEqual([])
  })
}

for (const mode of ['stale', 'zero-volume', 'short-history', 'network', 'lunch']) {
  test(`real runner ${mode} check persists only non-execution status and browser mirrors it`, async ({ page, backend }) => {
    backend.setMode(mode)
    if (mode === 'lunch') backend.setTime(`${FIRST_DATE}T12:00:00+08:00`)
    await backend.seed()
    await openStrategy(page)
    await expectMigrated(page)
    const expected = mode === 'lunch' ? 'closed' : 'data-blocked'
    expect((await backend.runner.tick()).status.phase).toBe(expected)
    await refreshMirror(page)
    await expect.poll(async () => (await stored(page, AUTO_KEY))?.phase).toBe(expected)
    await expect(page.getByTestId('paper-report-valuation')).toHaveCount(0)
    expect(await rawStorage(page, PAPER_KEY)).toBeNull()
    const snapshot = await backend.snapshot()
    expect(snapshot.account).toBeNull()
    expect(snapshot.runs).toEqual([])
    expect(snapshot.days[FIRST_DATE]).toMatchObject({ phase: expected, executed: false })
    await expect(fs.access(path.join(backend.dataDir, 'reports', `${FIRST_DATE}.json`))).rejects.toMatchObject({ code: 'ENOENT' })
    if (mode === 'lunch') expect(backend.marketRequests).toEqual([])
    // A fresh browser poll must not initiate another backend market run.
    const count = backend.marketRequests.length
    await refreshMirror(page)
    await expectMigrated(page)
    expect(backend.marketRequests).toHaveLength(count)
  })
}

test('pause and resume controls mutate only the real backend, then mirror acknowledged status', async ({ page, backend }) => {
  await backend.seed()
  await openStrategy(page)
  await expectMigrated(page)
  await page.getByRole('button', { name: '暂停后台模拟', exact: true }).click()
  await expect.poll(async () => (await backend.runner.readState()).paused).toBe(true)
  await expect.poll(async () => (await stored(page, AUTO_KEY))?.phase).toBe('paused')
  expect((await backend.runner.tick()).account).toBeNull()
  expect(backend.marketRequests).toEqual([])
  await page.getByRole('button', { name: '恢复后台模拟', exact: true }).click()
  await expect.poll(async () => (await backend.runner.readState()).paused).toBe(false)
  const state = await backend.runner.tick()
  await refreshMirror(page)
  await expectMirror(page, state.account)
  const mutations = backend.apiRequests.filter(r => r.path === '/paper/pause' && r.method === 'POST')
  expect(mutations.map(r => r.body)).toEqual([{ paused: true }, { paused: false }])
})
