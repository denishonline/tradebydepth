import { open, stat } from "node:fs/promises"
import path from "node:path"
import { evaluateLongExit, evaluateShortExit } from "../scripts/short-exit-rules.js"

const MINUTE_MS = 60_000
const IST_OFFSET_MS = 330 * MINUTE_MS
const OPTION_SUFFIX = /^\d{2}(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\d+(?:\.\d+)?(CE|PE)$/

export function optionUnderlying(symbol, stocks) {
  const clean = String(symbol || "").replace(/^NSE:/i, "").toUpperCase()
  for (const stock of [...stocks].sort((a, b) => b.length - a.length)) {
    if (!clean.startsWith(stock)) continue
    const match = clean.slice(stock.length).match(OPTION_SUFFIX)
    if (match) return { stock, type: match[1] }
  }
  return null
}

export function optionUnderlyingSide(type, quantity) {
  if (!(quantity > 0 || quantity < 0)) return null
  return (type === "CE") === (quantity > 0) ? "BUY" : "SELL"
}

function sessionDate(at) {
  return new Date(at + IST_OFFSET_MS).toISOString().slice(0, 10)
}

function emptyDepthCache(file) {
  return { file, size: 0, pending: "", book: {}, minutes: new Map() }
}

export function createLiveOptionExitMonitor({ directory, stocks }) {
  const knownStocks = [...stocks].map((stock) => stock.toUpperCase())
  const depthCache = new Map()
  const inFlight = new Map()
  const premiumStops = new Map()

  async function loadDepth(stock, date, asOfAt) {
    const file = path.join(directory, date, stock, `${stock}.jsonl`)
    const key = `${date}|${stock}`
    let cache = depthCache.get(key)
    if (!cache) {
      cache = emptyDepthCache(file)
      depthCache.set(key, cache)
    }
    let size
    try {
      size = (await stat(file)).size
    } catch (error) {
      if (error.code === "ENOENT") return cache.minutes
      throw error
    }
    if (size < cache.size) {
      cache = emptyDepthCache(file)
      depthCache.set(key, cache)
    }
    if (size === cache.size) return cache.minutes
    const handle = await open(file, "r")
    try {
      const buffer = Buffer.alloc(size - cache.size)
      let read = 0
      while (read < buffer.length) {
        const result = await handle.read(buffer, read, buffer.length - read, cache.size + read)
        if (!result.bytesRead) break
        read += result.bytesRead
      }
      cache.size += read
      const lines = (cache.pending + buffer.subarray(0, read).toString("utf8")).split("\n")
      cache.pending = lines.pop() || ""
      for (const line of lines) {
        if (!line.trim()) continue
        let item
        try { item = JSON.parse(line) } catch { continue }
        const at = Date.parse(item.receivedAt)
        if (!Number.isFinite(at) || at > asOfAt) continue
        if (item.kind === "checkpoint") {
          cache.book = {}
          for (const side of ["bid", "ask"])
            for (const [index, level] of (item.book?.[`${side}s`] || []).entries()) {
              if (level?.price != null) cache.book[`${side}_price${index + 1}`] = level.price
              if (level?.size != null) cache.book[`${side}_size${index + 1}`] = level.size
            }
        }
        Object.assign(cache.book, item.data || {})
        const bid = Number(cache.book.bid_price1), ask = Number(cache.book.ask_price1)
        const bids = Array.from({ length: 5 }, (_, i) => Number(cache.book[`bid_size${i + 1}`]))
        const asks = Array.from({ length: 5 }, (_, i) => Number(cache.book[`ask_size${i + 1}`]))
        if (!(bid > 0 && ask > bid && bids.every((n) => Number.isFinite(n) && n >= 0) &&
          asks.every((n) => Number.isFinite(n) && n >= 0))) continue
        const bidQty = bids.reduce((sum, n) => sum + n, 0)
        const askQty = asks.reduce((sum, n) => sum + n, 0)
        if (bidQty + askQty <= 0) continue
        const minute = Math.floor(at / MINUTE_MS) * MINUTE_MS
        const bucket = cache.minutes.get(minute) || { count: 0, shareSum: 0 }
        bucket.count++
        bucket.shareSum += 100 * bidQty / (bidQty + askQty)
        cache.minutes.set(minute, bucket)
      }
    } finally {
      await handle.close()
    }
    return cache.minutes
  }

  async function depthFor(stock, date, asOfAt) {
    const key = `${date}|${stock}`
    const prior = inFlight.get(key)
    if (prior) await prior
    const task = loadDepth(stock, date, asOfAt)
    inFlight.set(key, task)
    try { return await task } finally {
      if (inFlight.get(key) === task) inFlight.delete(key)
    }
  }

  async function evaluate({ position, startedAt, candles, asOfAt = Date.now() }) {
    const option = optionUnderlying(position.symbol, knownStocks)
    if (!option) return null
    const side = optionUnderlyingSide(option.type, position.quantity)
    const base = { underlying: option.stock, optionType: option.type, underlyingSide: side }
    // Use the same broker-position percentage displayed in the Positions panel.
    const stopKey = `${position.symbol}|${position.productType}|${startedAt}|${position.averagePrice}`
    let premiumStop = premiumStops.get(stopKey)
    const premiumReturnPct = position.changePercent
    if (!premiumStop && Number.isFinite(premiumReturnPct) && premiumReturnPct <= -12) {
      premiumStop = { ...base, state: "SL_TRIGGERED", label: "SL -12% · option premium",
        reason: "POSITION_LOSS_12_PERCENT", signalAt: null, entryAt: startedAt ?? null,
        premiumReturnPct, observedAt: asOfAt }
      premiumStops.set(stopKey, premiumStop)
    }
    if (!Number.isFinite(startedAt))
      return premiumStop || { ...base, state: "UNAVAILABLE", label: "Exit monitor needs entry time" }
    if (sessionDate(startedAt) !== sessionDate(asOfAt))
      return premiumStop || { ...base, state: "UNAVAILABLE", label: "Exit monitor requires today's entry" }
    const entryAt = Math.floor(startedAt / MINUTE_MS) * MINUTE_MS
    const rows = candles.map((row) => ({ at: Number(row.time) * 1000, close: Number(row.close) }))
      .filter((row) => Number.isFinite(row.at) && row.close > 0 && sessionDate(row.at) === sessionDate(startedAt))
    const entryCandle = rows.find((row) => row.at === entryAt)
    if (!entryCandle || entryAt + MINUTE_MS > asOfAt)
      return premiumStop || { ...base, state: "WAITING", label: `${option.stock} entry candle pending` }
    const buckets = await depthFor(option.stock, sessionDate(startedAt), asOfAt)
    const depthByMinute = new Map([...buckets].map(([at, bucket]) => [at, {
      bidSharePct: bucket.shareSum / bucket.count,
      askSharePct: 100 - bucket.shareSum / bucket.count,
    }]))
    const result = (side === "BUY" ? evaluateLongExit : evaluateShortExit)({
      candles: rows, depthByMinute, entryAt, entryPrice: entryCandle.close, asOfAt,
    })
    const signal = result.pendingSignal || result.signal
    if (signal || result.status === "EXIT") {
      const cashSignalAt = signal
        ? Date.parse(`${sessionDate(startedAt)}T${signal.candle}:00+05:30`) + MINUTE_MS
        : (result.exit?.at ?? Infinity) + MINUTE_MS
      if (premiumStop && premiumStop.observedAt <= cashSignalAt) return premiumStop
      const signalAt = signal?.candle || result.exit?.candle
      const reason = signal?.reason || result.exit?.reason
      return { ...base, state: "EXIT_TRIGGERED", label: `EXIT ${signalAt} · ${reason}`,
        signalAt, reason, entryAt, exitAt: result.exit?.at ?? null }
    }
    if (premiumStop) return premiumStop
    return { ...base, state: "ACTIVE", label: `${option.stock} ${side} exit monitor active`, entryAt }
  }

  return { evaluate, optionUnderlying: (symbol) => optionUnderlying(symbol, knownStocks) }
}
