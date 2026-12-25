#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"
import apiV3 from "fyers-api-v3"
import { normalizeCandle } from "../ui/candles.js"
import { toFyersIndexSymbol } from "../ui/market-data.js"
import { CONSTANT } from "../constant.js"

const date = process.argv[2] || "2026-12-21"
const root = process.cwd()
const file = path.join(root, "db", "candles", "NIFTY50.jsonl")
const token = JSON.parse(fs.readFileSync(path.join(root, "db", "token"), "utf8"))
const istEpoch = (d, h, m) => {
  const [y, mo, day] = d.split("-").map(Number)
  return Math.floor(Date.UTC(y, mo - 1, day, h - 5, m - 30) / 1000)
}
const istDate = epoch => new Date(epoch * 1000 + 330 * 60_000).toISOString().slice(0, 10)

const client = new apiV3.fyersModel({ enableLogging: false })
client.setAppId(CONSTANT.appId)
client.setAccessToken(token.trim())
const response = await client.getHistory({
  symbol: toFyersIndexSymbol("NIFTY50"), resolution: "1", date_format: "0",
  range_from: String(istEpoch(date, 9, 15)), range_to: String(istEpoch(date, 15, 30) - 1), cont_flag: "1",
})
if (response?.s !== "ok" || !Array.isArray(response.candles)) throw new Error(response?.message || response?.msg || "FYERS returned no candles")
const incoming = response.candles.flatMap(row => {
  if (!Array.isArray(row) || row.length < 6) return []
  const candle = normalizeCandle({ time: +row[0], open: +row[1], high: +row[2], low: +row[3], close: +row[4], volume: +row[5], source: "fyers-history" })
  return candle && istDate(candle.time) === date ? [candle] : []
})
const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse) : []
const byTime = new Map(existing.map(c => [Number(c.time), c]))
for (const candle of incoming) byTime.set(Number(candle.time), candle)
const merged = [...byTime.values()].sort((a, b) => Number(a.time) - Number(b.time))
fs.writeFileSync(file, `${merged.map(c => JSON.stringify(c)).join("\n")}\n`)
console.log(JSON.stringify({ date, received: incoming.length, merged: merged.length, file }, null, 2))
