#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"

const date = process.argv[2] || "2026-12-21"
const root = process.cwd()
const rows = fs.readFileSync(path.join(root, "db", "candles", "NIFTY50.jsonl"), "utf8")
  .split(/\r?\n/).filter(Boolean).map(JSON.parse).sort((a, b) => a.time - b.time)
const ist = t => new Date(t * 1000 + 330 * 60_000)
const clock = t => ist(t).toISOString().slice(11, 16)
const day = t => ist(t).toISOString().slice(0, 10)
const ema = (values, period) => {
  const alpha = 2 / (period + 1)
  let value = values[0]
  return values.map((x, i) => i ? (value += alpha * (x - value)) : value)
}
const closes = rows.map(x => Number(x.close))
const fast = ema(closes, 12), slow = ema(closes, 26)
const line = fast.map((x, i) => x - slow[i])
const signal = ema(line, 9)
const all = rows.map((x, i) => ({ ...x, macd: line[i], signal: signal[i], histogram: line[i] - signal[i] }))
const window = all.filter(x => day(x.time) === date && clock(x.time) >= "09:15" && clock(x.time) <= "10:30")
if (!window.length) throw new Error(`No NIFTY50 candles found for ${date} 09:15-10:30 IST`)
const color = x => x.histogram >= 0 ? "GREEN" : "RED"
const intervals = []
for (const candle of window) {
  const c = color(candle), last = intervals.at(-1)
  if (!last || last.color !== c) intervals.push({ color: c, from: clock(candle.time), to: clock(candle.time), candles: 1 })
  else { last.to = clock(candle.time); last.candles++ }
}
const report = { date, timezone: "Asia/Kolkata", window: "09:15-10:30", method: "MACD(12,26,9); histogram = MACD line - signal line; GREEN >= 0, RED < 0", candles: window.length, intervals, values: window.map(x => ({ time: clock(x.time), histogram: +x.histogram.toFixed(6), macd: +x.macd.toFixed(6), signal: +x.signal.toFixed(6) })) }
let n = 1, file
do { file = path.join(root, "reports", `${date}-nifty50-macd-0915-1030${n === 1 ? "" : `-${n}`}.json`); n++ } while (fs.existsSync(file))
fs.writeFileSync(file, JSON.stringify(report, null, 2) + "\n", { flag: "wx" })
console.log(JSON.stringify({ file, date, candles: window.length, intervals }, null, 2))
