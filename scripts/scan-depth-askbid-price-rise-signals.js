import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

const root = process.cwd()
const cutoffText = process.argv[2]
const threshold = Number(process.argv[3] ?? 100)
const batchSize = Math.max(1, Number(process.argv[4] ?? 8))
if (!cutoffText) throw new Error('Usage: node scripts/scan-depth-askbid-price-rise-signals.js "YYYY-MM-DD HH:mm" [ratioThreshold]')

const match = cutoffText.trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})$/)
if (!match) throw new Error('Cutoff must be in the form "YYYY-MM-DD HH:mm"')
const [, cutoffDate, hour, minute] = match
const cutoffTime = `${hour.padStart(2, '0')}:${minute}`
const startText = '09:15'
const ist = '+05:30'
const cutoffMs = Date.parse(`${cutoffDate}T${cutoffTime}:00${ist}`)
if (!Number.isFinite(cutoffMs)) throw new Error(`Invalid cutoff: ${cutoffText}`)

const depthRoot = path.join(root, 'db', 'cash-depth')
const allDates = fs.readdirSync(depthRoot).filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date) && date <= cutoffDate).sort()
const sessions = allDates.slice(-10)
if (sessions.length === 0) throw new Error(`No sessions are available on or before ${cutoffDate}`)
if (sessions.length < 10) console.warn(`Using ${sessions.length} available session(s) before ${cutoffDate}`)
const read = async file => (await fsp.readFile(file, 'utf8')).split(/\r?\n/).flatMap(line => { try { return line.trim() ? [JSON.parse(line)] : [] } catch { return [] } })
const scanSession = async (date, symbol) => {
  const start = Date.parse(`${date}T${startText}:00${ist}`)
  const end = date === cutoffDate ? cutoffMs + 60_000 : Date.parse(`${date}T${cutoffTime}:00${ist}`) + 60_000
  const file = path.join(depthRoot, date, symbol, `${symbol}.jsonl`)
  if (!fs.existsSync(file)) return null
  const state = {}, rows = []
  for (const event of await read(file)) {
    const at = Date.parse(event.receivedAt)
    if (!Number.isFinite(at) || at < start || at >= end) continue
    if (event.kind === 'checkpoint' || event.book) for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, event.data ?? {})
    const bidPrice = +state.bid_price1, askPrice = +state.ask_price1, bid = +state.bid_size1, ask = +state.ask_size1
    if (bidPrice > 0 && askPrice > 0 && bid > 0 && ask > 0) rows.push({ mid: (bidPrice + askPrice) / 2, ratio: ask / bid })
  }
  let active = false, episodes = 0, maxRatio = 0
  for (const row of rows) {
    maxRatio = Math.max(maxRatio, row.ratio)
    if (row.ratio > threshold && !active) { active = true; episodes++ }
    if (row.ratio <= threshold) active = false
  }
  const first = rows[0]?.mid, last = rows.at(-1)?.mid
  return { episodes, maxRatio, priceChangePct: first && last ? 100 * (last / first - 1) : null }
}

const symbols = fs.readdirSync(path.join(depthRoot, cutoffDate)).filter(symbol => sessions.every(date => fs.existsSync(path.join(depthRoot, date, symbol, `${symbol}.jsonl`))))
const results = []
let completed = 0
for (let batchStart = 0; batchStart < symbols.length; batchStart += batchSize) {
  const batch = symbols.slice(batchStart, batchStart + batchSize)
  const batchResults = await Promise.all(batch.map(async symbol => {
    const values = await Promise.all(sessions.map(date => scanSession(date, symbol)))
    completed++
    process.stdout.write(`\rScanning... ${completed}/${symbols.length} ${symbol}`)
    if (values.some(value => !value)) return null
    const current = values.at(-1)
    if (!(current.priceChangePct > 0) || current.episodes < 1) return null
    return { symbol, episodes: current.episodes, maxAskBid: Number(current.maxRatio.toFixed(2)), priceIncreasePct: Number(current.priceChangePct.toFixed(3)), avg10Episodes: Number((values.reduce((sum, value) => sum + value.episodes, 0) / values.length).toFixed(1)) }
  }))
  results.push(...batchResults.filter(Boolean))
}
results.sort((a, b) => b.priceIncreasePct - a.priceIncreasePct || b.episodes - a.episodes)
const top10 = results.slice(0, 10).map((row, index) => ({ rank: index + 1, ...row }))
process.stdout.write('\r' + ' '.repeat(100) + '\r')
console.table(top10)
console.log(`Signals: ${top10.map(row => `NSE:${row.symbol}-EQ`).join(', ')}`)
