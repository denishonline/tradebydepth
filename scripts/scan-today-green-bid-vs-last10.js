import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'

const ROOT = process.cwd()
const IST = '+05:30'
const MINUTE = 60_000
const MIN_GAIN_PCT = 1.2
const MIN_TODAY_PCT = 30
const args = process.argv.slice(1)
const jsonOutput = args.includes('--json')
const input = String(workerData?.input || args.find(value => /^\d{4}-\d{2}-\d{2}[T\s]+\d{1,2}:\d{2}$/.test(String(value))) || '').trim().replace('T', ' ')
const match = input.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})$/)
if (!match) throw new Error('Usage: node scripts/scan-today-green-bid-vs-last10.js "YYYY-MM-DD H:mm"')
const [, DATE, rawHour, rawMinute] = match
const hour = Number(rawHour), minute = Number(rawMinute)
if (hour > 23 || minute > 59) throw new Error('Invalid cutoff time.')
const cutoff = `${String(hour).padStart(2, '0')}:${rawMinute}`
if (cutoff < '09:17' || cutoff > '15:30') throw new Error('Cutoff must be between 09:17 and 15:30 IST.')
const startAt = Date.parse(`${DATE}T09:15:00${IST}`)
const cutoffAt = Date.parse(`${DATE}T${cutoff}:00${IST}`)
const sessionDates = fs.readdirSync(path.join(ROOT, 'db', 'cash-depth'))
  .filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date) && date <= DATE)
  .sort().reverse()
const priorDates = sessionDates.filter(date => date < DATE).slice(0, 9)
const dates = [DATE, ...priorDates]
if (dates.length < 5) throw new Error(`Need at least 5 available sessions through ${DATE}; found ${dates.length}.`)
const symbols = workerData?.symbols || fs.readdirSync(path.join(ROOT, 'db', 'candles'))
  .filter(file => file.endsWith('.jsonl') && !file.startsWith('NIFTY'))
  .map(file => file.slice(0, -6))
const readLines = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean) : []
const round = value => Number.isFinite(value) ? Number(value.toFixed(2)) : null
const bounds = date => ({ start: Date.parse(`${date}T09:15:00${IST}`), end: Date.parse(`${date}T${cutoff}:00${IST}`) })

function candleRows(symbol, date) {
  const { start, end } = bounds(date)
  return readLines(path.join(ROOT, 'db', 'candles', `${symbol}.jsonl`)).flatMap(line => {
    try { return [JSON.parse(line)] } catch { return [] }
  }).filter(row => {
    const at = Number(row.time) * 1000
    return Number.isFinite(at) && at >= start && at < end
  }).sort((a, b) => a.time - b.time)
}

function depthByMinute(symbol, date) {
  const { start, end } = bounds(date)
  const state = {}, grouped = new Map()
  const file = path.join(ROOT, 'db', 'cash-depth', date, symbol, `${symbol}.jsonl`)
  for (const line of readLines(file)) {
    let event; try { event = JSON.parse(line) } catch { continue }
    const at = Date.parse(event.receivedAt)
    if (!Number.isFinite(at) || at < start || at >= end) continue
    if (event.kind === 'checkpoint' || event.book) for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, event.data ?? {})
    let bid = 0, ask = 0, valid = true
    for (let level = 1; level <= 5; level++) {
      const bidSize = Number(state[`bid_size${level}`]), askSize = Number(state[`ask_size${level}`])
      if (!Number.isFinite(bidSize) || !Number.isFinite(askSize)) { valid = false; break }
      bid += bidSize; ask += askSize
    }
    if (!valid || bid + ask <= 0) continue
    const key = Math.floor((at - start) / MINUTE)
    if (!grouped.has(key)) grouped.set(key, [])
    grouped.get(key).push(100 * bid / (bid + ask))
  }
  return new Map([...grouped].map(([key, values]) => [key, values.reduce((sum, value) => sum + value, 0) / values.length]))
}

function sessionMetric(symbol, date) {
  const candles = candleRows(symbol, date)
  const depth = depthByMinute(symbol, date)
  const { start } = bounds(date)
  let greenBid = 0, redAsk = 0
  for (const candle of candles) {
    const bidShare = depth.get(Math.floor((Number(candle.time) * 1000 - start) / MINUTE))
    if (Number(candle.close) > Number(candle.open) && Number.isFinite(bidShare) && bidShare > 50) greenBid++
    if (Number(candle.close) < Number(candle.open) && Number.isFinite(bidShare) && 100 - bidShare > 50) redAsk++
  }
  return {
    greenBidPct: candles.length ? 100 * greenBid / candles.length : null,
    greenBidCount: `${greenBid}/${candles.length}`,
    redAskPct: candles.length ? 100 * redAsk / candles.length : null,
    redAskCount: `${redAsk}/${candles.length}`,
    gainPct: candles.length ? 100 * (Number(candles.at(-1).close) / Number(candles[0].open) - 1) : null,
  }
}

function compareSide(symbol, metrics, pctKey, countKey, gainMatches, signal) {
  const validDates = dates.filter(date => Number.isFinite(metrics[date][pctKey]))
  if (!Number.isFinite(metrics[DATE]?.[pctKey]) || validDates.length < 5) return null
  if (round(metrics[DATE][pctKey]) <= MIN_TODAY_PCT) return null
  if (!Number.isFinite(metrics[DATE]?.gainPct) || !gainMatches(metrics[DATE].gainPct)) return null
  const bestPct = Math.max(...validDates.map(date => metrics[date][pctKey]))
  const prior = validDates.filter(date => date !== DATE).map(date => metrics[date][pctKey])
  if (metrics[DATE][pctKey] < bestPct) return null
  const priorMax = Math.max(...prior)
  const priorAverage = prior.reduce((sum, value) => sum + value, 0) / prior.length
  return {
    symbol,
    count: metrics[DATE][countKey],
    todayPct: round(metrics[DATE][pctKey]),
    priorAverage: round(priorAverage),
    difference: round(metrics[DATE][pctKey] - priorAverage),
    gainPct: round(metrics[DATE].gainPct),
    bestSession: validDates.find(date => metrics[date][pctKey] === bestPct),
    priorMax: round(priorMax),
    signal,
  }
}

function scanSymbol(symbol) {
  const metrics = Object.fromEntries(dates.map(date => [date, sessionMetric(symbol, date)]))
  return {
    buy: compareSide(symbol, metrics, 'greenBidPct', 'greenBidCount', gain => gain > MIN_GAIN_PCT, 'GREEN_BID_HIGH'),
    sell: compareSide(symbol, metrics, 'redAskPct', 'redAskCount', gain => gain < -MIN_GAIN_PCT, 'RED_ASK_HIGH'),
  }
}

if (!isMainThread) {
  for (const symbol of symbols) {
    const row = scanSymbol(symbol)
    parentPort.postMessage({ type: 'stock', symbol, row })
  }
} else {
  const rows = await new Promise((resolve, reject) => {
    const workerCount = Math.max(1, Math.min(Number(process.env.SCAN_WORKERS) || Math.min(8, os.cpus().length), symbols.length))
    const chunks = Array.from({ length: workerCount }, () => [])
    symbols.forEach((symbol, index) => chunks[index % workerCount].push(symbol))
    const found = { buy: [], sell: [] }, workers = []
    let completed = 0, settled = false
    const finish = (error, value) => { if (settled) return; settled = true; error ? reject(error) : resolve(value) }
    for (const chunk of chunks.filter(item => item.length)) {
      const worker = new Worker(new URL(import.meta.url), { workerData: { symbols: chunk, input } })
      workers.push(worker)
      worker.on('message', message => {
        if (message.type !== 'stock') return
        completed++
        if (jsonOutput) process.stderr.write(`Scanning... ${completed}/${symbols.length} ${message.symbol}\n`)
        else process.stdout.write(`\r\x1b[2KScanning... ${completed}/${symbols.length} ${message.symbol}`)
        if (message.row?.buy) found.buy.push(message.row.buy)
        if (message.row?.sell) found.sell.push(message.row.sell)
        if (completed === symbols.length) finish(null, found)
      })
      worker.on('error', error => finish(error))
      worker.on('exit', code => { if (code !== 0) finish(new Error(`Worker exited with code ${code}.`)) })
    }
  })
  if (!jsonOutput) process.stdout.write('\n')
  rows.buy.sort((a, b) => b.todayPct - a.todayPct || b.difference - a.difference || a.symbol.localeCompare(b.symbol))
  rows.sell.sort((a, b) => b.todayPct - a.todayPct || b.difference - a.difference || a.symbol.localeCompare(b.symbol))
  if (jsonOutput) {
    console.log(JSON.stringify({ date: DATE, cutoff, bullish: rows.buy, bearish: rows.sell }))
    process.exit(0)
  }
  console.log(`Green + Bid comparison through ${DATE} ${cutoff} IST · Today % > ${MIN_TODAY_PCT} · Gain > ${MIN_GAIN_PCT}%`)
  console.table(rows.buy.map(row => ({
    Stock: row.symbol,
    'Green + Bid': row.count,
    'Today Green + Bid %': row.todayPct,
    'Prior avg %': row.priorAverage,
    'Today - Prior pp': row.difference,
    'Gain %': row.gainPct,
    'Best session': row.bestSession,
    Signal: row.signal,
  })))
  console.log(`Signals: ${rows.buy.length ? rows.buy.map(row => `NSE:${row.symbol}-EQ`).join(', ') : 'None'}`)
  console.log(`Red + Ask comparison through ${DATE} ${cutoff} IST · Today % > ${MIN_TODAY_PCT} · Gain < -${MIN_GAIN_PCT}%`)
  console.table(rows.sell.map(row => ({
    Stock: row.symbol,
    'Red + Ask': row.count,
    'Today Red + Ask %': row.todayPct,
    'Prior avg %': row.priorAverage,
    'Today - Prior pp': row.difference,
    'Gain %': row.gainPct,
    'Best session': row.bestSession,
    Signal: row.signal,
  })))
  console.log(`Signals: ${rows.sell.length ? rows.sell.map(row => `NSE:${row.symbol}-EQ`).join(', ') : 'None'}`)
}
