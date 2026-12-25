import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const date = process.argv[2] || '2026-12-24'
const side = process.argv[3] || 'bullish'
if (!['bullish', 'bearish'].includes(side)) throw new Error('Side must be bullish or bearish')
const bearish = side === 'bearish'
const start = Date.parse(`${date}T03:45:00Z`) / 1000
const cutoff = start + 15 * 60
const stocks = JSON.parse(fs.readFileSync(path.join(root, 'db', 'stocks'), 'utf8')).map(String)
const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).flatMap(s => { try { return [JSON.parse(s)] } catch { return [] } }) : []
const mean = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0
const sum = a => a.reduce((s, x) => s + x, 0)
const round = x => Number(x.toFixed(3))

function depth(symbol) {
  const file = path.join(root, 'db', 'cash-depth', date, symbol, `${symbol}.jsonl`)
  const records = read(file).filter(r => { const t = Date.parse(r.receivedAt) / 1000; return t >= start && t < cutoff })
  const r = records.at(-1)
  if (!r) return null
  const d = r.data || {}
  const bids = [1, 2, 3, 4, 5].map(i => Number(d[`bid_size${i}`]))
  const asks = [1, 2, 3, 4, 5].map(i => Number(d[`ask_size${i}`]))
  if (![...bids, ...asks].every(Number.isFinite)) return null
  return { receivedAt: r.receivedAt, bid5: sum(bids), ask5: sum(asks), bestBid: Number(d.bid_price1), bestAsk: Number(d.ask_price1), updates: records.length }
}

const nifty = read(path.join(root, 'db', 'candles', 'NIFTY50.jsonl')).filter(c => c.time >= start && c.time < cutoff)
const niftyUp = nifty.length >= 2 && nifty.at(-1).close > nifty[0].open
const niftyDown = nifty.length >= 2 && nifty.at(-1).close < nifty[0].open
const ranked = []
for (const symbol of stocks) {
  const candles = read(path.join(root, 'db', 'candles', `${symbol}.jsonl`)).filter(c => c.time >= start && c.time < cutoff).sort((a, b) => a.time - b.time)
  if (candles.length !== 15 || candles[0].time !== start || candles.at(-1).time !== cutoff - 60) continue
  const early = candles.slice(0, 10), recent = candles.slice(10)
  const resistance = Math.max(...early.map(c => c.high))
  const low = Math.min(...early.map(c => c.low))
  const level = bearish ? low : resistance
  const last = candles.at(-1)
  const firstBreak = candles.findIndex((c, i) => i >= 10 && (bearish ? c.close < level : c.close > level))
  const breakout = firstBreak >= 0 ? candles[firstBreak] : null
  const priorVolumes = candles.slice(0, -1).map(c => c.volume)
  const body = bearish ? last.open - last.close : last.close - last.open, range = last.high - last.low
  const d = depth(symbol)
  const nextLevel = bearish ? Math.min(...candles.map(c => c.low)) : Math.max(...candles.map(c => c.high))
  const risk = bearish ? Math.max(...recent.map(c => c.high)) - last.close : last.close - Math.min(...recent.map(c => c.low))
  const reward = bearish ? last.close - nextLevel : nextLevel - last.close
  const beyond = bearish ? last.close < level : last.close > level
  const checks = {
    levelQuality: bearish ? early.filter(c => c.low <= level * 1.001).length >= 2 : early.filter(c => c.high >= level * 0.999).length >= 2,
    zoneDefined: resistance > low && (resistance - low) / low >= 0.002,
    trendDirection: bearish ? recent.at(-1).close < recent[0].open && last.close < candles[0].open : recent.at(-1).close > recent[0].open && last.close > candles[0].open,
    closeBeyond: beyond,
    breakoutDistance: bearish ? last.close < level * 0.999 : last.close > level * 1.001,
    candleBodyWick: body > 0 && range > 0 && body / range >= 0.55 && (bearish ? (last.close - last.low) / range <= 0.25 : (last.high - last.close) / range <= 0.25),
    volume: last.volume >= mean(priorVolumes) * 1.5,
    marketDepth: d !== null && (bearish ? d.ask5 > d.bid5 * 1.2 : d.bid5 > d.ask5 * 1.2) && d.bestBid < d.bestAsk,
    retest: breakout !== null && firstBreak < 14 && candles.slice(firstBreak + 1).some(c => bearish ? c.high >= level * 0.999 && c.close < level : c.low <= level * 1.001 && c.close > level),
    followThrough: breakout !== null && firstBreak < 14 && (bearish ? last.close < breakout.close : last.close > breakout.close),
    roomToNextLevel: beyond && reward > risk * 1.5,
    marketContext: bearish ? niftyDown : niftyUp,
    cleanBreakHistory: bearish ? !early.some(c => c.low < level * 1.001 && c.close > level * 1.005) : !early.some(c => c.high > level * 0.999 && c.close < level * 0.995),
    riskReward: beyond && risk > 0 && reward / risk >= 2,
    openingRangePosition: bearish ? last.close <= low + 0.2 * (resistance - low) : last.close >= low + 0.8 * (resistance - low),
  }
  ranked.push({ symbol, score: Object.values(checks).filter(Boolean).length, checks, level: round(level), close: last.close, volume: last.volume, depth: d, risk: round(risk) })
}
ranked.sort((a, b) => b.score - a.score || (bearish ? a.close / a.level - b.close / b.level : b.close / b.level - a.close / a.level) || a.symbol.localeCompare(b.symbol))
const eligible = ranked.filter(x => x.checks.closeBeyond)
const output = { date, side, asOf: '09:30 IST', candleWindow: '09:15-09:29 completed candles', universe: stocks.length, scored: ranked.length, eligible: eligible.length, niftyCandles: nifty.length, scoring: `One point for each boolean check; ${bearish ? 'support is 09:15-09:24 low' : 'resistance is 09:15-09:24 high'}. Top 10 requires a close beyond that level. This is a screen, not a backtest or trade signal.`, top10: eligible.slice(0, 10), ranked }
let file, i = 1
do { file = path.join(root, 'reports', `${date}-opening-${bearish ? 'breakdown' : 'breakout'}-15-score-${i}.json`); i++ } while (fs.existsSync(file))
fs.writeFileSync(file, JSON.stringify(output, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ file, universe: output.universe, scored: output.scored, eligible: output.eligible, niftyCandles: nifty.length, top10: output.top10.map(({ symbol, score, level, close, volume, checks }) => ({ symbol, score, level, close, volume, passed: Object.keys(checks).filter(k => checks[k]) })) }, null, 2))
