#!/usr/bin/env node
import fs from 'node:fs/promises'
import path from 'node:path'

const root = process.cwd()
const input = process.argv[2]
const match = /^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})$/.exec(input || '')
if (!match) throw new Error('Usage: node scripts/scan-opening-signals-15.js "2026-11-19 9:26"')
const [, date, hourText, minuteText] = match
const hour = Number(hourText), minute = Number(minuteText)
const cutoffMinute = hour * 60 + minute
if (cutoffMinute < 9 * 60 + 22 || cutoffMinute > 15 * 60 + 30) throw new Error('Cutoff must be from 09:22 to 15:30 IST')
const start = Date.parse(`${date}T03:45:00Z`) / 1000
if (!Number.isFinite(start) || new Date(start * 1000).toISOString().slice(0, 10) !== date) throw new Error('Invalid date')
const cutoff = start + (cutoffMinute - 555) * 60
const clock = `${String(hour).padStart(2, '0')}:${minuteText}`
const batchSize = 16
const symbols = JSON.parse(await fs.readFile(path.join(root, 'db', 'stocks'), 'utf8')).map(String).filter(Boolean)
const avg = a => a.reduce((s, x) => s + x, 0) / (a.length || 1)
const sum = a => a.reduce((s, x) => s + x, 0)
const round = x => Number(x.toFixed(3))
const parseLines = s => s.split(/\r?\n/).filter(Boolean).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
const read = async file => { try { return parseLines(await fs.readFile(file, 'utf8')) } catch (e) { if (e.code === 'ENOENT') return []; throw e } }
const angle = values => {
  if (values.length < 2 || values.some(v => !Number.isFinite(v))) return null
  const mid = (values.length - 1) / 2, mean = avg(values)
  let covariance = 0, variance = 0
  values.forEach((v, i) => { covariance += (i - mid) * (v - mean); variance += (i - mid) ** 2 })
  return round(Math.atan(covariance / variance) * 180 / Math.PI)
}
function trendAngles(history, dayStart) {
  let ema = null, pvi = 1000, previous = null
  const flows = [], volumes = [], closes = [], series = { cmf20: [], rsi20: [], pvi: [], ema20: [] }
  for (const c of history) {
    if (previous && c.volume > previous.volume && previous.close > 0) pvi *= c.close / previous.close
    ema = ema === null ? c.close : ema + (c.close - ema) * 2 / 21
    flows.push(c.high === c.low ? 0 : (2 * c.close - c.high - c.low) / (c.high - c.low) * c.volume)
    volumes.push(c.volume); closes.push(c.close)
    if (c.time >= dayStart) {
      const flow20 = sum(flows.slice(-20)), volume20 = sum(volumes.slice(-20))
      const changes = closes.slice(-21).map((v, i, a) => i ? v - a[i - 1] : null).slice(1)
      const gain = sum(changes.filter(v => v > 0)), loss = -sum(changes.filter(v => v < 0))
      series.cmf20.push(flows.length >= 20 && volume20 ? flow20 / volume20 : NaN)
      series.rsi20.push(changes.length === 20 ? (loss ? 100 - 100 / (1 + gain / loss) : gain ? 100 : 50) : NaN)
      series.pvi.push(pvi); series.ema20.push(ema)
    }
    previous = c
  }
  const result = Object.fromEntries(Object.entries(series).map(([key, values]) => [key, angle(values)]))
  result.total = Object.values(result).every(Number.isFinite) ? round(sum(Object.values(result))) : null
  return result
}

const niftyAll = await read(path.join(root, 'db', 'candles', 'NIFTY50.jsonl'))
const nifty = niftyAll.filter(c => c.time >= start && c.time < cutoff)
const niftyUp = nifty.length >= 2 && nifty.at(-1).close > nifty[0].open
const niftyDown = nifty.length >= 2 && nifty.at(-1).close < nifty[0].open

function score(candles, depth, bearish, referenceCount, marketUp = niftyUp, marketDown = niftyDown) {
  const early = candles.slice(0, referenceCount), recent = candles.slice(referenceCount)
  const high = Math.max(...early.map(c => c.high)), low = Math.min(...early.map(c => c.low))
  const level = bearish ? low : high, last = candles.at(-1)
  const firstBreak = candles.findIndex((c, i) => i >= referenceCount && (bearish ? c.close < level : c.close > level))
  const breakout = firstBreak >= 0 ? candles[firstBreak] : null
  const body = bearish ? last.open - last.close : last.close - last.open, range = last.high - last.low
  const beyond = bearish ? last.close < level : last.close > level
  const risk = bearish ? Math.max(...recent.map(c => c.high)) - last.close : last.close - Math.min(...recent.map(c => c.low))
  const nextLevel = bearish ? Math.min(...candles.map(c => c.low)) : Math.max(...candles.map(c => c.high))
  const reward = bearish ? last.close - nextLevel : nextLevel - last.close
  const checks = {
    levelQuality: bearish ? early.filter(c => c.low <= level * 1.001).length >= 2 : early.filter(c => c.high >= level * 0.999).length >= 2,
    zoneDefined: high > low && (high - low) / low >= 0.002,
    trendDirection: bearish ? last.close < recent[0].open && last.close < candles[0].open : last.close > recent[0].open && last.close > candles[0].open,
    closeBeyond: beyond,
    breakoutDistance: bearish ? last.close < level * 0.999 : last.close > level * 1.001,
    candleBodyWick: body > 0 && range > 0 && body / range >= 0.55 && (bearish ? (last.close - last.low) / range <= 0.25 : (last.high - last.close) / range <= 0.25),
    volume: last.volume >= avg(candles.slice(0, -1).map(c => c.volume)) * 1.5,
    marketDepth: depth !== null && (bearish ? depth.ask5 > depth.bid5 * 1.2 : depth.bid5 > depth.ask5 * 1.2) && depth.bestBid < depth.bestAsk,
    retest: breakout !== null && firstBreak < candles.length - 1 && candles.slice(firstBreak + 1).some(c => bearish ? c.high >= level * 0.999 && c.close < level : c.low <= level * 1.001 && c.close > level),
    followThrough: breakout !== null && firstBreak < candles.length - 1 && (bearish ? last.close < breakout.close : last.close > breakout.close),
    roomToNextLevel: beyond && reward > risk * 1.5,
    marketContext: bearish ? marketDown : marketUp,
    cleanBreakHistory: bearish ? !early.some(c => c.low < level * 1.001 && c.close > level * 1.005) : !early.some(c => c.high > level * 0.999 && c.close < level * 0.995),
    riskReward: beyond && risk > 0 && reward / risk >= 2,
    openingRangePosition: bearish ? last.close <= low + 0.2 * (high - low) : last.close >= low + 0.8 * (high - low),
  }
  return { score: Object.values(checks).filter(Boolean).length, checks, level: round(level), close: last.close, volume: last.volume, windowVolume: sum(candles.map(c => c.volume)), depth, risk: round(risk) }
}

async function scan(symbol) {
  const history = (await read(path.join(root, 'db', 'candles', `${symbol}.jsonl`))).filter(c => c.time < cutoff).sort((a, b) => a.time - b.time)
  const candles = history.filter(c => c.time >= start)
  const expected = cutoffMinute - 555
  if (candles.length !== expected || candles[0]?.time !== start || candles.at(-1)?.time !== cutoff - 60 || candles.some((c, i) => c.time !== start + i * 60)) return null
  const referenceCount = expected >= 15 ? 10 : 5
  const records = (await read(path.join(root, 'db', 'cash-depth', date, symbol, `${symbol}.jsonl`))).filter(r => { const t = Date.parse(r.receivedAt) / 1000; return t >= start && t < cutoff })
  const r = records.at(-1), d = r?.data || {}
  const bids = [1, 2, 3, 4, 5].map(i => Number(d[`bid_size${i}`]))
  const asks = [1, 2, 3, 4, 5].map(i => Number(d[`ask_size${i}`]))
  const depth = r && [...bids, ...asks].every(Number.isFinite) ? { receivedAt: r.receivedAt, bid5: sum(bids), ask5: sum(asks), bestBid: Number(d.bid_price1), bestAsk: Number(d.ask_price1), updates: records.length } : null
  return { symbol, trendAngles: trendAngles(history, start), bullish: score(candles, depth, false, referenceCount), bearish: score(candles, depth, true, referenceCount) }
}

const rows = []
for (let i = 0; i < symbols.length; i += batchSize) {
  const batch = symbols.slice(i, i + batchSize)
  const done = await Promise.all(batch.map(scan))
  rows.push(...done.filter(Boolean))
  process.stderr.write(`\rScanning... ${Math.min(i + batch.length, symbols.length)}/${symbols.length} ${batch.at(-1)}${' '.repeat(12)}`)
}
process.stderr.write('\n')
const sort = (a, b, side) => b[side].score - a[side].score || (side === 'bullish' ? b[side].close / b[side].level - a[side].close / a[side].level : a[side].close / a[side].level - b[side].close / b[side].level) || a.symbol.localeCompare(b.symbol)
const bullish = rows.filter(r => r.bullish.checks.closeBeyond).sort((a, b) => sort(a, b, 'bullish'))
const bearish = rows.filter(r => r.bearish.checks.closeBeyond).sort((a, b) => sort(a, b, 'bearish'))
const priorDates = [...new Set(niftyAll.map(c => new Date(c.time * 1000 + 330 * 60000).toISOString().slice(0, 10)).filter(d => d < date))].sort().slice(-9)
const topSymbols = [...new Set([...bullish.slice(0, 10), ...bearish.slice(0, 10)].map(r => r.symbol))]
const history = await Promise.all(topSymbols.map(async symbol => {
  const allCandles = await read(path.join(root, 'db', 'candles', `${symbol}.jsonl`))
  const result = { symbol, bullish: [], bearish: [] }
  for (const day of priorDates) {
    const dayStart = Date.parse(`${day}T03:45:00Z`) / 1000, dayCutoff = dayStart + (cutoffMinute - 555) * 60
    const candles = allCandles.filter(c => c.time >= dayStart && c.time < dayCutoff).sort((a, b) => a.time - b.time)
    if (candles.length !== cutoffMinute - 555 || candles.some((c, i) => c.time !== dayStart + i * 60)) continue
    const market = niftyAll.filter(c => c.time >= dayStart && c.time < dayCutoff)
    const marketUp = market.length >= 2 && market.at(-1).close > market[0].open
    const marketDown = market.length >= 2 && market.at(-1).close < market[0].open
    const records = (await read(path.join(root, 'db', 'cash-depth', day, symbol, `${symbol}.jsonl`))).filter(r => { const t = Date.parse(r.receivedAt) / 1000; return t >= dayStart && t < dayCutoff })
    const d = records.at(-1)?.data || {}, bids = [1, 2, 3, 4, 5].map(i => Number(d[`bid_size${i}`])), asks = [1, 2, 3, 4, 5].map(i => Number(d[`ask_size${i}`]))
    const depth = records.length && [...bids, ...asks].every(Number.isFinite) ? { bid5: sum(bids), ask5: sum(asks), bestBid: Number(d.bid_price1), bestAsk: Number(d.ask_price1) } : null
    const referenceCount = candles.length >= 15 ? 10 : 5
    result.bullish.push({ date: day, score: score(candles, depth, false, referenceCount, marketUp, marketDown).score, windowVolume: sum(candles.map(c => c.volume)) })
    result.bearish.push({ date: day, score: score(candles, depth, true, referenceCount, marketUp, marketDown).score, windowVolume: sum(candles.map(c => c.volume)) })
  }
  process.stderr.write(`\rRanking history... ${topSymbols.indexOf(symbol) + 1}/${topSymbols.length} ${symbol}${' '.repeat(12)}`)
  return result
}))
process.stderr.write('\n')
for (const r of [...bullish.slice(0, 10), ...bearish.slice(0, 10)]) for (const side of ['bullish', 'bearish']) {
  const h = history.find(x => x.symbol === r.symbol)?.[side] || []
  r[side].last10Rank = 1 + h.filter(x => x.score > r[side].score).length
  r[side].volumeRank = 1 + h.filter(x => x.windowVolume > r[side].windowVolume).length
  r[side].priorSessions = h.length
  r[side].priorScores = h
}
const table = (title, side, list) => {
  console.log(`\n${title} — ${list.length} signals (top 10)`)
  const columns = [['RANK', 4], ['STOCK', 13], ['SCORE', 5], ['10D RANK', 8], ['VOL RANK', 8], ['DEPTH B/A', 17], ['CMF20/RSI20/PVI/EMA20°', 27], ['TOTAL°', 7]]
  const border = `+${columns.map(([, width]) => '-'.repeat(width + 2)).join('+')}+`
  const row = values => `|${columns.map(([key, width]) => ` ${String(values[key] ?? '').slice(0, width).padEnd(width)} `).join('|')}|`
  console.log(border)
  console.log(row(Object.fromEntries(columns.map(([key]) => [key, key]))))
  console.log(border)
  list.slice(0, 10).forEach((r, i) => { const x = r[side], a = r.trendAngles; console.log(row({ RANK: i + 1, STOCK: r.symbol, SCORE: `${x.score}/15`, '10D RANK': `${x.last10Rank}/${x.priorSessions + 1}`, 'VOL RANK': `${x.volumeRank}/${x.priorSessions + 1}`, 'DEPTH B/A': x.depth ? `${x.depth.bid5}/${x.depth.ask5}` : '-', 'CMF20/RSI20/PVI/EMA20°': [a.cmf20, a.rsi20, a.pvi, a.ema20].map(v => v === null ? '-' : v.toFixed(1)).join('/'), 'TOTAL°': a.total === null ? '-' : a.total.toFixed(1) })) })
  console.log(border)
  if (!list.length) console.log('No qualifying support/resistance break.')
}
console.log(`${date} ${clock} IST | ${rows.length}/${symbols.length} stocks scored | NIFTY candles: ${nifty.length}`)
console.log(`Depth available: ${rows.filter(r => r.bullish.depth).length}/${rows.length} scored stocks`)
console.log(`Reference: 09:15–${referenceCountEnd(cutoffMinute)} high/low; only completed candles before cutoff.`)
table('BULLISH', 'bullish', bullish)
table('BEARISH', 'bearish', bearish)

function referenceCountEnd(cutoffMinute) { return cutoffMinute >= 570 ? '09:24' : '09:19' }

const report = { date, cutoff: clock, timezone: 'Asia/Kolkata', universe: symbols.length, scored: rows.length, niftyCandles: nifty.length, reference: referenceCountEnd(cutoffMinute), bullishSignals: bullish, bearishSignals: bearish, all: rows }
let n = 1, file
do { file = path.join(root, 'reports', `${date}-opening-15-signals-${clock.replace(':', '')}-${n}.json`); n++ } while (await fs.stat(file).then(() => true, () => false))
await fs.writeFile(file, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
console.log(`\nReport: ${file}`)
console.log(`\nBullish signals: ${bullish.map(r => `NSE:${r.symbol}-EQ`).join(', ') || '(none)'}`)
console.log(`Bearish signals: ${bearish.map(r => `NSE:${r.symbol}-EQ`).join(', ') || '(none)'}`)
