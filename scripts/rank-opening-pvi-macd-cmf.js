import fs from 'node:fs'
import path from 'node:path'

// Usage: node scripts/rank-opening-pvi-macd-cmf.js YYYY-MM-DD
const date = process.argv[2] ?? '2026-12-17'
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Expected YYYY-MM-DD')
const root = process.cwd()
const start = Date.parse(`${date}T09:15:00+05:30`) / 1000
const cutoff = Date.parse(`${date}T09:30:00+05:30`) / 1000
const regularMinute = epoch => {
  const local = new Date(epoch * 1000 + 330 * 60000)
  const minute = local.getUTCHours() * 60 + local.getUTCMinutes()
  return minute >= 555 && minute < 930
}
const round = (x, digits = 4) => Number(x.toFixed(digits))
const symbols = fs.readdirSync(path.join(root, 'db', 'candles')).filter(x => x.endsWith('.jsonl') && x !== 'NIFTY50.jsonl').map(x => x.slice(0, -6))
const eligible = []
let complete = 0
for (const symbol of symbols) {
  const file = path.join(root, 'db', 'candles', `${symbol}.jsonl`)
  const byTime = new Map()
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    const time = Number(row.time)
    if (!Number.isFinite(time) || time >= cutoff || !regularMinute(time)) continue
    const values = [row.open, row.high, row.low, row.close, row.volume].map(Number)
    if (!values.every(Number.isFinite) || values[0] <= 0 || values[3] <= 0 || values[4] < 0) continue
    byTime.set(time, { time, open: values[0], high: values[1], low: values[2], close: values[3], volume: values[4] })
  }
  const all = [...byTime.values()].sort((a, b) => a.time - b.time)
  const today = all.filter(x => x.time >= start)
  if (today.length !== 15 || today[0].time !== start || today.at(-1).time !== cutoff - 60) continue
  complete++
  const gainPct = 100 * (today.at(-1).close / today[0].open - 1)
  if (gainPct <= 1 || all.length < 40) continue
  let pvi = 1000, ema12 = all[0].close, ema26 = all[0].close
  for (let i = 1; i < all.length; i++) {
    const row = all[i], previous = all[i - 1]
    if (row.volume > previous.volume) pvi *= row.close / previous.close
    ema12 += (2 / 13) * (row.close - ema12)
    ema26 += (2 / 27) * (row.close - ema26)
  }
  const last40 = all.slice(-40)
  const totalVolume = last40.reduce((sum, x) => sum + x.volume, 0)
  if (totalVolume <= 0) continue
  const cmf40 = last40.reduce((sum, x) => sum + (x.high === x.low ? 0 : ((2 * x.close - x.high - x.low) / (x.high - x.low)) * x.volume), 0) / totalVolume
  eligible.push({ symbol, gainPct, rawPvi: pvi, macd12: ema12 - ema26, cmf40 })
}
for (const key of ['rawPvi', 'macd12', 'cmf40']) {
  const sorted = [...eligible].sort((a, b) => a[key] - b[key])
  sorted.forEach((row, i) => { row[`${key}Score`] = sorted.length === 1 ? 100 : 100 * i / (sorted.length - 1) })
}
eligible.forEach(row => { row.score = (row.rawPviScore + row.macd12Score + row.cmf40Score) / 3 })
eligible.sort((a, b) => b.score - a.score || b.gainPct - a.gainPct || a.symbol.localeCompare(b.symbol))
const out = {
  date, cutoffIST: '09:30', lastIncludedCandleIST: '09:29',
  method: 'Gain is 09:29 close versus 09:15 open. Raw PVI starts at 1000 on the first available regular-session candle and updates only on higher-volume candles. MACD(12) is EMA12 minus EMA26, seeded at the first available close. CMF(40) uses the latest 40 regular-session candles. Score averages the three cross-sectional percentile ranks among stocks with gain >1%; higher values rank better.',
  universe: { candleFiles: symbols.length, completeOpeningWindows: complete, gainAbove1Pct: eligible.length },
  top10: eligible.slice(0, 10).map((x, i) => ({ rank: i + 1, symbol: x.symbol, gainPct: round(x.gainPct, 2), rawPvi: round(x.rawPvi, 2), macd12: round(x.macd12), cmf40: round(x.cmf40), score: round(x.score, 2) }))
}
let suffix = 1, file
do { file = path.join(root, 'reports', `${date}-0930-pvi-macd-cmf-gain-over-1${suffix === 1 ? '' : `-${suffix}`}.json`); suffix++ } while (fs.existsSync(file))
fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ file, ...out }, null, 2))
