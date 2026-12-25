import { readFile } from "node:fs/promises"
import path from "node:path"

const minute = 60_000
const ist = timestamp => new Date(timestamp + 330 * minute).toISOString().slice(0, 16).replace("T", " ")
const ema = (values, period) => { const k = 2 / (period + 1); let e = values[0]; return values.map((v, i) => (e = i ? v * k + e * (1 - k) : v)) }

async function depthReport(root, stock, cutoffMs) {
  const date = ist(cutoffMs).slice(0, 10), start = cutoffMs - 15 * minute
  const file = path.join(root, "db", "cash-depth", date, stock, `${stock}.jsonl`)
  const state = {}, rows = []
  for (const text of (await readFile(file, "utf8")).split(/\r?\n/)) {
    if (!text.trim()) continue
    let event; try { event = JSON.parse(text) } catch { continue }
    const at = Date.parse(event.receivedAt)
    if (!Number.isFinite(at) || at >= cutoffMs) continue
    if (event.kind === "checkpoint" || event.book) for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, event.data || {})
    if (at < start) continue
    const bids = [], asks = []
    for (let level = 1; level <= 5; level++) {
      const bp = +state[`bid_price${level}`], ap = +state[`ask_price${level}`], bs = +state[`bid_size${level}`], as = +state[`ask_size${level}`]
      if (![bp, ap, bs, as].every(Number.isFinite) || ap <= bp) { bids.length = 0; break }
      bids.push({ price: bp, size: bs }); asks.push({ price: ap, size: as })
    }
    if (bids.length === 5) rows.push({ at, bids, asks })
  }
  let bidConsumed = 0, bidAdded = 0, askConsumed = 0, askAdded = 0
  for (let i = 1; i < rows.length; i++) for (const side of ["bids", "asks"]) {
    const old = new Map(rows[i - 1][side].map(x => [x.price, x.size])), now = new Map(rows[i][side].map(x => [x.price, x.size]))
    let consumed = 0, added = 0
    for (const [price, size] of old) { const next = now.get(price); if (next == null) continue; if (size > next) consumed += size - next; else added += next - size }
    if (side === "bids") { bidConsumed += consumed; bidAdded += added } else { askConsumed += consumed; askAdded += added }
  }
  const positive = bidAdded + askConsumed, negative = askAdded + bidConsumed, total = positive + negative
  const last = rows.at(-1), bidSize = last?.bids.reduce((s, x) => s + x.size, 0) || 0, askSize = last?.asks.reduce((s, x) => s + x.size, 0) || 0
  const balance = total ? (positive - negative) / total * 100 : null, book = bidSize + askSize ? (bidSize - askSize) / (bidSize + askSize) * 100 : null
  return { snapshots: rows.length, signedDepthBalancePercent: balance, latestBookBalancePercent: book }
}

async function candles(root, stock, cutoffMs) {
  const rows = (await readFile(path.join(root, "db", "candles", `${stock}.jsonl`), "utf8")).split(/\r?\n/).filter(Boolean).map(JSON.parse).filter(x => x.time * 1000 < cutoffMs).sort((a, b) => a.time - b.time)
  return rows
}

export function createDepthOnlyScanner({ root, stocks, publish }) {
  let running = false, busy = false, timer = null, generation = 0
  const trades = new Map()
  let status = { state: "stopped", message: "Scanner stopped", done: 0, total: stocks.length, trades: [] }
  const send = patch => { status = { ...status, ...patch, trades: [...trades.values()].sort((a, b) => b.signalAt.localeCompare(a.signalAt)) }; publish(status) }
  async function updateTrade(trade, cutoffMs) {
    const rows = await candles(root, trade.stock, cutoffMs), closes = rows.map(x => +x.close), fast = ema(closes, 10), slow = ema(closes, 20)
    if (trade.state === "PENDING") { const entry = rows.find(x => x.time * 1000 === trade.signalCutoffMs); if (!entry) return; trade.entry = +entry.close; trade.stop = trade.side === "BUY" ? trade.entry * .996 : trade.entry * 1.004; trade.mark = trade.entry; trade.state = "OPEN" }
    if (trade.state !== "OPEN") return
    for (let i = Math.max(1, rows.findIndex(x => x.time * 1000 >= trade.signalCutoffMs) + 1); i < rows.length; i++) {
      const row = rows[i], stop = trade.side === "BUY" ? +row.low <= trade.stop : +row.high >= trade.stop, cross = trade.side === "BUY" ? fast[i - 1] >= slow[i - 1] && fast[i] < slow[i] : fast[i - 1] <= slow[i - 1] && fast[i] > slow[i]
      if (stop || cross) { trade.state = "EXITED"; trade.exitReason = stop ? "SL" : "EMA10/20 cross"; trade.exit = stop ? trade.stop : +row.close; trade.exitAt = ist(row.time * 1000 + minute); trade.mark = trade.exit; break }
    }
    if (trade.state === "OPEN" && rows.length) trade.mark = +rows.at(-1).close
    if (trade.entry && trade.mark) trade.returnPct = (trade.side === "BUY" ? 1 : -1) * (trade.mark / trade.entry - 1) * 100
  }
  async function cycle() {
    if (!running || busy) return
    const run = generation, cutoffMs = Math.floor(Date.now() / minute) * minute, cutoff = ist(cutoffMs); busy = true; let done = 0, found = 0, errors = 0
    send({ state: "scanning", message: `Depth scan 0/${stocks.length} · ${cutoff} IST`, done })
    const queue = [...stocks], worker = async () => { while (running && run === generation && queue.length) { const stock = queue.shift(); try { const old = trades.get(stock); if (old && old.state !== "EXITED") await updateTrade(old, cutoffMs); const r = await depthReport(root, stock, cutoffMs); const side = r.signedDepthBalancePercent > 10 && r.latestBookBalancePercent > 15 ? "BUY" : r.signedDepthBalancePercent < -10 && r.latestBookBalancePercent < -15 ? "SELL" : null; if (side && !old) { trades.set(stock, { stock, side, state: "PENDING", signalAt: cutoff, signalCutoffMs: cutoffMs, depthBalance: r.signedDepthBalancePercent, bookBalance: r.latestBookBalancePercent }); found++ } } catch { errors++ } done++; if (done % 10 === 0 || done === stocks.length) send({ done, message: `Depth scan ${done}/${stocks.length} · ${found} signals · ${errors} unavailable · ${cutoff} IST` }) } }
    await Promise.all(Array.from({ length: 8 }, worker)); busy = false; if (running && run === generation) send({ state: "ready", done, message: `Scanned ${done}/${stocks.length} · ${found} depth signals · ${errors} unavailable · ${cutoff} IST` })
  }
  function schedule() { if (!running) return; timer = setTimeout(() => void cycle().finally(schedule), Math.max(1000, (Math.floor(Date.now() / minute) + 1) * minute - Date.now())); timer.unref?.() }
  return { snapshot: () => status, start() { if (running) return; running = true; generation++; void cycle().finally(schedule) }, stop() { running = false; generation++; clearTimeout(timer); timer = null; trades.clear(); send({ state: "stopped", message: "Depth scanner stopped · signals cleared", done: 0 }) } }
}
