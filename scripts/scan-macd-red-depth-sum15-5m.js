import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

const ROOT = process.cwd()
const BATCH_SIZE = 32
const DEPTH_LEVELS = 5
const IST = '+05:30'
const chronological = !process.argv.includes('--aggregate')

function usage() {
  console.error('Usage: node scripts/scan-macd-red-depth-sum15-5m.js "YYYY-MM-DD HH:mm"')
  process.exit(1)
}

function parseCutoff(value) {
  const match = /^([0-9]{4}-[0-9]{2}-[0-9]{2})\s+([0-9]{1,2}):([0-9]{2})$/.exec(value ?? '')
  if (!match) usage()
  const [, date, hour, minute] = match
  const cutoffAt = Date.parse(`${date}T${hour.padStart(2, '0')}:${minute}${IST}`)
  if (!Number.isFinite(cutoffAt)) usage()
  return { date, cutoffAt, startAt: cutoffAt - 5 * 60_000 }
}

const { date, cutoffAt, startAt } = parseCutoff(process.argv[2])
const depthRoot = path.join(ROOT, 'db', 'cash-depth', date)
const candleRoot = path.join(ROOT, 'db', 'candles')
const round = (value, digits = 3) => Number.isFinite(value) ? Number(value.toFixed(digits)) : null
const timeText = at => new Date(at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false }).replace(',', '')
const symbolText = symbol => `NSE:${symbol}-EQ`

function ema(values, period) {
  const multiplier = 2 / (period + 1)
  let current = values[0]
  const output = [current]
  for (let index = 1; index < values.length; index++) {
    current = values[index] * multiplier + current * (1 - multiplier)
    output.push(current)
  }
  return output
}

async function getMacd(symbol) {
  const file = path.join(candleRoot, `${symbol}.jsonl`)
  let text
  try { text = await fsp.readFile(file, 'utf8') } catch { return null }
  const candles = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (Number.isFinite(+row.time) && Number.isFinite(+row.close) && +row.time * 1000 < cutoffAt) {
        candles.push({ time: +row.time, close: +row.close })
      }
    } catch {}
  }
  candles.sort((left, right) => left.time - right.time)
  if (candles.length < 35) return null
  const closes = candles.map(row => row.close)
  const fast = ema(closes, 12)
  const slow = ema(closes, 26)
  const line = fast.map((value, index) => value - slow[index])
  const signal = ema(line, 9)
  const index = candles.length - 1
  const histogram = line[index] - signal[index]
  return {
    time: candles[index].time * 1000,
    close: candles[index].close,
    macd: line[index],
    signal: signal[index],
    histogram,
    histogramBps: 10_000 * histogram / candles[index].close,
    red: histogram < 0,
  }
}

async function getVolumeX(symbol) {
  const file = path.join(candleRoot, `${symbol}.jsonl`)
  let text
  try { text = await fsp.readFile(file, 'utf8') } catch { return null }
  let previousVolume = 0, currentVolume = 0
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      const at = +row.time * 1000
      const volume = Number(row.volume) || 0
      if (at >= startAt - 5 * 60_000 && at < startAt) previousVolume += volume
      else if (at >= startAt && at < cutoffAt) currentVolume += volume
    } catch {}
  }
  return { previousVolume, currentVolume, volumeX: previousVolume > 0 ? currentVolume / previousVolume : null }
}

async function getDepth(symbol) {
  const file = path.join(depthRoot, symbol, `${symbol}.jsonl`)
  let text
  try { text = await fsp.readFile(file, 'utf8') } catch { return null }
  const state = {}
  const rows = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    const at = Date.parse(event.receivedAt)
    if (!Number.isFinite(at) || at >= cutoffAt) continue
    if (event.kind === 'checkpoint' || event.book) {
      for (const key of Object.keys(state)) delete state[key]
    }
    Object.assign(state, event.data ?? {})
    if (at < startAt) continue
    const bids = [], asks = []
    let valid = true
    for (let level = 1; level <= DEPTH_LEVELS; level++) {
      const bidPrice = +state[`bid_price${level}`]
      const askPrice = +state[`ask_price${level}`]
      const bidSize = +state[`bid_size${level}`]
      const askSize = +state[`ask_size${level}`]
      if (![bidPrice, askPrice, bidSize, askSize].every(Number.isFinite) || askPrice <= bidPrice || bidSize < 0 || askSize < 0) {
        valid = false
        break
      }
      bids.push({ price: bidPrice, size: bidSize })
      asks.push({ price: askPrice, size: askSize })
    }
    if (valid) rows.push({ at, bids, asks })
  }
  if (rows.length < 5) return null

  let bidConsumed = 0, askConsumed = 0, bidAdded = 0, askAdded = 0
  const chronologicalSignals = []
  for (let index = 1; index < rows.length; index++) {
    const previous = rows[index - 1]
    const current = rows[index]
    if (current.at - previous.at > 90_000) continue
    for (const side of ['bids', 'asks']) {
      const oldBook = new Map(previous[side].map(level => [level.price, level.size]))
      const newBook = new Map(current[side].map(level => [level.price, level.size]))
      let consumed = 0, added = 0
      for (const [price, oldSize] of oldBook) {
        const newSize = newBook.get(price)
        if (newSize == null) continue
        if (oldSize > newSize) consumed += oldSize - newSize
        else added += newSize - oldSize
      }
      if (side === 'bids') { bidConsumed += consumed; bidAdded += added }
      else { askConsumed += consumed; askAdded += added }
    }
    if (index >= 4 && bidAdded > 0 && bidConsumed > 0) {
      const additionsRatio = askAdded / bidAdded
      const consumptionRatio = askConsumed / bidConsumed
      if (additionsRatio + consumptionRatio > 14) chronologicalSignals.push({
        time: timeText(current.at),
        additionsRatio,
        consumptionRatio,
        ratioSum: additionsRatio + consumptionRatio,
      })
    }
  }
  const minutes = Math.max((rows.at(-1).at - rows[0].at) / 60_000, 1 / 60)
  const additionsRatio = bidAdded > 0 ? askAdded / bidAdded : null
  const consumptionRatio = bidConsumed > 0 ? askConsumed / bidConsumed : null
  return {
    snapshots: rows.length,
    minutes,
    depthStart: timeText(rows[0].at),
    depthEnd: timeText(rows.at(-1).at),
    coverageMinutes: minutes,
    snapshotsPerMinute: rows.length / minutes,
    completeCoverage: rows[0].at <= startAt + 60_000 && rows.at(-1).at >= cutoffAt - 60_000,
    bidAddedPerMinute: bidAdded / minutes,
    askAddedPerMinute: askAdded / minutes,
    bidConsumedPerMinute: bidConsumed / minutes,
    askConsumedPerMinute: askConsumed / minutes,
    additionsRatio,
    consumptionRatio,
    ratioSum: (additionsRatio ?? 0) + (consumptionRatio ?? 0),
    chronologicalSignals,
  }
}

async function scan(symbol) {
  const [macd, depth, volume] = await Promise.all([getMacd(symbol), getDepth(symbol), getVolumeX(symbol)])
  if (!macd || !depth || !volume || !macd.red || (chronological ? !depth.chronologicalSignals.length : !(depth.ratioSum > 14))) return null
  const firstSignal = depth.chronologicalSignals[0]
  const lastSignal = depth.chronologicalSignals.at(-1)
  const strongestSignal = depth.chronologicalSignals.toSorted((a, b) => b.ratioSum - a.ratioSum)[0]
  return {
    stock: symbolText(symbol),
    symbol,
    macdHistogram: round(macd.histogram, 6),
    macdHistogramBps: round(macd.histogramBps, 2),
    additionsRatio: round(depth.additionsRatio, 2),
    consumptionRatio: round(depth.consumptionRatio, 2),
    ratioSum: round(depth.ratioSum, 2),
    firstSignal: firstSignal?.time ?? null,
    lastSignal: lastSignal?.time ?? null,
    strongestSignalTime: strongestSignal?.time ?? null,
    strongestRatioSum: strongestSignal ? round(strongestSignal.ratioSum, 2) : null,
    volumeX: round(volume.volumeX, 2),
    previousVolume: volume.previousVolume,
    currentVolume: volume.currentVolume,
    askAddedPerMinute: round(depth.askAddedPerMinute, 1),
    bidAddedPerMinute: round(depth.bidAddedPerMinute, 1),
    askConsumedPerMinute: round(depth.askConsumedPerMinute, 1),
    bidConsumedPerMinute: round(depth.bidConsumedPerMinute, 1),
    depthStart: depth.depthStart,
    depthEnd: depth.depthEnd,
    coverageMinutes: round(depth.coverageMinutes, 2),
    snapshotsPerMinute: round(depth.snapshotsPerMinute, 1),
    completeCoverage: depth.completeCoverage,
    snapshots: depth.snapshots,
    macdCandle: timeText(macd.time),
  }
}

if (!fs.existsSync(depthRoot)) {
  console.error(`No depth directory found for ${date}: ${depthRoot}`)
  process.exit(1)
}

const symbols = fs.readdirSync(depthRoot, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
const results = []
for (let offset = 0; offset < symbols.length; offset += BATCH_SIZE) {
  const batch = symbols.slice(offset, offset + BATCH_SIZE)
  const batchResults = await Promise.all(batch.map(scan))
  results.push(...batchResults.filter(Boolean))
  const current = offset + batch.length
  process.stdout.write(`\rScanning... ${current}/${symbols.length} ${batch.at(-1)}`)
}
process.stdout.write('\n')

results.sort((left, right) => right.ratioSum - left.ratioSum || left.symbol.localeCompare(right.symbol))
console.log(`Window: ${timeText(startAt)}–${timeText(cutoffAt)} IST`)
console.log(`MACD: latest candle before cutoff; red means histogram < 0. Mode: ${chronological ? 'chronological snapshot checks' : 'five-minute aggregate'}. Matches: ${results.length}`)
console.table(results.map(({ stock, macdHistogram, macdHistogramBps, additionsRatio, consumptionRatio, ratioSum, firstSignal, lastSignal, strongestSignalTime, strongestRatioSum, volumeX, currentVolume, previousVolume, askAddedPerMinute, bidAddedPerMinute, askConsumedPerMinute, bidConsumedPerMinute, snapshots, snapshotsPerMinute, completeCoverage, macdCandle }) => ({
  stock, macdHistogram, macdHistogramBps, additionsRatio, consumptionRatio, ratioSum,
  volumeX, currentVolume, previousVolume,
  firstSignal, lastSignal, strongestSignalTime, strongestRatioSum,
  askAddedPerMinute, bidAddedPerMinute, askConsumedPerMinute, bidConsumedPerMinute, snapshots, snapshotsPerMinute, completeCoverage, macdCandle,
})))
console.log(`Stocks: ${results.map(row => row.stock).join(', ') || '(none)'}`)

const report = {
  date,
  cutoff: timeText(cutoffAt),
  window: `${timeText(startAt)}-${timeText(cutoffAt)} IST`,
  batchSize: BATCH_SIZE,
  symbolsScanned: symbols.length,
  filter: `MACD(12,26,9) histogram < 0 and (ask/bid additions ratio + ask/bid consumption ratio) > 14${chronological ? ' at any chronological snapshot after five observations' : ' over the full five-minute window'}`,
  mode: chronological ? 'chronological' : 'aggregate',
  matches: results,
}
const reportsDir = path.join(ROOT, 'reports')
fs.mkdirSync(reportsDir, { recursive: true })
const base = `${date}-${String(new Date(startAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false })).replace(':', '')}-to-${String(new Date(cutoffAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false })).replace(':', '')}-macd-red-depth-sum15-5m`
let suffix = 1
let output
do { output = path.join(reportsDir, `${base}${suffix === 1 ? '' : `-${suffix}`}.json`); suffix++ } while (fs.existsSync(output))
fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' })
if (process.argv.includes('--json')) console.log(`@@MACD_RED_DEPTH_RESULT@@${JSON.stringify(report)}`)
console.log(`Saved: ${output}`)
