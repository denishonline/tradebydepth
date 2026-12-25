import fs from 'node:fs'
import path from 'node:path'

// Usage: node scripts/rank-1m-candle-strength.js "YYYY-MM-DD H:mm"
const input = process.argv[2]
if (!input || !/^\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}$/.test(input)) throw new Error('Usage: node scripts/rank-1m-candle-strength.js "YYYY-MM-DD H:mm" (IST)')
const [targetDate, time] = input.split(/\s+/)
const clock = time.padStart(5, '0')
const cutoffMinute = Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3))
const sessionStart = 555
if (!Number.isFinite(Date.parse(`${targetDate}T${clock}:00+05:30`)) || cutoffMinute <= sessionStart || cutoffMinute > 930) throw new Error('Cutoff must be after 09:15 and no later than 15:30 IST')
const root = process.cwd()
const period = 30, priorCount = 10
const stocks = JSON.parse(fs.readFileSync(path.join(root, 'db/stocks'), 'utf8')).sort()
const fmt = value => Number.isFinite(value) ? Number(value.toFixed(2)) : null
const local = seconds => { const d = new Date(seconds * 1000 + 330 * 60_000); return { date: d.toISOString().slice(0, 10), minute: d.getUTCHours() * 60 + d.getUTCMinutes() } }
const angle = values => { const mid = (values.length - 1) / 2, mean = values.reduce((a, b) => a + b, 0) / values.length; let cov = 0, variance = 0; values.forEach((v, i) => { cov += (i - mid) * (v - mean); variance += (i - mid) ** 2 }); return Math.atan(cov / variance) * 180 / Math.PI }
const rank = (value, prior) => 1 + prior.filter(v => v > value).length
const readCandles = async symbol => {
  const file = path.join(root, 'db/candles', `${symbol}.jsonl`)
  if (!fs.existsSync(file)) return null
  const unique = new Map()
  for (const line of (await fs.promises.readFile(file, 'utf8')).split(/\r?\n/)) {
    if (!line.trim()) continue
    let row; try { row = JSON.parse(line) } catch { continue }
    const values = ['time', 'open', 'high', 'low', 'close', 'volume'].map(key => Number(row[key]))
    if (values.some(value => !Number.isFinite(value)) || values[4] <= 0) continue
    const [time, open, high, low, close, volume] = values, at = local(time)
    if (at.date > targetDate || (at.date === targetDate && at.minute >= cutoffMinute) || at.minute < sessionStart || at.minute >= 930) continue
    unique.set(time, { time, ...at, open, high, low, close, volume })
  }
  const rows = [...unique.values()].sort((a, b) => a.time - b.time)
  const byDate = new Map()
  let pviValue = 1000, ema20 = null, previous = null, flowSum = 0, volumeSum = 0
  const flowWindow = []
  for (const row of rows) {
    if (previous && row.volume > previous.volume) pviValue *= row.close / previous.close
    ema20 = ema20 == null ? row.close : ema20 + (row.close - ema20) * 2 / 21
    row.pvi = pviValue; row.ema20 = ema20
    row.tr = previous ? Math.max(row.high - row.low, Math.abs(row.high - previous.close), Math.abs(row.low - previous.close)) : row.high - row.low
    row.cmfFlow = row.high === row.low ? 0 : ((2 * row.close - row.high - row.low) / (row.high - row.low)) * row.volume
    flowWindow.push(row)
    flowSum += row.cmfFlow; volumeSum += row.volume
    if (flowWindow.length > period) { const old = flowWindow.shift(); flowSum -= old.cmfFlow; volumeSum -= old.volume }
    row.cmf30 = flowWindow.length === period && volumeSum ? flowSum / volumeSum : null
    const list = byDate.get(row.date) ?? []; list.push(row); byDate.set(row.date, list)
    previous = row
  }
  const dates = [...byDate.keys()].filter(date => date < targetDate).sort().slice(-priorCount)
  const metric = date => {
    const day = byDate.get(date) ?? []
    const opening = day.filter(row => row.minute >= sessionStart && row.minute < cutoffMinute)
    const latest = rows.filter(row => row.date < date || (row.date === date && row.minute < cutoffMinute)).slice(-period)
    if (latest.length < period || opening.length < 1) return null
    const volume = opening.reduce((sum, row) => sum + row.volume, 0)
    if (latest.some(row => row.cmf30 == null)) return null
    const vwapVolume = opening.reduce((sum, row) => sum + row.volume, 0)
    const vwap = vwapVolume ? opening.reduce((sum, row) => sum + ((row.high + row.low + row.close) / 3) * row.volume, 0) / vwapVolume : null
    const close = latest.at(-1).close
    return { pvi: angle(latest.map(row => row.pvi)), ema: angle(latest.map(row => row.ema20)), cmf: angle(latest.map(row => row.cmf30)), volume, vwapDistance: vwap ? (close / vwap - 1) * 100 : null, emaDistance: latest.at(-1).ema20 ? (close / latest.at(-1).ema20 - 1) * 100 : null }
  }
  return { symbol, dates, today: metric(targetDate), prior: dates.map(metric) }
}
const rows = []
for (let offset = 0; offset < stocks.length; offset += 16) {
  const batch = stocks.slice(offset, offset + 16)
  const data = await Promise.all(batch.map(readCandles))
  for (const item of data.filter(Boolean)) {
    if (!item.today || item.prior.length < priorCount || item.prior.some(value => !value)) continue
    const fields = ['pvi', 'ema', 'cmf', 'volume', 'vwapDistance', 'emaDistance']
    const ranks = Object.fromEntries(fields.map(field => [field, rank(item.today[field], item.prior.map(value => value[field]))]))
    rows.push({ item, ranks, score: Object.values(ranks).reduce((a, b) => a + b, 0) })
  }
  for (let index = 0; index < batch.length; index++) process.stdout.write(`\r\x1b[2KScanning... ${offset + index + 1}/${stocks.length} ${batch[index]}`)
}
process.stdout.write('\n')
rows.sort((a, b) => a.score - b.score || a.item.symbol.localeCompare(b.item.symbol))
console.log(`${input} IST | Bullish 1-minute candle ranking | PVI/EMA20/CMF angle: latest 30 completed 1m bars | Volume/VWAP: 09:15-${clock} | rank 1/11 is highest | lower score is stronger`)
console.table(rows.slice(0, 10).map((row, index) => ({ '#': index + 1, Stock: row.item.symbol, Score: row.score, 'PVI(30)°': `${fmt(row.item.today.pvi)} (${row.ranks.pvi}/11)`, 'EMA20(30)°': `${fmt(row.item.today.ema)} (${row.ranks.ema}/11)`, 'CMF(30)°': `${fmt(row.item.today.cmf)} (${row.ranks.cmf}/11)`, 'Volume': `${row.item.today.volume} (${row.ranks.volume}/11)`, 'Close-VWAP %': `${fmt(row.item.today.vwapDistance)} (${row.ranks.vwapDistance}/11)`, 'Close-EMA20 %': `${fmt(row.item.today.emaDistance)} (${row.ranks.emaDistance}/11)` })))
const bearish = rows.map(row => {
  const fields = ['pvi', 'ema', 'cmf', 'volume', 'vwapDistance', 'emaDistance']
  const ranks = Object.fromEntries(fields.map(field => [field, 1 + row.item.prior.filter(previous => previous[field] < row.item.today[field]).length]))
  return { ...row, ranks, score: Object.values(ranks).reduce((sum, value) => sum + value, 0) }
}).sort((a, b) => a.score - b.score || a.item.symbol.localeCompare(b.item.symbol))
console.log(`${input} IST | Bearish reverse 1-minute ranking | rank 1/11 is lowest | lower combined score is stronger`)
console.table(bearish.slice(0, 10).map((row, index) => ({ '#': index + 1, Stock: row.item.symbol, Score: row.score, 'PVI(30)°': `${fmt(row.item.today.pvi)} (${row.ranks.pvi}/11)`, 'EMA20(30)°': `${fmt(row.item.today.ema)} (${row.ranks.ema}/11)`, 'CMF(30)°': `${fmt(row.item.today.cmf)} (${row.ranks.cmf}/11)`, 'Volume': `${row.item.today.volume} (${row.ranks.volume}/11)`, 'Close-VWAP %': `${fmt(row.item.today.vwapDistance)} (${row.ranks.vwapDistance}/11)`, 'Close-EMA20 %': `${fmt(row.item.today.emaDistance)} (${row.ranks.emaDistance}/11)` })))
console.log(`Bullish stocks: ${rows.slice(0, 10).map(row => `NSE:${row.item.symbol}-EQ`).join(', ') || 'None'}`)
console.log(`Bearish stocks: ${bearish.slice(0, 10).map(row => `NSE:${row.item.symbol}-EQ`).join(', ') || 'None'}`)
