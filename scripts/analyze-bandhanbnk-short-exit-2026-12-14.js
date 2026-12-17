import fs from "node:fs"
import path from "node:path"
import readline from "node:readline"

const root = process.cwd()
const date = process.argv[2] || "2026-12-14"
const symbol = (process.argv[3] || "BANDHANBNK").replace(/^NSE:/, "").replace(/-EQ$/, "")
const entryTime = process.argv[4] || "09:30"
const start = Date.parse(`${date}T${entryTime}:00+05:30`)
const end = Date.parse(`${date}T15:30:00+05:30`)
const minute = 60_000
const clock = (at) => new Date(at + 330 * minute).toISOString().slice(11, 16)
const candles = new Map()
for (const line of fs.readFileSync(path.join(root, "db", "candles", `${symbol}.jsonl`), "utf8").split(/\r?\n/)) {
  if (!line) continue
  const row = JSON.parse(line)
  const at = Number(row.time) * 1000
  if (at >= start && at < end) candles.set(at, row)
}

const buckets = new Map()
const state = {}
const file = path.join(root, "db", "cash-depth", date, symbol, `${symbol}.jsonl`)
const reader = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })
for await (const line of reader) {
  if (!line) continue
  const row = JSON.parse(line)
  const at = Date.parse(row.receivedAt)
  if (at >= end) break
  if (row.kind === "checkpoint") for (const key of Object.keys(state)) delete state[key]
  Object.assign(state, row.data || {})
  if (at < start) continue
  const bids = Array.from({ length: 5 }, (_, i) => Number(state[`bid_size${i + 1}`]))
  const asks = Array.from({ length: 5 }, (_, i) => Number(state[`ask_size${i + 1}`]))
  const bid = Number(state.bid_price1), ask = Number(state.ask_price1)
  if (!(bid > 0 && ask > bid && bids.every(Number.isFinite) && asks.every(Number.isFinite))) continue
  const bidSize = bids.reduce((sum, value) => sum + value, 0)
  const askSize = asks.reduce((sum, value) => sum + value, 0)
  if (bidSize + askSize === 0) continue
  const atMinute = Math.floor(at / minute) * minute
  const bucket = buckets.get(atMinute) || { count: 0, shareSum: 0, dominant: 0, bidSum: 0, askSum: 0, firstBid: bid, firstAsk: ask }
  bucket.count++
  const share = 100 * bidSize / (bidSize + askSize)
  bucket.shareSum += share
  bucket.dominant += Number(share >= 55)
  bucket.bidSum += bidSize
  bucket.askSum += askSize
  bucket.lastBid = bid
  bucket.lastAsk = ask
  bucket.lastAt = row.receivedAt
  buckets.set(atMinute, bucket)
}

const rows = [...candles].sort((a, b) => a[0] - b[0]).map(([at, candle]) => {
  const depth = buckets.get(at)
  return { time: clock(at), at, open: candle.open, high: candle.high, low: candle.low, close: candle.close, volume: candle.volume,
    depthCount: depth?.count || 0,
    bidShare: depth ? depth.shareSum / depth.count : null,
    bidDominantPct: depth ? 100 * depth.dominant / depth.count : null,
    avgBidSize: depth ? depth.bidSum / depth.count : null,
    avgAskSize: depth ? depth.askSum / depth.count : null,
    firstBid: depth?.firstBid ?? null, lastBid: depth?.lastBid ?? null,
    lastAsk: depth?.lastAsk ?? null, lastDepthAt: depth?.lastAt ?? null }
})
const entry = rows.find((row) => row.time === entryTime)
const low = rows.reduce((best, row) => row.low < best.low ? row : best)
const closeLow = rows.reduce((best, row) => row.close < best.close ? row : best)
const candidates = rows.flatMap((row, index) => {
  const previous = rows[index - 1]
  if (!previous || row.at - previous.at !== minute) return []
  const recent = rows.slice(Math.max(0, index - 10), index)
  if (!(previous.bidShare >= 70 && row.bidShare >= 70 &&
    previous.close <= Math.min(...recent.map((item) => item.close)) &&
    row.close > previous.close && row.lastBid > previous.lastBid)) return []
  const exit = rows[index + 1]
  return [{ signal: row.time, priorClose: previous.close, signalClose: row.close,
    priorBidShare: previous.bidShare, bidShare: row.bidShare,
    priorBestBid: previous.lastBid, bestBid: row.lastBid,
    exitCandle: exit?.time, exitPrice: exit?.close,
    estimatedShortReturnPercent: exit ? 100 * (entry.close - exit.close) / entry.close : null }]
})
const output = path.join(root, "reports", `${date}-${symbol}-${entryTime.replace(":", "")}-short-depth-exit-${Date.now()}.json`)
const result = { date, symbol, estimatedSellFill: entry?.close ?? null, low: { time: low.time, price: low.low }, lowestClose: { time: closeLow.time, price: closeLow.close }, candidates, rows }
fs.writeFileSync(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" })
console.log(JSON.stringify({ output, entry: entry?.close, low: result.low, lowestClose: result.lowestClose, candles: rows.length, depthMinutes: buckets.size, candidates }))
console.table(rows.filter((row) => row.time >= entryTime && row.time <= "15:29" && Number(row.time.slice(3)) % 5 === 0).map((row) => ({ time: row.time, close: row.close, low: row.low, bidShare: row.bidShare?.toFixed(1), bidDom: row.bidDominantPct?.toFixed(0), bid: row.lastBid, bidQty: row.avgBidSize?.toFixed(0), askQty: row.avgAskSize?.toFixed(0), n: row.depthCount })))
