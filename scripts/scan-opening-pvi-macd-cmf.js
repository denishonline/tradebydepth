import fs from 'node:fs'
import path from 'node:path'

const [date, cutoff] = process.argv.slice(2)
if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !/^\d{2}:\d{2}$/.test(cutoff || '')) throw new Error('Usage: node scripts/scan-opening-pvi-macd-cmf.js YYYY-MM-DD HH:MM')
const start = Date.parse(`${date}T09:15:00+05:30`) / 1000
const end = Date.parse(`${date}T${cutoff}:00+05:30`) / 1000
const count = Math.round((end - start) / 60)
if (count < 10 || count > 375) throw new Error('Cutoff must be between 09:25 and 15:30 IST')
const directory = path.join(process.cwd(), 'db', 'candles')
const symbols = fs.readdirSync(directory).filter(name => name.endsWith('.jsonl') && name !== 'NIFTY50.jsonl')
const candidates = { bullish: [], bearish: [] }
for (const name of symbols) {
  const rows = new Map()
  for (const line of fs.readFileSync(path.join(directory, name), 'utf8').split(/\r?\n/)) {
    if (!line) continue
    let x; try { x = JSON.parse(line) } catch { continue }
    const time = Number(x.time), local = new Date(time * 1000 + 330 * 60000)
    const minute = local.getUTCHours() * 60 + local.getUTCMinutes()
    if (!Number.isFinite(time) || time >= end || minute < 555 || minute >= 930) continue
    const values = [x.open, x.high, x.low, x.close, x.volume].map(Number)
    if (!values.every(Number.isFinite) || values[0] <= 0 || values[3] <= 0 || values[4] < 0) continue
    rows.set(time, { time, open: values[0], high: values[1], low: values[2], close: values[3], volume: values[4] })
  }
  const all = [...rows.values()].sort((a, b) => a.time - b.time)
  const today = all.filter(x => x.time >= start)
  if (today.length !== count || today[0].time !== start || today.at(-1).time !== end - 60 || all.length < 40) continue
  const gainPct = 100 * (today.at(-1).close / today[0].open - 1)
  const side = gainPct > 1 ? 'bullish' : gainPct < -1 ? 'bearish' : null
  if (!side) continue
  let rawPvi = 1000, ema12 = all[0].close, ema26 = all[0].close
  for (let i = 1; i < all.length; i++) {
    const row = all[i], prior = all[i - 1]
    if (row.volume > prior.volume) rawPvi *= row.close / prior.close
    ema12 += 2 / 13 * (row.close - ema12)
    ema26 += 2 / 27 * (row.close - ema26)
  }
  const last40 = all.slice(-40), volume = last40.reduce((sum, x) => sum + x.volume, 0)
  if (!volume) continue
  const cmf40 = last40.reduce((sum, x) => sum + (x.high === x.low ? 0 : (2 * x.close - x.high - x.low) / (x.high - x.low) * x.volume), 0) / volume
  candidates[side].push({ symbol: name.slice(0, -6), gainPct, rawPvi, macd12: ema12 - ema26, cmf40 })
}
const output = { date, cutoff, bullish: [], bearish: [] }
for (const side of ['bullish', 'bearish']) {
  const rows = candidates[side]
  for (const key of ['rawPvi', 'macd12', 'cmf40']) {
    const sorted = [...rows].sort((a, b) => a[key] - b[key])
    sorted.forEach((row, i) => { row[`${key}Score`] = sorted.length === 1 ? 100 : 100 * (side === 'bullish' ? i : sorted.length - 1 - i) / (sorted.length - 1) })
  }
  for (const row of rows) row.score = (row.rawPviScore + row.macd12Score + row.cmf40Score) / 3
  output[side] = rows.filter(row => row.score > 50).sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol)).slice(0, 10).map(row => ({
    symbol: row.symbol, gainPct: +row.gainPct.toFixed(2), rawPvi: +row.rawPvi.toFixed(2),
    macd12: +row.macd12.toFixed(4), cmf40: +row.cmf40.toFixed(4), score: +row.score.toFixed(2),
  }))
}
console.log(JSON.stringify(output))
