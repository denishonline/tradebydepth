import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const date = process.argv[2] ?? '2026-12-18'
const startText = process.argv[3] ?? '09:15'
const endText = process.argv[4] ?? '09:17'
const IST = '+05:30'
const start = Date.parse(`${date}T${startText}:00${IST}`)
const end = Date.parse(`${date}T${endText}:00${IST}`) + 60_000
const round = (x, p = 2) => Number.isFinite(x) ? Number(x.toFixed(p)) : null
const symbols = fs.readdirSync(path.join(root, 'db', 'cash-depth')).filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x))
  .includes(date) ? fs.readdirSync(path.join(root, 'db', 'cash-depth', date)).filter(x => fs.existsSync(path.join(root, 'db', 'cash-depth', date, x, `${x}.jsonl`))) : []
const read = file => fs.readFileSync(file, 'utf8').split(/\r?\n/).flatMap(line => { try { return line.trim() ? [JSON.parse(line)] : [] } catch { return [] } })

function scan(symbol) {
  const file = path.join(root, 'db', 'cash-depth', date, symbol, `${symbol}.jsonl`)
  const state = {}, rows = []
  for (const event of read(file)) {
    const at = Date.parse(event.receivedAt)
    if (!Number.isFinite(at) || at < start || at >= end) continue
    if (event.kind === 'checkpoint' || event.book) for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, event.data ?? {})
    const bp = +state.bid_price1, ap = +state.ask_price1
    const bids = Array.from({ length: 5 }, (_, i) => +state[`bid_size${i + 1}`])
    const asks = Array.from({ length: 5 }, (_, i) => +state[`ask_size${i + 1}`])
    if (![bp, ap, ...bids, ...asks].every(Number.isFinite) || ap <= bp) continue
    rows.push({ at, mid: (bp + ap) / 2, bid: bids.reduce((a, b) => a + b, 0), ask: asks.reduce((a, b) => a + b, 0), bestBidQty: bids[0], bestAskQty: asks[0] })
  }
  let sellAndFalling = 0, sellDominant = 0, priceFalling = 0, bestLevelRatioAbove5 = 0, bestLevelBidAskRatioAbove5 = 0
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].bestBidQty > 0 && rows[i].bestAskQty / rows[i].bestBidQty > 5) bestLevelRatioAbove5++
    const sell = rows[i].ask > rows[i].bid, falling = rows[i].mid < rows[i - 1].mid
    if (sell) sellDominant++
    if (falling) priceFalling++
    if (sell && falling) sellAndFalling++
  }
  const first = rows[0]?.mid, last = rows.at(-1)?.mid
  bestLevelRatioAbove5 = rows.filter(row => row.bestBidQty > 0 && row.bestAskQty / row.bestBidQty > 5).length
  bestLevelBidAskRatioAbove5 = rows.filter(row => row.bestAskQty > 0 && row.bestBidQty / row.bestAskQty > 5).length
  const minuteGroups = new Map()
  for (const row of rows) { const minute = new Date(row.at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }); const group = minuteGroups.get(minute) ?? []; group.push(row); minuteGroups.set(minute, group) }
  const minuteAverages = [...minuteGroups.values()].map(group => ({ bid: group.reduce((sum, row) => sum + row.bid, 0) / group.length, ask: group.reduce((sum, row) => sum + row.ask, 0) / group.length }))
  const threeMinuteBid = minuteAverages.reduce((sum, row) => sum + row.bid, 0), threeMinuteAsk = minuteAverages.reduce((sum, row) => sum + row.ask, 0)
  return { symbol, snapshots: rows.length, sellDominantSnapshots: sellDominant, priceFallingSnapshots: priceFalling, sellAndFallingSnapshots: sellAndFalling, sellAndFallingPct: round(100 * sellAndFalling / Math.max(1, rows.length - 1)), bestLevelRatioAbove5, bestLevelBidAskRatioAbove5, threeMinuteAvgBuyQty: round(threeMinuteBid), threeMinuteAvgSellQty: round(threeMinuteAsk), threeMinuteSellBuyRatio: round(threeMinuteAsk / (threeMinuteBid || 1), 2), threeMinuteBuySellRatio: round(threeMinuteBid / (threeMinuteAsk || 1), 2), midpointChangePct: round(100 * (last / first - 1), 3) }
}

const rows = symbols.map(scan).filter(x => x.snapshots >= 2).sort((a, b) => b.sellAndFallingSnapshots - a.sellAndFallingSnapshots || a.midpointChangePct - b.midpointChangePct || b.sellAndFallingPct - a.sellAndFallingPct).map((x, i) => ({ rank: i + 1, ...x }))
const fallingRows = rows.filter(x => x.midpointChangePct < 0)
const top10 = fallingRows.slice(0, 10).map((row, index) => ({ ...row, rank: index + 1 }))
const report = { date, windowIST: `${startText}–${endText} inclusive`, definition: 'Sell-dominant and fast-falling snapshot = top-five ask quantity > top-five bid quantity AND midpoint lower than the previous depth snapshot; stock must also have a net negative midpoint change across the window.', universe: symbols.length, stocksWithDepth: rows.length, netFallingStocks: fallingRows.length, top10, all: rows }
let n = 1, file
const suffix = `${startText.replace(':', '')}-${endText.replace(':', '')}`
do { file = path.join(root, 'reports', `${date}-${suffix}-sell-vs-buy${n === 1 ? '' : `-${n}`}.json`); n++ } while (fs.existsSync(file))
fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' })
console.log(JSON.stringify({ file, date, universe: symbols.length, stocksWithDepth: rows.length, top10 }, null, 2))
