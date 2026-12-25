import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const date = process.argv[2] ?? '2026-12-18'
const startText = process.argv[3] ?? '09:15'
const endText = process.argv[4] ?? '09:30'
const sellThreshold = Number(process.argv[5] ?? 10)
const ist = '+05:30'
const start = Date.parse(`${date}T${startText}:00${ist}`)
const end = Date.parse(`${date}T${endText}:00${ist}`) + 60_000
const base = path.join(root, 'db', 'cash-depth', date)
const symbols = fs.existsSync(base) ? fs.readdirSync(base).filter(symbol => fs.existsSync(path.join(base, symbol, `${symbol}.jsonl`))) : []
const read = file => fs.readFileSync(file, 'utf8').split(/\r?\n/).flatMap(line => { try { return line.trim() ? [JSON.parse(line)] : [] } catch { return [] } })
const format = at => new Date(at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit' })
const scan = symbol => {
  const state = {}, rows = []
  for (const event of read(path.join(base, symbol, `${symbol}.jsonl`))) {
    const at = Date.parse(event.receivedAt)
    if (!Number.isFinite(at) || at < start || at >= end) continue
    if (event.kind === 'checkpoint' || event.book) for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, event.data ?? {})
    const bid = +state.bid_size1, ask = +state.ask_size1
    if (bid > 0 && ask > 0) rows.push({ at, sell: ask / bid > sellThreshold, buy: bid > ask })
  }
  const sellRows = rows.filter(row => row.sell)
  const firstSell = sellRows[0]
  const converted = firstSell ? rows.find(row => row.at > firstSell.at && row.buy) : null
  return converted ? { symbol, sellOccurrences: sellRows.length, conversionTime: format(converted.at), buyDominanceAfterSell: rows.filter(row => row.at > firstSell.at && row.buy).length } : null
}
const ranked = symbols.map(scan).filter(Boolean).sort((a, b) => b.sellOccurrences - a.sellOccurrences).slice(0, 10).map((row, index) => ({ rank: index + 1, ...row }))
console.log(JSON.stringify({ date, window: `${startText}-${endText}`, rule: `Ask/Bid > ${sellThreshold}x first, then Bid > Ask later`, ranked }, null, 2))
