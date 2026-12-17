import fs from "node:fs"
import path from "node:path"
import readline from "node:readline"
import apiV3 from "fyers-api-v3"
import { evaluateShortExit, evaluateLongExit, evaluateOptionPremiumStop,
  optionPremiumReturnPct } from "./short-exit-rules.js"
import { optionUnderlying } from "../ui/live-option-exit.js"

const root = process.cwd()
const MINUTE_MS = 60_000
const [, , cutoffText, symbolText, ...options] = process.argv

function parseIstDateTime(text) {
  const match = /^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(text || "").trim())
  if (!match) throw new Error("Datetime must be YYYY-MM-DD H:MM in IST")
  const [, date, hourText, minuteText, secondText = "00"] = match
  const hour = Number(hourText), minute = Number(minuteText), second = Number(secondText)
  if (hour > 23 || minute > 59 || second > 59) throw new Error("Invalid IST time")
  const at = Date.parse(`${date}T${String(hour).padStart(2, "0")}:${minuteText}:${secondText}+05:30`)
  if (!Number.isFinite(at) || new Date(at + 330 * MINUTE_MS).toISOString().slice(0, 10) !== date)
    throw new Error("Invalid IST date")
  return { date, at }
}

function normalizeSymbol(value) {
  const symbol = String(value).trim().toUpperCase().replace(/^NSE:/, "").replace(/-EQ$/, "")
  if (!/^[A-Z0-9&-]+$/.test(symbol)) throw new Error(`Invalid symbol: ${value}`)
  return symbol
}

function readEntries(file) {
  if (!fs.existsSync(file)) throw new Error(`Entry file not found: ${file}`)
  const lines = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean)
  const header = lines[0]?.trim().toLowerCase().split(",").map((cell) => cell.trim()) || []
  if (!["date", "symbol", "entry_time", "entry_price"].every((name) => header.includes(name)))
    throw new Error("Entry CSV needs date,symbol,entry_time,entry_price columns")
  const entries = new Map()
  for (const [index, line] of lines.slice(1).entries()) {
    const cells = line.split(",").map((part) => part.trim())
    const cell = (name) => cells[header.indexOf(name)] || ""
    const date = cell("date"), rawSymbol = cell("symbol")
    const rawSide = header.includes("side") ? cell("side") : "SELL"
    const entryTime = cell("entry_time"), rawPrice = cell("entry_price")
    const symbol = normalizeSymbol(rawSymbol)
    const side = rawSide.toUpperCase()
    if (side !== "BUY" && side !== "SELL")
      throw new Error(`Entry side must be BUY or SELL at CSV line ${index + 2}`)
    const { at } = parseIstDateTime(`${date} ${entryTime}`)
    const price = rawPrice === "" ? null : Number(rawPrice)
    if (price !== null && !(price > 0)) throw new Error(`Invalid entry price at CSV line ${index + 2}`)
    const optionSymbol = cell("option_symbol").replace(/^NSE:/i, "").toUpperCase()
    const optionSide = cell("option_side").toUpperCase()
    const rawOptionPrice = cell("option_entry_price")
    const optionEntryPrice = rawOptionPrice === "" ? null : Number(rawOptionPrice)
    const optionEntryTime = cell("option_entry_time") || entryTime
    if (optionSymbol && !optionUnderlying(optionSymbol, [symbol]))
      throw new Error(`Option symbol does not match ${symbol} at CSV line ${index + 2}`)
    if (optionSymbol && !["BUY", "SELL"].includes(optionSide))
      throw new Error(`Option side must be BUY or SELL at CSV line ${index + 2}`)
    if (optionSymbol && optionEntryPrice !== null && !(optionEntryPrice > 0))
      throw new Error(`Invalid option entry price at CSV line ${index + 2}`)
    if (!optionSymbol && (optionSide || rawOptionPrice || cell("option_entry_time")))
      throw new Error(`Option symbol is required for option fields at CSV line ${index + 2}`)
    const optionEntryAt = optionSymbol ? parseIstDateTime(`${date} ${optionEntryTime}`).at : null
    const key = `${date}|${symbol}`
    if (entries.has(key)) throw new Error(`Duplicate entry: ${date} ${symbol}`)
    entries.set(key, { date, symbol, side, entryAt: at, entryTime, entryPrice: price,
      optionSymbol: optionSymbol ? `NSE:${optionSymbol}` : null, optionSide,
      optionEntryAt, optionEntryPrice })
  }
  return entries
}

async function readCandles(file, date, asOfAt) {
  if (!fs.existsSync(file)) return null
  const rows = new Map()
  const stream = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })
  for await (const line of stream) {
    if (!line) continue
    const item = JSON.parse(line)
    const at = Number(item.time) * 1000
    if (!Number.isFinite(at) || at + MINUTE_MS > asOfAt ||
      new Date(at + 330 * MINUTE_MS).toISOString().slice(0, 10) !== date) continue
    const close = Number(item.close), high = Number(item.high), low = Number(item.low)
    if (!(close > 0 && low > 0 && low <= close && high >= close)) continue
    rows.set(at, { at, close, high, low })
  }
  return [...rows.values()].sort((a, b) => a.at - b.at)
}

async function readDepth(file, asOfAt) {
  const minutes = new Map()
  if (!fs.existsSync(file)) return minutes
  const book = {}
  const stream = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })
  for await (const line of stream) {
    if (!line) continue
    const item = JSON.parse(line)
    const at = Date.parse(item.receivedAt)
    if (!Number.isFinite(at)) continue
    if (at >= asOfAt) break
    if (item.kind === "checkpoint") {
      for (const key of Object.keys(book)) delete book[key]
      for (const side of ["bid", "ask"])
        for (const [index, level] of (item.book?.[`${side}s`] || []).entries()) {
          if (level?.price != null) book[`${side}_price${index + 1}`] = level.price
          if (level?.size != null) book[`${side}_size${index + 1}`] = level.size
        }
    }
    Object.assign(book, item.data || {})
    const bid = Number(book.bid_price1), ask = Number(book.ask_price1)
    const bids = Array.from({ length: 5 }, (_, i) => Number(book[`bid_size${i + 1}`]))
    const asks = Array.from({ length: 5 }, (_, i) => Number(book[`ask_size${i + 1}`]))
    if (!(bid > 0 && ask > bid && bids.every((size) => Number.isFinite(size) && size >= 0) &&
      asks.every((size) => Number.isFinite(size) && size >= 0))) continue
    const bidQty = bids.reduce((sum, value) => sum + value, 0)
    const askQty = asks.reduce((sum, value) => sum + value, 0)
    if (bidQty + askQty <= 0) continue
    const atMinute = Math.floor(at / MINUTE_MS) * MINUTE_MS
    const bucket = minutes.get(atMinute) || { count: 0, shareSum: 0 }
    bucket.count++
    bucket.shareSum += 100 * bidQty / (bidQty + askQty)
    minutes.set(atMinute, bucket)
  }
  return new Map([...minutes].map(([at, bucket]) => [at,
    { bidSharePct: bucket.shareSum / bucket.count,
      askSharePct: 100 - bucket.shareSum / bucket.count, snapshots: bucket.count }]))
}

async function loadOptionCandles({ symbol, date, asOfAt, directory }) {
  const local = path.join(directory, `${symbol.replace(/^NSE:/, "")}.jsonl`)
  if (fs.existsSync(local)) return readCandles(local, date, asOfAt)
  const tokenFile = path.join(root, "db", "token")
  if (!fs.existsSync(tokenFile))
    throw new Error(`Option candles missing for ${symbol}; add ${local} or run AutoLogin`)
  const token = JSON.parse(fs.readFileSync(tokenFile, "utf8"))
  if (typeof token !== "string" || !token.trim())
    throw new Error(`Option candles missing for ${symbol}; run AutoLogin`)
  const dotenv = await import("dotenv")
  dotenv.default.config({ path: path.join(root, process.env.NODE_ENV === "development" ? ".env" : ".env.production") })
  if (!process.env.FYERS_APP_ID) throw new Error("FYERS_APP_ID is needed to fetch option candles")
  const client = new apiV3.fyersModel({ enableLogging: false })
  client.setAppId(process.env.FYERS_APP_ID)
  client.setAccessToken(token.trim())
  const from = Date.parse(`${date}T09:15:00+05:30`)
  const until = Math.min(asOfAt, Date.parse(`${date}T15:30:00+05:30`))
  const response = await client.getHistory({ symbol, resolution: "1", date_format: "0",
    range_from: String(Math.floor(from / 1000)), range_to: String(Math.ceil(until / 1000) - 1), cont_flag: "1" })
  if (response?.s !== "ok" || !Array.isArray(response.candles))
    throw new Error(`FYERS option history unavailable for ${symbol}: ${response?.message || response?.msg || "no candles"}`)
  return response.candles.flatMap((row) => {
    if (!Array.isArray(row) || row.length < 5) return []
    const at = Number(row[0]) * 1000, close = Number(row[4])
    if (!(close > 0) || !Number.isFinite(at) || at + MINUTE_MS > asOfAt ||
      new Date(at + 330 * MINUTE_MS).toISOString().slice(0, 10) !== date) return []
    return [{ at, close, high: Number(row[2]), low: Number(row[3]) }]
  }).sort((left, right) => left.at - right.at)
}

function writeProgress(index, total, symbol) {
  const message = `Scanning... ${index}/${total} ${symbol}-EQ`
  process.stderr.write(`\r${message.padEnd(70)}`)
}

async function main() {
  if (!cutoffText || !symbolText || options.length % 2)
    throw new Error('Usage: node scripts/scan-short-exits.js "YYYY-MM-DD H:MM" "SYMBOL-EQ, SYMBOL-EQ" [--entries CSV_PATH] [--option-candles-dir DIR]')
  let entriesFile = path.join(root, "csv", "short-exit-entries.csv")
  let optionCandlesDir = path.join(root, "db", "option-candles")
  for (let i = 0; i < options.length; i += 2) {
    if (options[i] === "--entries") entriesFile = path.resolve(options[i + 1])
    else if (options[i] === "--option-candles-dir") optionCandlesDir = path.resolve(options[i + 1])
    else throw new Error(`Unknown option: ${options[i]}`)
  }
  const { date, at: asOfAt } = parseIstDateTime(cutoffText)
  const entries = readEntries(entriesFile)
  const symbols = symbolText.trim().toUpperCase() === "ALL"
    ? [...entries.values()].filter((entry) => entry.date === date).map((entry) => entry.symbol)
    : symbolText.split(",").map(normalizeSymbol)
  const uniqueSymbols = [...new Set(symbols)]
  if (!uniqueSymbols.length) throw new Error(`No symbols selected for ${date}`)

  const results = []
  for (const [index, symbol] of uniqueSymbols.entries()) {
    writeProgress(index + 1, uniqueSymbols.length, symbol)
    const entry = entries.get(`${date}|${symbol}`)
    if (!entry) {
      results.push({ stock: `${symbol}-EQ`, status: "NO_ENTRY_CONFIG", exit: null })
      continue
    }
    const candles = await readCandles(path.join(root, "db", "candles", `${symbol}.jsonl`), date, asOfAt)
    if (!candles) {
      results.push({ stock: `${symbol}-EQ`, status: "NO_CANDLE_FILE", entry, exit: null })
      continue
    }
    const depthFile = path.join(root, "db", "cash-depth", date, symbol, `${symbol}.jsonl`)
    const depthByMinute = await readDepth(depthFile, asOfAt)
    const evaluate = entry.side === "BUY" ? evaluateLongExit : evaluateShortExit
    const evaluated = evaluate({ candles, depthByMinute, entryAt: entry.entryAt,
      entryPrice: entry.entryPrice, asOfAt })
    const optionCandles = entry.optionSymbol
      ? await loadOptionCandles({ symbol: entry.optionSymbol, date, asOfAt, directory: optionCandlesDir }) : null
    if (optionCandles && !optionCandles.some((row) => row.at >= entry.optionEntryAt))
      throw new Error(`No completed option candles after entry for ${entry.optionSymbol}`)
    const optionStop = optionCandles
      ? evaluateOptionPremiumStop({ candles: optionCandles, entryAt: entry.optionEntryAt,
        entryPrice: entry.optionEntryPrice, side: entry.optionSide, asOfAt }) : null
    if (optionStop && optionStop.status === "ENTRY_NOT_COMPLETED")
      throw new Error(`Option entry candle missing for ${entry.optionSymbol}; supply option_entry_price or option candle data`)
    const signalTime = evaluated.signal?.candle || evaluated.pendingSignal?.candle
    const cashSignalAt = signalTime ? Date.parse(`${date}T${signalTime}:00+05:30`) : evaluated.exit?.at ?? Infinity
    const stopWins = optionStop?.stop && optionStop.stop.at <= cashSignalAt
    const exit = stopWins ? { ...optionStop.stop } : evaluated.exit
    const exitAt = exit?.at
    const returnBasis = entry.optionSymbol ? "OPTION_PREMIUM" : "UNDERLYING_STOCK"
    const returnEntryPrice = entry.optionSymbol ? optionStop.entryPrice : evaluated.entryPrice
    const returnSide = entry.optionSymbol ? entry.optionSide : entry.side
    const returnCandles = entry.optionSymbol ? optionCandles : candles
    const returnExitPrice = stopWins ? optionStop.stop.price
      : entry.optionSymbol ? optionCandles.find((row) => row.at === evaluated.exit?.at)?.close
        : evaluated.exit?.price
    const grossReturnPct = exit && returnExitPrice != null
      ? optionPremiumReturnPct(returnEntryPrice, returnExitPrice, returnSide) : null
    const maxAdversePct = exitAt == null || !(returnEntryPrice > 0) ? null
      : Math.max(0, ...returnCandles.filter((row) => row.at > (entry.optionEntryAt ?? entry.entryAt) && row.at <= exitAt)
        .map((row) => returnSide === "BUY"
          ? 100 * (returnEntryPrice - (row.low > 0 ? row.low : row.close)) / returnEntryPrice
          : 100 * ((row.high > 0 ? row.high : row.close) - returnEntryPrice) / returnEntryPrice))
    results.push({ stock: `${symbol}-EQ`, entry, depthAvailable: fs.existsSync(depthFile),
      ...evaluated, underlyingExit: evaluated.exit, optionStop,
      optionStopStatus: optionStop?.status ?? "NOT_CONFIGURED",
      status: stopWins ? "SL_TRIGGERED" : evaluated.status,
      exit, returnBasis, optionExitPrice: entry.optionSymbol ? returnExitPrice ?? null : null,
      maxAdversePct, grossReturnPct })
  }
  process.stderr.write("\r" + " ".repeat(70) + "\r")
  const width = Math.max(5, ...results.map((result) => result.stock.length))
  const exitLabel = (result) => result.status === "NO_ENTRY_CONFIG" ? "ENTRY MISSING"
    : result.status === "NO_CANDLE_FILE" ? "CANDLES MISSING"
      : result.status === "INVALID_ENTRY_PRICE" ? "ENTRY INVALID"
        : result.exit?.candle ?? "-"
  console.log(`${"Stock".padEnd(width)}  Exit`)
  console.log(`${"-".repeat(width)}  --------------`)
  for (const result of results)
    console.log(`${result.stock.padEnd(width)}  ${exitLabel(result)}`)
  const optionStopConfigured = results.filter((result) => result.entry?.optionSymbol).length
  if (optionStopConfigured < results.filter((result) => result.entry).length)
    console.log(`Option -12% SL configured: ${optionStopConfigured}/${results.filter((result) => result.entry).length} entries`)

  const exited = results.filter((result) => result.exit)
  const priced = exited.filter((result) => Number.isFinite(result.grossReturnPct))
  const total = priced.reduce((sum, result) => sum + result.grossReturnPct, 0)
  const summary = { tradeCount: results.filter((result) => result.entry && result.status !== "ENTRY_NOT_COMPLETED").length,
    exitedCount: exited.length, pricedExitCount: priced.length, optionStopConfiguredCount: optionStopConfigured,
    winRatePct: priced.length ? 100 * priced.filter((result) => result.grossReturnPct > 0).length / priced.length : null,
    averageReturnPct: priced.length ? total / priced.length : null, totalReturnPct: total,
    maximumAdverseExcursionPct: exited.length ? Math.max(...exited.map((result) => result.maxAdversePct)) : null,
    worstDay: exited.length ? { date, totalReturnPct: total } : null }
  const report = { date, asOf: cutoffText, entriesFile, method: "Entry-anchored cash candle/depth exits plus a -12% option-premium close stop when option contract data is configured. The earliest signal wins; returns use option premium for configured contracts and stock price otherwise. Signals use completed one-minute candles and depth available at signal time.", results, summary }
  const file = path.join(root, "reports", `${date}-short-exits-asof-${new Date(asOfAt + 330 * MINUTE_MS).toISOString().slice(11, 16).replace(":", "")}-${Date.now()}.json`)
  fs.writeFileSync(file, JSON.stringify(report, null, 2) + "\n", { flag: "wx" })
  const missing = results.filter((result) => result.status === "NO_ENTRY_CONFIG").map((result) => result.stock)
  if (missing.length) process.stderr.write(`Add entry rows for ${missing.join(", ")} to ${entriesFile}\n`)
  console.log(`Report: ${path.relative(root, file)}`)
}

main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1 })
