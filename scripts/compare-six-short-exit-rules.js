import fs from "node:fs"
import path from "node:path"

const root = process.cwd()
const reportsDir = path.join(root, "reports")
const files = fs.readdirSync(reportsDir)
const cases = [
  ["2026-12-10", "MAZDOCK", "09:50"],
  ["2026-12-10", "CUMMINSIND", "09:30"],
  ["2026-12-10", "RVNL", "09:35"],
  ["2026-12-11", "GODREJCP", "10:10"],
  ["2026-12-11", "FORCEMOT", "10:00"],
  ["2026-12-14", "BANDHANBNK", "09:30"],
]
const input = cases.map(([date, symbol, entryTime]) => {
  const prefix = `${date}-${symbol}-${entryTime.replace(":", "")}-short-depth-exit-`
  const name = files.filter((file) => file.startsWith(prefix)).sort().at(-1)
  if (!name) throw new Error(`Missing minute report: ${prefix}`)
  const data = JSON.parse(fs.readFileSync(path.join(reportsDir, name), "utf8"))
  return { date, symbol, entryTime, entry: Number(data.estimatedSellFill), rows: data.rows, source: name }
})
const round = (x) => Number(x.toFixed(4))

function simulate(item, rule) {
  const { rows, entry } = item
  let lowClose = entry
  let signal = null
  let exitIndex = rows.length - 1
  for (let i = 0; i < rows.length - 1; i++) {
    const row = rows[i]
    lowClose = Math.min(lowClose, Number(row.close))
    if (row.time < rule.notBefore || 100 * (entry - lowClose) / entry < rule.armPct) continue
    if (Number(row.close) < lowClose * (1 + rule.reboundPct / 100)) continue
    if (rule.upCloses && (i < rule.upCloses || Array.from({ length: rule.upCloses }, (_, k) => i - k)
      .some((j) => Number(rows[j].close) <= Number(rows[j - 1].close)))) continue
    let bidShare = null
    if (rule.bidThreshold > 0) {
      if (i < 2) continue
      const depth = rows.slice(i - 2, i + 1)
      if (depth.some((sample) => !Number.isFinite(sample.bidShare))) continue
      bidShare = depth.reduce((sum, sample) => sum + sample.bidShare, 0) / 3
      if (bidShare < rule.bidThreshold) continue
    }
    signal = { minute: row.time, close: row.close, lowClose: round(lowClose),
      reboundPct: round(100 * (Number(row.close) - lowClose) / lowClose), bidSharePct: bidShare === null ? null : round(bidShare) }
    exitIndex = i + 1
    break
  }
  const exit = rows[exitIndex]
  const maxAdverse = Math.max(0, ...rows.slice(1, exitIndex + 1).map((row) => 100 * (Number(row.high) - entry) / entry))
  return { date: item.date, symbol: item.symbol, entryTime: item.entryTime, entryPrice: entry,
    signal, exitTime: exit.time, exitPrice: exit.close,
    returnPct: round(100 * (entry - Number(exit.close)) / entry), maxAdversePct: round(maxAdverse) }
}

function simulateProfitTrail(item, rule) {
  const { rows, entry } = item
  let lowClose = entry
  let signal = null
  let exitIndex = rows.length - 1
  for (let i = 0; i < rows.length - 1; i++) {
    const row = rows[i]
    lowClose = Math.min(lowClose, Number(row.close))
    const maxProfitPct = 100 * (entry - lowClose) / entry
    const currentProfitPct = 100 * (entry - Number(row.close)) / entry
    if (row.time < rule.notBefore || maxProfitPct < 1 ||
      currentProfitPct > maxProfitPct * (1 - rule.givebackFraction)) continue
    let bidShare = null
    if (rule.bidThreshold > 0) {
      if (i < 2) continue
      const depth = rows.slice(i - 2, i + 1)
      if (depth.some((sample) => !Number.isFinite(sample.bidShare))) continue
      bidShare = depth.reduce((sum, sample) => sum + sample.bidShare, 0) / 3
      if (bidShare < rule.bidThreshold) continue
    }
    signal = { minute: row.time, maxProfitPct: round(maxProfitPct), currentProfitPct: round(currentProfitPct),
      bidSharePct: bidShare === null ? null : round(bidShare) }
    exitIndex = i + 1
    break
  }
  const exit = rows[exitIndex]
  const maxAdverse = Math.max(0, ...rows.slice(1, exitIndex + 1).map((row) => 100 * (Number(row.high) - entry) / entry))
  return { date: item.date, symbol: item.symbol, entryTime: item.entryTime, entryPrice: entry,
    signal, exitTime: exit.time, exitPrice: exit.close,
    returnPct: round(100 * (entry - Number(exit.close)) / entry), maxAdversePct: round(maxAdverse) }
}

function simulateHybrid(item) {
  const { rows, entry } = item
  let lowClose = entry
  let signal = null
  let exitIndex = rows.length - 1
  for (let i = 1; i < rows.length - 1; i++) {
    const row = rows[i]
    lowClose = Math.min(lowClose, Number(row.close))
    const currentClose = Number(row.close)
    let reason = null
    let bidShare = null
    if (currentClose >= entry * 1.005) reason = "0.5% adverse close stop"
    else if (row.time < "11:30") {
      if (i >= 2) {
        const depth = rows.slice(i - 2, i + 1)
        if (depth.every((sample) => Number.isFinite(sample.bidShare)))
          bidShare = depth.reduce((sum, sample) => sum + sample.bidShare, 0) / 3
      }
      if (100 * (entry - lowClose) / entry >= 0.5 &&
        currentClose >= lowClose * 1.004 &&
        currentClose > Number(rows[i - 1].close) && Number(rows[i - 1].close) > Number(rows[i - 2]?.close) &&
        bidShare >= 75) reason = "strong early reversal"
    } else if (100 * (entry - lowClose) / entry >= 1 &&
      currentClose >= lowClose * 1.0015 && currentClose > Number(rows[i - 1].close))
      reason = "late 0.15% rebound"
    if (!reason) continue
    signal = { minute: row.time, reason, close: currentClose, lowClose: round(lowClose),
      bidSharePct: bidShare === null ? null : round(bidShare) }
    exitIndex = i + 1
    break
  }
  const exit = rows[exitIndex]
  const maxAdverse = Math.max(0, ...rows.slice(1, exitIndex + 1).map((row) => 100 * (Number(row.high) - entry) / entry))
  return { date: item.date, symbol: item.symbol, entryTime: item.entryTime, entryPrice: entry,
    signal, exitTime: exit.time, exitPrice: exit.close,
    returnPct: round(100 * (entry - Number(exit.close)) / entry), maxAdversePct: round(maxAdverse) }
}

function summarize(trades) {
  const total = round(trades.reduce((sum, trade) => sum + trade.returnPct, 0))
  const dayTotals = [...new Set(trades.map((trade) => trade.date))].map((date) => ({ date,
    totalReturnPct: round(trades.filter((trade) => trade.date === date).reduce((sum, trade) => sum + trade.returnPct, 0)) }))
  return { tradeCount: trades.length, winRatePct: round(100 * trades.filter((trade) => trade.returnPct > 0).length / trades.length),
    averageReturnPct: round(total / trades.length), totalReturnPct: total,
    maxAdverseExcursionPct: round(Math.max(...trades.map((trade) => trade.maxAdversePct))),
    worstDay: dayTotals.reduce((worst, day) => day.totalReturnPct < worst.totalReturnPct ? day : worst), dayTotals }
}

function fixed(time) {
  const trades = input.map((item) => {
    const i = item.rows.findIndex((row) => row.time === time)
    const exitIndex = i < 0 && time === "15:29" ? item.rows.length - 1 : i
    if (exitIndex < 0) throw new Error(`Missing ${time} candle for ${item.symbol}`)
    const exit = item.rows[exitIndex]
    return { date: item.date, symbol: item.symbol, entryTime: item.entryTime, entryPrice: item.entry,
      signal: null, exitTime: exit.time, exitPrice: exit.close,
      returnPct: round(100 * (item.entry - Number(exit.close)) / item.entry),
      maxAdversePct: round(Math.max(0, ...item.rows.slice(1, exitIndex + 1).map((row) => 100 * (Number(row.high) - item.entry) / item.entry))) }
  })
  return { time, trades, summary: summarize(trades) }
}

const rules = []
for (const armPct of [0, 0.5, 1, 1.5, 2])
  for (const reboundPct of [0.15, 0.2, 0.3, 0.4, 0.5, 0.6, 0.8])
    for (const bidThreshold of [0, 55, 60, 65, 70, 75, 80])
      for (const upCloses of [0, 1, 2])
        for (const notBefore of ["09:30", "10:30", "11:30", "12:00", "12:30"])
          rules.push({ armPct, reboundPct, bidThreshold, upCloses, notBefore })

const results = rules.map((rule) => {
  const trades = input.map((item) => simulate(item, rule))
  return { rule, trades, summary: summarize(trades) }
})
results.sort((a, b) => b.summary.totalReturnPct - a.summary.totalReturnPct ||
  b.summary.winRatePct - a.summary.winRatePct || a.rule.bidThreshold - b.rule.bidThreshold)

const dates = [...new Set(input.map((item) => item.date))]
const leaveDateOut = dates.map((heldOutDate) => {
  const train = results.map((result) => ({ rule: result.rule,
    train: result.trades.filter((trade) => trade.date !== heldOutDate),
    heldOut: result.trades.filter((trade) => trade.date === heldOutDate) }))
  train.sort((a, b) => summarize(b.train).totalReturnPct - summarize(a.train).totalReturnPct ||
    b.rule.bidThreshold - a.rule.bidThreshold || a.rule.reboundPct - b.rule.reboundPct)
  const picked = train[0]
  return { heldOutDate, rule: picked.rule, trainSummary: summarize(picked.train), heldOutTrades: picked.heldOut,
    heldOutSummary: summarize(picked.heldOut) }
})

const profitTrailResults = []
for (const givebackFraction of [0.1, 0.15, 0.2, 0.25, 0.3, 0.4])
  for (const notBefore of ["11:30", "12:00", "12:30"])
    for (const bidThreshold of [0, 55, 65, 70]) {
      const rule = { givebackFraction, notBefore, bidThreshold }
      const trades = input.map((item) => simulateProfitTrail(item, rule))
      profitTrailResults.push({ rule, trades, summary: summarize(trades) })
    }
profitTrailResults.sort((a, b) => b.summary.totalReturnPct - a.summary.totalReturnPct)

const output = { inputs: input.map(({ date, symbol, entryTime, entry, source }) => ({ date, symbol, entryTime, estimatedEntryPrice: entry, source })),
  method: "Gross short returns. Signals use completed one-minute candles and depth only through the signal minute; exits at the next completed candle close, or 15:29 if no signal. Rules were selected on these six trades and are in-sample.",
  fixed: ["11:30", "12:00", "12:30", "13:00", "14:00", "15:29"].map(fixed),
  ruleCount: rules.length, topRules: results.slice(0, 50),
  startRule: results.find((item) => item.rule.armPct === 0 && item.rule.reboundPct === 0.15 &&
    item.rule.bidThreshold === 0 && item.rule.upCloses === 1 && item.rule.notBefore === "09:30"),
  previousRule: results.find((item) => item.rule.armPct === 1 && item.rule.reboundPct === 0.15 &&
    item.rule.bidThreshold === 0 && item.rule.upCloses === 1 && item.rule.notBefore === "11:30"),
  immediateHybrid: (() => { const trades = input.map(simulateHybrid); return { trades, summary: summarize(trades) } })(),
  referenceRules: [0, 55, 60, 65, 70, 75, 80].map((threshold) =>
    results.find((item) => item.rule.armPct === 1 && item.rule.reboundPct === 0.15 &&
      item.rule.upCloses === 1 && item.rule.notBefore === "11:30" && item.rule.bidThreshold === threshold)),
  bestDepthRules: [55, 60, 65, 70, 75, 80].map((threshold) => results.find((item) => item.rule.bidThreshold === threshold)),
  leaveDateOut,
  profitTrailRuleCount: profitTrailResults.length, topProfitTrailRules: profitTrailResults.slice(0, 30) }
const file = path.join(reportsDir, `2026-12-10-11-14-six-short-exit-rules-${Date.now()}.json`)
fs.writeFileSync(file, JSON.stringify(output, null, 2) + "\n", { flag: "wx" })
console.log(JSON.stringify({ output: file, fixed: output.fixed.map(({ time, summary }) => ({ time, summary })),
  topRules: output.topRules.slice(0, 10).map(({ rule, summary, trades }) => ({ rule, summary,
    exits: trades.map((trade) => `${trade.symbol}:${trade.exitTime}`) })),
  topProfitTrailRules: output.topProfitTrailRules.slice(0, 10).map(({ rule, summary, trades }) => ({ rule, summary,
    exits: trades.map((trade) => `${trade.symbol}:${trade.exitTime}`) })),
  bestDepthRules: output.bestDepthRules.map(({ rule, summary }) => ({ rule, summary })),
  startRule: output.startRule,
  previousRule: output.previousRule,
  immediateHybrid: output.immediateHybrid,
  referenceRules: output.referenceRules.map(({ rule, summary }) => ({ bidThreshold: rule.bidThreshold, summary })),
  leaveDateOut: output.leaveDateOut }, null, 2))
