#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"

const date = process.argv[2] || "2026-12-21", cutoff = process.argv[3] || "09:45"
const root = process.cwd(), IST = 330 * 60_000
const symbols = ["INDIANB", "WAAREEENER", "UNIONBANK", "LUPIN", "BLUESTARCO", "PREMIERENE", "AMBUJACEM", "BANKBARODA", "SUZLON", "PGEL", "BOSCHLTD", "SHREECEM", "LICHSGFIN"]
const clock = t => new Date(t * 1000 + IST).toISOString().slice(11, 16)
const day = t => new Date(t * 1000 + IST).toISOString().slice(0, 10)
const clamp = x => Math.max(-1, Math.min(1, x))
const avg = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : null
const pct = (a, b) => b ? 100 * (a / b - 1) : null
const round = (x, p = 3) => x == null || !Number.isFinite(x) ? null : Number(x.toFixed(p))
const read = file => fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).flatMap(x => { try { return [JSON.parse(x)] } catch { return [] } }) : []

function analyzeDepth(symbol) {
  const file = path.join(root, "db", "cash-depth", date, symbol, `${symbol}.jsonl`)
  const rows = read(file).sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt))
  const state = {}, buckets = new Map(); let previous = null
  for (const row of rows) {
    const at = Date.parse(row.receivedAt), data = row.data || row
    if (!Number.isFinite(at) || !data) continue
    const ist = new Date(at + IST), d = ist.toISOString().slice(0, 10), c = ist.toISOString().slice(11, 16)
    if (d !== date || c > cutoff) continue
    for (let level = 1; level <= 5; level++) for (const side of ["bid", "ask"]) for (const field of ["price", "size", "order"]) {
      const key = `${side}_${field}${level}`, value = Number(data[key]); if (Number.isFinite(value)) state[key] = value
    }
    const bid = [], ask = []
    for (let level = 1; level <= 5; level++) {
      const bp = state[`bid_price${level}`], ap = state[`ask_price${level}`], bs = state[`bid_size${level}`], as = state[`ask_size${level}`]
      if (![bp, ap, bs, as].every(Number.isFinite)) { bid.length = 0; break }
      bid.push({ p: bp, s: bs, o: state[`bid_order${level}`] || 0 }); ask.push({ p: ap, s: as, o: state[`ask_order${level}`] || 0 })
    }
    if (bid.length !== 5 || bid[0].p >= ask[0].p) continue
    const bidSize = bid.reduce((s, x) => s + x.s, 0), askSize = ask.reduce((s, x) => s + x.s, 0)
    const nearBid = bid.slice(0, 2).reduce((s, x) => s + x.s, 0), nearAsk = ask.slice(0, 2).reduce((s, x) => s + x.s, 0)
    const bidOrders = bid.reduce((s, x) => s + x.o, 0), askOrders = ask.reduce((s, x) => s + x.o, 0)
    const m = { depth: (bidSize - askSize) / (bidSize + askSize || 1), near: (nearBid - nearAsk) / (nearBid + nearAsk || 1), order: (bidOrders - askOrders) / (bidOrders + askOrders || 1), best: (bid[0].s - ask[0].s) / (bid[0].s + ask[0].s || 1), spreadBps: 10000 * (ask[0].p - bid[0].p) / ((ask[0].p + bid[0].p) / 2), ofi: 0, ofiDepth: 0 }
    if (previous) {
      m.ofi = (bid[0].p >= previous.bidPrice ? bid[0].s : 0) - (bid[0].p <= previous.bidPrice ? previous.bidSize : 0) - (ask[0].p <= previous.askPrice ? ask[0].s : 0) + (ask[0].p >= previous.askPrice ? previous.askSize : 0)
      m.ofiDepth = (bid[0].s + ask[0].s + previous.bidSize + previous.askSize) / 2
    }
    previous = { bidPrice: bid[0].p, askPrice: ask[0].p, bidSize: bid[0].s, askSize: ask[0].s }
    const minute = Math.floor(at / 60000), bucket = buckets.get(minute) || { count: 0, depth: [], near: [], order: [], best: [], spread: [], ofi: 0, ofiDepth: 0 }
    bucket.count++; for (const key of ["depth", "near", "order", "best"]) bucket[key].push(m[key]); bucket.spread.push(m.spreadBps); bucket.ofi += m.ofi; bucket.ofiDepth += m.ofiDepth; buckets.set(minute, bucket)
  }
  const minutes = [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([minute, b]) => ({ time: new Date(minute * 60000 + IST).toISOString().slice(11, 16), snapshots: b.count, depth: avg(b.depth), near: avg(b.near), order: avg(b.order), best: avg(b.best), spreadBps: avg(b.spread), ofi: b.ofiDepth ? b.ofi / b.ofiDepth : 0 }))
  const all = minutes, first = all.slice(0, Math.ceil(all.length / 2)), last = all.slice(Math.ceil(all.length / 2)), mean = key => avg(all.map(x => x[key]))
  const candles = read(path.join(root, "db", "candles", `${symbol}.jsonl`)).filter(x => day(x.time) === date && clock(x.time) <= cutoff).sort((a, b) => a.time - b.time)
  return { symbol, depthFile: fs.existsSync(file), minutes: all.length, snapshots: all.reduce((s, x) => s + x.snapshots, 0), from: all[0]?.time || null, to: all.at(-1)?.time || null, avgDepth: round(mean("depth")), avgNear: round(mean("near")), avgOrder: round(mean("order")), avgBest: round(mean("best")), avgOFI: round(mean("ofi")), avgSpreadBps: round(mean("spreadBps"), 2), bidDepthPersistencePct: round(100 * all.filter(x => x.depth > 0).length / (all.length || 1), 1), bidNearPersistencePct: round(100 * all.filter(x => x.near > 0).length / (all.length || 1), 1), firstHalfDepth: round(avg(first.map(x => x.depth)), 3), lastHalfDepth: round(avg(last.map(x => x.depth)), 3), depthChange: round(avg(last.map(x => x.depth)) - avg(first.map(x => x.depth))), firstHalfOFI: round(avg(first.map(x => x.ofi))), lastHalfOFI: round(avg(last.map(x => x.ofi))), candleReturnPct: candles.length > 1 ? round(pct(candles.at(-1).close, candles[0].open), 2) : null, lastClose: candles.at(-1)?.close ?? null, minuteDetail: all }
}

const results = symbols.map(analyzeDepth)
const output = { date, cutoff, timezone: "Asia/Kolkata", methodology: "Every valid stored depth update through cutoff; five-level size imbalance, levels 1-2 near imbalance, five-level order-count imbalance, best-level size imbalance, normalized best-level OFI, persistence and evolution. Candle return is 09:15 open to cutoff close.", results }
let n = 1, file
do { file = path.join(root, "reports", `${date}-selected-depth-to-${cutoff.replace(":", "")}${n === 1 ? "" : `-${n}`}.json`); n++ } while (fs.existsSync(file))
fs.writeFileSync(file, JSON.stringify(output, null, 2) + "\n", { flag: "wx" })
console.log(JSON.stringify({ file, results: results.map(({ minuteDetail, ...x }) => x) }, null, 2))
