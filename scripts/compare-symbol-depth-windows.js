import fs from 'node:fs'
import path from 'node:path'
import { depthUpdateFields } from '../ui/market-depth.js'

const [symbolArg, date, baseFrom, baseTo, focusFrom, focusTo] = process.argv.slice(2)
if (![symbolArg, date, baseFrom, baseTo, focusFrom, focusTo].every(Boolean)) {
  throw new Error('Usage: node scripts/compare-symbol-depth-windows.js SYMBOL DATE BASE_FROM BASE_TO FOCUS_FROM FOCUS_TO (end times exclusive)')
}
const symbol = symbolArg.replace(/^NSE:/, '').replace(/-EQ$/, '').toUpperCase()
const file = path.join('db', 'cash-depth', date, symbol, `${symbol}.jsonl`)
const at = time => Date.parse(`${date}T${time}:00+05:30`)
const start = at(baseFrom), end = at(focusTo)
const minute = ms => new Date(ms + 330 * 60_000).toISOString().slice(11, 16)
const round = (n, digits = 2) => Number.isFinite(n) ? Number(n.toFixed(digits)) : null
const mean = (rows, key) => rows.length ? rows.reduce((sum, row) => sum + row[key], 0) / rows.length : null
const fields = {}
const buckets = new Map()
let valid = 0, invalid = 0

for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
  if (!line) continue
  const record = JSON.parse(line)
  const timestamp = Date.parse(record.receivedAt)
  if (!Number.isFinite(timestamp) || timestamp < start || timestamp >= end) continue
  if (record.kind === 'checkpoint') for (const key of Object.keys(fields)) delete fields[key]
  const changes = depthUpdateFields(record.data)
  if (!changes) { invalid++; continue }
  for (const [key, value] of changes) fields[key] = value
  const bids = Array.from({ length: 5 }, (_, i) => fields[`bid_size${i + 1}`])
  const asks = Array.from({ length: 5 }, (_, i) => fields[`ask_size${i + 1}`])
  const bid = fields.bid_price1, ask = fields.ask_price1
  if (![...bids, ...asks, bid, ask].every(Number.isFinite) || bid <= 0 || ask <= bid) { invalid++; continue }
  valid++
  const bid5 = bids.reduce((a, b) => a + b, 0), ask5 = asks.reduce((a, b) => a + b, 0)
  const bid2 = bids[0] + bids[1], ask2 = asks[0] + asks[1]
  const key = Math.floor(timestamp / 60_000) * 60_000
  const bucket = buckets.get(key) ?? []
  bucket.push({ timestamp, bid, ask, mid: (bid + ask) / 2, bid5, ask5, bid2, ask2,
    imbalance5: 100 * (bid5 - ask5) / (bid5 + ask5),
    imbalance2: 100 * (bid2 - ask2) / (bid2 + ask2),
    spreadBps: 10000 * (ask - bid) / ((ask + bid) / 2) })
  buckets.set(key, bucket)
}

const minutes = [...buckets].sort(([a], [b]) => a - b).map(([key, rows]) => ({
  time: minute(key), updates: rows.length,
  bid5: mean(rows, 'bid5'), ask5: mean(rows, 'ask5'),
  bid2: mean(rows, 'bid2'), ask2: mean(rows, 'ask2'),
  imbalance5: mean(rows, 'imbalance5'), imbalance2: mean(rows, 'imbalance2'),
  spreadBps: mean(rows, 'spreadBps'),
  firstMid: rows[0].mid, lastMid: rows.at(-1).mid,
  firstBid: rows[0].bid, firstAsk: rows[0].ask,
  lastBid: rows.at(-1).bid, lastAsk: rows.at(-1).ask,
  bidHeavyPct: 100 * rows.filter(row => row.imbalance5 > 0).length / rows.length,
}))
const summarize = (label, from, to) => {
  const rows = minutes.filter(row => row.time >= from && row.time < to)
  const result = { label, from, toExclusive: to, minutes: rows.length,
    updates: rows.reduce((sum, row) => sum + row.updates, 0) }
  for (const field of ['bid5', 'ask5', 'bid2', 'ask2', 'imbalance5', 'imbalance2', 'spreadBps', 'bidHeavyPct']) {
    result[field] = round(mean(rows, field))
  }
  result.firstBid = rows[0]?.firstBid ?? null
  result.firstAsk = rows[0]?.firstAsk ?? null
  result.lastBid = rows.at(-1)?.lastBid ?? null
  result.lastAsk = rows.at(-1)?.lastAsk ?? null
  result.midMovePct = rows.length ? round(100 * (rows.at(-1).lastMid / rows[0].firstMid - 1), 3) : null
  return result
}
const report = { symbol, date, timezone: 'Asia/Kolkata', valid, invalid,
  note: 'Displayed five-level snapshots; minute means weighted equally. Depth is resting liquidity, not executed trade flow.',
  baseline: summarize('baseline', baseFrom, baseTo), focus: summarize('focus', focusFrom, focusTo),
  minutes: minutes.map(row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'number' ? round(v, 3) : v]))) }
let out = path.join('reports', `${date}-${symbol}-${baseFrom.replace(':', '')}-${baseTo.replace(':', '')}-vs-${focusFrom.replace(':', '')}-${focusTo.replace(':', '')}-depth.json`)
for (let suffix = 2; fs.existsSync(out); suffix++) out = out.replace(/(?:-\d+)?\.json$/, `-${suffix}.json`)
fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' })
console.log(JSON.stringify({ reportFile: out, ...report }, null, 2))
