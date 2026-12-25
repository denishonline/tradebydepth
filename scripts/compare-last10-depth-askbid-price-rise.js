import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const dates = ['2026-12-07','2026-12-08','2026-12-09','2026-12-10','2026-12-11','2026-12-14','2026-12-15','2026-12-16','2026-12-17','2026-12-18']
const targetDate = '2026-12-18'
const startText = '09:15', endText = '09:30', threshold = 100
const ist = '+05:30'
const baseStart = path.join(root, 'db', 'cash-depth')
const read = file => fs.readFileSync(file, 'utf8').split(/\r?\n/).flatMap(line => { try { return line.trim() ? [JSON.parse(line)] : [] } catch { return [] } })
const scan = (date, symbol) => {
  const start = Date.parse(`${date}T${startText}:00${ist}`), end = Date.parse(`${date}T${endText}:00${ist}`) + 60_000
  const file = path.join(baseStart, date, symbol, `${symbol}.jsonl`)
  if (!fs.existsSync(file)) return null
  const state = {}, rows = []
  for (const event of read(file)) {
    const at = Date.parse(event.receivedAt)
    if (!Number.isFinite(at) || at < start || at >= end) continue
    if (event.kind === 'checkpoint' || event.book) for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, event.data ?? {})
    const bp = +state.bid_price1, ap = +state.ask_price1, bid = +state.bid_size1, ask = +state.ask_size1
    if (bp > 0 && ap > 0 && bid > 0 && ask > 0) rows.push({ at, mid: (bp + ap) / 2, ratio: ask / bid })
  }
  let active = false, episodes = 0, maxRatio = 0
  for (const row of rows) {
    maxRatio = Math.max(maxRatio, row.ratio)
    if (row.ratio > threshold && !active) { active = true; episodes++ }
    if (row.ratio <= threshold) active = false
  }
  const first = rows[0]?.mid, last = rows.at(-1)?.mid
  return { ratioEpisodes: episodes, maxRatio, priceChangePct: first && last ? 100 * (last / first - 1) : null }
}
const latestDir = path.join(baseStart, targetDate)
const symbols = fs.readdirSync(latestDir).filter(symbol => fs.existsSync(path.join(latestDir, symbol, `${symbol}.jsonl`)))
const all = []
for (const symbol of symbols) {
  const sessions = dates.map(date => scan(date, symbol)).filter(Boolean)
  if (sessions.length !== dates.length) continue
  const target = sessions.at(-1)
  if (!(target.priceChangePct > 0) || target.ratioEpisodes < 1) continue
  const avgEpisodes = sessions.reduce((sum, row) => sum + row.ratioEpisodes, 0) / sessions.length
  const avgPrice = sessions.reduce((sum, row) => sum + (row.priceChangePct ?? 0), 0) / sessions.length
  all.push({ symbol, dec18Episodes: target.ratioEpisodes, dec18MaxRatio: Number(target.maxRatio.toFixed(2)), dec18PriceIncreasePct: Number(target.priceChangePct.toFixed(3)), avg10Episodes: Number(avgEpisodes.toFixed(1)), avg10PriceChangePct: Number(avgPrice.toFixed(3)) })
}
all.sort((a, b) => b.dec18Episodes - a.dec18Episodes || b.dec18PriceIncreasePct - a.dec18PriceIncreasePct)
console.log(JSON.stringify({ dates, window: '09:15-09:30 IST', rule: 'Ask/Bid >100x counted once per continuous episode; positive 18 Dec midpoint change required', top10: all.slice(0, 10) }, null, 2))
