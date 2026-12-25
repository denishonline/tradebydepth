import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const date = process.argv[2] ?? '2026-12-18'
const startText = process.argv[3] ?? '09:15'
const endText = process.argv[4] ?? '09:30'
const threshold = Number(process.argv[5] ?? 100)
const ist = '+05:30'
const start = Date.parse(`${date}T${startText}:00${ist}`)
const end = Date.parse(`${date}T${endText}:00${ist}`) + 60_000
const base = path.join(root, 'db', 'cash-depth', date)
const candleDir = path.join(root, 'db', 'candles')
const symbols = fs.existsSync(base) ? fs.readdirSync(base).filter(symbol => fs.existsSync(path.join(base, symbol, `${symbol}.jsonl`)) && fs.existsSync(path.join(candleDir, `${symbol}.jsonl`))) : []
const read = file => fs.readFileSync(file, 'utf8').split(/\r?\n/).flatMap(line => { try { return line.trim() ? [JSON.parse(line)] : [] } catch { return [] } })
const classify = (at, candles) => {
  const minute = Math.floor(at / 60_000) * 60_000
  const next = candles.find(candle => candle.time * 1000 > minute)
  if (!next) return null
  if (next.close > next.open) return 'BUY'
  if (next.close < next.open) return 'SELL'
  return 'FLAT'
}
const scan = symbol => {
  const state = {}, rows = []
  for (const event of read(path.join(base, symbol, `${symbol}.jsonl`))) {
    const at = Date.parse(event.receivedAt)
    if (!Number.isFinite(at) || at < start || at >= end) continue
    if (event.kind === 'checkpoint' || event.book) for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, event.data ?? {})
    const bid = +state.bid_size1, ask = +state.ask_size1
    if (bid > 0 && ask > 0) rows.push({ at, extreme: ask / bid > threshold })
  }
  const candles = read(path.join(candleDir, `${symbol}.jsonl`)).filter(candle => Number.isFinite(candle.time))
  const events = []
  let active = false, startedAt = null
  for (const row of rows) {
    if (row.extreme && !active) { active = true; startedAt = row.at }
    if (!row.extreme && active) {
      const side = classify(row.at, candles)
      if (side) events.push({ startedAt, endedAt: row.at, side })
      active = false
    }
  }
  const buy = events.filter(event => event.side === 'BUY').length
  const sell = events.filter(event => event.side === 'SELL').length
  return { symbol, totalEvents: buy + sell, buyExecutions: buy, sellExecutions: sell, flatEvents: events.filter(event => event.side === 'FLAT').length }
}
const ranked = symbols.map(scan).filter(row => row.totalEvents > 0).sort((a, b) => b.totalEvents - a.totalEvents || b.buyExecutions - a.buyExecutions).slice(0, 10).map((row, index) => ({ rank: index + 1, ...row }))
console.log(JSON.stringify({ date, window: `${startText}-${endText}`, rule: `One count per continuous Ask/Bid > ${threshold}x episode; next completed candle classifies execution`, ranked }, null, 2))
