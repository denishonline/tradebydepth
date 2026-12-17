import assert from "node:assert/strict"
import { test } from "node:test"
import { appendFile, mkdtemp, mkdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createLiveOptionExitMonitor, optionUnderlying, optionUnderlyingSide } from "../ui/live-option-exit.js"

const MINUTE = 60_000
const entryAt = Date.parse("2026-12-14T09:45:00+05:30")

test("maps CE and PE positions to the underlying cash direction", () => {
  const stocks = ["TVS", "TVSMOTOR", "BANDHANBNK"]
  assert.deepEqual(optionUnderlying("NSE:TVSMOTOR26DEC4350CE", stocks), { stock: "TVSMOTOR", type: "CE" })
  assert.deepEqual(optionUnderlying("BANDHANBNK26DEC160PE", stocks), { stock: "BANDHANBNK", type: "PE" })
  assert.equal(optionUnderlying("TVSMOTOR-EQ", stocks), null)
  assert.equal(optionUnderlyingSide("CE", 1), "BUY")
  assert.equal(optionUnderlyingSide("PE", 1), "SELL")
  assert.equal(optionUnderlyingSide("CE", -1), "SELL")
  assert.equal(optionUnderlyingSide("PE", -1), "BUY")
})

test("option premium SL takes precedence even before the entry candle is available", async () => {
  const monitor = createLiveOptionExitMonitor({ directory: "unused", stocks: ["TVSMOTOR"] })
  const status = await monitor.evaluate({ position: {
    symbol: "NSE:TVSMOTOR26DEC4350CE", quantity: 1,
    averagePrice: 100, lastPrice: 95, changePercent: -12,
  }, startedAt: entryAt, candles: [], asOfAt: entryAt + 10_000 })
  assert.equal(status.state, "SL_TRIGGERED")
  assert.equal(status.premiumReturnPct, -12)
  const recovered = await monitor.evaluate({ position: {
    symbol: "NSE:TVSMOTOR26DEC4350CE", quantity: 1,
    averagePrice: 100, lastPrice: 95, changePercent: -5,
  }, startedAt: entryAt, candles: [], asOfAt: entryAt + 20_000 })
  assert.equal(recovered.state, "SL_TRIGGERED")
})

test("an earlier cash exit remains ahead of a later option premium stop", async () => {
  const monitor = createLiveOptionExitMonitor({ directory: "unused", stocks: ["BANDHANBNK"] })
  const candles = [100, 98, 98.2, 98.3].map((close, i) => ({
    time: (entryAt + i * MINUTE) / 1000, close,
  }))
  const result = await monitor.evaluate({ position: {
    symbol: "NSE:BANDHANBNK26DEC160PE", quantity: 1,
    averagePrice: 100, lastPrice: 88, changePercent: -12,
  }, startedAt: entryAt, candles, asOfAt: entryAt + 4 * MINUTE })
  assert.equal(result.state, "EXIT_TRIGGERED")
  assert.equal(result.reason, "PROFIT_REBOUND")
})

test("live option monitor uses completed cash candles and incremental stock depth", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "live-option-exit-"))
  try {
    const stock = "BANDHANBNK"
    const stockDirectory = path.join(directory, "2026-12-14", stock)
    await mkdir(stockDirectory, { recursive: true })
    const file = path.join(stockDirectory, `${stock}.jsonl`)
    const record = (minute) => JSON.stringify({
      kind: minute === 2 ? "checkpoint" : "update",
      receivedAt: new Date(entryAt + minute * MINUTE + 20_000).toISOString(),
      data: { bid_price1: 99 },
      ...(minute === 2 ? { book: {
        bids: Array.from({ length: 5 }, () => ({ price: 99, size: 80 })),
        asks: Array.from({ length: 5 }, () => ({ price: 100, size: 20 })),
      } } : {}),
    })
    await appendFile(file, `${record(2)}\n${record(3)}\n`)
    const monitor = createLiveOptionExitMonitor({ directory, stocks: [stock] })
    const position = { symbol: "NSE:BANDHANBNK26DEC160PE", quantity: 100 }
    const prices = [100, 99.4, 99.4, 99.6, 99.8, 99.9]
    const candles = prices.map((close, i) => ({ time: (entryAt + i * MINUTE) / 1000, close }))
    const before = await monitor.evaluate({ position, startedAt: entryAt, candles, asOfAt: entryAt + 4 * MINUTE })
    assert.equal(before.state, "ACTIVE")
    await appendFile(file, `${record(4)}\n`)
    const signal = await monitor.evaluate({ position, startedAt: entryAt, candles, asOfAt: entryAt + 5 * MINUTE })
    assert.equal(signal.state, "EXIT_TRIGGERED")
    assert.equal(signal.reason, "DEPTH_REVERSAL")
    assert.equal(signal.signalAt, "09:49")
    assert.equal(signal.exitAt, null)
    const completed = await monitor.evaluate({ position, startedAt: entryAt, candles, asOfAt: entryAt + 6 * MINUTE })
    assert.equal(completed.exitAt, entryAt + 5 * MINUTE)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
