import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"

const args = Object.fromEntries(process.argv.slice(2).map(token => {
  const [key, ...rest] = token.replace(/^--/, "").split("=")
  return [key, rest.join("=")]
}))
const date = args.date ?? "2026-11-30"
const cutoff = args.cutoff ?? "09:35"
const occurrenceMode = args["occurrence-mode"] ?? "consuming-displayed-bids"
if (!["consuming-displayed-bids", "seller-pressure"].includes(occurrenceMode)) throw new Error("--occurrence-mode must be consuming-displayed-bids or seller-pressure")
const minOccurrences = Number(args["min-occurrences"] ?? 4)
const minVolumeMultiple = Number(args["min-volume-multiple"] ?? 2)
const symbols = (args.symbols ?? "").split(",").map(value => value.trim().toUpperCase().replace(/^NSE:/, "").replace(/-EQ$/, "")).filter(Boolean)
if (!symbols.length) throw new Error('Usage: node scripts/scan-seller-consuming-buyers.js --date=YYYY-MM-DD --cutoff=09:35 --symbols="NSE:AAA-EQ,NSE:BBB-EQ"')

const root = process.cwd()
const analyzer = path.join(root, "scripts", "analyze-stock-opening-five-sessions.js")
const round = (value, places = 3) => Number.isFinite(value) ? Number(value.toFixed(places)) : null
const toMinute = text => Number(text.slice(0, 2)) * 60 + Number(text.slice(3, 5))
const minuteText = value => `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`
const candleVolumes = new Map()

function loadCandleVolumes(symbol) {
  if (candleVolumes.has(symbol)) return candleVolumes.get(symbol)
  const byDate = new Map(), file = path.join(root, "db", "candles", `${symbol}.jsonl`)
  if (fs.existsSync(file)) for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue
    let raw
    try { raw = JSON.parse(line) } catch { continue }
    const shifted = new Date(Number(raw.time) * 1000 + 330 * 60_000)
    if (!Number.isFinite(shifted.getTime()) || !Number.isFinite(+raw.volume)) continue
    const day = shifted.toISOString().slice(0, 10), minute = shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
    const rows = byDate.get(day) ?? []
    rows.push({ minute, volume: +raw.volume }); byDate.set(day, rows)
  }
  candleVolumes.set(symbol, byDate)
  return byDate
}
const results = []

for (const symbol of symbols) {
  try {
    execFileSync(process.execPath, [analyzer, symbol, date, "09:15", cutoff], { cwd: root, stdio: "pipe", maxBuffer: 20 * 1024 * 1024 })
    const reportFile = path.join(root, "reports", `${date}-${symbol.toLowerCase()}-0915-${cutoff.replace(":", "")}-five-session-opening-analysis.json`)
    const report = JSON.parse(fs.readFileSync(reportFile, "utf8"))
    const today = report.sessions.find(row => row.date === date)
    const depth = new Map((report.todayChronology?.depthByMinute ?? []).map(row => [row.time, row]))
    const firstDepthMinute = today.firstDepth?.slice(0, 5)
    const firstDepthSecond = Number(today.firstDepth?.slice(6, 8))
    const incompleteDepthMinute = Number.isFinite(firstDepthSecond) && firstDepthSecond > 5 ? firstDepthMinute : null
    const sellerPressureOccurrences = (report.todayChronology?.candles ?? []).flatMap(candle => {
      const book = depth.get(candle.time)
      const returnPct = 100 * (candle.close / candle.open - 1)
      return returnPct <= -0.05
        ? [{ time: candle.time, returnPct: round(returnPct), bidShare: round(book?.bidShare), midpoint: round(book?.midpoint), depthClass: !book || candle.time === incompleteDepthMinute ? "depth-unavailable-or-partial" : book.bidShare >= 50 ? "consuming-displayed-bids" : "seller-dominant-book" }]
        : []
    })
    const consumingDisplayedBidOccurrences = sellerPressureOccurrences.filter(row => row.depthClass === "consuming-displayed-bids")
    const occurrences = occurrenceMode === "seller-pressure" ? sellerPressureOccurrences : consumingDisplayedBidOccurrences
    const occurrenceTimes = new Set(occurrences.map(row => row.time))
    const volumesByDate = loadCandleVolumes(symbol)
    const priorDates = (report.comparisonSessions ?? []).filter(day => day !== date)
    const startMinute = toMinute("09:15")
    let runningOccurrences = 0, signal = null
    for (const candle of report.todayChronology?.candles ?? []) {
      if (occurrenceTimes.has(candle.time)) runningOccurrences++
      const currentMinute = toMinute(candle.time)
      const cumulative = day => (volumesByDate.get(day) ?? []).filter(row => row.minute >= startMinute && row.minute <= currentMinute).reduce((sum, row) => sum + row.volume, 0)
      const todayCumulativeVolume = cumulative(date)
      const priorCumulativeVolumes = priorDates.map(cumulative).filter(value => value > 0)
      const priorCumulativeMean = priorCumulativeVolumes.length ? priorCumulativeVolumes.reduce((sum, value) => sum + value, 0) / priorCumulativeVolumes.length : null
      const liveVolumeMultiple = Number.isFinite(priorCumulativeMean) && priorCumulativeMean > 0 ? todayCumulativeVolume / priorCumulativeMean : null
      if (!signal && runningOccurrences >= minOccurrences && liveVolumeMultiple > minVolumeMultiple) signal = {
        qualifyingCandle: candle.time,
        signalTime: minuteText(currentMinute + 1),
        occurrenceCount: runningOccurrences,
        volumeMultiple: round(liveVolumeMultiple, 2),
        todayCumulativeVolume,
        priorFiveCumulativeMean: round(priorCumulativeMean),
      }
    }
    const priorFiveVolumeMean = report.comparisons?.volume?.priorFiveMean
    const volumeMultiple = Number.isFinite(priorFiveVolumeMean) && priorFiveVolumeMean > 0 ? today.volume / priorFiveVolumeMean : null
    const volumePass = volumeMultiple > minVolumeMultiple
    const occurrencePass = occurrences.length >= minOccurrences
    results.push({
      symbol: `NSE:${symbol}-EQ`, match: volumePass && occurrencePass,
      volume: today.volume, priorFiveVolumeMean, volumeMultiple: round(volumeMultiple, 2), volumePass,
      occurrenceCount: occurrences.length, occurrencePass, occurrences,
      consumingDisplayedBidCount: consumingDisplayedBidOccurrences.length,
      sellerPressureCount: sellerPressureOccurrences.length,
      signal,
      candleCount: today.candleCount, depthMinutes: today.depthMinutes, firstDepth: today.firstDepth, excludedIncompleteDepthMinute: incompleteDepthMinute,
    })
  } catch (error) {
    results.push({ symbol: `NSE:${symbol}-EQ`, match: null, error: String(error.stderr || error.message).trim().slice(0, 500) })
  }
}

const report = {
  date, window: `09:15-${cutoff} IST (cutoff excluded)`,
  definition: {
    volume: `Today's window volume must be strictly greater than ${minVolumeMultiple}x the previous-five-session mean for the identical window.`,
    occurrenceMode,
    occurrence: occurrenceMode === "seller-pressure" ? "A completed one-minute candle returns <= -0.05%, regardless of whether depth is buyer- or seller-dominant. Depth classification remains attached to each event." : "A completed one-minute candle returns <= -0.05% while that minute's normalized five-level bid share is >= 50%. A partially captured first depth minute is excluded.",
    count: `At least ${minOccurrences} occurrences (strictly more than ${minOccurrences - 1}).`,
  },
  results,
}
const output = path.join(root, "reports", `${date}-${occurrenceMode}-0915-${cutoff.replace(":", "")}.json`)
fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n")
console.table(results.map(({ symbol, match, volumeMultiple, occurrenceCount, signal, firstDepth, error }) => ({ symbol, match, volumeMultiple, occurrenceCount, signalTime: signal?.signalTime ?? "-", firstDepth, error: error ? "ERROR" : "" })))
console.log(`Saved ${output}`)
