#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"

const date = process.argv[2] || "2026-12-18", startClock = process.argv[3] || "09:15", endClock = process.argv[4] || "09:30"
const root = process.cwd(), IST = 330 * 60_000
const clock = t => new Date(t * 1000 + IST).toISOString().slice(11, 16)
const day = t => new Date(t * 1000 + IST).toISOString().slice(0, 10)
const avg = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : null
const round = (x, p = 3) => x == null || !Number.isFinite(x) ? null : Number(x.toFixed(p))
const pct = (a, b) => b ? 100 * (a / b - 1) : null
const read = file => fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).flatMap(x => { try { return [JSON.parse(x)] } catch { return [] } }) : []

function analyze(symbol) {
  const file = path.join(root, "db", "cash-depth", date, symbol, `${symbol}.jsonl`), rows = read(file).sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt))
  const state = {}, buckets = new Map(); let previous = null
  for (const row of rows) {
    const at = Date.parse(row.receivedAt), data = row.data || row, t = Number.isFinite(at) ? at / 1000 : NaN, c = Number.isFinite(t) ? clock(t) : ""
    if (!Number.isFinite(t) || day(t) !== date || c < startClock || c > endClock) continue
    for (let l = 1; l <= 5; l++) for (const side of ["bid", "ask"]) for (const field of ["price", "size", "order"]) { const k = `${side}_${field}${l}`, v = Number(data[k]); if (Number.isFinite(v)) state[k] = v }
    const bid = [], ask = []
    for (let l = 1; l <= 5; l++) { const bp = state[`bid_price${l}`], ap = state[`ask_price${l}`], bs = state[`bid_size${l}`], as = state[`ask_size${l}`]; if (![bp, ap, bs, as].every(Number.isFinite)) { bid.length = 0; break }; bid.push({ p: bp, s: bs, o: state[`bid_order${l}`] || 0 }); ask.push({ p: ap, s: as, o: state[`ask_order${l}`] || 0 }) }
    if (bid.length !== 5 || bid[0].p >= ask[0].p) continue
    const bs = bid.reduce((s, x) => s + x.s, 0), as = ask.reduce((s, x) => s + x.s, 0), nbs = bid.slice(0, 2).reduce((s, x) => s + x.s, 0), nas = ask.slice(0, 2).reduce((s, x) => s + x.s, 0), bo = bid.reduce((s, x) => s + x.o, 0), ao = ask.reduce((s, x) => s + x.o, 0)
    const m = { depth: (bs - as) / (bs + as || 1), near: (nbs - nas) / (nbs + nas || 1), order: (bo - ao) / (bo + ao || 1), best: (bid[0].s - ask[0].s) / (bid[0].s + ask[0].s || 1), ofi: 0, ofiDepth: 0, spread: 10000 * (ask[0].p - bid[0].p) / ((ask[0].p + bid[0].p) / 2) }
    if (previous) { m.ofi = (bid[0].p >= previous.bp ? bid[0].s : 0) - (bid[0].p <= previous.bp ? previous.bs : 0) - (ask[0].p <= previous.ap ? ask[0].s : 0) + (ask[0].p >= previous.ap ? previous.as : 0); m.ofiDepth = (bid[0].s + ask[0].s + previous.bs + previous.as) / 2 }
    previous = { bp: bid[0].p, ap: ask[0].p, bs: bid[0].s, as: ask[0].s }
    const minute = Math.floor(at / 60000), b = buckets.get(minute) || { depth: [], near: [], order: [], best: [], spread: [], ofi: 0, ofiDepth: 0 }
    for (const k of ["depth", "near", "order", "best", "spread"]) b[k].push(m[k]); b.ofi += m.ofi; b.ofiDepth += m.ofiDepth; buckets.set(minute, b)
  }
  const mins = [...buckets.values()].map(b => ({ depth: avg(b.depth), near: avg(b.near), order: avg(b.order), best: avg(b.best), spread: avg(b.spread), ofi: b.ofiDepth ? b.ofi / b.ofiDepth : 0 }))
  if (!mins.length) return null
  const metric = k => avg(mins.map(x => x[k])), depth = metric("depth"), order = metric("order"), ofi = metric("ofi")
  const point1 = depth >= 0.05 && (order < 0 || ofi < -0.02)
  const point2 = depth >= 0.05 && metric("best") <= -0.05 && ofi < 0
  if (!point1 && !point2) return null
  const candles = read(path.join(root, "db", "candles", `${symbol}.jsonl`)).filter(x => day(x.time) === date && clock(x.time) >= startClock && clock(x.time) <= endClock).sort((a, b) => a.time - b.time)
  const bearishFlow = Math.max(0, -order) + Math.max(0, -ofi), strength = depth + bearishFlow
  return { symbol, candles: candles.length, minutes: mins.length, snapshots: rows.length, depth, near: metric("near"), order, best: metric("best"), ofi, spreadBps: metric("spread"), bidPersistencePct: 100 * mins.filter(x => x.depth > 0).length / mins.length, point1, point2, score: Number(point1) + Number(point2), patternStrength: strength, candleReturnPct: candles.length > 1 ? pct(candles.at(-1).close, candles[0].open) : null }
}

const symbols = JSON.parse(fs.readFileSync(path.join(root, "db", "stocks"), "utf8")).map(String).filter(Boolean)
const ranked = symbols.map(analyze).filter(Boolean).sort((a, b) => b.score - a.score || b.patternStrength - a.patternStrength || b.depth - a.depth)
const output = { date, window: `${startClock}-${endClock}`, timezone: "Asia/Kolkata", definition: "Point 1: average five-level depth >= +0.05 and bearish order imbalance or OFI < -0.02. Point 2: average depth >= +0.05, best-level imbalance <= -0.05, and OFI < 0. Each point = 1; maximum = 2.", matched: ranked.length, top10: ranked.slice(0, 10), ranked }
let n = 1, file
do { file = path.join(root, "reports", `${date}-visible-depth-bearish-flow-${startClock.replace(":", "")}-${endClock.replace(":", "")}${n === 1 ? "" : `-${n}`}.json`); n++ } while (fs.existsSync(file))
fs.writeFileSync(file, JSON.stringify(output, null, 2) + "\n", { flag: "wx" })
console.log(JSON.stringify({ file, matched: ranked.length, top10: output.top10.map(x => ({ symbol: x.symbol, patternStrength: round(x.patternStrength), depth: round(x.depth), near: round(x.near), order: round(x.order), best: round(x.best), ofi: round(x.ofi), persistence: round(x.bidPersistencePct, 1), returnPct: round(x.candleReturnPct, 2) })) }, null, 2))
