import fs from "node:fs"
import path from "node:path"
import readline from "node:readline"

const date = process.argv[2] || "2026-12-14"
const selectedSymbol = process.argv[3]?.replace(/^NSE:/, "").replace(/-EQ$/, "")
const fromTime = process.argv[4] || "09:30"
const untilTime = process.argv[5] || "12:00"
const root = process.cwd()
const depthRoot = path.join(root, "db", "cash-depth", date)
const from = Date.parse(`${date}T${fromTime}:00+05:30`)
const until = Date.parse(`${date}T${untilTime}:00+05:30`)
if (!Number.isFinite(from) || !Number.isFinite(until) || from >= until)
  throw new Error("Invalid time window")
const minute = 60_000
const symbols = selectedSymbol ? [selectedSymbol] : fs.readdirSync(depthRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory()).map((entry) => entry.name)

let compared = 0
let validBooks = 0
let symbolsCompared = 0
let highest = null
let distanceSum = 0
let signedGapSum = 0

async function readLines(file, onLine) {
  const reader = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })
  for await (const line of reader) if (line) onLine(line)
}

for (const symbol of symbols) {
  const depthFile = path.join(depthRoot, symbol, `${symbol}.jsonl`)
  const candleFile = path.join(root, "db", "candles", `${symbol}.jsonl`)
  if (!fs.existsSync(depthFile) || !fs.existsSync(candleFile)) continue

  const closes = new Map()
  await readLines(candleFile, (line) => {
    const row = JSON.parse(line)
    const at = Number(row.time) * 1000
    const close = Number(row.close)
    if (at >= from - 3 * minute && at < until && close > 0)
      closes.set(at, close)
  })

  const book = {}
  const lastBookByMinute = new Map()
  let symbolCompared = false
  await readLines(depthFile, (line) => {
    const row = JSON.parse(line)
    const at = Date.parse(row.receivedAt)
    if (!Number.isFinite(at) || at >= until) return
    if (row.kind === "checkpoint") for (const key of Object.keys(book)) delete book[key]
    Object.assign(book, row.data || {})
    if (at < from) return

    const bid = Number(book.bid_price1)
    const ask = Number(book.ask_price1)
    const bidSize = Number(book.bid_size1)
    if (!(bid > 0 && ask > bid && bidSize > 0)) return
    validBooks++
    const candleAt = Math.floor(at / minute) * minute
    lastBookByMinute.set(candleAt, { at: row.receivedAt, bid, ask, bidSize })
  })

  // Retrospective minute-close comparison: pair the final quote in each minute
  // with that minute's candle close, avoiding a stale prior-minute price.
  for (const [candleAt, quote] of lastBookByMinute) {
    const price = closes.get(candleAt)
    if (!(price > 0)) continue
    compared++
    symbolCompared = true
    const gapPercent = (price - quote.bid) / price * 100
    distanceSum += Math.abs(gapPercent)
    signedGapSum += gapPercent
    if (!highest || Math.abs(gapPercent) > Math.abs(highest.gapPercent))
      highest = { symbol, at: quote.at, candleAt: new Date(candleAt).toISOString(), price, bid: quote.bid, ask: quote.ask, bidSize: quote.bidSize, gapPercent, distancePercent: Math.abs(gapPercent) }
  }
  if (symbolCompared) symbolsCompared++
}

const result = { date, window: `${fromTime}–${untilTime} IST`, selectedSymbol: selectedSymbol || null, method: "Last valid best bid in each minute versus the same minute's candle close; absolute percentage distance relative to close", symbols: symbols.length, symbolsCompared, validBooks, compared, averageDistancePercent: compared ? distanceSum / compared : null, averageSignedGapPercent: compared ? signedGapSum / compared : null, highest }
const output = path.join(root, "reports", `${date}-${fromTime.replace(":", "")}-${untilTime.replace(":", "")}-${selectedSymbol || "all"}-bid-price-gap-${Date.now()}.json`)
fs.writeFileSync(output, JSON.stringify(result, null, 2) + "\n", { flag: "wx" })
console.log(JSON.stringify({ ...result, output }, null, 2))
