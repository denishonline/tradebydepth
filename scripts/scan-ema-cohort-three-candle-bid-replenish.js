import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const COHORT = path.join(ROOT, 'reports', '2026-10-05-to-2026-10-16-ema10-ema20-over-1p5-trend-legs.csv')
const OUT = path.join(ROOT, 'reports', '2026-10-05-to-2026-10-16-ema-cohort-three-candle-bid-replenish-no-recovery-2.json')
const MINUTE = 60_000
const MAX_CANDLE_RECOVERY_PCT = 0.10
const MAX_THREE_CANDLE_RECOVERY_PCT = 0.20
const MIN_BID_REFILL_PCT = 10

function csvLine(line) {
  const out = []; let value = ''; let quoted = false
  for (const ch of line) {
    if (ch === '"') quoted = !quoted
    else if (ch === ',' && !quoted) { out.push(value); value = '' }
    else value += ch
  }
  out.push(value)
  return out.map(v => v.replace(/^"|"$/g, ''))
}
function pct(a, b) { return b ? 100 * (a / b - 1) : NaN }
function round(v, n = 3) { return Number.isFinite(v) ? Number(v.toFixed(n)) : null }
function istMinute(ms) {
  const d = new Date(ms)
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(d).replace(',', '')
}
function readJsonl(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).flatMap(line => {
    try { return line.trim() ? [JSON.parse(line)] : [] } catch { return [] }
  })
}
function candleRows(symbol, date) {
  const file = path.join(ROOT, 'db', 'candles', `${symbol}.jsonl`)
  return readJsonl(file).map(row => ({ ...row, at: Number(row.time) })).filter(row => {
    const d = new Date(row.at)
    return Number.isFinite(row.at) && d.toISOString().slice(0, 10) === date && [row.open, row.high, row.low, row.close, row.volume].every(Number.isFinite)
  }).sort((a, b) => a.at - b.at)
}
function depthByMinute(symbol, date) {
  const file = path.join(ROOT, 'db', 'cash-depth', date, symbol, `${symbol}.jsonl`)
  const state = {}, buckets = new Map()
  for (const event of readJsonl(file)) {
    const at = Date.parse(event.receivedAt)
    if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== date) continue
    if (event.kind === 'checkpoint') for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, event.data || {})
    const bids = [], asks = []
    for (let level = 1; level <= 5; level++) {
      const bp = Number(state[`bid_price${level}`]), ap = Number(state[`ask_price${level}`])
      const bs = Number(state[`bid_size${level}`]), as = Number(state[`ask_size${level}`])
      if (![bp, ap, bs, as].every(Number.isFinite) || bp <= 0 || ap <= bp || bs < 0 || as < 0) { bids.length = 0; break }
      bids.push({ price: bp, size: bs }); asks.push({ price: ap, size: as })
    }
    if (bids.length !== 5) continue
    const bidSize = bids.reduce((s, x) => s + x.size, 0), askSize = asks.reduce((s, x) => s + x.size, 0)
    const minute = Math.floor(at / MINUTE) * MINUTE
    if (!buckets.has(minute)) buckets.set(minute, [])
    buckets.get(minute).push({ at, bidSize, askSize, bid1: bids[0].size, bestBid: bids[0].price, bidShare: 100 * bidSize / (bidSize + askSize || 1) })
  }
  return buckets
}
function minuteDepth(rows, at) {
  const values = rows.get(at) || []
  if (values.length < 2) return null
  const first = values[0], last = values.at(-1)
  const avg = key => values.reduce((s, x) => s + x[key], 0) / values.length
  let bidRefillPct = -Infinity
  for (let i = 1; i < values.length; i++) {
    const prior = values[i - 1], current = values[i]
    if (current.bestBid >= prior.bestBid) bidRefillPct = Math.max(bidRefillPct, pct(current.bidSize, prior.bidSize), pct(current.bid1, prior.bid1))
  }
  return { snapshots: values.length, firstBidSize: first.bidSize, lastBidSize: last.bidSize, firstBid1: first.bid1, lastBid1: last.bid1, avgBidShare: avg('bidShare'), bidRefillPct }
}
function main() {
  if (!fs.existsSync(COHORT)) throw new Error(`Missing active cohort: ${COHORT}`)
  const lines = fs.readFileSync(COHORT, 'utf8').trim().split(/\r?\n/)
  const headers = csvLine(lines.shift())
  const cohort = lines.map(line => Object.fromEntries(csvLine(line).map((v, i) => [headers[i], v])))
  const matches = [], skipped = { missingCandle: 0, missingDepth: 0 }
  for (const leg of cohort.filter(row => row.side === 'SELL')) {
    const candles = candleRows(leg.symbol, leg.date)
    const byAt = new Map(candles.map(row => [row.at, row]))
    const depth = depthByMinute(leg.symbol, leg.date)
    const start = Date.parse(leg.entryTime), end = Date.parse(leg.exitTime)
    for (let at = start; at + 2 * MINUTE < end; at += MINUTE) {
      const bars = [byAt.get(at), byAt.get(at + MINUTE), byAt.get(at + 2 * MINUTE)]
      if (bars.some(row => !row)) { skipped.missingCandle++; continue }
      const depths = bars.map(row => minuteDepth(depth, row.at))
      if (depths.some(row => !row)) { skipped.missingDepth++; continue }
      const candleRecovery = bars.map(row => pct(row.close, row.open))
      const bidRefill = depths.map(row => row.bidRefillPct)
      const qualifies = depths.every(row => row.bidRefillPct >= MIN_BID_REFILL_PCT && row.avgBidShare >= 50) &&
        candleRecovery.every(value => value <= MAX_CANDLE_RECOVERY_PCT) &&
        pct(bars[2].close, bars[0].open) <= MAX_THREE_CANDLE_RECOVERY_PCT
      if (!qualifies) continue
      matches.push({ date: leg.date, symbol: leg.symbol, side: leg.side, legEntryTime: leg.entryTime, legExitTime: leg.exitTime,
        windowStart: istMinute(at), windowEnd: istMinute(at + 2 * MINUTE), candles: bars.map((row, i) => ({ time: istMinute(row.at), open: row.open, close: row.close, returnPct: round(candleRecovery[i]), bidRefillPct: round(bidRefill[i]), avgBidSharePct: round(depths[i].avgBidShare, 1), depthSnapshots: depths[i].snapshots })),
        threeCandleRecoveryPct: round(pct(bars[2].close, bars[0].open)) })
    }
  }
  const report = { methodology: 'Active cohort restricted to SELL legs because the requested behavior is bid support during failed recovery. A match is three consecutive completed one-minute candles inside a leg; each minute needs at least two valid depth snapshots, at least one intraminute top-five displayed bid quantity refill >=10% while the best bid holds or improves (using the stronger of total bid quantity and best-bid quantity), average top-five bid share >=50%, candle recovery <=0.10%, and three-candle recovery <=0.20%.', thresholds: { minBidRefillPct: MIN_BID_REFILL_PCT, minAverageBidSharePct: 50, maxPerCandleRecoveryPct: MAX_CANDLE_RECOVERY_PCT, maxThreeCandleRecoveryPct: MAX_THREE_CANDLE_RECOVERY_PCT }, cohortRows: cohort.length, sellLegsScanned: cohort.filter(row => row.side === 'SELL').length, matchCount: matches.length, skipped, matches }
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  console.log(JSON.stringify({ output: OUT, matchCount: matches.length, matches }, null, 2))
}
main()
