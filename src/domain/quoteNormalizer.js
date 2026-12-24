/** Pure, deterministic quote parsing; no I/O, implicit clock, eval or mutation. */
export const DEFAULT_STALE_AGE_MS = 120_000
export const DEFAULT_TRADING_WINDOWS = Object.freeze([
  Object.freeze(['09:15', '11:35']), Object.freeze(['13:00', '15:05']),
])
const OFFSET_MS = 8 * 60 * 60 * 1000
const first = (...values) => values.find(value => value !== undefined && value !== null && value !== '')
const number = value => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}
const codeOf = value => {
  const text = String(value ?? '').trim().toUpperCase()
  return /^(?:(?:SH|SZ))?(\d{6})(?:\.(?:SH|SZ))?$/.exec(text)?.[1] ?? null
}
const sourceOf = value => {
  const text = String(value ?? 'unknown').toLowerCase()
  if (['qq', 'qt', 'tencent', 'tencent-qt'].includes(text)) return 'tencent-qt'
  if (['em', 'eastmoney', 'east-money'].includes(text)) return 'eastmoney'
  return text || 'unknown'
}
const pad = (value, size = 2) => String(value).padStart(size, '0')

function beijingIso(ms) {
  const date = new Date(ms + OFFSET_MS)
  if (!Number.isFinite(date.getTime())) return null
  const year = date.getUTCFullYear()
  if (year < 1970 || year > 9999) return null
  const fraction = date.getUTCMilliseconds()
  return `${pad(year, 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}${fraction ? `.${pad(fraction, 3)}` : ''}+08:00`
}

/** Strict calendar/offset checks: no Date.parse rollover or host-local timezone. */
function timestampMs(value) {
  if (value === undefined || value === null || value === '') return null
  const text = String(value).trim()
  if (/^\d{10}$|^\d{13}$/.test(text)) {
    const ms = Number(text) * (text.length === 10 ? 1000 : 1)
    return beijingIso(ms) ? ms : null
  }
  if (typeof value === 'number' && !/^\d{14}$/.test(text)) return null
  const compact = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(text)
  const iso = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})?$/i.exec(text)
  const match = compact || iso
  if (!match) return null
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number)
  const millis = Number((iso?.[7] || '').padEnd(3, '0') || 0)
  if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null
  const wallMs = Date.UTC(year, month - 1, day, hour, minute, second, millis)
  const check = new Date(wallMs)
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) return null
  const zone = iso?.[8]
  let offsetMinutes = 480 // Raw provider date/time and compact Tencent stamps are Beijing time.
  if (zone?.toUpperCase() === 'Z') offsetMinutes = 0
  else if (zone) {
    const hours = Number(zone.slice(1, 3)); const minutes = Number(zone.slice(4, 6))
    if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) return null
    offsetMinutes = (hours * 60 + minutes) * (zone[0] === '-' ? -1 : 1)
  }
  const ms = wallMs - offsetMinutes * 60_000
  return beijingIso(ms) ? ms : null
}

function windowMinutes(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value))
  if (!match || +match[1] > 23 || +match[2] > 59) return null
  return +match[1] * 60 + +match[2]
}

function sessionHint(ms, windows, weekdays) {
  const unknown = { sessionHint: 'unknown', isTradingWindow: null }
  if (ms === null || !Array.isArray(windows) || !Array.isArray(weekdays)) return unknown
  const ranges = windows.map(range => {
    if (!Array.isArray(range) || range.length !== 2) return null
    const start = windowMinutes(range[0]); const end = windowMinutes(range[1])
    return start !== null && end !== null && start <= end ? [start, end] : null
  })
  if (ranges.some(range => !range) || weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)) return unknown
  const date = new Date(ms + OFFSET_MS)
  // Include the whole configured end minute (e.g. 11:35:59).
  const minutes = date.getUTCHours() * 60 + date.getUTCMinutes()
  const inside = weekdays.includes(date.getUTCDay()) && ranges.some(([start, end]) => minutes >= start && minutes <= end)
  return { sessionHint: inside ? 'within-configured-window' : 'outside-configured-window', isTradingWindow: inside }
}

function normalizeObject(raw, options) {
  const source = sourceOf(first(raw.source, options.source))
  const code = codeOf(first(raw.code, raw.symbol, options.code))
  if (raw.error) return {
    timestamp: null, source, status: 'error', price: null, prevClose: null,
    open: null, high: null, low: null, change: null, changePct: null,
    volume: null, amount: null, volumeUnit: 'share', amountUnit: 'yuan', code,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null,
    error: typeof raw.error === 'string' ? raw.error : String(raw.error.message ?? 'provider quote error'),
    stale: true, ageMs: null, rawTimestamp: first(raw.rawTimestamp, raw.timestamp, raw.time) ?? null,
    sessionHint: 'unknown', isTradingWindow: null,
  }
  const errors = []
  if (!code) errors.push('invalid or missing code')
  const read = (value, key, { required = false, signed = false, zeroMissing = false, factor = 1 } = {}) => {
    if (value === undefined || value === null || value === '') {
      if (required) errors.push(`${key} is required`)
      return null
    }
    const parsed = number(value)
    if (parsed === null || (!signed && parsed < 0) || (required && parsed === 0) || !Number.isFinite(parsed * factor)) {
      errors.push(`${key} must be ${signed ? 'a' : required ? 'a positive' : 'a non-negative'} finite number`)
      return null
    }
    return zeroMissing && parsed === 0 ? null : parsed * factor
  }
  const price = read(first(raw.price, raw.last, raw.current), 'price', { required: true })
  const prevClose = read(first(raw.prevClose, raw.previousClose, raw.preClose), 'prevClose', { zeroMissing: true })
  const open = read(raw.open, 'open', { zeroMissing: true })
  const high = read(raw.high, 'high', { zeroMissing: true })
  const low = read(raw.low, 'low', { zeroMissing: true })
  const suppliedChange = read(raw.change, 'change', { signed: true })
  const suppliedPct = read(raw.changePct, 'changePct', { signed: true })
  const volumeUnit = String(raw.volumeUnit ?? 'share').toLowerCase()
  const amountUnit = String(raw.amountUnit ?? 'yuan').toLowerCase()
  if (!['share', 'shares', 'lot', 'lots', 'hand', 'hands', '股', '手'].includes(volumeUnit)) errors.push('unsupported volumeUnit')
  if (!['yuan', 'cny', '元', 'wan', 'ten-thousand-yuan', '10k-cny', '万元'].includes(amountUnit)) errors.push('unsupported amountUnit')
  const volume = read(raw.volume, 'volume', { factor: ['lot', 'lots', 'hand', 'hands', '手'].includes(volumeUnit) ? 100 : 1 })
  const amount = read(raw.amount, 'amount', { factor: ['wan', 'ten-thousand-yuan', '10k-cny', '万元'].includes(amountUnit) ? 10000 : 1 })
  // Adapter object quotes are already shares/yuan: never scale by source alone.
  const derivedChange = price !== null && prevClose > 0 ? price - prevClose : suppliedChange
  const derivedPct = price !== null && prevClose > 0 ? (derivedChange / prevClose) * 100 : suppliedPct
  const change = derivedChange === null || Number.isFinite(derivedChange) ? derivedChange : null
  const changePct = derivedPct === null || Number.isFinite(derivedPct) ? derivedPct : null
  if (derivedChange !== null && !Number.isFinite(derivedChange) || derivedPct !== null && !Number.isFinite(derivedPct)) errors.push('change calculation overflow')

  const rawTimestamp = first(raw.rawTimestamp, raw.timestamp, raw.time) ?? null
  const ms = timestampMs(rawTimestamp)
  if (ms === null) errors.push('timestamp is missing or invalid')
  const nowMs = options.nowMs === undefined ? null : options.nowMs
  if (nowMs !== null && (typeof nowMs !== 'number' || !beijingIso(nowMs))) errors.push('nowMs is invalid')
  const validNow = typeof nowMs === 'number' && beijingIso(nowMs) ? nowMs : null
  const threshold = options.staleAgeMs ?? DEFAULT_STALE_AGE_MS
  const futureToleranceMs = options.futureToleranceMs ?? 60_000
  if (!Number.isFinite(threshold) || threshold < 0) errors.push('staleAgeMs is invalid')
  if (!Number.isFinite(futureToleranceMs) || futureToleranceMs < 0) errors.push('futureToleranceMs is invalid')
  const future = ms !== null && validNow !== null && ms > validNow + futureToleranceMs
  if (future) errors.push('timestamp is in the future')
  const suppliedAge = number(raw.ageMs)
  const ageMs = ms === null ? null : validNow !== null ? Math.max(0, validNow - ms) : suppliedAge !== null && suppliedAge >= 0 ? suppliedAge : null
  // Unknown age must never be promoted to fresh because the provider said stale:false.
  const stale = errors.length > 0 || ageMs === null || ageMs > threshold
  const status = errors.length ? 'error' : ageMs === null ? 'unknown' : stale ? 'stale' : 'fresh'
  const hint = sessionHint(validNow ?? ms, options.tradingWindows ?? DEFAULT_TRADING_WINDOWS, options.tradingWeekdays ?? [1, 2, 3, 4, 5])
  return {
    timestamp: ms === null ? null : beijingIso(ms), source, status,
    price: future ? null : price, prevClose, open, high, low, change, changePct, volume, amount,
    volumeUnit: 'share', amountUnit: 'yuan', code,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null,
    error: errors.length ? [...new Set(errors)].join('; ') : null,
    stale, ageMs, rawTimestamp, ...hint,
  }
}

/** Tencent qt A-share text only; field 0 is NOT a trading-status flag. */
export function parseTencentResponse(raw, options = {}) {
  const results = {}
  if (typeof raw !== 'string') return results
  for (const match of raw.matchAll(/v_((?:sh|sz)\d{6})\s*=\s*"([^"\r\n]*)"\s*;?/gi)) {
    const code = match[1].slice(-6); const fields = match[2].split('~')
    const summary = (fields[35] ?? '').split('/')
    const hasYuanSummary = summary.length === 3 && summary[2].trim() !== ''
    results[code] = normalizeObject(fields.length < 38 ? { code, error: 'unexpected Tencent response (requires field 37)' } : {
      code, name: fields[1], price: fields[3], prevClose: fields[4], open: fields[5],
      volume: fields[6], volumeUnit: 'lot', rawTimestamp: fields[30],
      change: fields[31], changePct: fields[32], high: fields[33], low: fields[34],
      amount: hasYuanSummary ? summary[2] : fields[37],
      amountUnit: hasYuanSummary ? 'yuan' : 'ten-thousand-yuan', // Field 36 is volume, never turnover.
    }, { ...options, source: 'tencent-qt' })
  }
  return results
}

/** Sina text snapshots: volume shares, turnover yuan; no requests/evaluation. */
export function parseSinaResponse(raw, options = {}) {
  const results = {}
  if (typeof raw !== 'string') return results
  for (const match of raw.matchAll(/hq_str_((?:sh|sz)\d{6})\s*=\s*"([^"\r\n]*)"\s*;?/gi)) {
    const code = match[1].slice(-6); const fields = match[2].split(',')
    results[code] = normalizeObject(fields.length < 32 ? { code, error: 'unexpected Sina response' } : {
      code, name: fields[0], open: fields[1], prevClose: fields[2], price: fields[3],
      high: fields[4], low: fields[5], volume: fields[8], amount: fields[9],
      rawTimestamp: `${fields[30]} ${fields[31]}`,
    }, { ...options, source: 'sina' })
  }
  return results
}

/** Eastmoney single-stock push2 snapshot, JSON or JSONP; no eval. */
export function parseEastmoneyResponse(raw, options = {}) {
  let parsed = raw
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw) } catch {
      const body = /^[\w.$]+\s*\(([\s\S]*)\)\s*;?$/.exec(raw.trim())?.[1]
      try { parsed = JSON.parse(body) } catch { return {} }
    }
  }
  const data = parsed?.data ?? parsed
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
  const code = codeOf(first(data.f57, data.code, options.code))
  if (!code) return {}
  const precision = data.f59 === undefined ? 2 : number(data.f59)
  if (!Number.isInteger(precision) || precision < 0 || precision > 6) {
    return { [code]: normalizeObject({ code, error: 'invalid Eastmoney f59 price precision' }, { ...options, source: 'eastmoney' }) }
  }
  // Unsupported placeholders remain invalid instead of being silently coerced to zero.
  const scaled = (value, digits = precision) => value === undefined || value === null ? undefined : number(value) === null ? value : number(value) / 10 ** digits
  return { [code]: normalizeObject({
    code, name: data.f58, price: scaled(data.f43), prevClose: scaled(data.f60),
    open: scaled(data.f46), high: scaled(data.f44), low: scaled(data.f45),
    change: scaled(data.f169), changePct: scaled(data.f170, 2),
    volume: data.f47, volumeUnit: 'lot', amount: data.f48,
    rawTimestamp: first(data.f86, data.rawTimestamp, data.timestamp),
  }, { ...options, source: 'eastmoney' }) }
}

/**
 * normalizeQuote(raw, { source?, code?, nowMs?, staleAgeMs=120000,
 *   futureToleranceMs=60000, tradingWindows?, tradingWeekdays? }) -> Quote
 * Re-normalizing a Quote with a new nowMs recalculates age/stale. No clock I/O.
 */
export function normalizeQuote(raw, options = {}) {
  if (typeof raw === 'string' || raw && typeof raw === 'object' && ('f43' in raw || raw.data?.f43 !== undefined)) {
    const source = sourceOf(options.source ?? (typeof raw === 'object' ? 'eastmoney' : null))
    const parser = { 'tencent-qt': parseTencentResponse, sina: parseSinaResponse, eastmoney: parseEastmoneyResponse }[source]
    const quotes = parser ? parser(raw, options) : {}
    const selected = options.code ? quotes[codeOf(options.code)] : Object.values(quotes)[0]
    return selected ?? normalizeObject({ code: options.code, error: `empty or invalid ${source} response` }, { ...options, source })
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return normalizeObject({ code: options.code, error: 'quote must be an object or a supported provider response' }, options)
  }
  return normalizeObject(raw, options)
}

/** Object maps are sorted by code; arrays retain input order. Never mutate input. */
export function normalizeQuotes(quotes, options = {}) {
  if (Array.isArray(quotes)) return quotes.map(quote => normalizeQuote(quote, options))
  if (!quotes || typeof quotes !== 'object') return []
  return Object.entries(quotes).sort(([a], [b]) => a.localeCompare(b)).map(([key, raw]) => {
    const code = codeOf(key)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return normalizeQuote({ code, error: 'quote must be an object' }, options)
    if (raw.code && codeOf(raw.code) !== code) return normalizeQuote({ code, error: 'quote code does not match adapter map key' }, options)
    return normalizeQuote({ ...raw, code: raw.code ?? code }, options)
  })
}
