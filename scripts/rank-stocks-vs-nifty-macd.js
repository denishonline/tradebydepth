#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"

const date = process.argv[2] || "2026-12-21"
const startClock = process.argv[3] || "09:15", endClock = process.argv[4] || "10:30"
const root = process.cwd(), candleDir = path.join(root, "db", "candles"), depthDir = path.join(root, "db", "cash-depth", date)
const IST = 330 * 60_000
const day = t => new Date(t * 1000 + IST).toISOString().slice(0, 10)
const clock = t => new Date(t * 1000 + IST).toISOString().slice(11, 16)
const clamp = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x))
const round = (x, p = 2) => Number(Number(x).toFixed(p))
const readJsonl = file => fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } }) : []
const ema = (values, period) => { const a = 2 / (period + 1); let v = values[0]; return values.map((x, i) => i ? (v += a * (x - v)) : v) }

function candleScore(rows, index) {
  const c = rows[index], prev = rows[index - 1]
  if (!prev) return null
  const history = rows.slice(Math.max(0, index - 20), index)
  const meanVolume = history.length ? history.reduce((s, x) => s + Number(x.volume || 0), 0) / history.length : Number(c.volume || 0)
  const relativeVolume = meanVolume > 0 ? Number(c.volume || 0) / meanVolume : 1
  const direction = c.close > c.open ? 1 : c.close < c.open ? -1 : 0
  const priceChange = (c.close / prev.close - 1) * 100
  const volumeBull = 12.5 + 12.5 * direction * clamp(relativeVolume / 2)
  return { relativeVolume, priceChange, volumeBull }
}

function depthMetrics(file) {
  const rows = readJsonl(file).sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt))
  const state = {}, minute = new Map(); let previous = null
  for (const row of rows) {
    const at = Date.parse(row.receivedAt), data = row.data || row
    if (!Number.isFinite(at) || !data) continue
    for (let level = 1; level <= 5; level++) for (const side of ["bid", "ask"]) for (const field of ["price", "size", "order"]) {
      const key = `${side}_${field}${level}`, value = Number(data[key]); if (Number.isFinite(value)) state[key] = value
    }
    const b = [], a = []
    for (let level = 1; level <= 5; level++) {
      const bp = state[`bid_price${level}`], ap = state[`ask_price${level}`], bs = state[`bid_size${level}`], as = state[`ask_size${level}`]
      const bo = state[`bid_order${level}`] || 0, ao = state[`ask_order${level}`] || 0
      if (![bp, ap, bs, as].every(Number.isFinite)) { b.length = 0; break }
      b.push({ p: bp, s: bs, o: bo }); a.push({ p: ap, s: as, o: ao })
    }
    if (b.length !== 5 || b[0].p >= a[0].p) continue
    const bid = b.reduce((s, x) => s + x.s, 0), ask = a.reduce((s, x) => s + x.s, 0)
    const nearBid = b.slice(0, 2).reduce((s, x) => s + x.s, 0), nearAsk = a.slice(0, 2).reduce((s, x) => s + x.s, 0)
    const bidOrders = b.reduce((s, x) => s + x.o, 0), askOrders = a.reduce((s, x) => s + x.o, 0)
    const metrics = {
      depth: (bid - ask) / (bid + ask || 1), near: (nearBid - nearAsk) / (nearBid + nearAsk || 1),
      order: (bidOrders - askOrders) / (bidOrders + askOrders || 1),
      best: (b[0].s - a[0].s) / (b[0].s + a[0].s || 1),
      ofi: 0, ofiDepth: 0,
    }
    if (previous) {
      metrics.ofi = (b[0].p >= previous.bidPrice ? b[0].s : 0) - (b[0].p <= previous.bidPrice ? previous.bidSize : 0) -
        (a[0].p <= previous.askPrice ? a[0].s : 0) + (a[0].p >= previous.askPrice ? previous.askSize : 0)
      metrics.ofiDepth = (b[0].s + a[0].s + previous.bidSize + previous.askSize) / 2
    }
    previous = { bidPrice: b[0].p, askPrice: a[0].p, bidSize: b[0].s, askSize: a[0].s }
    const minuteKey = Math.floor((at + IST) / 60_000)
    const bucket = minute.get(minuteKey) || { count: 0, depth: 0, near: 0, order: 0, best: 0, ofi: 0, ofiDepth: 0 }
    bucket.count++; bucket.depth += metrics.depth; bucket.near += metrics.near; bucket.order += metrics.order; bucket.best += metrics.best; bucket.ofi += metrics.ofi; bucket.ofiDepth += metrics.ofiDepth
    minute.set(minuteKey, bucket)
  }
  return new Map([...minute].map(([k, v]) => [k, { depth: v.depth / v.count, near: v.near / v.count, order: v.order / v.count, best: v.best / v.count, ofi: v.ofiDepth ? v.ofi / v.ofiDepth : 0, snapshots: v.count }]))
}

const nifty = readJsonl(path.join(candleDir, "NIFTY50.jsonl")).sort((a, b) => a.time - b.time)
const nc = nifty.map(x => Number(x.close)), nf = ema(nc, 12), ns = ema(nc, 26), nm = nf.map((x, i) => x - ns[i]), nsignal = ema(nm, 9)
const regime = new Map()
for (let i = 0; i < nifty.length; i++) if (day(nifty[i].time) === date && clock(nifty[i].time) >= startClock && clock(nifty[i].time) <= endClock) regime.set(nifty[i].time, nm[i] - nsignal[i] >= 0 ? "GREEN" : "RED")

const symbols = JSON.parse(fs.readFileSync(path.join(root, "db", "stocks"), "utf8")).map(String).filter(Boolean)
const results = []
for (const symbol of symbols) {
  const rows = readJsonl(path.join(candleDir, `${symbol}.jsonl`)).sort((a, b) => a.time - b.time)
  const all = rows.filter(x => day(x.time) === date && clock(x.time) >= startClock && clock(x.time) <= endClock)
  const byTime = new Map(rows.map((x, i) => [x.time, { ...x, index: i }]))
  const depth = depthMetrics(path.join(depthDir, symbol, `${symbol}.jsonl`))
  const scores = []
  for (const c of all) {
    const nregime = regime.get(c.time), candle = candleScore(rows, byTime.get(c.time)?.index)
    if (!nregime || !candle) continue
    const d = depth.get(Math.floor((c.time * 1000 + IST) / 60_000))
    if (!d) continue
    const bullishDepth = 25 * clamp((d.depth + 1) / 2), bullishOrder = 25 * clamp((d.order + d.ofi + 2) / 4)
    const pviUp = c.volume > (byTime.get(c.time - 60)?.volume ?? c.volume) ? c.close / (byTime.get(c.time - 60)?.close ?? c.close) - 1 : 0
    const bullishPvi = 12.5 + 12.5 * clamp(pviUp * 100 / 1)
    const bullish = candle.volumeBull + bullishPvi + bullishDepth + bullishOrder
    scores.push({ time: c.time, regime: nregime, bullish, bearish: 100 - bullish, relativeVolume: candle.relativeVolume, pviChangePct: pviUp * 100, depth: d.depth, order: d.order, ofi: d.ofi })
  }
  const aggregate = side => {
    const selected = scores.filter(x => x.regime === side)
    if (!selected.length) return null
    const avg = key => selected.reduce((s, x) => s + x[key], 0) / selected.length
    const first = all.find(x => x.time === selected[0].time), last = all.find(x => x.time === selected.at(-1).time)
    return { candles: selected.length, score: avg(side === "RED" ? "bullish" : "bearish"), returnPct: first && last ? (last.close / first.open - 1) * 100 : null, maxScore: Math.max(...selected.map(x => side === "RED" ? x.bullish : x.bearish)), avgRelativeVolume: avg("relativeVolume"), avgDepth: avg("depth"), avgOrder: avg("order"), avgOfi: avg("ofi"), from: clock(selected[0].time), to: clock(selected.at(-1).time) }
  }
  const bearishNifty = aggregate("RED"), bullishNifty = aggregate("GREEN")
  if (bearishNifty || bullishNifty) results.push({ symbol, redNiftyBullishScore: bearishNifty, greenNiftyBearishScore: bullishNifty })
}
const sortRows = key => results.filter(x => x[key]).sort((a, b) => b[key].score - a[key].score || b[key].returnPct - a[key].returnPct)
const rangeFor = key => {
  const rows = results.map(x => x[key]).filter(Boolean)
  return rows.length ? { from: rows.map(x => x.from).sort()[0], to: rows.map(x => x.to).sort().at(-1), stocks: rows.length, candleCounts: [...new Set(rows.map(x => x.candles))] } : null
}
const output = {
  date, timezone: "Asia/Kolkata", window: `${startClock}-${endClock}`, universe: symbols.length,
  scoring: { total: 100, components: { volumePrice: 25, pvi: 25, marketDepth: 25, orderFlow: 25 }, definitions: ["Volume/price: candle direction weighted by current volume versus prior 20 candles", "PVI: positive price change only when current volume exceeds prior candle volume", "Market depth: five-level bid/ask size imbalance", "Order flow: five-level order-count imbalance combined with best-level OFI"], regimeMapping: "NIFTY RED ranks bullish scores; NIFTY GREEN ranks bearish scores" },
  niftyIntervals: [...new Set(regime.values())].map(color => { const ts = [...regime].filter(([, v]) => v === color).map(([t]) => t); return { color, candles: ts.length, from: clock(ts[0]), to: clock(ts.at(-1)) } }),
  scoredCoverage: { redNiftyBullish: rangeFor("redNiftyBullishScore"), greenNiftyBearish: rangeFor("greenNiftyBearishScore"), note: "Depth snapshots were available only for the scored candle ranges shown; missing minutes were excluded, not treated as neutral." },
  bullishStocksDuringNiftyRed: sortRows("redNiftyBullishScore").slice(0, 20),
  bearishStocksDuringNiftyGreen: sortRows("greenNiftyBearishScore").slice(0, 20),
}
let n = 1, file
do { file = path.join(root, "reports", `${date}-stocks-vs-nifty-macd-depth-score-${startClock.replace(":", "")}-${endClock.replace(":", "")}${n === 1 ? "" : `-${n}`}.json`); n++ } while (fs.existsSync(file))
fs.writeFileSync(file, JSON.stringify(output, null, 2) + "\n", { flag: "wx" })
console.log(JSON.stringify({ file, universe: symbols.length, scored: results.length, scoredCoverage: output.scoredCoverage, bullishStocksDuringNiftyRed: output.bullishStocksDuringNiftyRed.slice(0, 10), bearishStocksDuringNiftyGreen: output.bearishStocksDuringNiftyGreen.slice(0, 10) }, null, 2))
