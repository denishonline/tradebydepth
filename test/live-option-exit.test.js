import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createLiveOptionExitMonitor, optionUnderlying, optionUnderlyingSide } from "../ui/live-option-exit.js"

const startedAt = Date.parse("2026-12-30T09:45:00+05:30")
const asOfAt = startedAt + 60_000
const base = { symbol: "NSE:ASTRAL27JAN1120PE", quantity: 425, productType: "INTRADAY", averagePrice: 100 }

test("recognizes option positions without changing underlying mapping", () => {
  assert.deepEqual(optionUnderlying(base.symbol, ["ASTRAL"]), { stock: "ASTRAL", type: "PE" })
  assert.equal(optionUnderlyingSide("PE", 1), "SELL")
})

test("initial 10% premium stop latches after a quote recovers", async () => {
  const monitor = createLiveOptionExitMonitor({ stocks: ["ASTRAL"] })
  const active = await monitor.evaluate({ position: { ...base, lastPrice: 95 }, startedAt, asOfAt })
  assert.equal(active.state, "ACTIVE")
  assert.equal(active.stopPrice, 90)
  const signal = await monitor.evaluate({ position: { ...base, lastPrice: 89 }, startedAt, asOfAt: asOfAt + 1000 })
  assert.equal(signal.reason, "PREMIUM_STOP_10_PERCENT")
  const recovered = await monitor.evaluate({ position: { ...base, lastPrice: 102 }, startedAt, asOfAt: asOfAt + 2000 })
  assert.deepEqual(recovered, signal)
})

test("arms at 5%, trails 8% from observed peak, and survives restart", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "option-stop-"))
  try {
    const stateFile = path.join(dir, "state.json")
    const first = createLiveOptionExitMonitor({ stocks: ["ASTRAL"], stateFile })
    const armed = await first.evaluate({ position: { ...base, lastPrice: 105 }, startedAt, asOfAt })
    assert.equal(armed.armed, true)
    assert.equal(armed.stopPrice, 100)
    await first.evaluate({ position: { ...base, lastPrice: 125 }, startedAt, asOfAt: asOfAt + 1000 })
    const restarted = createLiveOptionExitMonitor({ stocks: ["ASTRAL"], stateFile })
    const signal = await restarted.evaluate({ position: { ...base, lastPrice: 114 }, startedAt, asOfAt: asOfAt + 2000 })
    assert.equal(signal.reason, "PREMIUM_TRAIL_8_PERCENT")
    assert.equal(signal.stopPrice, 115)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test("does not arm after 30 minutes without a 5% gain", async () => {
  const monitor = createLiveOptionExitMonitor({ stocks: ["ASTRAL"] })
  const before = await monitor.evaluate({ position: { ...base, lastPrice: 102 }, startedAt, asOfAt: startedAt + 29 * 60_000 })
  assert.equal(before.armed, false)
  assert.equal(before.stopPrice, 90)
  const after = await monitor.evaluate({ position: { ...base, lastPrice: 102 }, startedAt, asOfAt: startedAt + 30 * 60_000 })
  assert.equal(after.armed, false)
  assert.equal(after.stopPrice, 90)
})

test("5% gain arms the trail even without a known entry time", async () => {
  const monitor = createLiveOptionExitMonitor({ stocks: ["ASTRAL"] })
  const status = await monitor.evaluate({ position: { ...base, lastPrice: 105 }, startedAt: null, asOfAt: startedAt + 60 * 60_000 })
  assert.equal(status.armed, true)
})

test("ignores old time-armed state while keeping the observed peak", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "option-stop-"))
  try {
    const stateFile = path.join(dir, "state.json")
    const date = new Date((startedAt + 31 * 60_000) + 330 * 60_000).toISOString().slice(0, 10)
    const key = `${date}|${base.symbol}|${base.productType}|${startedAt}|${base.quantity}|${base.averagePrice}`
    await writeFile(stateFile, JSON.stringify({ [key]: {
      peak: 102, armed: true, trigger: { state: "SL_TRIGGERED", reason: "PREMIUM_TRAIL_8_PERCENT" },
    } }))
    const monitor = createLiveOptionExitMonitor({ stocks: ["ASTRAL"], stateFile })
    const status = await monitor.evaluate({ position: { ...base, lastPrice: 101 }, startedAt, asOfAt: startedAt + 31 * 60_000 })
    assert.equal(status.armed, false)
    assert.equal(status.state, "ACTIVE")
    assert.equal(status.peakPrice, 102)
    assert.equal(status.stopPrice, 90)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test("does not apply bought-option premium rules to short options", async () => {
  const monitor = createLiveOptionExitMonitor({ stocks: ["ASTRAL"] })
  const status = await monitor.evaluate({ position: { ...base, quantity: -425, lastPrice: 110 }, startedAt, asOfAt })
  assert.equal(status.state, "UNAVAILABLE")
})
