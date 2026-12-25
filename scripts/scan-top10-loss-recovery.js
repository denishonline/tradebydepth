#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const IST = 330 * 60_000
const BATCH_SIZE = 24
const PVI_RISE_LOOKBACK = 5
const input = process.argv[2]

if (!input || !/^\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}$/.test(input)) {
  console.error('Usage: node scripts/scan-top10-loss-recovery.js "YYYY-MM-DD H:MM"')
  process.exit(1)
}

const [, date, rawTime] = input.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2})$/)
const time = rawTime.padStart(5, '0')
const cutoffMs = Date.parse(`${date}T${time}:00+05:30`)
if (!Number.isFinite(cutoffMs)) throw new Error(`Invalid cutoff: ${input}`)

const round = (value, digits = 2) => Number.isFinite(value) ? +value.toFixed(digits) : null
const pct = (value, base) => base ? 100 * (value / base - 1) : null
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null
const median = values => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null
}
const ema = (values, period) => {
  if (!values.length) return null
  let result = values[0]
  const multiplier = 2 / (period + 1)
  for (const value of values.slice(1)) result = value * multiplier + result * (1 - multiplier)
  return result
}
const sma = (values, period) => values.length >= period ? mean(values.slice(-period)) : null
const toLocal = epoch => new Date(Number(epoch) * 1000 + IST).toISOString().slice(0, 16).replace('T', ' ')
const symbolName = file => file.slice(0, -'.jsonl'.length)

function readCandles(file) {
  const rows = []
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const raw = JSON.parse(line)
      const local = toLocal(raw.time)
      rows.push({
        date: local.slice(0, 10), minute: local.slice(11),
        open: +raw.open, high: +raw.high, low: +raw.low,
        close: +raw.close, volume: +raw.volume || 0
      })
    } catch {}
  }
  return rows
}

function readDepth(symbol) {
  const file = path.join(ROOT, 'db', 'cash-depth', date, symbol, `${symbol}.jsonl`)
  if (!fs.existsSync(file)) return null
  const snapshots = []
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const snapshot = JSON.parse(line)
      if (Date.parse(snapshot.receivedAt) <= cutoffMs) snapshots.push(snapshot)
    } catch {}
  }
  const raw = snapshots.at(-1)
  if (!raw) return null
  const data = raw.data || raw
  const bids = [1, 2, 3, 4, 5].map(level => ({ price: +data[`bid_price${level}`], size: +data[`bid_size${level}`] || 0 }))
  const asks = [1, 2, 3, 4, 5].map(level => ({ price: +data[`ask_price${level}`], size: +data[`ask_size${level}`] || 0 }))
  const bidSize = bids.reduce((sum, row) => sum + row.size, 0)
  const askSize = asks.reduce((sum, row) => sum + row.size, 0)
  return {
    receivedAt: raw.receivedAt, bidSize, askSize,
    imbalance: bidSize + askSize ? 100 * (bidSize - askSize) / (bidSize + askSize) : null,
    spread: asks[0].price - bids[0].price,
    bidWall: Math.max(...bids.map(row => row.size)),
    askWall: Math.max(...asks.map(row => row.size))
  }
}

function indicators(rows) {
  const close = rows.map(row => row.close)
  const volume = rows.map(row => row.volume)
  const typical = rows.map(row => (row.high + row.low + row.close) / 3)
  const totalVolume = volume.reduce((sum, value) => sum + value, 0)
  const gains = [], losses = []
  for (let index = 1; index < close.length; index++) {
    const change = close[index] - close[index - 1]
    gains.push(Math.max(0, change)); losses.push(Math.max(0, -change))
  }
  const rsi = losses.length >= 14
    ? 100 - 100 / (1 + mean(gains.slice(-14)) / (mean(losses.slice(-14)) || 1e-9))
    : null
  const trueRange = rows.map((row, index) => index
    ? Math.max(row.high - row.low, Math.abs(row.high - rows[index - 1].close), Math.abs(row.low - rows[index - 1].close))
    : row.high - row.low)
  const cmf = rows.reduce((sum, row) => sum + (row.high === row.low ? 0 : ((2 * row.close - row.high - row.low) / (row.high - row.low)) * row.volume), 0) / totalVolume
  const pvi = [1000]
  for (let index = 1; index < rows.length; index++) {
    const returnPct = (close[index] / close[index - 1]) - 1
    pvi.push(volume[index] > volume[index - 1] ? pvi.at(-1) * (1 + returnPct) : pvi.at(-1))
  }
  return {
    ema10: ema(close, 10), ema20: ema(close, 20),
    vwap: typical.reduce((sum, value, index) => sum + value * volume[index], 0) / totalVolume,
    rsi, macd: ema(close, 12) - ema(close, 26), cmf,
    pvi: pvi.at(-1), pviEma10: ema(pvi, 10),
    pviSlope: pvi.length > PVI_RISE_LOOKBACK ? pvi.at(-1) - pvi.at(-(PVI_RISE_LOOKBACK + 1)) : null,
    atr14: sma(trueRange, 14),
    closePosition: (close.at(-1) - Math.min(...rows.map(row => row.low))) /
      (Math.max(...rows.map(row => row.high)) - Math.min(...rows.map(row => row.low)) || 1)
  }
}

function analyze(symbol) {
  const file = path.join(ROOT, 'db', 'candles', `${symbol}.jsonl`)
  const rows = readCandles(file)
  const dates = [...new Set(rows.map(row => row.date))].sort()
  const previousDate = dates.filter(value => value < date).at(-1)
  const previous = rows.filter(row => row.date === previousDate).sort((a, b) => a.minute.localeCompare(b.minute))
  const current = rows.filter(row => row.date === date && row.minute < time).sort((a, b) => a.minute.localeCompare(b.minute))
  if (!previous.length || current.length < 10) return null

  const previousClose = previous.at(-1).close
  const first = current[0], last = current.at(-1), stats = indicators(current)
  const previousOpeningVolumes = dates.filter(value => value < date).slice(-10).map(day => rows
    .filter(row => row.date === day && row.minute >= '09:15' && row.minute < time)
    .reduce((sum, row) => sum + row.volume, 0)).filter(Boolean)
  const volume20 = current.reduce((sum, row) => sum + row.volume, 0)
  const volumeRatio = median(previousOpeningVolumes) ? volume20 / median(previousOpeningVolumes) : null
  const last3 = current.slice(-3)
  const depth = readDepth(symbol)
  const checks = {
    gapRecovery: last.close > first.open && last.close > last3[0].open,
    closeAboveEMA10: last.close > stats.ema10,
    emaBullStack: stats.ema10 > stats.ema20,
    vwapReclaim: last.close > stats.vwap,
    rsiMomentum: stats.rsi !== null && stats.rsi > 50,
    macdPositive: stats.macd > 0,
    cmfBuyerFlow: stats.cmf > 0,
    pviBullish: stats.pvi > stats.pviEma10 && stats.pviSlope > 0,
    bullishMicroStructure: last3.at(-1).close > last3[0].close && last3.at(-1).low >= Math.min(...last3.slice(0, -1).map(row => row.low)),
    genuineVolume: volumeRatio !== null && volumeRatio >= 1.2,
    bidDepthSupport: depth !== null && depth.imbalance > 10 && depth.bidSize > depth.askSize
  }
  const score = Object.values(checks).filter(Boolean).length
  const signal = score >= 7 && checks.genuineVolume && checks.pviBullish && checks.bidDepthSupport && checks.bullishMicroStructure
    ? 'BEST RECOVERY'
    : score >= 4 && checks.genuineVolume ? 'WATCH' : 'NO SIGNAL'
  return {
    symbol, previousClose, price: last.close, lossPct: pct(last.close, previousClose),
    bouncePct: pct(last.close, Math.min(...current.map(row => row.low))),
    volumeRatio, score, signal,
    rsi: stats.rsi, vwap: stats.vwap, ema10: stats.ema10, ema20: stats.ema20,
    pvi: stats.pvi, pviEma10: stats.pviEma10, pviSlope: stats.pviSlope,
    depthImbalance: depth?.imbalance ?? null, checks,
    depthReceivedAt: depth?.receivedAt ?? null
  }
}

const symbols = fs.readdirSync(path.join(ROOT, 'db', 'candles')).filter(file => file.endsWith('.jsonl')).map(symbolName).sort()
const analyzed = []
for (let start = 0; start < symbols.length; start += BATCH_SIZE) {
  const batch = symbols.slice(start, start + BATCH_SIZE)
  const results = await Promise.all(batch.map(symbol => Promise.resolve().then(() => analyze(symbol))))
  for (const result of results) if (result) analyzed.push(result)
  const completed = Math.min(start + batch.length, symbols.length)
  process.stdout.write(`\rScanning... ${completed}/${symbols.length} ${batch.at(-1)}`)
}
process.stdout.write('\n')

const losers = analyzed.sort((a, b) => a.lossPct - b.lossPct).slice(0, 10)
const table = losers.sort((a, b) => b.score - a.score || b.bouncePct - a.bouncePct)
console.table(table.map((row, index) => ({
  Rank: index + 1, Stock: row.symbol, Signal: row.signal,
  'Loss %': round(row.lossPct), 'Bounce %': round(row.bouncePct), Score: `${row.score}/11`,
  'Vol x': round(row.volumeRatio), 'RSI': round(row.rsi), 'PVI': round(row.pvi), 'PVI EMA10': round(row.pviEma10),
  'VWAP': round(row.vwap),
  'Depth %': round(row.depthImbalance)
})))

const signals = table.filter(row => row.signal !== 'NO SIGNAL').map(row => `NSE:${row.symbol}-EQ`)
let version = 1
let reportFile
do {
  reportFile = path.join(ROOT, 'reports', `${date}-${time.replace(':', '')}-top10-loss-recovery${version === 1 ? '' : `-${version}`}.json`)
  version++
} while (fs.existsSync(reportFile))
fs.writeFileSync(reportFile, JSON.stringify({ date, cutoff: time, signalKnownAt: `${time} IST`, cutoffExclusive: true, batchSize: BATCH_SIZE, pviRiseLookback: PVI_RISE_LOOKBACK, universe: symbols.length, analyzed: analyzed.length, methodology: `Top 10 losses from previous session final candle; eleven recovery checks. PVI is bullish only when PVI is above its EMA10 and has risen over the last ${PVI_RISE_LOOKBACK} candle intervals.`, rows: table }, null, 2) + '\n', { flag: 'wx' })

console.log(`\nSignals: ${signals.length ? signals.join(', ') : 'None'}`)
console.log(`Saved: ${reportFile}`)
