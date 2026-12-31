import { readFileSync, writeFileSync, renameSync } from "node:fs"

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

export function createLiveOptionExitMonitor({ stocks, stateFile } = {}) {
  const knownStocks = [...stocks].map(stock => stock.toUpperCase())
  let saved = {}
  if (stateFile) {
    try { saved = JSON.parse(readFileSync(stateFile, "utf8")) } catch (error) {
      if (error.code !== "ENOENT") console.error("Option stop state unavailable:", error.message)
    }
  }
  const states = new Map(Object.entries(saved))
  const save = () => {
    if (!stateFile) return
    const temporary = `${stateFile}.tmp`
    writeFileSync(temporary, JSON.stringify(Object.fromEntries(states)))
    renameSync(temporary, stateFile)
  }
  async function evaluate({ position, startedAt, asOfAt = Date.now() }) {
    const option = optionUnderlying(position.symbol, knownStocks)
    if (!option) return null
    const entry = Number(position.averagePrice), price = Number(position.lastPrice)
    const quantity = Number(position.quantity)
    if (!(entry > 0) || !(price > 0) || !Number.isFinite(quantity) || !quantity)
      return { state: "UNAVAILABLE", label: "Option stop needs broker entry and premium" }
    if (quantity < 0) return { state: "UNAVAILABLE", label: "Premium stop supports bought options only" }
    const date = new Date(asOfAt + 330 * 60_000).toISOString().slice(0, 10)
    const key = `${date}|${position.symbol}|${position.productType}|${startedAt ?? ""}|${quantity}|${entry}`
    const prior = states.get(key)
    const peak = Math.max(entry, Number(prior?.peak) || entry, price)
    const armed = peak / entry >= 1.05
    if (prior?.trigger && (prior.trigger.reason !== "PREMIUM_TRAIL_8_PERCENT" || armed)) return prior.trigger
    const stop = armed ? Math.max(entry, peak * .92) : entry * .9
    const observedPct = (price / entry - 1) * 100
    let trigger = null
    if (price <= stop) {
      const reason = armed ? "PREMIUM_TRAIL_8_PERCENT" : "PREMIUM_STOP_10_PERCENT"
      trigger = { state: "SL_TRIGGERED", reason, label: `${armed ? "TRAIL SL" : "SL"} · premium ₹${stop.toFixed(2)}`,
        stopPrice: stop, peakPrice: peak, premiumReturnPct: observedPct,
        observedPrice: price, observedAt: asOfAt, entryAt: startedAt ?? null }
    }
    if (!prior || prior.peak !== peak || prior.armed !== armed || trigger) {
      states.set(key, { peak, armed, trigger })
      save()
    }
    return trigger || { state: "ACTIVE", label: `${armed ? "Trail" : "Initial"} SL ₹${stop.toFixed(2)} · premium peak ₹${peak.toFixed(2)}`,
      stopPrice: stop, peakPrice: peak, armed, entryAt: startedAt ?? null }
  }
  return { evaluate, optionUnderlying: symbol => optionUnderlying(symbol, knownStocks) }
}
