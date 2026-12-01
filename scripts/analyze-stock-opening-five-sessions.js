import fs from "node:fs"
import path from "node:path"

const root = process.cwd()
const symbol = (process.argv[2] ?? "").toUpperCase().replace(/-EQ$/, "")
const date = process.argv[3] ?? ""
const startText = process.argv[4] ?? "09:15"
const cutoffText = process.argv[5] ?? "09:25"
if (!symbol || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
  throw new Error("Usage: node scripts/analyze-stock-opening-five-sessions.js SYMBOL YYYY-MM-DD [start=09:15] [cutoff=09:25]")
}

const depthRoot = path.join(root, "db", "cash-depth")
const candleFile = path.join(root, "db", "candles", `${symbol}.jsonl`)
const toMinute = text => Number(text.slice(0, 2)) * 60 + Number(text.slice(3, 5))
const startMinute = toMinute(startText), cutoffMinute = toMinute(cutoffText)
const round = (value, places = 3) => Number.isFinite(value) ? Number(value.toFixed(places)) : null
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null
const median = values => {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}
const pct = (a, b) => Number.isFinite(a) && Number.isFinite(b) && b !== 0 ? 100 * (a / b - 1) : null
const istParts = value => {
  const d = new Date(value)
  if (!Number.isFinite(d.getTime())) return null
  const shifted = new Date(d.getTime() + 330 * 60_000)
  return { date: shifted.toISOString().slice(0, 10), time: shifted.toISOString().slice(11, 19), minute: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(), epoch: d.getTime() }
}

const allCandles = []
if (fs.existsSync(candleFile)) {
  for (const line of fs.readFileSync(candleFile, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue
    let raw
    try { raw = JSON.parse(line) } catch { continue }
    const t = istParts(Number(raw.time) * 1000)
    if (!t || ![raw.open, raw.high, raw.low, raw.close, raw.volume].every(value => Number.isFinite(+value))) continue
    allCandles.push({ ...t, open: +raw.open, high: +raw.high, low: +raw.low, close: +raw.close, volume: +raw.volume })
  }
}

const availableDepthDates = fs.existsSync(depthRoot)
  ? fs.readdirSync(depthRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name <= date && fs.existsSync(path.join(depthRoot, entry.name, symbol, `${symbol}.jsonl`)))
    .map(entry => entry.name).sort()
  : []
const sessions = availableDepthDates.filter(day => day < date).slice(-5).concat(availableDepthDates.includes(date) ? [date] : [])
if (!sessions.includes(date)) throw new Error(`No depth file found for ${symbol} on ${date}`)

function candleSummary(day) {
  const dayRows = allCandles.filter(row => row.date === day).sort((a, b) => a.epoch - b.epoch)
  const rows = dayRows.filter(row => row.minute >= startMinute && row.minute < cutoffMinute)
  const previous = allCandles.filter(row => row.date < day).sort((a, b) => a.epoch - b.epoch).at(-1)
  if (!rows.length) return { candleCount: 0 }
  const first = rows[0], last = rows.at(-1), high = Math.max(...rows.map(row => row.high)), low = Math.min(...rows.map(row => row.low))
  const volume = rows.reduce((sum, row) => sum + row.volume, 0)
  const vwap = rows.reduce((sum, row) => sum + ((row.high + row.low + row.close) / 3) * row.volume, 0) / (volume || 1)
  const firstFive = rows.filter(row => row.minute < startMinute + 5)
  const lastFive = rows.filter(row => row.minute >= cutoffMinute - 5)
  const legReturn = values => values.length ? pct(values.at(-1).close, values[0].open) : null
  const lowerCloseCount = rows.slice(1).filter((row, index) => row.close < rows[index].close).length
  return {
    candleCount: rows.length,
    firstCandle: first.time.slice(0, 5), lastCandle: last.time.slice(0, 5),
    open: round(first.open), high: round(high), low: round(low), close: round(last.close),
    gapPct: round(previous ? pct(first.open, previous.close) : null), returnPct: round(pct(last.close, first.open)),
    rangePct: round(100 * (high - low) / first.open), closeLocationPct: round(100 * (last.close - low) / (high - low || 1)),
    first5ReturnPct: round(legReturn(firstFive)), last5ReturnPct: round(legReturn(lastFive)),
    volume, first5Volume: firstFive.reduce((sum, row) => sum + row.volume, 0), last5Volume: lastFive.reduce((sum, row) => sum + row.volume, 0),
    upCandles: rows.filter(row => row.close > row.open).length, downCandles: rows.filter(row => row.close < row.open).length,
    lowerCloseCount, priceVsVwapPct: round(pct(last.close, vwap)), vwap: round(vwap),
    candleRows: rows.map(row => ({ time: row.time.slice(0, 5), open: row.open, high: row.high, low: row.low, close: row.close, volume: row.volume })),
  }
}

function depthSummary(day) {
  const file = path.join(depthRoot, day, symbol, `${symbol}.jsonl`)
  const state = {}, minutes = new Map(), validTimes = []
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    const t = istParts(event.receivedAt)
    if (!t || t.date !== day) continue
    if (event.kind === "checkpoint") for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, event.data ?? {})
    if (t.minute < startMinute || t.minute >= cutoffMinute) continue
    let bidSize = 0, askSize = 0, bidOrders = 0, askOrders = 0, valid = true
    for (let level = 1; level <= 5; level++) {
      const bp = +state[`bid_price${level}`], ap = +state[`ask_price${level}`], bs = +state[`bid_size${level}`], as = +state[`ask_size${level}`]
      if (![bp, ap, bs, as].every(Number.isFinite) || bp <= 0 || ap <= bp || bs < 0 || as < 0) { valid = false; break }
      bidSize += bs; askSize += as
      bidOrders += Number.isFinite(+state[`bid_order${level}`]) ? +state[`bid_order${level}`] : 0
      askOrders += Number.isFinite(+state[`ask_order${level}`]) ? +state[`ask_order${level}`] : 0
    }
    if (!valid || bidSize + askSize <= 0) continue
    const bid1 = +state.bid_price1, ask1 = +state.ask_price1, midpoint = (bid1 + ask1) / 2
    const sample = {
      epoch: t.epoch, time: t.time, bidShare: 100 * bidSize / (bidSize + askSize),
      bidOrderShare: bidOrders + askOrders > 0 ? 100 * bidOrders / (bidOrders + askOrders) : null,
      midpoint, spreadBps: 10000 * (ask1 - bid1) / midpoint,
      microBiasBps: 10000 * (((ask1 * bidSize + bid1 * askSize) / (bidSize + askSize)) - midpoint) / midpoint,
    }
    const bucket = minutes.get(t.minute) ?? []
    bucket.push(sample); minutes.set(t.minute, bucket); validTimes.push(t)
  }
  const minuteRows = [...minutes.entries()].sort((a, b) => a[0] - b[0]).map(([m, samples]) => ({
    minute: m, time: `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`,
    snapshots: samples.length,
    bidShare: mean(samples.map(row => row.bidShare)), bidOrderShare: mean(samples.map(row => row.bidOrderShare).filter(Number.isFinite)),
    midpoint: mean(samples.map(row => row.midpoint)), spreadBps: mean(samples.map(row => row.spreadBps)), microBiasBps: mean(samples.map(row => row.microBiasBps)),
  }))
  if (!minuteRows.length) return { depthMinutes: 0, depthSnapshots: 0 }
  const bidShares = minuteRows.map(row => row.bidShare), split = startMinute + Math.floor((cutoffMinute - startMinute) / 2)
  const early = minuteRows.filter(row => row.minute < split), late = minuteRows.filter(row => row.minute >= split)
  const first = validTimes.sort((a, b) => a.epoch - b.epoch)[0], last = validTimes.at(-1)
  return {
    depthMinutes: minuteRows.length, depthSnapshots: minuteRows.reduce((sum, row) => sum + row.snapshots, 0),
    firstDepth: first.time, lastDepth: last.time, openCoverageDelaySec: round((first.minute - startMinute) * 60 + Number(first.time.slice(6, 8)), 0),
    meanBidShare: round(mean(bidShares)), medianBidShare: round(median(bidShares)), endBidShare: round(minuteRows.at(-1).bidShare),
    bidDominantMinutesPct: round(100 * bidShares.filter(value => value >= 50).length / bidShares.length),
    strongBidMinutesPct: round(100 * bidShares.filter(value => value >= 55).length / bidShares.length),
    earlyBidShare: round(mean(early.map(row => row.bidShare))), lateBidShare: round(mean(late.map(row => row.bidShare))),
    lateMinusEarlyBidShare: round(mean(late.map(row => row.bidShare)) - mean(early.map(row => row.bidShare))),
    meanBidOrderShare: round(mean(minuteRows.map(row => row.bidOrderShare).filter(Number.isFinite))),
    meanSpreadBps: round(mean(minuteRows.map(row => row.spreadBps))), meanMicroBiasBps: round(mean(minuteRows.map(row => row.microBiasBps))),
    midpointMovePct: round(pct(minuteRows.at(-1).midpoint, minuteRows[0].midpoint)), minuteRows,
  }
}

const rows = sessions.map(day => ({ date: day, ...candleSummary(day), ...depthSummary(day) }))
const prior = rows.filter(row => row.date !== date), today = rows.find(row => row.date === date)
const compareKeys = ["gapPct", "returnPct", "rangePct", "closeLocationPct", "first5ReturnPct", "last5ReturnPct", "volume", "priceVsVwapPct", "meanBidShare", "bidDominantMinutesPct", "strongBidMinutesPct", "lateMinusEarlyBidShare", "meanBidOrderShare", "meanSpreadBps", "meanMicroBiasBps", "midpointMovePct"]
const comparisons = Object.fromEntries(compareKeys.map(key => {
  const values = prior.map(row => row[key]).filter(Number.isFinite), priorMean = mean(values)
  const rankAscending = Number.isFinite(today[key]) ? [...values, today[key]].sort((a, b) => a - b).findIndex(value => value === today[key]) + 1 : null
  return [key, { today: today[key] ?? null, priorFiveMean: round(priorMean), difference: round(today[key] - priorMean), ascendingRankOfSix: rankAscending }]
}))
const cleanRows = rows.map(({ minuteRows, candleRows, ...row }) => row)
const report = { symbol, requestedSymbol: process.argv[2], date, window: `${startText}-${cutoffText} IST (cutoff excluded; completed one-minute candles only)`, comparisonSessions: sessions, sessions: cleanRows, comparisons, todayChronology: { candles: today.candleRows, depthByMinute: today.minuteRows }, depthCoverageNote: "Depth metrics are averaged within each minute, then across minutes. They measure displayed five-level book state, not executed order flow." }
fs.mkdirSync(path.join(root, "reports"), { recursive: true })
const output = path.join(root, "reports", `${date}-${symbol.toLowerCase()}-${startText.replace(":", "")}-${cutoffText.replace(":", "")}-five-session-opening-analysis.json`)
fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n")
console.log(JSON.stringify({ output, ...report }, null, 2))
