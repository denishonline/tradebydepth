#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const date = process.argv[2] || '2026-12-29'
const clock = process.argv[3] || '10:00'
if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(clock)) throw new Error('Usage: node scripts/scan-opening-indicator-divergence.js YYYY-MM-DD HH:mm')
const start = Date.parse(`${date}T09:15:00+05:30`) / 1000
const cutoff = Date.parse(`${date}T${clock}:00+05:30`) / 1000
if (!Number.isFinite(cutoff) || cutoff <= start || cutoff > Date.parse(`${date}T15:30:00+05:30`) / 1000) throw new Error('Cutoff must be after 09:15 and no later than 15:30 IST')
const symbols = JSON.parse(fs.readFileSync(path.join(root, 'db', 'stocks'), 'utf8'))
const round = value => Number(value.toFixed(3))
function angle(rows, key, normalize = false) {
  const n = rows.length, mid = (n - 1) / 2
  const mean = rows.reduce((sum, row) => sum + row[key], 0) / n
  let covariance = 0, variance = 0
  rows.forEach((row, i) => { covariance += (i - mid) * (row[key] - mean); variance += (i - mid) ** 2 })
  return Math.atan(covariance / variance * (normalize ? 100 / rows[0][key] : 1)) * 180 / Math.PI
}
const bearish = [], bullish = []
let scored = 0
for (const symbol of symbols) {
  const file = path.join(root, 'db', 'candles', `${symbol}.jsonl`)
  if (!fs.existsSync(file)) continue
  const unique = new Map()
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line) continue
    let c
    try { c = JSON.parse(line) } catch { continue }
    const time = Number(c.time), open = Number(c.open), high = Number(c.high), low = Number(c.low), close = Number(c.close), volume = Number(c.volume)
    if (time >= cutoff || ![time, open, high, low, close, volume].every(Number.isFinite) || !(close > 0)) continue
    const localTime = new Date(time * 1000 + 330 * 60000).toISOString().slice(11, 16)
    if (localTime < '09:15' || localTime >= '15:30') continue
    unique.set(time, { time, open, high, low, close, volume })
  }
  const candles = [...unique.values()].sort((a, b) => a.time - b.time)
  const today = candles.filter(c => c.time >= start)
  const expected = (cutoff - start) / 60
  if (today.length !== expected || today.some((c, i) => c.time !== start + i * 60) || candles.length < 60) continue
  let pvi = 1000, gain = null, loss = null, previous = null
  const changes = []
  const indicators = []
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]
    if (previous) {
      if (c.volume > previous.volume) pvi *= c.close / previous.close
      const change = c.close - previous.close
      if (gain === null) {
        changes.push(change)
        if (changes.length === 30) {
          gain = changes.reduce((sum, value) => sum + Math.max(value, 0), 0) / 30
          loss = changes.reduce((sum, value) => sum + Math.max(-value, 0), 0) / 30
        }
      } else {
        gain = (gain * 29 + Math.max(change, 0)) / 30
        loss = (loss * 29 + Math.max(-change, 0)) / 30
      }
    }
    const window = candles.slice(Math.max(0, i - 29), i + 1)
    const volume = window.reduce((sum, row) => sum + row.volume, 0)
    const flow = window.reduce((sum, row) => sum + (row.high === row.low ? 0 : (2 * row.close - row.high - row.low) / (row.high - row.low) * row.volume), 0)
    indicators.push({ pvi, rsi: gain === null ? null : loss ? 100 - 100 / (1 + gain / loss) : gain ? 100 : 50, cmf: window.length === 30 && volume ? flow / volume : null })
    previous = c
  }
  const last30 = indicators.slice(-30)
  if (last30.some(row => row.rsi === null || row.cmf === null)) continue
  scored++
  const gainPct = 100 * (today.at(-1).close / today[0].open - 1)
  const pvi30Angle = angle(last30, 'pvi', true)
  const rsi30Angle = angle(last30, 'rsi')
  const cmf30Angle = angle(last30, 'cmf')
  const row = { symbol, gainPct: round(gainPct), pvi30Angle: round(pvi30Angle), rsi30Angle: round(rsi30Angle), cmf30Angle: round(cmf30Angle) }
  if (gainPct < -1 && pvi30Angle > 0 && rsi30Angle > 20 && cmf30Angle > 0) bearish.push(row)
  if (gainPct > 1 && pvi30Angle < 0 && rsi30Angle < -20 && cmf30Angle < 0) bullish.push(row)
}
bearish.sort((a, b) => a.gainPct - b.gainPct || b.pvi30Angle - a.pvi30Angle)
bullish.sort((a, b) => b.gainPct - a.gainPct || a.pvi30Angle - b.pvi30Angle)
const report = { date, cutoff: clock, dataThrough: new Date((cutoff - 60) * 1000 + 330 * 60000).toISOString().slice(11, 16), scored, method: 'Gain from 09:15 open to last completed close; PVI, Wilder RSI(30), CMF(30) computed chronologically; regression angles over last 30 completed one-minute indicator values. PVI angle normalized by its first value; RSI and CMF angles use raw slopes.', rules: { bearish: 'gain < -1%, PVI angle > 0, RSI angle > 20, CMF angle > 0', bullish: 'gain > 1%, PVI angle < 0, RSI angle < -20, CMF angle < 0' }, bearish, bullish }
let n = 1, output
do { output = path.join(root, 'reports', `${date}-${clock.replace(':', '')}-opening-indicator-divergence-${n++}.json`) } while (fs.existsSync(output))
fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ scored, bearish, bullish, report: output }, null, 2))
