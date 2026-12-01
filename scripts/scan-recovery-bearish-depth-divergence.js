import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"

const args = Object.fromEntries(process.argv.slice(2).map(token => {
  const [key, ...rest] = token.replace(/^--/, "").split("=")
  return [key, rest.join("=")]
}))
const date = args.date ?? "2026-11-30"
const cutoffs = (args.cutoffs ?? "09:20,09:25").split(",")
const symbols = (args.symbols ?? "").split(",").map(value => value.trim().toUpperCase().replace(/^NSE:/, "").replace(/-EQ$/, "")).filter(Boolean)
if (!symbols.length) throw new Error('Usage: node scripts/scan-recovery-bearish-depth-divergence.js --date=YYYY-MM-DD --symbols="NSE:AAA-EQ,NSE:BBB-EQ" [--cutoffs=09:20,09:25]')

const root = process.cwd()
const analyzer = path.join(root, "scripts", "analyze-stock-opening-five-sessions.js")
const round = (value, places = 3) => Number.isFinite(value) ? Number(value.toFixed(places)) : null
const pct = (a, b) => Number.isFinite(a) && Number.isFinite(b) && b !== 0 ? 100 * (a / b - 1) : null
const results = []

for (const symbol of symbols) {
  for (const cutoff of cutoffs) {
    try {
      execFileSync(process.execPath, [analyzer, symbol, date, "09:15", cutoff], { cwd: root, stdio: "pipe", maxBuffer: 20 * 1024 * 1024 })
      const reportFile = path.join(root, "reports", `${date}-${symbol.toLowerCase()}-0915-${cutoff.replace(":", "")}-five-session-opening-analysis.json`)
      const report = JSON.parse(fs.readFileSync(reportFile, "utf8"))
      const today = report.sessions.find(row => row.date === date)
      const candles = report.todayChronology?.candles ?? []
      const terminal = candles.slice(Math.floor(candles.length / 2))
      const terminalReturnPct = terminal.length ? pct(terminal.at(-1).close, terminal[0].open) : null
      const recoveryFromLowPct = pct(today.close, today.low)
      const strongRecovery = terminalReturnPct >= 0.15 && today.closeLocationPct >= 70 && recoveryFromLowPct >= 0.2
      const bearishDepthShift = today.lateMinusEarlyBidShare <= -3 && today.endBidShare < 50
      const priorVolumeMean = report.comparisons?.volume?.priorFiveMean
      const volumeMultiple = Number.isFinite(priorVolumeMean) && priorVolumeMean > 0 ? today.volume / priorVolumeMean : null
      const volumeExpansion = volumeMultiple > 2
      results.push({
        symbol: `NSE:${symbol}-EQ`, cutoff, match: strongRecovery && bearishDepthShift && volumeExpansion,
        strongRecovery, bearishDepthShift, volumeExpansion,
        terminalReturnPct: round(terminalReturnPct), recoveryFromLowPct: round(recoveryFromLowPct), closeLocationPct: today.closeLocationPct,
        meanBidShare: today.meanBidShare, endBidShare: today.endBidShare, lateMinusEarlyBidShare: today.lateMinusEarlyBidShare,
        volume: today.volume, priorFiveVolumeMean: priorVolumeMean, volumeMultiple: round(volumeMultiple, 2),
        candleCount: today.candleCount, depthMinutes: today.depthMinutes, firstDepth: today.firstDepth,
      })
    } catch (error) {
      results.push({ symbol: `NSE:${symbol}-EQ`, cutoff, match: null, error: String(error.stderr || error.message).trim().slice(0, 500) })
    }
  }
}

const output = path.join(root, "reports", `${date}-recovery-bearish-depth-divergence-0920-0925.json`)
const report = {
  date,
  definition: {
    strongRecovery: "Second-half candle return >= +0.15%, close in top 30% of window, and close >= 0.20% above window low.",
    bearishDepthShift: "Minute-normalized five-level bid share weakens by at least 3 percentage points from early to late window and ends below 50%.",
    volumeExpansion: "Today's volume before the cutoff is greater than 2x the previous five-session mean for the identical window.",
    match: "All three conditions are true using only completed candles before the cutoff.",
  },
  results,
}
fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n")
console.table(results.map(({ symbol, cutoff, match, terminalReturnPct, closeLocationPct, endBidShare, lateMinusEarlyBidShare, volumeMultiple, error }) => ({ symbol, cutoff, match, terminalReturnPct, closeLocationPct, endBidShare, lateMinusEarlyBidShare, volumeMultiple, error: error ? "ERROR" : "" })))
console.log(`Saved ${output}`)
