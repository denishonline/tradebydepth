import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const MINUTE = 60_000
const IST = '+05:30'
const argv = process.argv.slice(2)
const jsonMode = argv.includes('--json')
const progress = message => process[jsonMode ? 'stderr' : 'stdout'].write(message)
const input = String(argv[0] || '').trim().replace('T', ' ')
const rangeArg = argv.slice(1).find(arg => !String(arg).startsWith('--'))
const match = input.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})$/)
if (!match) throw new Error('Usage: node scripts/scan-top5-bid-green-sell.js "YYYY-MM-DD H:mm" ["YYYY-MM-DD H:mm"]')
const [, DATE, rawHour, rawMinute] = match
const hour = Number(rawHour), minute = Number(rawMinute)
if (hour > 23 || minute > 59) throw new Error('Invalid cutoff datetime.')
const cutoffClock = `${String(hour).padStart(2, '0')}:${rawMinute}`
const startInput = String(rangeArg || `${DATE} 09:15`).trim().replace('T', ' ')
const startMatch = startInput.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})$/)
if (!startMatch || startMatch[1] !== DATE) throw new Error('Start datetime must use the same date as the cutoff.')
const startClock = `${String(Number(startMatch[2])).padStart(2, '0')}:${startMatch[3]}`
const startAt = Date.parse(`${DATE}T${startClock}:00${IST}`)
const cutoffAt = Date.parse(`${DATE}T${cutoffClock}:00${IST}`)
if (!Number.isFinite(startAt) || !Number.isFinite(cutoffAt) || startAt < Date.parse(`${DATE}T09:15:00${IST}`) || cutoffAt < startAt + 2 * MINUTE) throw new Error('Invalid scan range. Start must be at or after 09:15 and cutoff must be at least two minutes later.')
const endExclusive = cutoffAt
const openingStart = startAt
const sellEndAt = Date.parse(`${DATE}T15:30:00${IST}`)
const round = (value, digits = 2) => Number.isFinite(value) ? Number(value.toFixed(digits)) : null
const readLines = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean) : []
const dateFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' })
const clockFormatter = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false })
const sessionDate = at => dateFormatter.format(new Date(at))
const clock = at => clockFormatter.format(new Date(at))

function parseBook(state) {
  let bidTotal = 0, askTotal = 0
  for (let level = 1; level <= 5; level++) {
    const bid = Number(state[`bid_size${level}`]), ask = Number(state[`ask_size${level}`])
    if (!Number.isFinite(bid) || !Number.isFinite(ask)) return null
    bidTotal += bid; askTotal += ask
  }
  return bidTotal + askTotal > 0 ? { bidTotal, askTotal, bidShare: 100 * bidTotal / (bidTotal + askTotal) } : null
}

function depthByMinute(symbol, limitAt = endExclusive) {
  const file = path.join(ROOT, 'db', 'cash-depth', DATE, symbol, `${symbol}.jsonl`)
  const state = {}, rows = []
  for (const line of readLines(file)) {
    let event; try { event = JSON.parse(line) } catch { continue }
    const at = Date.parse(event.receivedAt)
    if (!Number.isFinite(at) || at < openingStart || at >= limitAt) continue
    if (event.kind === 'checkpoint' || event.book) for (const key of Object.keys(state)) delete state[key]
    const previous = { ...state }
    Object.assign(state, event.data ?? {})
    const book = parseBook(state); if (!book) continue
    let ofi = 0
    const bid = Number(state.bid_price1), ask = Number(state.ask_price1), prevBid = Number(previous.bid_price1), prevAsk = Number(previous.ask_price1)
    const bid1 = Number(state.bid_size1), ask1 = Number(state.ask_size1), prevBid1 = Number(previous.bid_size1), prevAsk1 = Number(previous.ask_size1)
    const previousAt = rows.at(-1)?.at
    if (Number.isFinite(previousAt) && at - previousAt <= 90_000 && [bid, ask, prevBid, prevAsk, bid1, ask1, prevBid1, prevAsk1].every(Number.isFinite))
      ofi = ((bid >= prevBid ? bid1 : 0) - (bid <= prevBid ? prevBid1 : 0) - (ask <= prevAsk ? ask1 : 0) + (ask >= prevAsk ? prevAsk1 : 0)) / ((bid1 + ask1 + prevBid1 + prevAsk1) / 2 || 1)
    rows.push({ at, ...book, ofi })
  }
  const byMinute = new Map()
  for (const row of rows) {
    const key = Math.floor((row.at - openingStart) / MINUTE)
    if (!byMinute.has(key)) byMinute.set(key, [])
    byMinute.get(key).push(row)
  }
  return byMinute
}

function candleRows(symbol, limitAt = endExclusive) {
  const file = path.join(ROOT, 'db', 'candles', `${symbol}.jsonl`)
  return readLines(file).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } }).filter(row => {
    const at = Number(row.time) * 1000
    return Number.isFinite(at) && at >= openingStart && at < limitAt
  }).sort((a, b) => a.time - b.time)
}

function openingVolumeRank(symbol) {
  const file = path.join(ROOT, 'db', 'candles', `${symbol}.jsonl`)
  const byDate = new Map()
  const volumeStartClock = '09:15'
  const volumeStartAt = Date.parse(`${DATE}T${volumeStartClock}:00${IST}`)
  const openingDuration = cutoffAt - volumeStartAt
  for (const line of readLines(file)) {
    let row; try { row = JSON.parse(line) } catch { continue }
    const at = Number(row.time) * 1000, date = sessionDate(at)
    if (!Number.isFinite(at)) continue
    const dayStart = Date.parse(`${date}T${volumeStartClock}:00${IST}`), seconds = at - dayStart
    if (seconds >= 0 && seconds < openingDuration) byDate.set(date, (byDate.get(date) || 0) + Number(row.volume || 0))
  }
  const current = byDate.get(DATE) || 0
  const prior = [...byDate.entries()].filter(([date]) => date < DATE).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 10).map(([, volume]) => volume)
  return { rank: prior.length ? 1 + prior.filter(volume => volume > current).length : null, volume: current }
}

function greenBidCount(symbol, candles, depth) {
  let green = 0, qualifying = 0
  for (const candle of candles) {
    if (!(Number(candle.close) > Number(candle.open))) continue
    green++
    const ticks = depth.get(Math.floor((Number(candle.time) * 1000 - openingStart) / MINUTE)) || []
    const bidShare = ticks.length ? ticks.reduce((sum, row) => sum + row.bidShare, 0) / ticks.length : NaN
    if (bidShare > 50) qualifying++
  }
  return { green, qualifying }
}

function redAskCount(candles, depth) {
  let red = 0, qualifying = 0
  for (const candle of candles) {
    if (!(Number(candle.close) < Number(candle.open))) continue
    red++
    const ticks = depth.get(Math.floor((Number(candle.time) * 1000 - openingStart) / MINUTE)) || []
    const askShare = ticks.length ? 100 - ticks.reduce((sum, row) => sum + row.bidShare, 0) / ticks.length : NaN
    if (askShare > 50) qualifying++
  }
  return { red, qualifying }
}

function sellSignals(candles, depth, sellStartAt) {
  const matches = []
  for (let index = 1; index < candles.length; index++) {
    const candle = candles[index], previous = candles[index - 1]
    if (Number(candle.time) * 1000 < sellStartAt) continue
    const ticks = depth.get(Math.floor((Number(candle.time) * 1000 - openingStart) / MINUTE)) || []
    if (!ticks.length) continue
    const bidShare = ticks.reduce((sum, row) => sum + row.bidShare, 0) / ticks.length
    const ofi = ticks.reduce((sum, row) => sum + row.ofi, 0) / ticks.length
    if (candle.close < candle.open && candle.close < previous.close && bidShare > 50 && ofi >= 0)
      matches.push({ epoch: Number(candle.time), time: clock(Number(candle.time) * 1000), candlePct: round(100 * (candle.close / candle.open - 1)), bidShare: round(bidShare, 1), ofi: round(ofi, 3) })
  }
  const confirmed = matches.find(row => matches.some(next => next.epoch === row.epoch + 60))
  return { first: matches[0] || null, confirmed: confirmed || null, matches: matches.length }
}

function buySignals(candles, depth, buyStartAt) {
  const matches = []
  for (let index = 1; index < candles.length; index++) {
    const candle = candles[index], previous = candles[index - 1]
    if (Number(candle.time) * 1000 < buyStartAt) continue
    const ticks = depth.get(Math.floor((Number(candle.time) * 1000 - openingStart) / MINUTE)) || []
    if (!ticks.length) continue
    const bidShare = ticks.reduce((sum, row) => sum + row.bidShare, 0) / ticks.length
    const askShare = 100 - bidShare, ofi = ticks.reduce((sum, row) => sum + row.ofi, 0) / ticks.length
    if (candle.close > candle.open && candle.close > previous.close && askShare > 50 && ofi <= 0)
      matches.push({ epoch: Number(candle.time), time: clock(Number(candle.time) * 1000), candlePct: round(100 * (candle.close / candle.open - 1)), askShare: round(askShare, 1), ofi: round(ofi, 3) })
  }
  const confirmed = matches.find(row => matches.some(next => next.epoch === row.epoch + 60))
  return { first: matches[0] || null, confirmed: confirmed || null, matches: matches.length }
}

const files = fs.readdirSync(path.join(ROOT, 'db', 'candles')).filter(file => file.endsWith('.jsonl') && !file.startsWith('NIFTY'))
const rankedBuy = [], rankedSell = [], nearestBuy = [], nearestSell = []
for (let index = 0; index < files.length; index++) {
  const symbol = files[index].slice(0, -6)
  progress(`\r\x1b[2KScanning... ${index + 1}/${files.length} ${symbol}`)
  const candles = candleRows(symbol), depth = depthByMinute(symbol), volume = openingVolumeRank(symbol), count = greenBidCount(symbol, candles, depth), sellCount = redAskCount(candles, depth)
  const dayGainPct = candles.length ? round(100 * (Number(candles.at(-1).close) / Number(candles[0].open) - 1)) : null
  const greenBidPct = candles.length ? 100 * count.qualifying / candles.length : 0
  const redAskPct = candles.length ? 100 * sellCount.qualifying / candles.length : 0
  const buyPasses = [volume.rank != null && volume.rank < 5, greenBidPct > 50, dayGainPct != null && dayGainPct > 1.5].filter(Boolean).length
  const sellPasses = [volume.rank != null && volume.rank < 5, redAskPct > 50, dayGainPct != null && dayGainPct < -1.5].filter(Boolean).length
  const volumeShortfall = volume.rank == null ? 10 : Math.max(0, volume.rank - 4)
  const buyShortfall = Math.max(0, 50 - greenBidPct) + Math.max(0, 1.5 - (dayGainPct ?? -100)) + volumeShortfall * 5
  const sellShortfall = Math.max(0, 50 - redAskPct) + Math.max(0, (dayGainPct ?? 100) + 1.5) + volumeShortfall * 5
  nearestBuy.push({ symbol, ...count, greenBidPct, volumeRank: volume.rank, openingVolume: volume.volume, dayGainPct, candles, depth, eligible: buyPasses === 3, passes: buyPasses, shortfall: buyShortfall })
  nearestSell.push({ symbol, ...sellCount, greenBidPct, redAskPct, volumeRank: volume.rank, openingVolume: volume.volume, dayLossPct: dayGainPct, candles, depth, eligible: sellPasses === 3, passes: sellPasses, shortfall: sellShortfall })
  if (volume.rank != null && volume.rank < 5 && greenBidPct > 50 && dayGainPct > 1.5)
    rankedBuy.push({ symbol, ...count, greenBidPct, volumeRank: volume.rank, openingVolume: volume.volume, dayGainPct, candles, depth })
  if (volume.rank != null && volume.rank < 5 && redAskPct > 50 && dayGainPct < -1.5)
    rankedSell.push({ symbol, ...sellCount, greenBidPct, redAskPct, volumeRank: volume.rank, openingVolume: volume.volume, dayLossPct: dayGainPct, candles, depth })
}
progress('\n')
rankedBuy.sort((a, b) => b.qualifying - a.qualifying || b.green - a.green || a.symbol.localeCompare(b.symbol))
rankedSell.sort((a, b) => b.qualifying - a.qualifying || b.red - a.red || a.symbol.localeCompare(b.symbol))
const nearestSort = (a, b) => b.passes - a.passes || a.shortfall - b.shortfall || b.qualifying - a.qualifying || a.symbol.localeCompare(b.symbol)
nearestBuy.sort(nearestSort)
nearestSell.sort(nearestSort)
const topBuy = (rankedBuy.length >= 5 ? rankedBuy : nearestBuy).slice(0, 5)
const topSell = (rankedSell.length >= 5 ? rankedSell : nearestSell).slice(0, 5)
const buySignalsList = [], sellSignalsList = []
const scanRows = (rows, side) => {
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    progress(`\r\x1b[2K${side} signal scan... ${index + 1}/${rows.length} ${row.symbol}`)
    const candles = candleRows(row.symbol, sellEndAt), depth = depthByMinute(row.symbol, sellEndAt)
    if (side === 'BUY') {
      row.buy = buySignals(candles, depth, cutoffAt)
      if (row.buy.first) buySignalsList.push(`NSE:${row.symbol}-EQ`)
    } else {
      row.sell = sellSignals(candles, depth, cutoffAt)
      if (row.sell.first) sellSignalsList.push(`NSE:${row.symbol}-EQ`)
    }
  }
}
scanRows(topBuy, 'SELL')
scanRows(topSell, 'BUY')
progress('\n')
const sellTable = topBuy.map(row => ({ Stock: row.symbol, 'Green + Bid %': `${Math.round(row.greenBidPct)}%`, 'Day gain %': row.dayGainPct ?? '-', 'Strict SELL rule': row.greenBidPct > 50 && row.dayGainPct > 1.5 ? 'YES' : 'NO', 'First sell': row.sell.first?.time || '-', 'Bid share %': row.sell.first?.bidShare ?? '-', Signal: row.sell.first ? 'SELL' : 'WATCH' }))
const buyTable = topSell.map(row => ({ Stock: row.symbol, 'Red + Ask %': `${Math.round(row.redAskPct)}%`, 'Day loss %': row.dayLossPct ?? '-', 'Strict BUY rule': row.redAskPct > 50 && row.dayLossPct < -1.5 ? 'YES' : 'NO', 'First buy': row.buy.first?.time || '-', 'Ask share %': row.buy.first?.askShare ?? '-', Signal: row.buy.first ? 'BUY' : 'WATCH' }))
if (jsonMode) {
  process.stdout.write(JSON.stringify({ ok: true, date: DATE, from: startClock, cutoff: cutoffClock, sell: sellTable, buy: buyTable, sellSymbols: sellSignalsList, buySymbols: buySignalsList }))
} else {
  console.log('Sell signals for selected stocks')
  console.table(sellTable)
  console.log(`SELL signals: ${sellSignalsList.length ? sellSignalsList.join(', ') : 'None'}`)
  console.log('BUY signals for selected stocks')
  console.table(buyTable)
  console.log(`BUY signals: ${buySignalsList.length ? buySignalsList.join(', ') : 'None'}`)
}
