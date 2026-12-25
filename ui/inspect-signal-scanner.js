import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import path from "node:path"

const minute = 60_000
const ist = timestamp => new Date(timestamp + 330 * minute).toISOString().slice(0, 16).replace("T", " ")
const ema = (values, period) => {
  const factor = 2 / (period + 1)
  let value = values[0]
  return values.map((close, index) => (value = index ? close * factor + value * (1 - factor) : close))
}

function signalSide(report) {
  const volume = report.volume?.volumeX
  const pvi = report.pviTrend?.angleDegrees
  const ema20 = report.ema20Trend?.angleDegrees
  const change = report.price?.increasedPercent
  if (![volume, pvi, ema20, change].every(Number.isFinite)) return null
  if (volume <= 1) return null
  if (report.macd?.color === "GREEN" && pvi > 60 && ema20 > 60 && change > 0 && change < 0.7) return "BUY"
  if (report.macd?.color === "RED" && pvi < -60 && ema20 < -60 && change < 0 && change > -0.7) return "SELL"
  return null
}

async function readCandles(root, symbol, cutoffMs) {
  const file = path.join(root, "db", "candles", `${symbol}.jsonl`)
  const rows = (await readFile(file, "utf8")).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
  return rows.filter(row => Number(row.time) * 1000 < cutoffMs).sort((a, b) => a.time - b.time)
}

function inspect(root, symbol, cutoff, signal) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [path.join(root, "scripts", "inspect-symbol-signal.js"), symbol, cutoff, "15", "--json"],
      { cwd: root, timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true, signal },
      (error, stdout) => {
        if (error) return reject(error)
        try { resolve(JSON.parse(stdout)) } catch (parseError) { reject(parseError) }
      })
  })
}

export function createInspectSignalScanner({ root, stocks, publish }) {
  let running = false, busy = false, timer = null, lastCutoff = "", generation = 0
  const activeInspections = new Set()
  let status = { state: "stopped", message: "Scanner stopped", done: 0, total: stocks.length, cutoff: null, trades: [] }
  const trades = new Map()
  const send = patch => { status = { ...status, ...patch, trades: [...trades.values()].sort((a, b) => b.signalAt.localeCompare(a.signalAt)) }; publish(status) }

  async function updateTrade(trade, cutoffMs) {
    const candles = await readCandles(root, trade.stock, cutoffMs)
    const eligible = candles.filter(row => Number(row.time) * 1000 >= trade.signalCutoffMs)
    if (trade.state === "PENDING") {
      const entry = eligible.find(row => Number(row.time) * 1000 === trade.signalCutoffMs)
      if (!entry) return
      trade.entry = Number(entry.close)
      trade.entryAt = ist(Number(entry.time) * 1000 + minute)
      trade.stop = trade.side === "BUY" ? trade.entry * 0.996 : trade.entry * 1.004
      trade.state = "OPEN"
      trade.mark = trade.entry
      trade.returnPct = 0
    }
    if (trade.state !== "OPEN") return
    const closes = candles.map(row => Number(row.close))
    const fast = ema(closes, 10), slow = ema(closes, 20)
    const entryIndex = candles.findIndex(row => Number(row.time) * 1000 === trade.signalCutoffMs)
    for (let index = Math.max(entryIndex + 1, trade.lastCheckedIndex ?? entryIndex + 1); index < candles.length; index++) {
      const row = candles[index]
      const stopHit = trade.side === "BUY" ? Number(row.low) <= trade.stop : Number(row.high) >= trade.stop
      const crossed = index > 0 && (trade.side === "BUY"
        ? fast[index - 1] >= slow[index - 1] && fast[index] < slow[index]
        : fast[index - 1] <= slow[index - 1] && fast[index] > slow[index])
      if (stopHit || crossed) {
        trade.state = "EXITED"
        trade.exitReason = stopHit ? "SL" : "EMA10/20 cross"
        trade.exit = stopHit
          ? (trade.side === "BUY" ? Math.min(trade.stop, Number(row.open)) : Math.max(trade.stop, Number(row.open)))
          : Number(row.close)
        trade.exitAt = ist(Number(row.time) * 1000 + minute)
        trade.mark = trade.exit
        trade.returnPct = (trade.side === "BUY" ? 1 : -1) * (trade.exit / trade.entry - 1) * 100
        break
      }
    }
    trade.lastCheckedIndex = candles.length
    if (trade.state === "OPEN" && candles.length) {
      trade.mark = Number(candles.at(-1).close)
      trade.returnPct = (trade.side === "BUY" ? 1 : -1) * (trade.mark / trade.entry - 1) * 100
    }
  }

  async function cycle() {
    if (!running || busy) return
    const runId = generation
    const now = Date.now(), cutoffMs = Math.floor(now / minute) * minute
    const cutoff = ist(cutoffMs)
    if (cutoff === lastCutoff) return
    if (lastCutoff && cutoff.slice(0, 10) !== lastCutoff.slice(0, 10)) trades.clear()
    lastCutoff = cutoff
    if (cutoff.slice(11, 16) < "09:45" || cutoff.slice(11, 16) > "15:30") {
      send({ state: "waiting", message: "Waiting for market depth and two 15-minute volume windows (from 09:45 IST)", done: 0, cutoff })
      return
    }
    busy = true
    let done = 0, errors = 0, matches = 0
    send({ state: "scanning", message: `Scanning 0/${stocks.length} · ${cutoff} IST`, done, cutoff })
    const queue = [...stocks]
    const worker = async () => {
      while (running && runId === generation && queue.length) {
        const symbol = queue.shift()
        try {
          const existing = trades.get(symbol)
          if (existing && existing.state !== "EXITED") await updateTrade(existing, cutoffMs)
          if (!running || runId !== generation) break
          const controller = new AbortController()
          activeInspections.add(controller)
          let report
          try { report = await inspect(root, symbol, cutoff, controller.signal) }
          finally { activeInspections.delete(controller) }
          if (!running || runId !== generation) break
          const side = signalSide(report)
          const lastCandleMs = Date.parse(report.macd?.time)
          if (side && lastCandleMs === cutoffMs - minute && Date.now() < cutoffMs + minute && !existing) {
            trades.set(symbol, { stock: symbol, side, state: "PENDING", signalAt: cutoff, signalCutoffMs: cutoffMs,
              change: report.price.increasedPercent })
            matches++
          }
        } catch { errors++ }
        done++
        if (runId === generation && (done % 5 === 0 || done === stocks.length)) send({ done, message: `Scanning ${done}/${stocks.length} · ${matches} signals · ${errors} unavailable · ${cutoff} IST` })
      }
    }
    await Promise.all(Array.from({ length: Math.min(8, stocks.length) }, worker))
    busy = false
    if (running && runId === generation) send({ state: "ready", done, message: `Scanned ${done}/${stocks.length} · ${matches} new signals · ${errors} unavailable · ${cutoff} IST` })
  }

  function schedule() {
    if (!running) return
    const delay = Math.max(1000, (Math.floor(Date.now() / minute) + 1) * minute + 15_000 - Date.now())
    timer = setTimeout(() => { void cycle().finally(schedule) }, delay)
    timer.unref?.()
  }
  return {
    snapshot: () => status,
    start() { if (running) return; running = true; generation++; lastCutoff = ""; send({ state: "starting", message: "Starting 15-minute scan…" }); void cycle().finally(schedule) },
    stop({ clear = false } = {}) {
      running = false
      generation++
      clearTimeout(timer)
      timer = null
      for (const controller of activeInspections) controller.abort()
      activeInspections.clear()
      if (clear) trades.clear()
      send({ state: "stopped", message: clear ? "Scanner stopped · today's signals cleared" : "Scanner stopped", done: 0, cutoff: null })
    },
  }
}
