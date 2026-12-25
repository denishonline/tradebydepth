import fs from 'node:fs'
import path from 'node:path'

// Editable defaults. The command-line cutoff is: YYYY-MM-DD HH:mm (IST).
const CONFIG = {
  sessionStartMinute: 9 * 60 + 15,
  indicatorWindowMinutes: Math.max(1, Number(process.argv[3]) || 15),
  priorSessionCount: 10,
  signalAngle: 60,
  batchSize: 16,
  previousWindowMinutes: Math.max(0, Number(process.argv[4]) || 0),
}

const root = process.cwd()
const cutoffText = process.argv[2]?.trim() ?? ''
if (!/^\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}$/.test(cutoffText)) {
  throw new Error('Usage: node scripts/scan-pvi-ema-volume-ranks.js "YYYY-MM-DD HH:mm" [windowMinutes] [previousWindowMinutes]')
}
if (!Number.isInteger(CONFIG.previousWindowMinutes) || CONFIG.previousWindowMinutes < 0) throw new Error('previousWindowMinutes must be a non-negative integer')

const [date, clock] = cutoffText.split(/\s+/)
const [hour, minute] = clock.split(':').map(Number)
const cutoffMinute = hour * 60 + minute
const cutoff = Date.parse(`${date}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+05:30`)
if (!Number.isFinite(cutoff) || cutoffMinute <= CONFIG.sessionStartMinute) throw new Error('Cutoff must be after 09:15 IST')

const ema = (values, period) => {
  if (!values.length) return []
  const alpha = 2 / (period + 1)
  const output = [values[0]]
  for (const value of values.slice(1)) output.push(value * alpha + output.at(-1) * (1 - alpha))
  return output
}
const angle = values => {
  if (values.length < 2 || values.some(value => !Number.isFinite(value))) return null
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  const mid = (values.length - 1) / 2
  let covariance = 0
  let variance = 0
  values.forEach((value, index) => {
    covariance += (index - mid) * (value - mean)
    variance += (index - mid) ** 2
  })
  return variance ? Math.atan(covariance / variance) * 180 / Math.PI : 0
}
const localMinute = epochSeconds => {
  const local = new Date(epochSeconds * 1000 + 330 * 60_000)
  return { date: local.toISOString().slice(0, 10), minute: local.getUTCHours() * 60 + local.getUTCMinutes() }
}
const parseCandles = async file => (await fs.promises.readFile(file, 'utf8')).split(/\r?\n/).flatMap(line => {
  if (!line.trim()) return []
  try {
    const row = JSON.parse(line)
    const time = Number(row.time), close = Number(row.close), volume = Number(row.volume)
    if (!Number.isFinite(time) || !Number.isFinite(close) || !Number.isFinite(volume) || close <= 0) return []
    return [{ time, close, volume, ...localMinute(time) }]
  } catch { return [] }
}).filter(row => row.date < date || (row.date === date && row.minute < cutoffMinute)).sort((a, b) => a.time - b.time)

const candleFiles = new Set(fs.readdirSync(path.join(root, 'db', 'candles')).filter(name => name.endsWith('.jsonl')))
const symbols = JSON.parse(fs.readFileSync(path.join(root, 'db', 'stocks'), 'utf8'))
  .filter(symbol => candleFiles.has(`${symbol}.jsonl`))
  .sort()
const bySymbol = new Map()
const sessions = new Set()

const computeWindow = (data, targetDate, endMinute, windowMinutes = CONFIG.indicatorWindowMinutes) => {
  const { pviValues, ema20, sessionRows } = data
  const byMinute = sessionRows.get(targetDate)
  if (!byMinute) return null
  const windowIndexes = []
  for (let minute = endMinute - windowMinutes; minute < endMinute; minute++) {
    const index = byMinute.get(minute)
    if (index == null) return null
    windowIndexes.push(index)
  }
  const pviAngle = angle(windowIndexes.map(index => pviValues[index]))
  const emaAngle = angle(windowIndexes.map(index => ema20[index]))
  const last = windowIndexes.at(-1)
  return { pviAngle, emaAngle, volume: data.cumulativeVolumes[last] }
}

const sessionVolumeRank = (targetVolume, priorVolumes) => {
  const values = [targetVolume, ...priorVolumes].filter(Number.isFinite).sort((a, b) => b - a)
  const rank = values.indexOf(targetVolume) + 1
  return values.length ? { rank, of: values.length } : null
}
const angleSessionRank = (value, priorValues, bearish = false) => {
  const values = [value, ...priorValues].filter(Number.isFinite).sort((a, b) => bearish ? a - b : b - a)
  const rank = values.indexOf(value) + 1
  return values.length ? { rank, of: values.length } : null
}
const fmt = (value, digits = 2) => value == null ? '-' : Number(value).toFixed(digits)
const progress = (index, total, symbol) => process.stdout.write(`\r\x1b[2KScanning... ${index}/${total} ${symbol}`)

for (let index = 0; index < symbols.length; index += CONFIG.batchSize) {
  const batch = symbols.slice(index, index + CONFIG.batchSize)
  await Promise.all(batch.map(async (symbol, batchIndex) => {
    const candles = await parseCandles(path.join(root, 'db', 'candles', `${symbol}.jsonl`))
    const closes = candles.map(row => row.close)
    const volumes = candles.map(row => row.volume)
    let pvi = 1000
    const pviValues = []
    for (let candleIndex = 0; candleIndex < candles.length; candleIndex++) {
      if (candleIndex && volumes[candleIndex] > volumes[candleIndex - 1]) pvi *= closes[candleIndex] / closes[candleIndex - 1]
      pviValues.push(pvi)
    }
    const sessionRows = new Map()
    const cumulativeVolumes = []
    let sessionVolume = 0
    let sessionDate = null
    for (let candleIndex = 0; candleIndex < candles.length; candleIndex++) {
      const row = candles[candleIndex]
      if (sessionDate !== row.date) { sessionDate = row.date; sessionVolume = 0 }
      sessionVolume += row.volume
      cumulativeVolumes.push(sessionVolume)
      if (!sessionRows.has(row.date)) sessionRows.set(row.date, new Map())
      sessionRows.get(row.date).set(row.minute, candleIndex)
    }
    const relevantDates = [...new Set(candles.filter(row => row.minute >= CONFIG.sessionStartMinute && row.minute < cutoffMinute).map(row => row.date))].sort()
    relevantDates.forEach(value => sessions.add(value))
    bySymbol.set(symbol, { pviValues, ema20: ema(closes, 20), sessionRows, cumulativeVolumes })
  }))
  for (let batchIndex = 0; batchIndex < batch.length; batchIndex++) {
    progress(index + batchIndex + 1, symbols.length, batch[batchIndex])
  }
}
process.stdout.write('\n')

const priorDates = [...sessions].filter(value => value < date).sort().slice(-CONFIG.priorSessionCount)
const currentRows = []
const lastSide = new Map()
const signalFor = current => current?.pviAngle > CONFIG.signalAngle && current?.emaAngle > CONFIG.signalAngle ? 'BUY'
  : current?.pviAngle < -CONFIG.signalAngle && current?.emaAngle < -CONFIG.signalAngle ? 'SELL' : null
for (let endMinute = CONFIG.sessionStartMinute + CONFIG.indicatorWindowMinutes; endMinute <= cutoffMinute; endMinute++) {
  for (const symbol of symbols) {
    const data = bySymbol.get(symbol)
    const current = computeWindow(data, date, endMinute)
    const candidate = signalFor(current)
    const previousWindow = CONFIG.previousWindowMinutes
      ? computeWindow(data, date, endMinute - CONFIG.previousWindowMinutes, CONFIG.previousWindowMinutes)
      : null
    const previousWindowsPass = !CONFIG.previousWindowMinutes || signalFor(previousWindow) === candidate
    const signal = previousWindowsPass ? candidate : null
    const priorSide = lastSide.get(symbol)
    lastSide.set(symbol, signal)
    if (!signal || signal === priorSide) continue
    const previous = priorDates.map(previousDate => computeWindow(data, previousDate, endMinute)).filter(Boolean)
    const volumeRank = sessionVolumeRank(current.volume, previous.map(row => row.volume))
    const pviRank = angleSessionRank(current.pviAngle, previous.map(row => row.pviAngle), signal === 'SELL')
    const emaRank = angleSessionRank(current.emaAngle, previous.map(row => row.emaAngle), signal === 'SELL')
    const averageVolume = previous.length ? previous.reduce((sum, row) => sum + row.volume, 0) / previous.length : 0
    currentRows.push({ symbol, time: `${String(Math.floor(endMinute / 60)).padStart(2, '0')}:${String(endMinute % 60).padStart(2, '0')}`, signal, ...current, volumeRank, pviRank, emaRank, volumeX: averageVolume ? current.volume / averageVolume : null })
  }
}

const signals = currentRows
console.log(`Signals through ${date} ${clock} IST | ${CONFIG.indicatorWindowMinutes}-minute angle window | previous window: ${CONFIG.previousWindowMinutes || 'disabled'} minutes | prior ${priorDates.length} sessions | ${signals.length} signals`)
const tableRows = rows => rows.map((row, index) => ({
  '#': index + 1,
  Time: row.time,
  Stock: row.symbol,
  'PVI°': fmt(row.pviAngle),
  'PVI rank': row.pviRank ? `${row.pviRank.rank}/${row.pviRank.of}` : '-',
  'EMA20°': fmt(row.emaAngle),
  'EMA rank': row.emaRank ? `${row.emaRank.rank}/${row.emaRank.of}` : '-',
  'Volume rank': row.volumeRank ? `${row.volumeRank.rank}/${row.volumeRank.of}` : '-',
  VolumeX: row.volumeX == null ? '-' : `${fmt(row.volumeX)}x`,
}))
const buySignals = signals.filter(row => row.signal === 'BUY')
const sellSignals = signals.filter(row => row.signal === 'SELL')
console.log(`BUY signals (${buySignals.length}):`)
console.table(tableRows(buySignals))
console.log(`SELL signals (${sellSignals.length}):`)
console.table(tableRows(sellSignals))
console.log(`BUY stocks: ${buySignals.map(row => `NSE:${row.symbol}-EQ`).join(', ') || 'None'}`)
console.log(`SELL stocks: ${sellSignals.map(row => `NSE:${row.symbol}-EQ`).join(', ') || 'None'}`)
