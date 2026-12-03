import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd(), DATE = '2026-12-01', IST = 19_800_000, MINUTE = 60_000
const START = Date.parse(`${DATE}T09:15:00+05:30`), DEPTH_ROOT = path.join(ROOT, 'db', 'cash-depth', DATE)
const CUTOFFS = ['09:20', '09:25', '09:27', '09:31', '09:40', '09:50']
const mean = xs => xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null
const median = xs => { const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }
const pct = (to, from) => 100 * (to / from - 1)
const round = (x, n = 2) => Number(x.toFixed(n))
const localDate = at => new Date(at + IST).toISOString().slice(0, 10)

function atClock(clock) { return Date.parse(`${DATE}T${clock}:00+05:30`) }
function candles(symbol) {
  const file = path.join(ROOT, 'db', 'candles', `${symbol}.jsonl`)
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).flatMap(line => {
    try { const x = JSON.parse(line), at = +x.time * 1000; return Number.isFinite(at) ? [{ at, date: localDate(at), open: +x.open, close: +x.close, volume: +x.volume || 0 }] : [] } catch { return [] }
  }).sort((a, b) => a.at - b.at)
}
function depth(symbol) {
  const file = path.join(DEPTH_ROOT, symbol, `${symbol}.jsonl`)
  if (!fs.existsSync(file)) return []
  const state = {}, minutes = new Map()
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line) continue
    let e; try { e = JSON.parse(line) } catch { continue }
    const at = Date.parse(e.receivedAt)
    if (at < START || at >= atClock(CUTOFFS.at(-1))) continue
    if (e.kind === 'checkpoint' || e.book) for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, e.data ?? {})
    let bidSize = 0, askSize = 0, valid = true
    for (let i = 1; i <= 5; i++) {
      const bp = +state[`bid_price${i}`], ap = +state[`ask_price${i}`], bs = +state[`bid_size${i}`], as = +state[`ask_size${i}`]
      if (![bp, ap, bs, as].every(Number.isFinite) || ap <= bp) { valid = false; break }
      bidSize += bs; askSize += as
    }
    if (!valid) continue
    const minuteAt = Math.floor(at / MINUTE) * MINUTE, mid = (+state.bid_price1 + +state.ask_price1) / 2
    const b = minutes.get(minuteAt) ?? { at: minuteAt, snapshots: 0, firstMid: mid, lastMid: mid, imbalance: 0 }
    b.snapshots++; b.lastMid = mid; b.imbalance += 100 * (bidSize - askSize) / (bidSize + askSize || 1)
    minutes.set(minuteAt, b)
  }
  return [...minutes.values()].sort((a, b) => a.at - b.at).map(x => ({ ...x, imbalance: x.imbalance / x.snapshots }))
}

const symbols = fs.readdirSync(DEPTH_ROOT, { withFileTypes: true }).filter(x => x.isDirectory()).map(x => x.name).sort()
const candleCache = new Map(symbols.map(symbol => [symbol, candles(symbol)]))
const depthCache = new Map(symbols.map(symbol => [symbol, depth(symbol)]))

function isTop3(symbol, cutoff) {
  const rows = candleCache.get(symbol), span = cutoff - START
  const current = rows.filter(x => x.at >= START && x.at < cutoff)
  if (!current.length) return false
  const priorDates = [...new Set(rows.filter(x => x.date < DATE).map(x => x.date))].sort().slice(-10)
  if (priorDates.length !== 10) return false
  const currentAverage = mean(current.map(x => x.volume)), prior = []
  for (const date of priorDates) {
    const start = Date.parse(`${date}T09:15:00+05:30`), window = rows.filter(x => x.at >= start && x.at < start + span)
    if (!window.length) return false
    prior.push(mean(window.map(x => x.volume)))
  }
  return 1 + prior.filter(x => x > currentAverage).length <= 3
}

function classify(symbol, cutoff) {
  const cs = candleCache.get(symbol).filter(x => x.at >= START && x.at < cutoff)
  const ds = depthCache.get(symbol).filter(x => x.at >= START && x.at < cutoff)
  if (!cs.length || ds.length < 2) return null
  const candleReturn = pct(cs.at(-1).close, cs[0].open), midpointReturn = pct(ds.at(-1).lastMid, ds[0].firstMid)
  const changes = ds.slice(1).map((x, i) => x.lastMid - ds[i].lastMid)
  const upPersistence = changes.filter(x => x > 0).length / changes.length, downPersistence = changes.filter(x => x < 0).length / changes.length
  let status = 'NEUTRAL'
  if (candleReturn >= 0.15 && midpointReturn >= 0.10 && upPersistence >= 0.55) status = 'STRONG_BULLISH'
  else if (candleReturn > 0 && midpointReturn > 0) status = 'BULLISH'
  else if (candleReturn <= -0.15 && midpointReturn <= -0.10 && downPersistence >= 0.55) status = 'STRONG_BEARISH'
  else if (candleReturn < 0 && midpointReturn < 0) status = 'BEARISH'
  return { symbol, status, candleReturn, midpointReturn, imbalance: mean(ds.map(x => x.imbalance)) }
}

const results = CUTOFFS.map(label => {
  const cutoff = atClock(label), eligible = symbols.filter(symbol => isTop3(symbol, cutoff)), stocks = eligible.map(symbol => classify(symbol, cutoff)).filter(Boolean)
  const n = stocks.length, count = status => stocks.filter(x => x.status === status).length
  const strongBull = count('STRONG_BULLISH'), bull = count('BULLISH'), neutral = count('NEUTRAL'), bear = count('BEARISH'), strongBear = count('STRONG_BEARISH')
  const bullishPct = 100 * (strongBull + bull) / n, bearishPct = 100 * (strongBear + bear) / n, difference = bullishPct - bearishPct
  const strongDifference = 100 * (strongBull - strongBear) / n, medianMid = median(stocks.map(x => x.midpointReturn))
  const status = difference >= 30 && strongDifference >= 10 && medianMid > 0 ? 'STRONG BULLISH'
    : difference >= 12 && medianMid > 0 ? 'BULLISH'
    : difference <= -30 && strongDifference <= -10 && medianMid < 0 ? 'STRONG BEARISH'
    : difference <= -12 && medianMid < 0 ? 'BEARISH' : 'NEUTRAL'
  return { cutoff: label, window: `09:15-${label} exclusive`, eligible: eligible.length, analyzed: n, strongBullishPct: round(100 * strongBull / n, 1), bullishOnlyPct: round(100 * bull / n, 1), neutralPct: round(100 * neutral / n, 1), bearishOnlyPct: round(100 * bear / n, 1), strongBearishPct: round(100 * strongBear / n, 1), bullishPct: round(bullishPct, 1), bearishPct: round(bearishPct, 1), differencePctPoints: round(difference, 1), medianMidpointReturnPct: round(medianMid, 3), meanDisplayedImbalancePct: round(mean(stocks.map(x => x.imbalance)), 1), status }
})

let suffix = 1, output
do { output = path.join(ROOT, 'reports', `${DATE}-top3-volume-depth-full-range-status${suffix === 1 ? '' : `-${suffix}`}.json`); suffix++ } while (fs.existsSync(output))
fs.writeFileSync(output, JSON.stringify({ date: DATE, cutoffExclusive: true, universe: 'All stocks whose 09:15-to-cutoff average one-minute volume ranks 1, 2, or 3 against the same window in their prior ten sessions.', methodology: 'Each stock uses the complete 09:15-to-cutoff candle return and top-five depth midpoint return. Strong states also require at least 55% of minute-to-minute midpoint changes in the same direction. Market difference is bullish stock share minus bearish stock share.', warning: 'Diagnostic thresholds; validate on other sessions before live use.', results }, null, 2) + '\n', { flag: 'wx' })
console.table(results)
console.log(output)
