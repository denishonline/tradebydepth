#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"

const date = process.argv[2] || "2026-12-21", startClock = process.argv[3] || "09:30", endClock = process.argv[4] || "09:45"
const root = process.cwd(), IST = 330 * 60_000
const clock = t => new Date(t * 1000 + IST).toISOString().slice(11, 16)
const day = t => new Date(t * 1000 + IST).toISOString().slice(0, 10)
const avg = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : null
const round = (x, p = 3) => x == null || !Number.isFinite(x) ? null : Number(x.toFixed(p))
const read = file => fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).flatMap(x => { try { return [JSON.parse(x)] } catch { return [] } }) : []

function depthSummary(symbol) {
  const file = path.join(root, "db", "cash-depth", date, symbol, `${symbol}.jsonl`), rows = read(file).sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt))
  const state = {}, buckets = new Map(); let previous = null
  for (const row of rows) {
    const at = Date.parse(row.receivedAt), data = row.data || row, c = Number.isFinite(at) ? clock(at / 1000) : ""
    if (!Number.isFinite(at) || day(at / 1000) !== date || c < startClock || c > endClock) continue
    for (let l = 1; l <= 5; l++) for (const side of ["bid", "ask"]) for (const field of ["price", "size", "order"]) { const k = `${side}_${field}${l}`, v = Number(data[k]); if (Number.isFinite(v)) state[k] = v }
    const bid = [], ask = []
    for (let l = 1; l <= 5; l++) { const bp = state[`bid_price${l}`], ap = state[`ask_price${l}`], bs = state[`bid_size${l}`], as = state[`ask_size${l}`]; if (![bp, ap, bs, as].every(Number.isFinite)) { bid.length = 0; break }; bid.push({ p: bp, s: bs, o: state[`bid_order${l}`] || 0 }); ask.push({ p: ap, s: as, o: state[`ask_order${l}`] || 0 }) }
    if (bid.length !== 5 || bid[0].p >= ask[0].p) continue
    const bs = bid.reduce((s, x) => s + x.s, 0), as = ask.reduce((s, x) => s + x.s, 0), nbs = bid.slice(0, 2).reduce((s, x) => s + x.s, 0), nas = ask.slice(0, 2).reduce((s, x) => s + x.s, 0), bo = bid.reduce((s, x) => s + x.o, 0), ao = ask.reduce((s, x) => s + x.o, 0)
    const m = { depth: (bs - as) / (bs + as || 1), near: (nbs - nas) / (nbs + nas || 1), order: (bo - ao) / (bo + ao || 1), best: (bid[0].s - ask[0].s) / (bid[0].s + ask[0].s || 1), ofi: 0, ofiDepth: 0 }
    if (previous) { m.ofi = (bid[0].p >= previous.bp ? bid[0].s : 0) - (bid[0].p <= previous.bp ? previous.bs : 0) - (ask[0].p <= previous.ap ? ask[0].s : 0) + (ask[0].p >= previous.ap ? previous.as : 0); m.ofiDepth = (bid[0].s + ask[0].s + previous.bs + previous.as) / 2 }
    previous = { bp: bid[0].p, ap: ask[0].p, bs: bid[0].s, as: ask[0].s }
    const minute = Math.floor(at / 60000), b = buckets.get(minute) || { depth: [], near: [], order: [], best: [], ofi: 0, ofiDepth: 0 }
    b.depth.push(m.depth); b.near.push(m.near); b.order.push(m.order); b.best.push(m.best); b.ofi += m.ofi; b.ofiDepth += m.ofiDepth; buckets.set(minute, b)
  }
  const mins = [...buckets.values()].map(b => ({ depth: avg(b.depth), near: avg(b.near), order: avg(b.order), best: avg(b.best), ofi: b.ofiDepth ? b.ofi / b.ofiDepth : 0 }))
  if (!mins.length) return null
  const x = k => avg(mins.map(m => m[k])), d = x("depth"), n = x("near"), o = x("order"), b = x("best"), f = x("ofi")
  return { symbol, minutes: mins.length, depth: d, near: n, order: o, best: b, ofi: f, bidPersistence: 100 * mins.filter(m => m.depth > 0).length / mins.length, conditions: [d >= .15 && b <= -.05 && f <= -.02, d >= .15 && n >= .05 && (b <= 0 || f < 0), d >= .10 && o >= .15 && f <= 0, d >= .05 && (o < 0 || f < -.02), d >= .05 && b <= -.05 && f < 0, d > .05 && n < 0 && b < 0, d < 0 && n < 0 && o < 0 && f < 0, d < -.05, d < -.05 && n < -.05 && 100 * mins.filter(m => m.depth > 0).length / mins.length < 50, d < -.05 && n < 0 && o < 0 && f < 0] }
}

const symbols = JSON.parse(fs.readFileSync(path.join(root, "db", "stocks"), "utf8")).map(String).filter(Boolean)
const ranked = symbols.map(depthSummary).filter(Boolean).map(x => ({ ...x, score: x.conditions.filter(Boolean).length, matchedPoints: x.conditions.map((v, i) => v ? i + 1 : null).filter(Boolean) })).sort((a, b) => b.score - a.score || a.depth - b.depth || a.ofi - b.ofi)
const output = { date, window: `${startClock}-${endClock}`, timezone: "Asia/Kolkata", universe: symbols.length, scored: ranked.length, scoring: { eachPoint: 1, maximum: 10, points: ["Absorption: positive depth, bearish best level and OFI", "Visible support with sellers depleting best levels", "Bid/order queue without aggressive buying", "Positive total depth but bearish order flow", "Passive bid support with continuous best-level selling", "Positive total depth but offer-heavy near/best book", "Clearest bearish setup", "Weak/ask-heavy depth", "Broad ask-heavy book", "Clear bearish depth and order flow"], note: "These are rule-based depth-pattern scores, not executed-trade flow; stored cash-depth has order-book updates, not trade prints." }, top10: ranked.slice(0, 10), ranked }
let n = 1, file
do { file = path.join(root, "reports", `${date}-all-stocks-depth-10-point-score-${startClock.replace(":", "")}-${endClock.replace(":", "")}${n === 1 ? "" : `-${n}`}.json`); n++ } while (fs.existsSync(file))
fs.writeFileSync(file, JSON.stringify(output, null, 2) + "\n", { flag: "wx" })
console.log(JSON.stringify({ file, universe: symbols.length, scored: ranked.length, top10: output.top10.map(x => ({ symbol: x.symbol, score: x.score, matchedPoints: x.matchedPoints, depth: round(x.depth), near: round(x.near), order: round(x.order), best: round(x.best), ofi: round(x.ofi), bidPersistence: round(x.bidPersistence, 1) })) }, null, 2))
