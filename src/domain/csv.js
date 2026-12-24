/** Strict UTF-8 CSV adapter. No network; user is responsible for data authorization. */
export function parseBarsCsv(text, { maxDate = '2026-12-16' } = {}) {
  const lines = String(text).replace(/^\uFEFF/, '').trim().split(/\r?\n/).filter(x => x.trim())
  if (lines.length < 3) throw new Error('至少需要表头及两行日线')
  if (lines.length > 10001) throw new Error('单次最多导入 10,000 行')
  const split = line => line.split(',').map(x => x.trim().replace(/^"|"$/g, ''))
  const aliases = { 日期: 'date', 开盘: 'open', 最高: 'high', 最低: 'low', 收盘: 'close', 成交量: 'volume', trade_date: 'date', vol: 'volume' }
  const headers = split(lines[0]).map(x => aliases[x] || x.toLowerCase())
  const required = ['date', 'open', 'high', 'low', 'close', 'volume']
  if (required.some(x => !headers.includes(x))) throw new Error('缺少列：date,open,high,low,close,volume')
  if (new Set(headers).size !== headers.length) throw new Error('表头不允许重复')
  const seen = new Set()
  return lines.slice(1).map((line, i) => {
    const values = split(line)
    if (values.length !== headers.length) throw new Error(`第 ${i + 2} 行列数不一致`)
    const row = Object.fromEntries(headers.map((h, j) => [h, values[j]]))
    let date = row.date.replace(/\//g, '-')
    if (/^\d{8}$/.test(date)) date = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`
    const parsed = new Date(`${date}T00:00:00Z`)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date || date > maxDate) throw new Error(`第 ${i + 2} 行日期无效或超出截止日 ${maxDate}`)
    if (seen.has(date)) throw new Error(`日期重复：${date}`)
    seen.add(date)
    const bar = { date }
    for (const key of required.slice(1)) {
      if (row[key] === '') throw new Error(`第 ${i + 2} 行 ${key} 不能为空`)
      bar[key] = Number(row[key])
      if (!Number.isFinite(bar[key]) || bar[key] < 0 || (key !== 'volume' && bar[key] === 0)) throw new Error(`第 ${i + 2} 行 ${key} 无效`)
    }
    if (bar.high < Math.max(bar.open, bar.close) || bar.low > Math.min(bar.open, bar.close) || bar.low > bar.high) throw new Error(`第 ${i + 2} 行 OHLC 关系不正确`)
    return bar
  }).sort((a, b) => a.date.localeCompare(b.date))
}

export function toCsv(rows) {
  if (!rows.length) return '\uFEFFdate,code,side,qty,price,fees,status,reason\n'
  const keys = [...new Set(rows.flatMap(x => Object.keys(x)))].filter(k => rows.every(r => typeof r[k] !== 'object'))
  const escape = value => {
    let str = String(value ?? '')
    // Prevent formula injection when exported data is opened in a spreadsheet.
    if (/^[=+@\-\t\r]/.test(str) && !/^-?\d+(\.\d+)?$/.test(str)) str = `'${str}`
    return `"${str.replaceAll('"', '""')}"`
  }
  return '\uFEFF' + [keys.map(escape).join(','), ...rows.map(r => keys.map(k => escape(r[k])).join(','))].join('\r\n')
}
