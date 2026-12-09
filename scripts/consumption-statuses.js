import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const MINUTE = 60_000
const IST = 330 * MINUTE

function usage(message = '') {
  if (message) console.error(message)
  console.error('Usage: node scripts/consumption-statuses.js --cutoff-datetime YYYY-MM-DDTHH:MM')
  console.error('       node scripts/consumption-statuses.js "YYYY-MM-DD H:mm"')
  process.exit(1)
}

const argv = process.argv.slice(2)
let input = ''
const cutoffFlagIndex = argv.indexOf('--cutoff-datetime')
if (cutoffFlagIndex >= 0) input = argv[cutoffFlagIndex + 1] ?? ''
else {
  const inline = argv.find(value => value.startsWith('--cutoff-datetime='))
  input = inline ? inline.slice('--cutoff-datetime='.length) : argv.join(' ')
}
input = input.trim().replace('T', ' ')
const match = input.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})(?::\d{2})?(?:[+-]\d{2}:?\d{2})?$/)
if (!match) usage('Invalid cutoff datetime.')
const [, DATE, rawHour, rawMinute] = match
const hour = Number(rawHour), minute = Number(rawMinute)
if (hour > 23 || minute > 59) usage('Invalid cutoff time.')
const CUTOFF = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
const startAt = Date.parse(`${DATE}T09:15:00+05:30`)
const cutoffAt = Date.parse(`${DATE}T${CUTOFF}:00+05:30`)
if (!Number.isFinite(cutoffAt) || cutoffAt < startAt + 5 * MINUTE) usage('Cutoff must be at least 09:20 IST.')

const round = (value, digits = 2) => Number.isFinite(value) ? Number(value.toFixed(digits)) : null
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : NaN
const clamp = (value, low = 0, high = 1) => Math.max(low, Math.min(high, value))
const pct = (last, first) => first > 0 ? 100 * (last / first - 1) : NaN
const localDate = at => new Date(at + IST).toISOString().slice(0, 10)
const clock = at => new Date(at + IST).toISOString().slice(11, 16)

function candleHistory(symbol) {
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
    returnPct: pct(window.at(-1).close, window[0].open),
  }
}

function depthRows(symbol) {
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
      const bidPrice = +state[`bid_price${level}`], askPrice = +state[`ask_price${level}`]
      const bidSize = +state[`bid_size${level}`], askSize = +state[`ask_size${level}`]
      if (![bidPrice, askPrice, bidSize, askSize].every(Number.isFinite) || bidPrice <= 0 || askPrice <= bidPrice || bidSize < 0 || askSize < 0) {
        valid = false
        break
      }
      bids.push({ price: bidPrice, size: bidSize })
      asks.push({ price: askPrice, size: askSize })
    }
    if (!valid) continue
    const bid = bids.reduce((sum, row) => sum + row.size, 0)
    const ask = asks.reduce((sum, row) => sum + row.size, 0)
    if (!(bid + ask > 0)) continue
    rows.push({ at, bestBid: bids[0].price, bestAsk: asks[0].price, bid1: bids[0].size, ask1: asks[0].size,
      askShare: 100 * ask / (bid + ask), mid: (bids[0].price + asks[0].price) / 2 })
  }
  return rows
}

function depthMetrics(rows) {
  if (rows.length < 2) return null
  let normalizedOfiTotal = 0, comparableChanges = 0
  for (let index = 1; index < rows.length; index++) {
    const previous = rows[index - 1], current = rows[index]
    if (current.at - previous.at > 90_000) continue
    const ofi = (current.bestBid >= previous.bestBid ? current.bid1 : 0) -
      (current.bestBid <= previous.bestBid ? previous.bid1 : 0) -
      (current.bestAsk <= previous.bestAsk ? current.ask1 : 0) +
      (current.bestAsk >= previous.bestAsk ? previous.ask1 : 0)
    normalizedOfiTotal += ofi / ((current.bid1 + current.ask1 + previous.bid1 + previous.ask1) / 2 || 1)
    comparableChanges++
  }

  const buckets = new Map()
  for (const row of rows) {
    const minuteAt = Math.floor(row.at / MINUTE) * MINUTE
    const bucket = buckets.get(minuteAt) ?? []
    bucket.push(row)
    buckets.set(minuteAt, bucket)
  }
  const minutes = [...buckets].sort((left, right) => left[0] - right[0]).map(([minuteAt, samples]) => ({
    minuteAt,
    askShare: mean(samples.map(row => row.askShare)),
    bidShare: 100 - mean(samples.map(row => row.askShare)),
    mid: samples.at(-1).mid,
    bestBid: samples.at(-1).bestBid,
    bestAsk: samples.at(-1).bestAsk,
  }))
  const observedStartMinute = Math.max(startAt, minutes[0].minuteAt)
  const expectedMinutes = Math.ceil((cutoffAt - observedStartMinute) / MINUTE)
  const coveragePct = 100 * minutes.length / expectedMinutes
  const openingGapMinutes = (rows[0].at - startAt) / MINUTE
  const closingGapMinutes = (cutoffAt - rows.at(-1).at) / MINUTE
  const dataQualityPassed = coveragePct >= 80 && openingGapMinutes <= 5 && closingGapMinutes <= 2

  let bestFiveMinute = null, buyerBestFiveMinute = null
  for (let index = 0; index <= minutes.length - 5; index++) {
    const window = minutes.slice(index, index + 5)
    if (window.at(-1).minuteAt - window[0].minuteAt !== 4 * MINUTE) continue
    const askShare = mean(window.map(row => row.askShare))
    const bidShare = 100 - askShare
    const midReturnPct = pct(window.at(-1).mid, window[0].mid)
    const speedScore = midReturnPct * (askShare >= 50 ? askShare / 50 : askShare / 100)
    if (!bestFiveMinute || speedScore > bestFiveMinute.speedScore) {
      bestFiveMinute = { start: clock(window[0].minuteAt), askShare, midReturnPct, speedScore }
    }
    const buyerSpeedScore = -midReturnPct * (bidShare >= 50 ? bidShare / 50 : bidShare / 100)
    if (!buyerBestFiveMinute || buyerSpeedScore > buyerBestFiveMinute.speedScore) {
      buyerBestFiveMinute = { start: clock(window[0].minuteAt), bidShare, midReturnPct, speedScore: buyerSpeedScore }
    }
  }
  if (!bestFiveMinute || !buyerBestFiveMinute) return null
  const currentWindow = minutes.slice(-5)
  const currentFiveMinute = currentWindow.length === 5 && currentWindow.at(-1).minuteAt - currentWindow[0].minuteAt === 4 * MINUTE
    ? { start: clock(currentWindow[0].minuteAt), meanReturnPct: pct(currentWindow.at(-1).mid, currentWindow[0].mid), askShare: mean(currentWindow.map(row => row.askShare)), bidShare: mean(currentWindow.map(row => row.bidShare)) }
    : null
  const averageAskSharePct = mean(rows.map(row => row.askShare))
  return {
    updates: rows.length,
    observedMinutes: minutes.length,
    coveragePct,
    dataQualityPassed,
    averageAskSharePct,
    askHeavyUpdatesPct: 100 * rows.filter(row => row.askShare >= 50).length / rows.length,
    averageBidSharePct: 100 - averageAskSharePct,
    bidHeavyUpdatesPct: 100 * rows.filter(row => row.askShare <= 50).length / rows.length,
    midpointReturnPct: pct(rows.at(-1).mid, rows[0].mid),
    bestBidReturnPct: pct(rows.at(-1).bestBid, rows[0].bestBid),
    bestAskReturnPct: pct(rows.at(-1).bestAsk, rows[0].bestAsk),
    normalizedOfi: comparableChanges ? normalizedOfiTotal / comparableChanges : 0,
    bestFiveMinute,
    buyerBestFiveMinute,
    currentFiveMinute,
  }
}

function absorptionScore(row) {
  const sellerLoad = 0.55 * clamp((row.averageAskSharePct - 45) / 20) + 0.45 * clamp(row.askHeavyUpdatesPct / 80)
  const priceProgress = 0.55 * clamp(row.midpointReturnPct / 0.8) + 0.20 * clamp(row.bestAskReturnPct / 0.8) +
    0.25 * clamp(row.bestFiveMinute.midReturnPct / 0.25)
  const flow = clamp((row.normalizedOfi + 0.04) / 0.20)
  return 100 * (0.35 * sellerLoad + 0.45 * priceProgress + 0.20 * flow)
}

function buyerConsumptionScore(row) {
  const buyerLoad = 0.55 * clamp((row.averageBidSharePct - 45) / 20) + 0.45 * clamp(row.bidHeavyUpdatesPct / 80)
  const priceProgress = 0.55 * clamp(-row.midpointReturnPct / 0.8) + 0.20 * clamp(-row.bestBidReturnPct / 0.8) +
    0.25 * clamp(-row.buyerBestFiveMinute.midReturnPct / 0.25)
  const flow = clamp((-row.normalizedOfi + 0.04) / 0.20)
  return 100 * (0.35 * buyerLoad + 0.45 * priceProgress + 0.20 * flow)
}

function passesClean(row) {
  return row.averageAskSharePct >= 55 && row.askHeavyUpdatesPct >= 60 && row.midpointReturnPct >= 0.50 &&
    row.bestFiveMinute.midReturnPct >= 0.75 && row.bestFiveMinute.askShare >= 50 && row.normalizedOfi > 0 && row.candleReturnPct > 0
}

function passesStrong(row) {
  return row.averageAskSharePct >= 50 && row.askHeavyUpdatesPct >= 50 && row.midpointReturnPct >= 0.50 &&
    row.bestFiveMinute.midReturnPct >= 1.00 && row.normalizedOfi >= -0.01 && row.candleReturnPct >= -0.25
}

function passesModerate(row) {
  return row.averageAskSharePct >= 50 && row.askHeavyUpdatesPct >= 50 && row.midpointReturnPct >= 0.25 &&
    row.bestFiveMinute.midReturnPct >= 0.50 && row.bestFiveMinute.askShare >= 50 && row.normalizedOfi >= -0.04 &&
    row.candleReturnPct >= -0.25
}

function passesBuyerClean(row) {
  return row.averageBidSharePct >= 55 && row.bidHeavyUpdatesPct >= 60 && row.midpointReturnPct <= -0.50 &&
    row.buyerBestFiveMinute.midReturnPct <= -0.75 && row.buyerBestFiveMinute.bidShare >= 50 &&
    row.normalizedOfi < 0 && row.candleReturnPct < 0
}

function passesBuyerStrong(row) {
  return row.averageBidSharePct >= 50 && row.bidHeavyUpdatesPct >= 50 && row.midpointReturnPct <= -0.50 &&
    row.buyerBestFiveMinute.midReturnPct <= -1.00 && row.normalizedOfi <= 0.01 && row.candleReturnPct <= 0.25
}

function passesBuyerModerate(row) {
  return row.averageBidSharePct >= 50 && row.bidHeavyUpdatesPct >= 50 && row.midpointReturnPct <= -0.25 &&
    row.buyerBestFiveMinute.midReturnPct <= -0.50 && row.buyerBestFiveMinute.bidShare >= 50 &&
    row.normalizedOfi <= 0.04 && row.candleReturnPct <= 0.25
}

const sectorBuckets = JSON.parse(fs.readFileSync(path.join(ROOT, 'db', 'stocks_sector_wise'), 'utf8'))
const supportedSectorBuckets = new Set(JSON.parse(fs.readFileSync(path.join(ROOT, 'db', 'sector_indices'), 'utf8')).map(row => row.bucket))
const symbolSectors = new Map()
for (const [sector, members] of Object.entries(sectorBuckets)) {
  if (sector === '_meta' || !supportedSectorBuckets.has(sector) || !Array.isArray(members)) continue
  for (const symbol of members) symbolSectors.set(symbol, [...(symbolSectors.get(symbol) ?? []), sector])
}

const historyCache = new Map()
function cachedHistory(symbol) {
  if (!historyCache.has(symbol)) historyCache.set(symbol, candleHistory(symbol))
  return historyCache.get(symbol)
}

function sectorProxy(sector) {
  const members = Array.isArray(sectorBuckets[sector]) ? sectorBuckets[sector] : []
  const maps = members.map(symbol => [symbol, new Map(cachedHistory(symbol)
    .filter(row => row.date === DATE && row.at >= startAt && row.at < cutoffAt)
    .map(row => [row.at, row]))]).filter(([, rows]) => rows.size)
  if (maps.length < 3) return null
  const minimumConstituents = Math.min(5, maps.length)
  let strongestUp = null, strongestDown = null
  for (let at = startAt; at + 5 * MINUTE <= cutoffAt; at += MINUTE) {
    const returns = maps.flatMap(([, rows]) => {
      const first = rows.get(at), last = rows.get(at + 4 * MINUTE)
      return first && last && first.open > 0 ? [pct(last.close, first.open)] : []
    })
    if (returns.length < minimumConstituents) continue
    const value = mean(returns), candidate = { start: clock(at), at, meanReturnPct: value, constituents: returns.length }
    if (!strongestUp || value > strongestUp.meanReturnPct) strongestUp = candidate
    if (!strongestDown || value < strongestDown.meanReturnPct) strongestDown = candidate
  }
  const currentAt = cutoffAt - 5 * MINUTE
  const currentReturns = maps.flatMap(([, rows]) => {
    const first = rows.get(currentAt), last = rows.get(cutoffAt - MINUTE)
    return first && last && first.open > 0 ? [pct(last.close, first.open)] : []
  })
  const currentFiveMinute = currentReturns.length >= minimumConstituents
    ? { start: clock(currentAt), meanReturnPct: mean(currentReturns), constituents: currentReturns.length }
    : null
  const freshBoundary = cutoffAt - 15 * MINUTE
  const upwardFresh = Boolean(strongestUp && strongestUp.at >= freshBoundary && strongestUp.meanReturnPct >= 0.10)
  const downwardFresh = Boolean(strongestDown && strongestDown.at >= freshBoundary && strongestDown.meanReturnPct <= -0.10)
  let dominantFreshSide = 'NONE'
  // The sector side is determined by the current completed five-minute
  // window. Earlier impulses are context only; they cannot override the
  // direction actually active at the supplied cutoff.
  if (currentFiveMinute?.meanReturnPct >= 0.05) dominantFreshSide = 'SELLER_CONSUMPTION'
  else if (currentFiveMinute?.meanReturnPct <= -0.05) dominantFreshSide = 'BUYER_CONSUMPTION'
  return {
    sector,
    mappedConstituents: maps.length,
    strongestUp,
    strongestDown,
    currentFiveMinute,
    dominantFreshSide,
    sellerFresh: dominantFreshSide === 'SELLER_CONSUMPTION',
    buyerFresh: dominantFreshSide === 'BUYER_CONSUMPTION',
  }
}

const symbols = [...new Set(JSON.parse(fs.readFileSync(path.join(ROOT, 'db', 'stocks'), 'utf8')).map(String))]
const analyzed = [], skipped = { missingCandles: 0, insufficientHistory: 0, volumeRankAbove5: 0, depthQuality: 0 }
for (let index = 0; index < symbols.length; index++) {
  const symbol = symbols[index]
  process.stdout.write(`\r\x1b[2KScanning... ${index + 1}/${symbols.length} ${symbol}`)
  const history = cachedHistory(symbol)
  if (!history.length) { skipped.missingCandles++; continue }
  const current = candleWindow(history, DATE)
  const priorDates = [...new Set(history.filter(row => row.date < DATE).map(row => row.date))].sort().slice(-10)
  const prior = priorDates.map(date => candleWindow(history, date)).filter(Boolean)
  if (!current || prior.length !== 10) { skipped.insufficientHistory++; continue }
  const volumeRank = 1 + prior.filter(row => row.averageVolume > current.averageVolume).length
  if (volumeRank > 5) { skipped.volumeRankAbove5++; continue }
  const depth = depthMetrics(depthRows(symbol))
  if (!depth?.dataQualityPassed) { skipped.depthQuality++; continue }
  const row = { symbol, volumeRank, candleReturnPct: current.returnPct, ...depth }
  row.score = absorptionScore(row)
  row.cleanCandidate = passesClean(row)
  row.strongCandidate = passesStrong(row)
  row.moderateCandidate = passesModerate(row)
  row.buyerScore = buyerConsumptionScore(row)
  row.buyerCleanCandidate = passesBuyerClean(row)
  row.buyerStrongCandidate = passesBuyerStrong(row)
  row.buyerModerateCandidate = passesBuyerModerate(row)
  analyzed.push(row)
}

const sectorProxies = new Map([...supportedSectorBuckets].map(sector => [sector, sectorProxy(sector)]))
const freshBoundary = cutoffAt - 15 * MINUTE
for (const row of analyzed) {
  const sectors = symbolSectors.get(row.symbol) ?? []
  const sellerSector = sectors.map(sector => sectorProxies.get(sector)).find(proxy => proxy?.sellerFresh) ??
    sectors.map(sector => sectorProxies.get(sector)).find(Boolean) ?? null
  const buyerSector = sectors.map(sector => sectorProxies.get(sector)).find(proxy => proxy?.buyerFresh) ??
    sectors.map(sector => sectorProxies.get(sector)).find(Boolean) ?? null
  const sellerWindowAt = Date.parse(`${DATE}T${row.bestFiveMinute.start}:00+05:30`)
  const buyerWindowAt = Date.parse(`${DATE}T${row.buyerBestFiveMinute.start}:00+05:30`)
  row.sellerSector = sellerSector
  row.buyerSector = buyerSector
  row.sellerFreshAligned = Boolean(sellerWindowAt >= freshBoundary && row.bestFiveMinute.askShare >= 50 && sellerSector?.sellerFresh && sellerSector.currentFiveMinute?.meanReturnPct >= 0.05)
  row.buyerFreshAligned = Boolean(buyerWindowAt >= freshBoundary && row.buyerBestFiveMinute.bidShare >= 50 && buyerSector?.buyerFresh && buyerSector.currentFiveMinute?.meanReturnPct <= -0.05)
}
process.stdout.write('\r\x1b[2K')

const cleanWinner = analyzed.filter(row => row.sellerFreshAligned && row.cleanCandidate).sort((left, right) => right.score - left.score)[0]
const sellerSignals = []
for (const row of analyzed) {
  if (!row.sellerFreshAligned) continue
  let status = null
  if (row === cleanWinner) status = 'STRONGEST CLEAN ABSORPTION'
  else if (row.cleanCandidate || row.strongCandidate) status = 'STRONG'
  else if (row.moderateCandidate) status = 'MODERATE ABSORPTION'
  if (status) sellerSignals.push({ ...row, status })
}
const priority = { 'STRONGEST CLEAN ABSORPTION': 0, STRONG: 1, 'MODERATE ABSORPTION': 2 }
sellerSignals.sort((left, right) => priority[left.status] - priority[right.status] || right.score - left.score || left.symbol.localeCompare(right.symbol))

const buyerCleanWinner = analyzed.filter(row => row.buyerFreshAligned && row.buyerCleanCandidate).sort((left, right) => right.buyerScore - left.buyerScore)[0]
const buyerSignals = []
for (const row of analyzed) {
  if (!row.buyerFreshAligned) continue
  let status = null
  if (row === buyerCleanWinner) status = 'STRONGEST CLEAN BUYER CONSUMPTION'
  else if (row.buyerCleanCandidate || row.buyerStrongCandidate) status = 'STRONG BUYER CONSUMPTION'
  else if (row.buyerModerateCandidate) status = 'MODERATE BUYER CONSUMPTION'
  if (status) buyerSignals.push({ ...row, status })
}
const buyerPriority = { 'STRONGEST CLEAN BUYER CONSUMPTION': 0, 'STRONG BUYER CONSUMPTION': 1, 'MODERATE BUYER CONSUMPTION': 2 }
buyerSignals.sort((left, right) => buyerPriority[left.status] - buyerPriority[right.status] || right.buyerScore - left.buyerScore || left.symbol.localeCompare(right.symbol))

const sellerTable = sellerSignals.map((row, index) => ({
  '#': index + 1,
  Status: row.status,
  Stock: row.symbol,
  Sector: row.sellerSector?.sector ?? 'UNMAPPED',
  'Vol rank': row.volumeRank,
  'Score': round(row.score, 1),
  'Avg ask %': round(row.averageAskSharePct, 1),
  'Ask-heavy upd %': round(row.askHeavyUpdatesPct, 1),
  'Mid %': round(row.midpointReturnPct, 3),
  'Best 5m %': round(row.bestFiveMinute.midReturnPct, 3),
  'Best 5m ask %': round(row.bestFiveMinute.askShare, 1),
  'Sector 5m': row.sellerSector?.strongestUp?.start ?? '—',
  'Sector 5m %': round(row.sellerSector?.strongestUp?.meanReturnPct, 3),
  'OFI': round(row.normalizedOfi, 4),
  'Candle %': round(row.candleReturnPct, 3),
  'Coverage %': round(row.coveragePct, 1),
}))

const buyerTable = buyerSignals.map((row, index) => ({
  '#': index + 1,
  Status: row.status,
  Stock: row.symbol,
  Sector: row.buyerSector?.sector ?? 'UNMAPPED',
  'Vol rank': row.volumeRank,
  'Score': round(row.buyerScore, 1),
  'Avg bid %': round(row.averageBidSharePct, 1),
  'Bid-heavy upd %': round(row.bidHeavyUpdatesPct, 1),
  'Mid %': round(row.midpointReturnPct, 3),
  'Worst 5m %': round(row.buyerBestFiveMinute.midReturnPct, 3),
  'Worst 5m bid %': round(row.buyerBestFiveMinute.bidShare, 1),
  'Sector 5m': row.buyerSector?.strongestDown?.start ?? '—',
  'Sector 5m %': round(row.buyerSector?.strongestDown?.meanReturnPct, 3),
  'OFI': round(row.normalizedOfi, 4),
  'Candle %': round(row.candleReturnPct, 3),
  'Coverage %': round(row.coveragePct, 1),
}))

console.log(`Seller-consumption signals | ${DATE} 09:15-${CUTOFF} exclusive IST | scanned ${symbols.length}`)
if (sellerTable.length) console.table(sellerTable)
else console.log('No stocks passed the retained-status rules.')

console.log(`\nBuyer-consumption signals | ${DATE} 09:15-${CUTOFF} exclusive IST | scanned ${symbols.length}`)
if (buyerTable.length) console.table(buyerTable)
else console.log('No stocks passed the reverse retained-status rules.')

const sellerOutputRows = sellerSignals.map(row => ({
  status: row.status, stock: row.symbol, volumeRank: row.volumeRank, score: round(row.score, 1),
  sector: row.sellerSector?.sector ?? null, sectorFresh: row.sellerSector?.sellerFresh ?? false,
  sectorBestFiveMinuteStart: row.sellerSector?.strongestUp?.start ?? null,
  sectorBestFiveMinuteReturnPct: round(row.sellerSector?.strongestUp?.meanReturnPct, 4),
  averageAskSharePct: round(row.averageAskSharePct, 2), askHeavyUpdatesPct: round(row.askHeavyUpdatesPct, 2),
  midpointReturnPct: round(row.midpointReturnPct, 4), bestAskReturnPct: round(row.bestAskReturnPct, 4),
  bestFiveMinuteStart: row.bestFiveMinute.start, bestFiveMinuteReturnPct: round(row.bestFiveMinute.midReturnPct, 4),
  bestFiveMinuteAskSharePct: round(row.bestFiveMinute.askShare, 2), normalizedOfi: round(row.normalizedOfi, 5),
  candleReturnPct: round(row.candleReturnPct, 4), coveragePct: round(row.coveragePct, 2), observedMinutes: row.observedMinutes,
}))
const buyerOutputRows = buyerSignals.map(row => ({
  status: row.status, stock: row.symbol, volumeRank: row.volumeRank, score: round(row.buyerScore, 1),
  sector: row.buyerSector?.sector ?? null, sectorFresh: row.buyerSector?.buyerFresh ?? false,
  sectorWorstFiveMinuteStart: row.buyerSector?.strongestDown?.start ?? null,
  sectorWorstFiveMinuteReturnPct: round(row.buyerSector?.strongestDown?.meanReturnPct, 4),
  averageBidSharePct: round(row.averageBidSharePct, 2), bidHeavyUpdatesPct: round(row.bidHeavyUpdatesPct, 2),
  midpointReturnPct: round(row.midpointReturnPct, 4), bestBidReturnPct: round(row.bestBidReturnPct, 4),
  worstFiveMinuteStart: row.buyerBestFiveMinute.start, worstFiveMinuteReturnPct: round(row.buyerBestFiveMinute.midReturnPct, 4),
  worstFiveMinuteBidSharePct: round(row.buyerBestFiveMinute.bidShare, 2), normalizedOfi: round(row.normalizedOfi, 5),
  candleReturnPct: round(row.candleReturnPct, 4), coveragePct: round(row.coveragePct, 2), observedMinutes: row.observedMinutes,
}))
const report = {
  date: DATE,
  cutoff: CUTOFF,
  cutoffExclusive: true,
  timezone: 'Asia/Kolkata',
  scannedStocks: symbols.length,
  volumeUniverse: 'Average one-minute volume rank 1-5 versus the same 09:15-to-cutoff window in the prior ten completed sessions.',
  dataQuality: 'First valid depth must arrive within five minutes of 09:15; from that first observed minute, at least 80% minute coverage is required through the cutoff, with final valid depth within two minutes of cutoff.',
  sectorAlignment: 'Official current-session sector-index candles are not required. Equal-weight proxies are built from mapped sector constituents. Each sector receives one current side from its completed five-minute window ending at the cutoff: >= +0.05% is seller consumption, <= -0.05% is buyer consumption. Earlier final-15-minute acceleration is retained only as context. Seller signals require the current sector side to be seller consumption; buyer signals require buyer consumption. The stock must have a fresh final-15-minute side-heavy acceleration; its final five-minute window need not remain directional after the burst.',
  sellerClassificationOrder: ['STRONGEST CLEAN ABSORPTION', 'STRONG', 'MODERATE ABSORPTION'],
  buyerClassificationOrder: ['STRONGEST CLEAN BUYER CONSUMPTION', 'STRONG BUYER CONSUMPTION', 'MODERATE BUYER CONSUMPTION'],
  rules: {
    sellerConsumption: {
      strongestCleanAbsorption: ['average ask share >= 55%', 'ask-heavy updates >= 60%', 'midpoint return >= 0.50%', 'best five-minute return >= 0.75% with ask share >= 50%', 'normalized OFI > 0', 'candle return > 0%', 'highest score among clean candidates'],
      strong: ['average ask share >= 50%', 'ask-heavy updates >= 50%', 'midpoint return >= 0.50%', 'best five-minute return >= 1.00%', 'normalized OFI >= -0.01', 'candle return >= -0.25%'],
      moderateAbsorption: ['average ask share >= 50%', 'ask-heavy updates >= 50%', 'midpoint return >= 0.25%', 'best five-minute return >= 0.50% with ask share >= 50%', 'normalized OFI >= -0.04', 'candle return >= -0.25%'],
    },
    buyerConsumptionExactReverse: {
      strongestClean: ['average bid share >= 55%', 'bid-heavy updates >= 60%', 'midpoint return <= -0.50%', 'worst five-minute return <= -0.75% with bid share >= 50%', 'normalized OFI < 0', 'candle return < 0%', 'highest reverse score among clean candidates'],
      strong: ['average bid share >= 50%', 'bid-heavy updates >= 50%', 'midpoint return <= -0.50%', 'worst five-minute return <= -1.00%', 'normalized OFI <= 0.01', 'candle return <= 0.25%'],
      moderate: ['average bid share >= 50%', 'bid-heavy updates >= 50%', 'midpoint return <= -0.25%', 'worst five-minute return <= -0.50% with bid share >= 50%', 'normalized OFI <= 0.04', 'candle return <= 0.25%'],
    },
    freshRelativeSectorGate: {
      sectorSideResolution: ['a sector can retain only one current consumption side', 'use the completed five-minute window ending at the cutoff', '>= +0.05% = seller side; <= -0.05% = buyer side; otherwise no sector side'],
      seller: ['stock strongest five-minute start is within final 15 minutes', 'stock strongest window ask share >= 50%', 'sector current side = seller consumption', 'sector current five-minute mean return >= 0.05%'],
      buyer: ['stock worst five-minute start is within final 15 minutes', 'stock worst window bid share >= 50%', 'sector current side = buyer consumption', 'sector current five-minute mean return <= -0.05%'],
      unmappedStocks: 'rejected'
    },
  },
  sectorProxies: [...sectorProxies.values()].filter(Boolean).map(proxy => ({
    sector: proxy.sector,
    mappedConstituents: proxy.mappedConstituents,
    dominantFreshSide: proxy.dominantFreshSide,
    sellerFresh: proxy.sellerFresh,
    buyerFresh: proxy.buyerFresh,
    strongestUp: proxy.strongestUp ? { start: proxy.strongestUp.start, meanReturnPct: round(proxy.strongestUp.meanReturnPct, 4), constituents: proxy.strongestUp.constituents } : null,
    strongestDown: proxy.strongestDown ? { start: proxy.strongestDown.start, meanReturnPct: round(proxy.strongestDown.meanReturnPct, 4), constituents: proxy.strongestDown.constituents } : null
    ,currentFiveMinute: proxy.currentFiveMinute ? { start: proxy.currentFiveMinute.start, meanReturnPct: round(proxy.currentFiveMinute.meanReturnPct, 4), constituents: proxy.currentFiveMinute.constituents } : null
  })),
  skipped,
  sellerSignalCount: sellerOutputRows.length,
  buyerSignalCount: buyerOutputRows.length,
  sellerSignals: sellerOutputRows,
  buyerSignals: buyerOutputRows,
  warning: 'Quote changes are consumption proxies. Best-ask and best-bid changes may include cancellations and are not confirmed executed trades.',
}
let suffix = 1, output
do {
  output = path.join(ROOT, 'reports', `${DATE}-0915-to-${CUTOFF.replace(':', '')}-consumption-statuses${suffix === 1 ? '' : `-${suffix}`}.json`)
  suffix++
} while (fs.existsSync(output))
fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' })

console.log(`Seller signals: ${sellerSignals.length ? sellerSignals.map(row => `NSE:${row.symbol}-EQ`).join(', ') : 'None'}`)
console.log(`Buyer signals: ${buyerSignals.length ? buyerSignals.map(row => `NSE:${row.symbol}-EQ`).join(', ') : 'None'}`)
console.log(`Report: ${output}`)
