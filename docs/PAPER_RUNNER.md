# Local paper runner core

`tools/paper_runner.mjs` is an ESM module and a standalone CLI. It uses Node native
`fetch`, filesystem/crypto APIs, and the existing opening/paper portfolio domain
modules. The core has no broker credentials or order submission. The integration HTTP service is `tools/paper_service.mjs`; user-scoped supervisor/startup scripts launch it and the quote adapter.

## API contract

```js
import {
  createPaperRunner, openPaperRunner, DEFAULT_DATA_DIR,
  readRunnerState, recoverRunnerLock, replaySnapshotRun,
} from '../tools/paper_runner.mjs'

const runner = await createPaperRunner({
  dataDir: DEFAULT_DATA_DIR, // E:\模拟\data\paper-runner
  now: Date.now,            // () => finite milliseconds; test injection
  adoptionRequired: true,   // default; never silently import or inject cash
  baseUrl: 'http://127.0.0.1:8765',
  intervalMs: 60_000,
  timeoutMs: 30_000,
  fetchImpl: globalThis.fetch,
})

await runner.readState()
await runner.adoptAccount(accountOrExplicitNull, optionalOpening)
await runner.tick()
await runner.setPaused(true, { reason: 'operator pause' })
await runner.setPaused(false)
runner.start()           // void; immediate check, then interval after each check
await runner.stop()      // Promise<void>; abort, drain serialized work, unlock
```

`openPaperRunner` is an alias of `createPaperRunner`. Creating the core acquires
its writer lock and reads/initializes metadata, but does not start a timer. Methods
return promises except `start()`. All mutations are serialized. `dataDir` is also
available as `runner.dataDir`. `stop()` is idempotent and terminal for that instance.

`readState()` returns a detached object without audit inputs:

```js
{
  status: { phase, date, updatedAt, message, code, lastProcessedDate, mode },
  account: null, // or the current validated domain account
  latestQuotes: [], // last successful quotes, freshness recomputed at read time
  migration: null, // or migration receipt
  paused: false,
  runtime: { running, locked, pid, dataDir },
}
```

Possible normal phases: `migration-pending`, `migration-ready`, `ready`, `checking`,
`done`, `closed`, `paused`, `data-blocked`, `stopped`. `fatal` means the persisted
snapshot cannot safely be loaded or a scheduler operation failed. The API remains
readable; automatic reset, adoption, and account creation are forbidden. A caller
may still call `start()` so health remains available. Stop and investigate the
preserved files; do not delete the snapshot and silently issue another ¥10,000.

A second writer fails during creation with `error.code === 'RUNNER_LOCKED'`.
Invalid or conflicting adoption rejects the call without changing the account.
`MIGRATION_CONFLICT` means an existing receipt/file account differs.

## Migration and ownership (required integration contract)

The integrating service MUST first disable all browser account writers, then call
`adoptAccount`. A filesystem lock cannot disable an old page writing localStorage.
The runner never reads browser storage itself and never invents an empty old account.

- `adoptAccount(existingAccount, opening?)` validates and preserves its cash,
  historical costs, holdings, reports, and trades. No new cash is added.
- `adoptAccount(null, opening?)` explicitly confirms no old browser account exists.
  Only then may the first valid market run create screenshot holdings plus exactly
  ¥10,000 of virtual cash. A failed market check creates no account or report.
- The exact original account digest and migration request digest are retained.
  Retrying the original handshake after trading has progressed is a no-op. Sending
  an identical current account is also a no-op. A different old account cannot
  overwrite the file account. Supplying a different opening record is rejected.
- Omitting `opening` in a retry reuses the committed opening record. If supplied,
  it is validated against the screenshot rules and must match that record.
- The service should use ONE consistent absolute `dataDir` for its runner,
  supervisor, health/replay commands, and recovery. `paper_service.mjs` may override
  the core default (for example with `E:\模拟\.paper-runtime`); pass that directory
  explicitly when running the CLI. Do not start a standalone default runner as a
  second authority beside the service.

## Canonical commit and derived JSON

`dataDir/state.json` is the only authoritative snapshot and commit point. Each
write uses an exclusive temporary file, file flush (`sync`), and same-directory
rename. A successful run publishes the following TOGETHER in that one snapshot:

- current account, opening record, migration receipt, pause state, status and days;
- `runs[].inputs`: full normalized quotes, full history, config, `runAt`, and the
  exact `accountBefore` used by the deterministic strategy;
- `runs[].inputDigest`: SHA-256 of canonical JSON for those inputs;
- `runs[].sourceHashes` and `strategyDigest`: SHA-256 for the strategy, opening
  module, quote normalizer, and runner source files, plus their canonical map;
- `runs[].accountAfterDigest`: SHA-256 of the resulting full account.

No input sidecar is required for a valid commit. Serialization, validation, and
input digest generation happen before publication. Rejection leaves the previous
account/runs intact; only a non-execution status may be committed. Sources changing
since ESM import block execution until restart, so hashes cannot silently describe
different running code.

Disposable views are regenerated from the canonical snapshot:

```text
state.json                authoritative full snapshot, includes all run inputs
migration.json            migration receipt (null before handshake)
account.json              account view (null before first valid creation)
opening.json              screenshot opening record
status.json               latest status plus per-date check/non-execution records
reports/YYYY-MM-DD.json    actual strategy reports only
runner.lock               exclusive writer PID/host/token
```

View repair failures are returned as `status.viewError`; the authoritative commit
is not rolled back or re-executed. Restart repairs views. A corrupt canonical file,
JSON `null` canonical file, or derived files without a canonical snapshot fails
closed instead of recreating an account. An interrupted temporary file is ignored.
Do not use the independent view files as a transaction boundary.

## Execution and non-execution records

The runner checks weekdays in Asia/Shanghai, using half-open intervals
`09:30 <= time < 11:30` and `13:00 <= time < 15:00`. This is an observation window,
not a complete exchange holiday calendar. A holiday has no fresh same-date quotes
and therefore cannot cause a trade. No retroactive trade is generated on restart.

History is loaded before the execution-reference quote request. Every symbol needs
at least 21 valid completed daily bars; the newest must be less than 14 calendar
days old (a conservative additional block after long data gaps). Full date/OHLC
validation, fees, ETF precision, T+1 assumptions, stop rules and portfolio constraints
come from the existing domain modules. Quotes must have unique complete identities,
positive price/volume, today's timestamp, no future timestamp, and age <=120 seconds.
Market window, pause/stop, date and freshness are rechecked immediately before the
atomic snapshot rename. All requested symbols must succeed. There is no stale-price
fallback, provider retry loop, or synthetic fill price.

A report already committed for the date prevents requests and repeated trading.
`status.json.days` records checks and reasons for closed windows, missing migration,
pause, network/data failure and execution. Dates skipped between checks are recorded
as `offline` when the runner next observes them. An absent/offline process cannot
write observations while the computer is off; those retrospective records explicitly
say no check was recorded. They never claim a strategy decision or create a report.
`dailyPnl` remains the existing report-to-report mark, not an invented closing mark.

## Lock and shutdown

The process owns `runner.lock` for its entire lifetime, including pause and migration
waiting. The file is created exclusively with a PID, hostname and random owner token.
Only its owner token can remove it on clean shutdown. Locks are never stolen by age.

`stop()` stops timers, aborts in-flight fetches, waits for queued/current operations,
then releases the lock. An operation already atomically published before shutdown
remains committed; the next process sees its report and does not rerun it. Ctrl+C
and SIGTERM use this path. A hard kill can leave a lock: recovery is explicit and
checks the owner PID is absent and hostname matches. Alive, ambiguous, malformed,
foreign-host or PID-reused owners are not reclaimed. Recovery operations also have
an exclusive recovery lock. A corrupt lock needs operator investigation.

## CLI, health and offline replay

Run the existing read-only quote adapter separately (the integrating supervisor
should own its lifecycle):

```powershell
python tools/quote_adapter.py
```

Default CLI is migration-gated. In production the HTTP service should create the
runner itself and call the migration API; do not launch another writer:

```powershell
node tools/paper_runner.mjs
node tools/paper_runner.mjs --once
node tools/paper_runner.mjs --health --data-dir E:\模拟\.paper-runtime
node tools/paper_runner.mjs --recover-lock --data-dir E:\模拟\.paper-runtime
node tools/paper_runner.mjs --replay 2026-12-18 --data-dir E:\模拟\.paper-runtime
```

`--health` does not take the writer lock or mutate any file. It emits the same compact
state plus lock/PID liveness; fatal/missing snapshot returns exit code 1. Read the
phase and runtime fields, not just the exit code. Library callers can use
`readRunnerState({dataDir})` and `recoverRunnerLock(dataDir)`. Health liveness is a
conservative PID check, not a supervisor heartbeat/command-line identity guarantee.
`--once` returns 1 on `fatal` or `data-blocked`; waiting migration/closed are normal.

`replaySnapshotRun(snapshot, date)` has no network or writes. It validates the
persisted inputs/digests and source revision, runs the existing strategy against
`accountBefore`, and compares the entire resulting account digest. It returns
`{ok:true,date,inputDigest,strategyDigest,account}` or throws on mismatch. Migrated
legacy reports may have no historical input snapshot and cannot be reconstructed
by this feature. Keep the matching source revision for replay after code changes.

Explicit independent testing is supported, but is NOT a migration bypass for the
production account:

```powershell
node tools/paper_runner.mjs --bootstrap-isolated --once
```

That flag defaults to `E:\模拟\data\paper-runner-isolated` and refuses the default
production directory. At the core API level `adoptionRequired:false` is explicit
isolated initialization; the service should always retain the default `true`.

## Tests

```powershell
node --test tools/paper_runner.test.mjs
npm test
```

Runner tests use temporary directories and injected public-adapter responses. They
never touch a user account, call a real broker, or count mock fills as user trades.


## Integrated local service (2026-12-19)

The authoritative production directory is `E:\模拟\.paper-runtime`, excluded from source control and backed up locally. Start via `npm run paper:supervise`; to register current-user logon startup, `npm run paper:autostart` uses a hidden interactive logon task with no stored credentials/elevation. Supervisor checks/restarts helpers every 15 seconds. HTTP API and static UI bind strictly to loopback (`8766` and `5173`). The service starts the runner with adoption required, and handles safe dead same-host lock recovery only after the core refuses a new writer.

The browser never executes the strategy. It receives the old local ledger, validates it, and sends an authenticated one-time migration handshake. Existing account is adopted as-is; explicit null is required to authorize initial holdings + exactly ¥10,000. Conflicts/corrupt values preserve source data and fail closed. The UI mirrors backend state, report, recent quotes and review; backend outage disables valuations and never falls back to a second writer.

An origin allowlist, Host validation, cross-site rejection, same-origin UI CSP, body size limits, constant-time in-memory session token for mutations, and only `/paper/adopt` and `/paper/pause` mutation routes protect the local API. There is deliberately no arbitrary trade/execute route. The token is lost on service restart and is never persisted in URLs/logs. These controls are defense in depth for a same-user local service, not protection from another malicious process running under the same Windows account.

Runner keeps `state.json` as the sole canonical atomic snapshot; derived account/status/report/review files are views. Every successful run commits data inputs, source hashes, strategy hash, input digest, before/after account and decisions atomically. Offline replay verifies those hashes but cannot reconstruct the pre-migration report, since the old browser format did not retain original input bars. The service stores rolling local snapshots under `backups/` (up to 30); they are not cloud backups and are never automatically restored over a conflicting ledger.

The current-user autostart task is interactive, no elevated privileges or credentials; it requires logon and an awake PC. It does not wake the PC and cannot run while powered off/asleep or while the user is logged out. Daily paper execution is at most once per market date; the runner polls each minute but currently stops fetching after that date's report exists. This is not continuous post-report intraday stop/limit monitoring. The `review.json` projection reports only saved report-time observations; with one baseline report it cannot claim a statistically meaningful strategy evaluation or automatically alter strategy parameters.
