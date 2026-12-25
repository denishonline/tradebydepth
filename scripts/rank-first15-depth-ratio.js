import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const date = process.argv[2] ?? '2026-12-18'
const startText = process.argv[3] ?? '09:15'
const endText = process.argv[4] ?? '09:30'
const threshold = Number(process.argv[5] ?? 10)
const ist = '+05:30'
const start = Date.parse(`${date}T${startText}:00${ist}`)
const end = Date.parse(`${date}T${endText}:00${ist}`) + 60_000
const base = path.join(root, 'db', 'cash-depth', date)
const symbols = fs.existsSync(base) ? fs.readdirSync(base).filter(symbol => fs.existsSync(path.join(base, symbol, `${symbol}.jsonl`))) : []
const read = file => fs.readFileSync(file, 'utf8').split(/\r?\n/).flatMap(line => { try { return line.trim() ? [JSON.parse(line)] : [] } catch { return [] } })
const scan = symbol => {
  const state = {}, rows = []
  for (const event of read(path.join(base, symbol, `${symbol}.jsonl`))) {
    const at = Date.parse(event.receivedAt)
    if (!Number.isFinite(at) || at < start || at >= end) continue
    if (event.kind === 'checkpoint' || event.book) for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, event.data ?? {})
    const bid = +state.bid_size1, ask = +state.ask_size1
    if (Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0) rows.push({ bid, ask })
  }
  const sellCount = rows.filter(row => row.ask / row.bid > threshold).length
  const buyCount = rows.filter(row => row.bid / row.ask > threshold).length
  return { symbol, snapshots: rows.length, sellRatioCount: sellCount, buyRatioCount: buyCount, maxCount: Math.max(sellCount, buyCount), side: sellCount >= buyCount ? 'ask/bid' : 'bid/ask' }
}
const ranked = symbols.map(scan).filter(row => row.maxCount > 20).sort((a, b) => b.maxCount - a.maxCount || b.snapshots - a.snapshots).slice(0, 10)
console.log(JSON.stringify({ date, window: `${startText}-${endText}`, threshold: `${threshold}x`, ranked }, null, 2))
