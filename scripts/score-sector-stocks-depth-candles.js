import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const MINUTE = 60_000
const IST = 330 * MINUTE
const rawArgv = process.argv.slice(2)
const sideFlagIndex = rawArgv.findIndex(value => value === '--side' || value.startsWith('--side='))
const sideValue = sideFlagIndex >= 0
  ? (rawArgv[sideFlagIndex].includes('=') ? rawArgv[sideFlagIndex].split('=').at(1) : rawArgv[sideFlagIndex + 1])
  : 'BUY'
const SIDE = String(sideValue || 'BUY').toUpperCase()
if (!['BUY', 'SELL'].includes(SIDE)) throw new Error('Side must be BUY or SELL.')
const argv = rawArgv.filter((value, index) => index !== sideFlagIndex && !(sideFlagIndex >= 0 && rawArgv[sideFlagIndex] === '--side' && index === sideFlagIndex + 1))
const dateTimePattern = /^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})(?::\d{2})?(?:[+-]\d{2}:?\d{2})?$/
const parseDateTime = value => {
  const match = String(value ?? '').trim().replace('T', ' ').match(dateTimePattern)
  if (!match) return null
  const [, date, rawHour, rawMinute] = match
  const hour = Number(rawHour), minute = Number(rawMinute)
  if (hour > 23 || minute > 59) return null
  const clockValue = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
  const at = Date.parse(`${date}T${clockValue}:00+05:30`)
  return Number.isFinite(at) ? { date, clock: clockValue, at } : null
}
if (argv.length < 1 || argv.length > 2) {
  console.error('Usage: node scripts/score-sector-stocks-depth-candles.js "YYYY-MM-DD H:mm" ["YYYY-MM-DD H:mm"] [--side BUY|SELL]')
  process.exit(1)
}
const endInput = parseDateTime(argv.at(-1))
if (!endInput) throw new Error('Invalid cutoff datetime. Use YYYY-MM-DD H:mm.')
const startInput = argv.length === 2 ? parseDateTime(argv[0]) : parseDateTime(`${endInput.date} 09:15`)
if (!startInput) throw new Error('Invalid start datetime. Use YYYY-MM-DD H:mm.')
if (startInput.date !== endInput.date) throw new Error('Start and cutoff must be on the same date.')
const DATE = endInput.date
const START_CLOCK = startInput.clock
const CUTOFF = endInput.clock
const startAt = startInput.at
const cutoffAt = endInput.at
if (cutoffAt < startAt + 2 * MINUTE) throw new Error('Cutoff must be at least 09:17 IST.')

const round = (value, digits = 2) => Number.isFinite(value) ? Number(value.toFixed(digits)) : null
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : NaN
const pct = (last, first) => first > 0 ? 100 * (last / first - 1) : NaN
const clamp = (value, low = 0, high = 10) => Math.max(low, Math.min(high, value))
const clock = at => new Date(at + IST).toISOString().slice(11, 16)
const readLines = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean) : []
const expectedRankCandles = Math.round((cutoffAt - startAt) / MINUTE) + 1
const rankMean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : NaN
const rankAngle = values => {
  if (values.length < 2 || values.some(value => !(value > 0))) return NaN
  const logs = values.map(Math.log), midpoint = (values.length - 1) / 2, average = rankMean(logs)
  const denominator = logs.reduce((sum, _, index) => sum + (index - midpoint) ** 2, 0)
  const slope = logs.reduce((sum, value, index) => sum + (index - midpoint) * (value - average), 0) / denominator
  return Math.atan(100 * slope) * 180 / Math.PI
}
const rankCache = new Map()

function openingRank(symbol) {
  if (rankCache.has(symbol)) return rankCache.get(symbol)
  const file = path.join(ROOT, 'db', 'candles', `${symbol}.jsonl`)
  if (!fs.existsSync(file)) return null
  const unique = new Map()
  for (const line of readLines(file)) {
    try {
      const row = JSON.parse(line), at = Number(row.time) * 1000
      if (!Number.isFinite(at) || at > cutoffAt) continue
      const local = new Date(at + IST).toISOString(), date = local.slice(0, 10), minute = local.slice(11, 16)
      if (minute < '09:15' || minute > '15:29' || ![row.open, row.high, row.low, row.close, row.volume].every(value => Number.isFinite(+value))) continue
      unique.set(local.slice(0, 16), { date, minute, open: +row.open, high: +row.high, low: +row.low, close: +row.close, volume: +row.volume })
    } catch { /* ignore malformed candle */ }
  }
  const all = [...unique.values()].sort((left, right) => `${left.date} ${left.minute}`.localeCompare(`${right.date} ${right.minute}`))
  const rowsByDate = new Map()
  for (const row of all) {
    const bucket = rowsByDate.get(row.date) || []
    bucket.push(row)
    rowsByDate.set(row.date, bucket)
  }
  const dates = [...new Set(all.map(row => row.date))].filter(date => date <= DATE).sort().slice(-20)
  if (dates.length !== 20 || !dates.includes(DATE)) return null
  let pvi = 1000, nvi = 1000, previous = null
  for (const row of all) {
    if (previous && row.volume > previous.volume) pvi *= row.close / previous.close
    if (previous && row.volume < previous.volume) nvi *= row.close / previous.close
    row.pvi = pvi; row.nvi = nvi; previous = row
  }
  const sessions = []
  for (const date of dates) {
    const rows = (rowsByDate.get(date) || []).filter(row => row.minute >= START_CLOCK && row.minute <= CUTOFF)
    if (rows.length !== expectedRankCandles) return null
    const volume = rows.reduce((sum, row) => sum + row.volume, 0)
    const turnover = rows.reduce((sum, row) => sum + ((row.high + row.low + row.close) / 3) * row.volume, 0)
    sessions.push({ date, volume, turnover, returnPct: pct(rows.at(-1).close, rows[0].open), pviChangePct: pct(rows.at(-1).pvi, rows[0].pvi), pviAngleDeg: rankAngle(rows.map(row => row.pvi)) })
  }
  const target = sessions.find(row => row.date === DATE)
  // Volume and turnover are liquidity measures and stay direction-neutral.
  // For SELL, directional metrics are inverted so the most negative values
  // receive rank 1, mirroring the BUY ranking of the most positive values.
  const directionalKeys = new Set(['returnPct', 'pviChangePct', 'pviAngleDeg'])
  const orientedRankValue = (key, value) => SIDE === 'SELL' && directionalKeys.has(key) ? -value : value
  const rank = key => {
    if (!target || !Number.isFinite(target[key])) return null
    const targetValue = orientedRankValue(key, target[key])
    return 1 + sessions.filter(row => {
      const value = orientedRankValue(key, row[key])
      return Number.isFinite(value) && value > targetValue
    }).length
  }
  const result = { averageRank: rankMean(['volume', 'turnover', 'returnPct', 'pviChangePct', 'pviAngleDeg'].map(key => rank(key)).filter(Number.isFinite)) }
  rankCache.set(symbol, result)
  return result
}

function candles(symbol) {
  const file = path.join(ROOT, 'db', 'candles', `${symbol}.jsonl`)
  return readLines(file).flatMap(line => {
    try {
      const row = JSON.parse(line), at = Number(row.time) * 1000
      return Number.isFinite(at) && at >= startAt && at < cutoffAt && !row.partial ? [{ ...row, at }] : []
    } catch { return [] }
  }).sort((left, right) => left.at - right.at)
}

function parseBook(data) {
  const bids = [], asks = []
  for (let level = 1; level <= 5; level++) {
    bids.push({ price: +data?.[`bid_price${level}`], size: +data?.[`bid_size${level}`] })
    asks.push({ price: +data?.[`ask_price${level}`], size: +data?.[`ask_size${level}`] })
  }
  if (bids.some(row => !Number.isFinite(row.price) || !Number.isFinite(row.size)) ||
      asks.some(row => !Number.isFinite(row.price) || !Number.isFinite(row.size)) ||
      bids[0].price <= 0 || bids[0].price >= asks[0].price) return null
  const bidTotal = bids.reduce((sum, row) => sum + row.size, 0)
  const askTotal = asks.reduce((sum, row) => sum + row.size, 0)
  return { bid: bids[0].price, ask: asks[0].price, bid1: bids[0].size, ask1: asks[0].size,
    bidShare: 100 * bidTotal / (bidTotal + askTotal) }
}

function depth(symbol) {
  const file = path.join(ROOT, 'db', 'cash-depth', DATE, symbol, `${symbol}.jsonl`)
  const state = {}, rows = []
  for (const line of readLines(file)) {
    let event
    try { event = JSON.parse(line) } catch { continue }
    const at = Date.parse(event.receivedAt)
    if (!Number.isFinite(at) || at < startAt) continue
    if (at >= cutoffAt) break
    if (event.kind === 'checkpoint' || event.book) for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, event.data ?? {})
    const current = parseBook(state)
    if (current) rows.push({ at, ...current })
  }
  if (rows.length < 2) return { updates: rows.length, meanBidShare: NaN, normalizedOfi: NaN, meanAskShare: NaN, minutes: 0 }
  let ofiTotal = 0, changes = 0
  for (let index = 1; index < rows.length; index++) {
    const previous = rows[index - 1], current = rows[index]
    if (current.at - previous.at > 90_000) continue
    const ofi = (current.bid >= previous.bid ? current.bid1 : 0) - (current.bid <= previous.bid ? previous.bid1 : 0) -
      (current.ask <= previous.ask ? current.ask1 : 0) + (current.ask >= previous.ask ? previous.ask1 : 0)
    ofiTotal += ofi / ((current.bid1 + current.ask1 + previous.bid1 + previous.ask1) / 2 || 1)
    changes++
  }
  return { updates: rows.length, meanBidShare: mean(rows.map(row => row.bidShare)),
    meanAskShare: 100 - mean(rows.map(row => row.bidShare)), normalizedOfi: changes ? ofiTotal / changes : 0,
    minutes: new Set(rows.map(row => Math.floor(row.at / MINUTE))).size }
}

function scoreRow(symbol) {
  const rank = openingRank(symbol)
  if (!rank || !(rank.averageRank < 4.0)) return { symbol, status: 'RANK_FILTERED', rankAverage: rank?.averageRank ?? null, total: null, s1: null, s2: null, s3: null, returnPct: null, bidShare: null, ofi: null, updates: 0 }
  const bars = candles(symbol), d = depth(symbol)
  if (!bars.length) return { symbol, status: 'NO_CANDLES', total: null, s1: null, s2: null, s3: null, returnPct: null, bidShare: null, ofi: null, updates: d.updates }
  const returns = bars.map(row => pct(row.close, row.open)).filter(Number.isFinite)
  const closes = bars.map(row => +row.close).filter(Number.isFinite)
  const direction = SIDE === 'BUY' ? 1 : -1
  const orientedReturns = returns.map(value => direction * value)
  const orientedValues = [1]
  for (const value of orientedReturns) orientedValues.push(orientedValues.at(-1) * (1 + value / 100))
  const first = orientedReturns[0] ?? 0, totalReturn = pct(orientedValues.at(-1), orientedValues[0])
  const afterFirst = orientedValues.slice(2), troughAfterFirst = afterFirst.length ? Math.min(...afterFirst) : orientedValues[1]
  const recoveryPct = troughAfterFirst > 0 ? pct(orientedValues.at(-1), troughAfterFirst) : 0
  const positiveRatio = orientedReturns.length ? orientedReturns.filter(value => value > 0).length / orientedReturns.length : 0
  const negativeRatio = orientedReturns.length ? orientedReturns.filter(value => value < 0).length / orientedReturns.length : 0
  const maxPullback = orientedValues.length > 2 ? Math.max(...orientedValues.slice(2).map((value, index) => pct(value, Math.max(...orientedValues.slice(0, index + 2))))) : 0
  const depthShare = SIDE === 'BUY' ? d.meanAskShare : d.meanBidShare
  const orientedOfi = SIDE === 'BUY' ? d.normalizedOfi : -d.normalizedOfi
  // 1) opening impulse, a subsequent pullback, and recovery.
  let s1 = 0
  if (first >= 1.0) s1 += 3; else if (first >= 0.5) s1 += 2; else if (first >= 0.2) s1 += 1
  if (returns.slice(1).some(value => value <= -0.2)) s1 += 2
  if (recoveryPct >= 0.4) s1 += 2; else if (recoveryPct >= 0.15) s1 += 1
  if (totalReturn >= 1.0) s1 += 2; else if (totalReturn >= 0.4) s1 += 1
  // 2) price progress while displayed asks remain relatively heavy and OFI is not positive.
  let s2 = 0
  if (totalReturn > 0) s2 += totalReturn >= 1 ? 2 : 1
  if (depthShare >= 55) s2 += 3; else if (depthShare >= 50) s2 += 2; else if (depthShare >= 47) s2 += 1
  if (orientedOfi <= -0.05) s2 += 3; else if (orientedOfi <= 0) s2 += 2; else if (orientedOfi < 0.05) s2 += 1
  if (positiveRatio >= 0.8) s2 += 2; else if (positiveRatio >= 0.6) s2 += 1
  // 3) mostly positive candles, limited pullback, and steady progression.
  let s3 = 0
  if (positiveRatio >= 0.9) s3 += 4; else if (positiveRatio >= 0.75) s3 += 3; else if (positiveRatio >= 0.6) s3 += 2
  if (negativeRatio === 0) s3 += 2; else if (negativeRatio <= 0.2) s3 += 1
  if (totalReturn >= 1.5) s3 += 3; else if (totalReturn >= 0.75) s3 += 2; else if (totalReturn > 0) s3 += 1
  if (maxPullback > -0.5) s3 += 1
  s1 = clamp(s1); s2 = clamp(s2); s3 = clamp(s3)
  const total = s1 + s2 + s3
  const strongest = SIDE === 'BUY'
    ? [{ name: 'EXPLOSIVE / RECOVERY', score: s1 }, { name: 'SELLER SUPPLY CONSUMED', score: s2 }, { name: 'ORDERLY SUSTAINED', score: s3 }]
    : [{ name: 'EXPLOSIVE SELLOFF / COVERING', score: s1 }, { name: 'BUYER DEMAND CONSUMED', score: s2 }, { name: 'ORDERLY SUSTAINED DECLINE', score: s3 }]
    .sort((left, right) => right.score - left.score)[0]
  return { symbol, status: 'OK', rankAverage: round(rank.averageRank, 2), s1, s2, s3, total, strongest: strongest.name, returnPct: round(pct(closes.at(-1), +bars[0].open)),
    directionalReturnPct: round(totalReturn), firstCandlePct: round(direction * (returns[0] ?? 0)), positiveCandles: `${orientedReturns.filter(value => value > 0).length}/${orientedReturns.length}`,
    bidShare: round(d.meanBidShare, 1), askShare: round(d.meanAskShare, 1), ofi: round(d.normalizedOfi, 3), updates: d.updates }
}

const sectorData = JSON.parse(fs.readFileSync(path.join(ROOT, 'db', 'stocks_sector_wise'), 'utf8'))
const sectors = Object.entries(sectorData).filter(([name, members]) => name !== '_meta' && Array.isArray(members))
const symbols = [...new Set(sectors.flatMap(([, members]) => members.map(String)))]
const sectorBySymbol = new Map(sectors.flatMap(([sector, members]) => members.map(symbol => [String(symbol), sector])))
const bySymbol = new Map()
for (let index = 0; index < symbols.length; index++) {
  const symbol = symbols[index]
  process.stdout.write(`\r\x1b[2KScanning... ${index + 1}/${symbols.length} ${symbol}`)
  const row = scoreRow(symbol)
  bySymbol.set(symbol, row)
  process.stdout.write(`\n@@SECTOR_STOCK@@${JSON.stringify({ side: SIDE, sector: sectorBySymbol.get(symbol) || 'Other', symbol, row, index: index + 1, total: symbols.length })}\n`)
}
process.stdout.write('\r\x1b[2K')

const sectorRows = sectors.map(([sector, members]) => {
  const rows = members.map(symbol => bySymbol.get(symbol)).filter(row => row?.status === 'OK').sort((left, right) => (left.rankAverage ?? Infinity) - (right.rankAverage ?? Infinity) || (right.total ?? -1) - (left.total ?? -1) || left.symbol.localeCompare(right.symbol))
  const valid = rows.map(row => row.total).filter(Number.isFinite)
  return { sector, rows, average: valid.length ? mean(valid) : NaN }
}).sort((left, right) => (right.average || -Infinity) - (left.average || -Infinity) || left.sector.localeCompare(right.sector))

const signals = []
for (const group of sectorRows) {
  console.log(`\n${group.sector} | ${SIDE} average score ${round(group.average) ?? 'n/a'}`)
  console.table(group.rows.map(row => ({ Stock: row.symbol, 'Total / 30': row.total ?? '-', 'Explosive / 10': row.s1 ?? '-', 'Seller consumed / 10': row.s2 ?? '-', 'Orderly / 10': row.s3 ?? '-', 'Return %': row.returnPct ?? '-', 'Bid %': row.bidShare ?? '-', OFI: row.ofi ?? '-', Updates: row.updates, Signal: row.total >= 20 ? row.strongest : '' })))
  for (const row of group.rows) if (row.total >= 20) signals.push(`NSE:${row.symbol}-EQ`)
}
console.log(`\n${SIDE} signals (total >= 20/30): ${signals.length ? signals.join(', ') : 'None'}`)

const report = { date: DATE, side: SIDE, start: START_CLOCK, cutoff: CUTOFF, cutoffExclusive: true, timezone: 'Asia/Kolkata', rankGate: { logic: 'scan-opening-rank-filters.js equivalent', lookbackSessions: 20, averageRankLessThan: 4.0, rankComponents: ['volume', 'turnover', 'return', 'PVI change', 'PVI angle'] }, scoring: {
  side: SIDE, explosiveRecovery: SIDE === 'BUY' ? 'opening impulse + subsequent pullback + recovery' : 'opening selloff + short-covering rebound + renewed weakness', sellerSupplyConsumed: SIDE === 'BUY' ? 'positive return + ask-heavy displayed depth + non-positive quote OFI + positive candles' : 'negative return + bid-heavy displayed depth + non-negative quote OFI + negative candles', orderlySustained: SIDE === 'BUY' ? 'positive-candle consistency + return + limited pullback' : 'negative-candle consistency + decline + limited rebound', signalThreshold: 'total score >= 20/30' },
  sectors: sectorRows.map(group => ({ sector: group.sector, averageScore: round(group.average), stocks: group.rows })), signals }
const rangeLabel = `${START_CLOCK.replace(':', '')}-to-${CUTOFF.replace(':', '')}-${SIDE.toLowerCase()}`
let output = path.join(ROOT, 'reports', `${DATE}-${rangeLabel}-sector-stock-scores.json`)
let suffix = 2
while (fs.existsSync(output)) output = path.join(ROOT, 'reports', `${DATE}-${rangeLabel}-sector-stock-scores-${suffix++}.json`)
fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n')
console.log(`Saved ${output}`)
