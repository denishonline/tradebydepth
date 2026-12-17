import test from "node:test"
import assert from "node:assert/strict"
import { evaluateShortExit, evaluateLongExit, evaluateOptionPremiumStop,
  optionPremiumReturnPct } from "../scripts/short-exit-rules.js"

const at = (time) => Date.parse(`2026-12-10T${time}:00+05:30`)
const candle = (time, close) => ({ at: at(time), close, high: close })
const run = (candles, cutoff, depthByMinute = new Map()) => evaluateShortExit({
  candles, depthByMinute, entryAt: at("09:30"), entryPrice: 100, asOfAt: at(cutoff),
})
const runLong = (candles, cutoff, depthByMinute = new Map()) => evaluateLongExit({
  candles, depthByMinute, entryAt: at("09:30"), entryPrice: 100, asOfAt: at(cutoff),
})

test("adverse close can signal from the first completed candle after entry", () => {
  const rows = [candle("09:30", 100), candle("09:31", 100.6), candle("09:32", 100.7)]
  const result = run(rows, "09:33")
  assert.equal(result.signal.reason, "ADVERSE_CLOSE")
  assert.equal(result.exit.candle, "09:32")
})

test("depth reversal needs sustained bids and two rising completed closes", () => {
  const rows = [candle("09:30", 100), candle("09:31", 99.4), candle("09:32", 99.5),
    candle("09:33", 99.8), candle("09:34", 99.9)]
  const depth = new Map(["09:31", "09:32", "09:33"].map((time) => [at(time), { bidSharePct: 80 }]))
  assert.equal(run(rows, "09:34", depth).status, "SIGNAL_PENDING_NEXT_CANDLE")
  const result = run(rows, "09:35", depth)
  assert.equal(result.signal.reason, "DEPTH_REVERSAL")
  assert.equal(result.exit.candle, "09:34")
  assert.equal(run(rows, "09:35").status, "NO_EXIT_YET")
})

test("profit rebound can trigger before 11:30 after the position entry", () => {
  const rows = [candle("10:10", 100), candle("10:11", 98), candle("10:12", 98.2),
    candle("10:13", 98.3)]
  const evaluate = (cutoff) => evaluateShortExit({ candles: rows, depthByMinute: new Map(),
    entryAt: at("10:10"), entryPrice: 100, asOfAt: at(cutoff) })
  assert.equal(evaluate("10:13").status, "SIGNAL_PENDING_NEXT_CANDLE")
  const result = evaluate("10:14")
  assert.equal(result.signal.reason, "PROFIT_REBOUND")
  assert.equal(result.signal.candle, "10:12")
  assert.equal(result.exit.candle, "10:13")
})

test("profit rebound waits for 1.5% favorable movement without a clock gate", () => {
  const rows = [candle("10:10", 100), candle("10:11", 98.9), candle("10:12", 99.1),
    candle("10:13", 98.4), candle("10:14", 98.6), candle("10:15", 98.7)]
  const evaluate = (cutoff) => evaluateShortExit({ candles: rows, depthByMinute: new Map(),
    entryAt: at("10:10"), entryPrice: 100, asOfAt: at(cutoff) })
  assert.equal(evaluate("10:13").status, "NO_EXIT_YET")
  const result = evaluate("10:16")
  assert.equal(result.signal.candle, "10:14")
  assert.equal(result.exit.candle, "10:15")
})

test("session fallback waits until market close", () => {
  const rows = [candle("09:30", 100), candle("15:28", 99), candle("15:29", 98.9)]
  assert.equal(run(rows, "15:29").status, "NO_EXIT_YET")
  const result = run(rows, "15:30")
  assert.equal(result.exit.reason, "SESSION_END")
  assert.equal(result.exit.candle, "15:29")
})

test("BUY adverse close mirrors the SELL stop below entry", () => {
  const rows = [candle("09:30", 100), candle("09:31", 99.4), candle("09:32", 99.3)]
  const result = runLong(rows, "09:33")
  assert.equal(result.signal.reason, "ADVERSE_CLOSE")
  assert.equal(result.exit.candle, "09:32")
})

test("BUY depth reversal uses ask share and two falling closes", () => {
  const rows = [candle("09:30", 100), candle("09:31", 100.6), candle("09:32", 100.5),
    candle("09:33", 100.19), candle("09:34", 100.1)]
  const depth = new Map(["09:31", "09:32", "09:33"].map((time) => [at(time),
    { bidSharePct: 20, askSharePct: 80 }]))
  assert.equal(runLong(rows, "09:34", depth).status, "SIGNAL_PENDING_NEXT_CANDLE")
  const result = runLong(rows, "09:35", depth)
  assert.equal(result.signal.reason, "DEPTH_REVERSAL")
  assert.equal(result.exit.candle, "09:34")
  const wrongDepth = new Map(["09:31", "09:32", "09:33"].map((time) => [at(time),
    { bidSharePct: 80, askSharePct: 20 }]))
  assert.equal(runLong(rows, "09:35", wrongDepth).status, "NO_EXIT_YET")
})

test("BUY profit pullback can trigger from a 13:20 entry without depth", () => {
  const rows = [candle("13:20", 100), candle("13:21", 102), candle("13:22", 101.8),
    candle("13:23", 101.7)]
  const evaluate = (cutoff) => evaluateLongExit({ candles: rows, depthByMinute: new Map(),
    entryAt: at("13:20"), entryPrice: 100, asOfAt: at(cutoff) })
  assert.equal(evaluate("13:23").status, "SIGNAL_PENDING_NEXT_CANDLE")
  const result = evaluate("13:24")
  assert.equal(result.signal.reason, "PROFIT_PULLBACK")
  assert.equal(result.exit.candle, "13:23")
})

test("depth reversal is also available after 11:30", () => {
  const rows = [candle("13:20", 100), candle("13:21", 99.4), candle("13:22", 99.5),
    candle("13:23", 99.8), candle("13:24", 99.9)]
  const depthByMinute = new Map(["13:21", "13:22", "13:23"].map((time) =>
    [at(time), { bidSharePct: 80 }]))
  const result = evaluateShortExit({ candles: rows, depthByMinute,
    entryAt: at("13:20"), entryPrice: 100, asOfAt: at("13:25") })
  assert.equal(result.signal.reason, "DEPTH_REVERSAL")
  assert.equal(result.signal.candle, "13:23")
})

test("option premium -12% stop handles bought and sold contracts", () => {
  const bought = evaluateOptionPremiumStop({ candles: [candle("09:30", 100),
    candle("09:31", 91), candle("09:32", 88)], entryAt: at("09:30"),
    entryPrice: 100, side: "BUY", asOfAt: at("09:33") })
  assert.equal(bought.status, "SL_TRIGGERED")
  assert.equal(bought.stop.candle, "09:32")
  assert.equal(bought.stop.returnPct, -12)
  const sold = evaluateOptionPremiumStop({ candles: [candle("09:30", 100),
    candle("09:31", 112)], entryAt: at("09:30"), entryPrice: 100,
    side: "SELL", asOfAt: at("09:32") })
  assert.equal(sold.stop.returnPct, -12)
  assert.equal(optionPremiumReturnPct(100, 0, "BUY"), -100)
})
