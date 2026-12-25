import fs from 'node:fs'
import path from 'node:path'

// Usage: node scripts/rank-multiframe-pvi-ema-cmf-volume.js "YYYY-MM-DD HH:mm"
const input = process.argv[2] ?? '2026-12-24 10:00'
if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(input)) throw new Error('Expected "YYYY-MM-DD HH:mm" in IST')
const [targetDate, clock] = input.split(' ')
const cutoffMinute = Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3))
if (cutoffMinute < 9 * 60 + 15 || cutoffMinute > 15 * 60 + 30) throw new Error('Cutoff must be within the NSE session')
const root = process.cwd()
const symbols = JSON.parse(fs.readFileSync(path.join(root, 'db/stocks'), 'utf8')).sort()
const frames = [1, 3, 10]
const lookback = 40
const previousCount = 10
const fmt = value => Number.isFinite(value) ? Number(value.toFixed(2)) : null
const local = seconds => {
  const d = new Date(seconds * 1000 + 330 * 60_000)
  return { date: d.toISOString().slice(0, 10), minute: d.getUTCHours() * 60 + d.getUTCMinutes() }
}
const angle = values => {
  const n = values.length, mid = (n - 1) / 2, mean = values.reduce((a, b) => a + b, 0) / n
  let numerator = 0, denominator = 0
  values.forEach((value, i) => { numerator += (i - mid) * (value - mean); denominator += (i - mid) ** 2 })
  return Math.atan(numerator / denominator) * 180 / Math.PI
}
const aggregate = (rows, size) => {
  const bars = []
  let group = null, pending = null, count = 0
  for (const row of rows) {
    const bucket = Math.floor((row.minute - 555) / size)
    const key = `${row.date}:${bucket}`
    if (key !== group) {
      if (pending && count === size) bars.push(pending)
      group = key; count = 0
      pending = { date: row.date, minute: 555 + bucket * size, open: row.open, high: row.high, low: row.low, close: row.close, volume: 0 }
    }
    pending.high = Math.max(pending.high, row.high)
    pending.low = Math.min(pending.low, row.low)
    pending.close = row.close
    pending.volume += row.volume
    count++
  }
  if (pending && count === size) bars.push(pending)
  return bars
}
const metrics = (bars, date, endMinute, size) => {
  const visible = bars.filter(row => row.date < date || (row.date === date && row.minute + size <= endMinute))
  if (visible.length < lookback + 40 || !visible.some(row => row.date === date)) return null
  const closes = [], volumes = [], pvi = [], ema = [], cmf = []
  let pviValue = 1000, emaValue = null
  const flows = []
  for (const row of visible) {
    const priorClose = closes.at(-1), priorVolume = volumes.at(-1)
    if (priorVolume != null && row.volume > priorVolume) pviValue *= row.close / priorClose
    emaValue = emaValue == null ? row.close : emaValue + (row.close - emaValue) * 2 / 21
    const flow = row.high === row.low ? 0 : ((2 * row.close - row.high - row.low) / (row.high - row.low)) * row.volume
    flows.push(flow); closes.push(row.close); volumes.push(row.volume); pvi.push(pviValue); ema.push(emaValue)
    const start = Math.max(0, flows.length - 40)
    const volume40 = volumes.slice(start).reduce((a, b) => a + b, 0)
    cmf.push(volume40 ? flows.slice(start).reduce((a, b) => a + b, 0) / volume40 : 0)
  }
  return {
    pvi: angle(pvi.slice(-lookback)),
    ema: angle(ema.slice(-lookback)),
    cmf: angle(cmf.slice(-lookback)),
    volume: volumes.slice(-lookback).reduce((a, b) => a + b, 0),
  }
}
const candidates = []
const batchSize = 16
for (let offset = 0; offset < symbols.length; offset += batchSize) {
  const batch = symbols.slice(offset, offset + batchSize)
  const completed = await Promise.all(batch.map(async symbol => {
    const file = path.join(root, 'db/candles', `${symbol}.jsonl`)
    if (!fs.existsSync(file)) return null
    const raw = await fs.promises.readFile(file, 'utf8')
    const unique = new Map()
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue
      let row
      try { row = JSON.parse(line) } catch { continue }
      const time = Number(row.time), open = Number(row.open), high = Number(row.high), low = Number(row.low), close = Number(row.close), volume = Number(row.volume)
      if (![time, open, high, low, close, volume].every(Number.isFinite) || close <= 0 || volume < 0) continue
      const at = local(time)
      if (at.date > targetDate || at.minute < 555 || at.minute >= 930 || (at.date === targetDate && at.minute >= cutoffMinute)) continue
      if (!unique.has(time)) unique.set(time, { time, ...at, open, high, low, close, volume })
    }
    const oneMinute = [...unique.values()].sort((a, b) => a.time - b.time)
    const dates = [...new Set(oneMinute.map(row => row.date))].filter(date => date < targetDate).sort().slice(-previousCount)
    if (dates.length < previousCount) return null
    const data = {}
    for (const frame of frames) {
      const bars = aggregate(oneMinute, frame)
      const today = metrics(bars, targetDate, cutoffMinute, frame)
      const history = dates.map(date => metrics(bars, date, cutoffMinute, frame))
      if (!today || history.some(value => !value)) return null
      data[frame] = { today, history }
    }
    return { symbol, data }
  }))
  candidates.push(...completed.filter(Boolean))
  process.stdout.write(`\r\x1b[2KScanning... ${Math.min(offset + batch.length, symbols.length)}/${symbols.length} ${batch.at(-1)}`)
}
process.stdout.write('\n')
if (!candidates.length) throw new Error(`No stocks with complete 1m, 5m and 15m history through ${input}`)

for (const candidate of candidates) {
  let score = 0
  for (const frame of frames) {
    const current = candidate.data[frame].today
    const prior = candidate.data[frame].history
    candidate.data[frame].ranks = {}
    for (const field of ['pvi', 'ema', 'cmf', 'volume']) {
      const rank = 1 + prior.filter(row => row[field] > current[field]).length
      candidate.data[frame].ranks[field] = rank
      score += rank
    }
  }
  candidate.score = score
}
candidates.sort((a, b) => a.score - b.score || a.symbol.localeCompare(b.symbol))
console.log(`${input} IST | Top 10 of ${candidates.length} stocks | 40 completed bars per timeframe | rank 1/11 = highest | combined score = sum of 12 ranks (lower is better)`)
console.table(candidates.slice(0, 10).map((item, index) => {
  const row = { '#': index + 1, Stock: item.symbol, Score: item.score }
  for (const frame of frames) {
    const { today, ranks } = item.data[frame]
    row[`${frame}m PVI° (rank)`] = `${fmt(today.pvi)} (${ranks.pvi}/11)`
    row[`${frame}m EMA20° (rank)`] = `${fmt(today.ema)} (${ranks.ema}/11)`
    row[`${frame}m CMF° (rank)`] = `${fmt(today.cmf)} (${ranks.cmf}/11)`
    row[`${frame}m Vol (rank)`] = `${today.volume} (${ranks.volume}/11)`
  }
  return row
}))
const bearishCandidates = candidates.map(item => {
  let score = 0
  for (const frame of frames) {
    const current = item.data[frame].today
    const prior = item.data[frame].history
    item.data[frame].bearishRanks = {}
    for (const field of ['pvi', 'ema', 'cmf', 'volume']) {
      const rank = 1 + prior.filter(row => row[field] < current[field]).length
      item.data[frame].bearishRanks[field] = rank
      score += rank
    }
  }
  return { item, score }
}).sort((a, b) => a.score - b.score || a.item.symbol.localeCompare(b.item.symbol))
console.log('Reverse bearish ranking: lower values receive rank 1; lower combined score is stronger')
console.table(bearishCandidates.slice(0, 10).map(({ item, score }, index) => {
  const row = { '#': index + 1, Stock: item.symbol, Score: score }
  for (const frame of frames) {
    const { today, bearishRanks } = item.data[frame]
    row[`${frame}m PVI° (bear rank)`] = `${fmt(today.pvi)} (${bearishRanks.pvi}/11)`
    row[`${frame}m EMA20° (bear rank)`] = `${fmt(today.ema)} (${bearishRanks.ema}/11)`
    row[`${frame}m CMF° (bear rank)`] = `${fmt(today.cmf)} (${bearishRanks.cmf}/11)`
    row[`${frame}m Vol (bear rank)`] = `${today.volume} (${bearishRanks.volume}/11)`
  }
  return row
}))
console.log(`Stocks: ${candidates.slice(0, 10).map(item => `NSE:${item.symbol}-EQ`).join(', ')}`)
console.log(`Bearish stocks: ${bearishCandidates.slice(0, 10).map(({ item }) => `NSE:${item.symbol}-EQ`).join(', ')}`)
