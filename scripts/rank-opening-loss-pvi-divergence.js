#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const date = process.argv[2] || '2026-12-29'
const cutoffText = process.argv[3] || '09:30'
if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(cutoffText)) throw new Error('Usage: node scripts/rank-opening-loss-pvi-divergence.js YYYY-MM-DD HH:mm')
const start = Date.parse(`${date}T09:15:00+05:30`) / 1000
const cutoff = Date.parse(`${date}T${cutoffText}:00+05:30`) / 1000
if (!Number.isFinite(cutoff) || cutoff <= start || cutoff > Date.parse(`${date}T15:30:00+05:30`) / 1000) throw new Error('Cutoff must be after 09:15 and no later than 15:30 IST')
const symbols = JSON.parse(fs.readFileSync(path.join(root, 'db', 'stocks'), 'utf8'))
const round = x => Number(x.toFixed(3))
function angle(values) {
  const mid = (values.length - 1) / 2
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  let numerator = 0, denominator = 0
  values.forEach((value, i) => { numerator += (i - mid) * (value - mean); denominator += (i - mid) ** 2 })
  return Math.atan(numerator / denominator / values[0] * 100) * 180 / Math.PI
}
const results = []
for (const symbol of symbols) {
  const file = path.join(root, 'db', 'candles', `${symbol}.jsonl`)
  if (!fs.existsSync(file)) continue
  const unique = new Map()
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line) continue
    let candle
    try { candle = JSON.parse(line) } catch { continue }
    const time = Number(candle.time), close = Number(candle.close), volume = Number(candle.volume)
    if (time >= cutoff || !Number.isFinite(time) || !(close > 0) || !Number.isFinite(volume)) continue
    const clock = new Date(time * 1000 + 330 * 60000).toISOString().slice(11, 16)
    if (clock < '09:15' || clock >= '15:30') continue
    unique.set(time, { time, open: Number(candle.open), close, volume })
  }
  const candles = [...unique.values()].sort((a, b) => a.time - b.time)
  const today = candles.filter(c => c.time >= start)
  const expected = (cutoff - start) / 60
  if (today.length !== expected || today.some((c, i) => c.time !== start + i * 60) || candles.length < 30) continue
  let pvi = 1000, previous = null
  const values = candles.map(c => {
    if (previous && c.volume > previous.volume) pvi *= c.close / previous.close
    previous = c
    return pvi
  })
  const pviAngleDeg = angle(values.slice(-30))
  const gainPct = 100 * (today.at(-1).close / today[0].open - 1)
  if (gainPct < 0 && pviAngleDeg > 0) results.push({ symbol, gainPct: round(gainPct), pvi30AngleDeg: round(pviAngleDeg), divergence: round(pviAngleDeg - gainPct), open: today[0].open, close: today.at(-1).close })
}
results.sort((a, b) => b.divergence - a.divergence || a.symbol.localeCompare(b.symbol))
const report = { date, cutoff: cutoffText, window: '09:15 open to last completed candle before cutoff', pviWindow: 'latest 30 completed 1-minute candles, including prior session as needed', method: 'PVI starts at 1000 and changes only when volume exceeds the previous candle. PVI angle = atan(100 * linear-regression slope / first PVI value), degrees. Include only negative gain and positive PVI angle; rank by angle minus gain percentage (mixed-unit exploratory score).', scanned: symbols.length, matches: results.length, rows: results }
let n = 1, output
do { output = path.join(root, 'reports', `${date}-${cutoffText.replace(':', '')}-loss-pvi30-divergence-${n++}.json`) } while (fs.existsSync(output))
fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
console.table(results.slice(0, 20))
console.log(`Matches: ${results.length}; report: ${output}`)
