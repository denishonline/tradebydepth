import fs from "node:fs"
import path from "node:path"
import readline from "node:readline"

const [date, rawSymbol, entryTime, thresholdArg = "75", armArg = "1"] = process.argv.slice(2)
if (!date || !rawSymbol || !entryTime) throw new Error("Usage: node scripts/scan-short-bid-cover.js YYYY-MM-DD SYMBOL HH:MM [bidShareThreshold] [armProfitPct]")
const symbol = rawSymbol.replace(/^NSE:/, "").replace(/-EQ$/, "")
const threshold = Number(thresholdArg)
const armProfitPct = Number(armArg)
const root = process.cwd()
const minute = 60_000
const entryAt = Date.parse(`${date}T${entryTime}:00+05:30`)
const endAt = Date.parse(`${date}T15:30:00+05:30`)
const localTime = (at) => new Date(at + 330 * minute).toISOString().slice(11, 23)

const candles = new Map()
for (const line of fs.readFileSync(path.join(root, "db", "candles", `${symbol}.jsonl`), "utf8").split(/\r?\n/)) {
  if (!line) continue
  const row = JSON.parse(line)
  const at = Number(row.time) * 1000
  if (at >= entryAt && at < endAt) candles.set(at, row)
}
const entry = candles.get(entryAt)
if (!entry) throw new Error("No entry candle")
const entryPrice = Number(entry.close)

const candidates = []
const state = {}
const window = []
const file = path.join(root, "db", "cash-depth", date, symbol, `${symbol}.jsonl`)
const reader = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })
for await (const line of reader) {
  if (!line) continue
  const row = JSON.parse(line)
  const at = Date.parse(row.receivedAt)
  if (at >= endAt) break
  if (row.kind === "checkpoint") for (const key of Object.keys(state)) delete state[key]
  Object.assign(state, row.data || {})
  if (at < entryAt + minute) continue

  const bid = Number(state.bid_price1), ask = Number(state.ask_price1)
  const bids = Array.from({ length: 5 }, (_, i) => Number(state[`bid_size${i + 1}`]))
  const asks = Array.from({ length: 5 }, (_, i) => Number(state[`ask_size${i + 1}`]))
  if (!(bid > 0 && ask > bid && bids.every((x) => x >= 0) && asks.every((x) => x >= 0))) continue
  const bidQty = bids.reduce((a, b) => a + b, 0), askQty = asks.reduce((a, b) => a + b, 0)
  if (bidQty + askQty === 0) continue
  const share = 100 * bidQty / (bidQty + askQty)
  window.push({ at, bid, ask, askQty1: asks[0], share })
  while (window.length && window[0].at < at - 30_000) window.shift()
  if (window.length < 3 || at - window[0].at < 10_000) continue

  const lastCandleAt = Math.floor(at / minute) * minute - minute
  const lastClose = Number(candles.get(lastCandleAt)?.close)
  const avgBidShare = window.reduce((sum, quote) => sum + quote.share, 0) / window.length
  const openProfitPct = 100 * (entryPrice - ask) / entryPrice
  if (!(avgBidShare >= threshold && openProfitPct >= armProfitPct &&
    bids[0] >= asks[0] && bid > lastClose && bid > window[0].bid)) continue
  candidates.push({ time: localTime(at), bestBid: bid, bestAsk: ask, bestAskSize: asks[0], rollingBidSharePct: avgBidShare,
    windowQuotes: window.length, lastCompletedCandle: localTime(lastCandleAt).slice(0, 5), lastClose,
    openProfitPct, firstWindowBid: window[0].bid })
}

const result = { date, symbol, side: "SELL then BUY to cover", entryTime, estimatedEntryPrice: entryPrice,
  rule: { fiveLevelBidShareRollingSeconds: 30, thresholdPercent: threshold, minimumQuotes: 3, minimumWindowSeconds: 10,
    armProfitPercent: armProfitPct, minimumTopLevelBidAskSizeRatio: 1,
    priceConfirmation: "Best bid above last completed candle close and above first bid in rolling window",
    execution: "Buy at displayed best ask immediately; indicative, not a verified fill" },
  firstSignal: candidates[0] || null, candidateCount: candidates.length,
  priceLow: [...candles].reduce((best, [at, row]) => Number(row.low) < best.price ? { time: localTime(at).slice(0, 5), price: Number(row.low) } : best, { time: null, price: Infinity }) }
const output = path.join(root, "reports", `${date}-${symbol}-${entryTime.replace(":", "")}-bid-cover-${Date.now()}.json`)
fs.writeFileSync(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" })
console.log(JSON.stringify({ ...result, output }, null, 2))
