import test from 'node:test'
import assert from 'node:assert/strict'
import { parseBarsCsv, toCsv } from '../src/domain/csv.js'
const valid = 'date,open,high,low,close,volume\n2026-12-15,10,11,9,10.5,100\n2026-12-16,10.5,12,10,11,200'
test('CSV parses and sorts bilingual/compact-date headers', () => {
  const bars = parseBarsCsv(valid)
  assert.equal(bars.length, 2)
  assert.equal(bars[1].close, 11)
  assert.equal(parseBarsCsv(valid.replace('date,open,high,low,close,volume', '日期,开盘,最高,最低,收盘,成交量').replace('2026-12-15', '20261215'))[0].date, '2026-12-15')
})
test('CSV rejects future, invalid date, inconsistent OHLC, blanks, duplicate', () => {
  for (const source of [valid.replace('2026-12-16','2026-12-17'),valid.replace('2026-12-15','2026-02-30'),valid.replace(',10,11,9,10.5,',',10,9,9,10.5,'),valid.replace(',10,11,',',,11,'),valid.replace('2026-12-16','2026-12-15')]) assert.throws(() => parseBarsCsv(source))
})
test('CSV export escapes formulas and quotes', () => {
  const out = toCsv([{name:'=HYPERLINK("evil")', qty: 100}])
  assert.ok(out.includes("'=HYPERLINK"))
  assert.ok(out.startsWith('\uFEFF'))
})
