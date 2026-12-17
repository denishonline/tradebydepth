import fs from "node:fs"
import path from "node:path"

const root = process.cwd()
const reportsDir = path.join(root, "reports")
const date = "2026-12-10"
const cases = [
  { symbol: "MAZDOCK", entryTime: "09:50", oldAsk: 1943 },
  { symbol: "CUMMINSIND", entryTime: "09:30", oldAsk: 4325.4 },
  { symbol: "RVNL", entryTime: "09:35", oldAsk: 189.26 },
]
const reportFiles = fs.readdirSync(reportsDir)
const inputs = cases.map((item) => {
  const prefix = `${date}-${item.symbol}-${item.entryTime.replace(":", "")}-short-depth-exit-`
  const file = reportFiles.filter((name) => name.startsWith(prefix)).sort().at(-1)
  if (!file) throw new Error(`Missing minute report for ${item.symbol}`)
  return { ...item, ...JSON.parse(fs.readFileSync(path.join(reportsDir, file), "utf8")) }
})
const round = (x) => Number(x.toFixed(4))

function simulate(input, reboundPct, bidThreshold, notBefore = "00:00") {
  const rows = input.rows
  const entry = Number(input.estimatedSellFill)
  let lowClose = entry
  let signal = null
  let exitIndex = rows.length - 1
  for (let i = 0; i < rows.length - 1; i++) {
    const row = rows[i]
    lowClose = Math.min(lowClose, Number(row.close))
    if (i < 3 || row.time < notBefore || 100 * (entry - lowClose) / entry < 1) continue
    const depth = rows.slice(i - 2, i + 1)
    if (depth.some((item) => !Number.isFinite(item.bidShare))) continue
    const bidShare = depth.reduce((sum, item) => sum + item.bidShare, 0) / 3
    const rebound = 100 * (Number(row.close) - lowClose) / lowClose
    if (rebound < reboundPct || bidShare < bidThreshold) continue
    signal = { minute: row.time, close: row.close, lowClose, reboundPct: round(rebound), threeMinuteBidSharePct: round(bidShare) }
    exitIndex = i + 1
    break
  }
  const exit = rows[exitIndex]
  const observed = rows.slice(1, exitIndex + 1)
  const maxAdversePct = Math.max(0, ...observed.map((row) => 100 * (Number(row.high) - entry) / entry))
  return { symbol: input.symbol, entryTime: input.entryTime, entry, signal, exitTime: exit.time, exitPrice: exit.close,
    returnPct: round(100 * (entry - Number(exit.close)) / entry), maxAdversePct: round(maxAdversePct),
    hindsightLowTime: input.low.time, hindsightLowPrice: input.low.price }
}

const results = []
for (const reboundPct of [0.2, 0.3, 0.4, 0.5, 0.6]) {
  for (const bidThreshold of [60, 65, 70, 75]) {
    const trades = inputs.map((input) => simulate(input, reboundPct, bidThreshold))
    const returns = trades.map((trade) => trade.returnPct)
    results.push({ reboundPct, bidThreshold, trades,
      summary: { tradeCount: trades.length, winRatePct: round(100 * returns.filter((value) => value > 0).length / trades.length),
        averageReturnPct: round(returns.reduce((a, b) => a + b, 0) / trades.length), totalReturnPct: round(returns.reduce((a, b) => a + b, 0)),
        maxAdverseExcursionPct: round(Math.max(...trades.map((trade) => trade.maxAdversePct))),
        worstDay: { date, totalReturnPct: round(returns.reduce((a, b) => a + b, 0)) } } })
  }
}
const middayGateResults = []
for (const reboundPct of [0.2, 0.3, 0.4, 0.5]) {
  for (const bidThreshold of [60, 65, 70, 75]) {
    const trades = inputs.map((input) => simulate(input, reboundPct, bidThreshold, "12:30"))
    const total = round(trades.reduce((sum, trade) => sum + trade.returnPct, 0))
    middayGateResults.push({ reboundPct, bidThreshold, trades,
      summary: { tradeCount: 3, winRatePct: round(100 * trades.filter((trade) => trade.returnPct > 0).length / 3),
        averageReturnPct: round(total / 3), totalReturnPct: total,
        maxAdverseExcursionPct: round(Math.max(...trades.map((trade) => trade.maxAdversePct))),
        worstDay: { date, totalReturnPct: total } } })
  }
}
const baselineTrades = inputs.map((input) => ({ symbol: input.symbol, returnPct: round(100 * (input.estimatedSellFill - input.oldAsk) / input.estimatedSellFill) }))
const fixedExits = ["12:30", "15:29"].map((time) => {
  const trades = inputs.map((input) => {
    const row = input.rows.find((item) => item.time === time)
    const exitIndex = input.rows.indexOf(row)
    const maxAdversePct = Math.max(0, ...input.rows.slice(1, exitIndex + 1).map((item) => 100 * (Number(item.high) - input.estimatedSellFill) / input.estimatedSellFill))
    return { symbol: input.symbol, exitTime: time, exitPrice: row.close,
      returnPct: round(100 * (input.estimatedSellFill - row.close) / input.estimatedSellFill), maxAdversePct: round(maxAdversePct) }
  })
  const total = round(trades.reduce((sum, trade) => sum + trade.returnPct, 0))
  return { time, trades, summary: { tradeCount: 3, winRatePct: 100, averageReturnPct: round(total / 3), totalReturnPct: total,
    maxAdverseExcursionPct: round(Math.max(...trades.map((trade) => trade.maxAdversePct))), worstDay: { date, totalReturnPct: total } } }
})
const result = { date, method: "Completed one-minute candles; arm at 1% short profit; track lowest completed close; when close rebounds by threshold and last three completed minutes average bid share exceeds threshold, buy to cover at next completed candle close; otherwise exit at last candle close. Signals use no future candles or depth.", baseline: { method: "Prior immediate best-ask depth exits, indicative", trades: baselineTrades }, fixedExits, results, middayGateResults }
const output = path.join(reportsDir, `${date}-three-shorts-exit-rule-comparison-${Date.now()}.json`)
fs.writeFileSync(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" })
console.log(JSON.stringify({ output, baseline: result.baseline, grid: results.map(({ reboundPct, bidThreshold, trades, summary }) => ({ reboundPct, bidThreshold, exits: trades.map((trade) => `${trade.symbol}:${trade.exitTime}${trade.signal ? "" : "(EOD)"}`), totalReturnPct: summary.totalReturnPct, averageReturnPct: summary.averageReturnPct })) }, null, 2))
