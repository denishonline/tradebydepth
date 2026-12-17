import fs from "node:fs"
import path from "node:path"

const [date, ...pairs] = process.argv.slice(2)
if (!date || pairs.length < 2 || pairs.length % 2) throw new Error("Usage: node scripts/apply-midday-depth-exit.js YYYY-MM-DD SYMBOL ENTRY_TIME [SYMBOL ENTRY_TIME ...]")
const root = process.cwd()
const reportDir = path.join(root, "reports")
const files = fs.readdirSync(reportDir)
const round = (n) => Number(n.toFixed(4))
const inputs = []
for (let i = 0; i < pairs.length; i += 2) {
  const symbol = pairs[i].replace(/^NSE:/, "").replace(/-EQ$/, "")
  const entryTime = pairs[i + 1]
  const prefix = `${date}-${symbol}-${entryTime.replace(":", "")}-short-depth-exit-`
  const name = files.filter((file) => file.startsWith(prefix)).sort().at(-1)
  if (!name) throw new Error(`Missing minute report: ${symbol} ${entryTime}`)
  inputs.push(JSON.parse(fs.readFileSync(path.join(reportDir, name), "utf8")))
}

function trade(input, mode) {
  const rows = input.rows
  const entry = Number(input.estimatedSellFill)
  let lowClose = entry
  let signal = null
  let exitIndex = rows.length - 1
  for (let i = 0; i < rows.length - 1; i++) {
    const row = rows[i]
    lowClose = Math.min(lowClose, Number(row.close))
    if (mode !== "rule") {
      if (row.time === mode) { exitIndex = i; break }
      continue
    }
    if (row.time < "12:30" || i < 3 || 100 * (entry - lowClose) / entry < 1) continue
    const depth = rows.slice(i - 2, i + 1)
    if (depth.some((item) => !Number.isFinite(item.bidShare))) continue
    const averageBidShare = depth.reduce((sum, item) => sum + item.bidShare, 0) / 3
    const reboundPct = 100 * (Number(row.close) - lowClose) / lowClose
    if (reboundPct < 0.4 || averageBidShare < 70) continue
    signal = { minute: row.time, lowClose, reboundPct: round(reboundPct), averageBidSharePct: round(averageBidShare) }
    exitIndex = i + 1
    break
  }
  const exit = rows[exitIndex]
  const maxAdversePct = Math.max(0, ...rows.slice(1, exitIndex + 1).map((row) => 100 * (Number(row.high) - entry) / entry))
  return { symbol: input.symbol, entryTime: rows[0].time, estimatedEntryPrice: entry, signal, exitTime: exit.time,
    exitPrice: exit.close, returnPct: round(100 * (entry - Number(exit.close)) / entry),
    maxAdverseExcursionPct: round(maxAdversePct), hindsightLow: input.low }
}

function result(mode) {
  const trades = inputs.map((input) => trade(input, mode))
  const total = round(trades.reduce((sum, item) => sum + item.returnPct, 0))
  return { trades, summary: { tradeCount: trades.length,
    winRatePct: round(100 * trades.filter((item) => item.returnPct > 0).length / trades.length),
    averageReturnPct: round(total / trades.length), totalReturnPct: total,
    maxAdverseExcursionPct: round(Math.max(...trades.map((item) => item.maxAdverseExcursionPct))),
    worstDay: { date, totalReturnPct: total } } }
}

const output = { date, rule: "After 1% short profit, no signal before 12:30. At a completed one-minute candle, require close at least 0.4% above the lowest completed close since entry and mean five-level bid share at least 70% over the last three completed minutes. Buy to cover at next completed candle close; if no signal, use 15:29 close.",
  assumption: "Sell entry at supplied minute close; gross equal-notional returns, candle-close fills, no fees/slippage", proposed: result("rule"), fixed1230: result("12:30"), fixed1529: result("15:29") }
const file = path.join(reportDir, `${date}-midday-depth-exit-${inputs.map((x) => x.symbol).join("-")}-${Date.now()}.json`)
fs.writeFileSync(file, JSON.stringify(output, null, 2) + "\n", { flag: "wx" })
console.log(JSON.stringify({ ...output, output: file }, null, 2))
