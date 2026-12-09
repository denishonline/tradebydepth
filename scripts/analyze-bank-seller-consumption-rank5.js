import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const DATE = process.argv[2] || '2026-12-04'
const CUTOFF = process.argv[3] || '10:12'
const MINUTE = 60_000
const IST = 330 * MINUTE
const startAt = Date.parse(`${DATE}T09:15:00+05:30`)
const cutoffAt = Date.parse(`${DATE}T${CUTOFF}:00+05:30`)
if (!Number.isFinite(cutoffAt) || cutoffAt <= startAt) throw new Error('Usage: node scripts/analyze-bank-seller-consumption-rank5.js YYYY-MM-DD HH:mm')

const round = (value, digits = 2) => Number.isFinite(value) ? Number(value.toFixed(digits)) : null
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : NaN
const clamp = (value, low = 0, high = 1) => Math.max(low, Math.min(high, value))
const localDate = at => new Date(at + IST).toISOString().slice(0, 10)
const pct = (last, first) => first > 0 ? 100 * (last / first - 1) : NaN
const normalize = value => String(value).replace(/^NSE:/i, '').replace(/-EQ$/i, '').toUpperCase()

function candles(symbol) {
  const file = path.join(ROOT, 'db', 'candles', `${symbol}.jsonl`)
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).flatMap(line => {
    try {
      const row = JSON.parse(line), at = Number(row.time) * 1000
      return Number.isFinite(at) ? [{ at, date: localDate(at), open: +row.open, close: +row.close, volume: +row.volume || 0 }] : []
    } catch { return [] }
  }).sort((left, right) => left.at - right.at)
}

function candleWindow(rows, date) {
  const sessionStart = Date.parse(`${date}T09:15:00+05:30`)
  const sessionCutoff = sessionStart + (cutoffAt - startAt)
  const window = rows.filter(row => row.at >= sessionStart && row.at < sessionCutoff)
  if (!window.length) return null
  return {
    candles: window.length,
    averageVolume: mean(window.map(row => row.volume)),
    totalVolume: window.reduce((sum, row) => sum + row.volume, 0),
    returnPct: pct(window.at(-1).close, window[0].open),
  }
}

function depth(symbol) {
  const file = path.join(ROOT, 'db', 'cash-depth', DATE, symbol, `${symbol}.jsonl`)
  if (!fs.existsSync(file)) return []
  const state = {}, rows = []
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    const at = Date.parse(event.receivedAt)
    if (!Number.isFinite(at) || at < startAt || at >= cutoffAt) continue
    if (event.kind === 'checkpoint' || event.book) for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, event.data ?? {})
    const bids = [], asks = []
    let valid = true
    for (let level = 1; level <= 5; level++) {
      const bp = +state[`bid_price${level}`], ap = +state[`ask_price${level}`]
      const bs = +state[`bid_size${level}`], as = +state[`ask_size${level}`]
      if (![bp, ap, bs, as].every(Number.isFinite) || bp <= 0 || ap <= bp || bs < 0 || as < 0) { valid = false; break }
      bids.push({ price: bp, size: bs }); asks.push({ price: ap, size: as })
    }
    if (!valid) continue
    const bid = bids.reduce((sum, row) => sum + row.size, 0), ask = asks.reduce((sum, row) => sum + row.size, 0)
    if (!(bid + ask > 0)) continue
    rows.push({ at, bestBid: bids[0].price, bestAsk: asks[0].price, bid1: bids[0].size, ask1: asks[0].size,
      bid, ask, askShare: 100 * ask / (bid + ask), mid: (bids[0].price + asks[0].price) / 2 })
  }
  return rows
}

function metrics(rows) {
  if (rows.length < 2) return null
  const askShares = rows.map(row => row.askShare)
  const ask1Median = rows.map(row => row.ask1).sort((a, b) => a - b)[Math.floor(rows.length / 2)]
  let ofi = 0, normalizedOfiSum = 0, upwardAskTicks = 0, heavyAskClears = 0, potentialAskConsumption = 0
  for (let index = 1; index < rows.length; index++) {
    const previous = rows[index - 1], current = rows[index]
    if (current.at - previous.at > 90_000) continue
    const change = (current.bestBid >= previous.bestBid ? current.bid1 : 0) -
      (current.bestBid <= previous.bestBid ? previous.bid1 : 0) -
      (current.bestAsk <= previous.bestAsk ? current.ask1 : 0) +
      (current.bestAsk >= previous.bestAsk ? previous.ask1 : 0)
    ofi += change
    normalizedOfiSum += change / ((current.bid1 + current.ask1 + previous.bid1 + previous.ask1) / 2 || 1)
    if (current.bestAsk > previous.bestAsk) {
      upwardAskTicks++
      if (previous.ask1 >= ask1Median) heavyAskClears++
    } else if (current.bestAsk === previous.bestAsk && current.ask1 < previous.ask1 && current.mid >= previous.mid) {
      potentialAskConsumption += previous.ask1 - current.ask1
    }
  }
  const buckets = new Map()
  for (const row of rows) {
    const minute = Math.floor(row.at / MINUTE) * MINUTE
    const bucket = buckets.get(minute) ?? []
    bucket.push(row); buckets.set(minute, bucket)
  }
  const minutes = [...buckets].sort((a, b) => a[0] - b[0]).map(([minute, samples]) => ({ minute,
    askShare: mean(samples.map(row => row.askShare)), mid: samples.at(-1).mid, bestAsk: samples.at(-1).bestAsk }))
  let bestFiveMinute = null
  for (let index = 0; index <= minutes.length - 5; index++) {
    const window = minutes.slice(index, index + 5)
    if (window.at(-1).minute - window[0].minute !== 4 * MINUTE) continue
    const askShare = mean(window.map(row => row.askShare)), midReturnPct = pct(window.at(-1).mid, window[0].mid)
    const speedScore = midReturnPct * (askShare >= 50 ? askShare / 50 : askShare / 100)
    if (!bestFiveMinute || speedScore > bestFiveMinute.speedScore) bestFiveMinute = { start: window[0].minute, askShare, midReturnPct, speedScore }
  }
  return {
    updates: rows.length,
    averageAskSharePct: mean(askShares),
    askHeavyUpdatesPct: 100 * askShares.filter(value => value >= 50).length / askShares.length,
    midpointReturnPct: pct(rows.at(-1).mid, rows[0].mid),
    bestAskReturnPct: pct(rows.at(-1).bestAsk, rows[0].bestAsk),
    normalizedOfi: normalizedOfiSum / Math.max(1, rows.length - 1),
    rawOfi: ofi,
    upwardAskTicks,
    heavyAskClears,
    potentialAskConsumption,
    bestFiveMinute,
  }
}

const sectors = JSON.parse(fs.readFileSync(path.join(ROOT, 'db', 'stocks_sector_wise'), 'utf8'))
const bankSymbols = sectors.NIFTY_BANK.map(normalize)
const eligible = []
for (const symbol of bankSymbols) {
  const history = candles(symbol), current = candleWindow(history, DATE)
  if (!current) continue
  const priorDates = [...new Set(history.filter(row => row.date < DATE).map(row => row.date))].sort().slice(-10)
  const prior = priorDates.map(date => candleWindow(history, date)).filter(Boolean)
  if (prior.length !== 10) continue
  const volumeRank = 1 + prior.filter(row => row.averageVolume > current.averageVolume).length
  if (volumeRank > 5) continue
  const detail = metrics(depth(symbol))
  if (!detail) continue
  const sellerLoad = 0.55 * clamp((detail.averageAskSharePct - 45) / 20) + 0.45 * clamp(detail.askHeavyUpdatesPct / 80)
  const priceProgress = 0.55 * clamp(detail.midpointReturnPct / 0.8) + 0.20 * clamp(detail.bestAskReturnPct / 0.8) +
    0.25 * clamp((detail.bestFiveMinute?.midReturnPct ?? 0) / 0.25)
  const flow = 0.55 * clamp((detail.normalizedOfi + 0.02) / 0.22) + 0.25 * clamp(detail.heavyAskClears / 20) +
    0.20 * clamp(detail.upwardAskTicks / 50)
  const score = 100 * (0.35 * sellerLoad + 0.40 * priceProgress + 0.25 * flow)
  eligible.push({ symbol, volumeRank, averageVolume: current.averageVolume, candleReturnPct: current.returnPct, ...detail, score })
}

eligible.sort((left, right) => right.score - left.score || left.volumeRank - right.volumeRank || left.symbol.localeCompare(right.symbol))
const rows = eligible.map((row, index) => ({
  rank: index + 1, stock: row.symbol, volumeRank: row.volumeRank, sellerConsumptionScore: round(row.score, 1),
  averageAskSharePct: round(row.averageAskSharePct, 1), askHeavyUpdatesPct: round(row.askHeavyUpdatesPct, 1),
  midpointReturnPct: round(row.midpointReturnPct, 3), bestAskReturnPct: round(row.bestAskReturnPct, 3),
  candleReturnPct: round(row.candleReturnPct, 3), normalizedOfi: round(row.normalizedOfi, 4),
  upwardAskTicks: row.upwardAskTicks, heavyAskClears: row.heavyAskClears,
  bestFiveMinuteStart: row.bestFiveMinute ? new Date(row.bestFiveMinute.start + IST).toISOString().slice(11, 16) : null,
  bestFiveMinuteMidReturnPct: round(row.bestFiveMinute?.midReturnPct, 3),
  bestFiveMinuteAskSharePct: round(row.bestFiveMinute?.askShare, 1), updates: row.updates,
}))

const report = {
  date: DATE, window: `09:15-${CUTOFF} exclusive IST`, sector: 'NIFTY_BANK',
  universe: 'NIFTY_BANK stocks whose average one-minute volume in the window ranks 1 through 5 versus the same window in the prior ten sessions.',
  interpretation: 'A higher score requires visible seller supply plus upward quote/midpoint progress and positive depth flow. Best-ask moves can include cancellations, so this is a seller-consumption proxy rather than confirmed executed-at-ask volume.',
  scoreWeights: { visibleSellerLoad: '35%', upwardPriceAndFiveMinuteSpeed: '40%', orderFlowAndAskClearance: '25%' },
  eligibleCount: rows.length, top5: rows.slice(0, 5), allEligible: rows,
}
let suffix = 1, output
do { output = path.join(ROOT, 'reports', `${DATE}-0915-to-${CUTOFF.replace(':', '')}-nifty-bank-rank5-seller-consumption${suffix === 1 ? '' : `-${suffix}`}.json`); suffix++ } while (fs.existsSync(output))
fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' })
console.table(rows)
console.log(`Saved ${output}`)
