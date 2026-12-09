import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const date = process.argv[2] || '2026-12-07'
const symbols = ['AUBANK', 'AXISBANK', 'BANDHANBNK', 'BANKBARODA', 'BANKINDIA', 'CANBK', 'FEDERALBNK', 'HDFCBANK', 'ICICIBANK', 'IDFCFIRSTB', 'INDIANB', 'INDUSINDBK', 'KOTAKBANK', 'PNB', 'RBLBANK', 'SBIN', 'UNIONBANK', 'YESBANK']
const indexSymbols = ['NIFTYIT']
const minuteMs = 60_000
const start = Date.parse(`${date}T09:15:00+05:30`)
const cutoff = Date.parse(`${date}T09:20:00+05:30`)
const pct = (last, first) => first ? 100 * (last / first - 1) : null
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null
const round = (value, digits = 3) => Number.isFinite(value) ? Number(value.toFixed(digits)) : null
const clock = at => new Date(at + 330 * minuteMs).toISOString().slice(11, 19)
const lines = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean) : []

function candles(symbol) {
  const file = path.join(root, 'db', 'candles', `${symbol}.jsonl`)
  return lines(file).flatMap(line => {
    try {
      const row = JSON.parse(line), at = Number(row.time) * 1000
      return at >= start && at < cutoff && !row.partial ? [{ ...row, at }] : []
    } catch { return [] }
  }).sort((left, right) => left.at - right.at)
}

function book(data) {
  const bids = [], asks = []
  for (let level = 1; level <= 5; level++) {
    bids.push({ price: +data[`bid_price${level}`], size: +data[`bid_size${level}`] })
    asks.push({ price: +data[`ask_price${level}`], size: +data[`ask_size${level}`] })
  }
  if (bids.some(row => !Number.isFinite(row.price) || !Number.isFinite(row.size)) ||
      asks.some(row => !Number.isFinite(row.price) || !Number.isFinite(row.size)) ||
      bids[0].price <= 0 || bids[0].price >= asks[0].price) return null
  const bidTotal = bids.reduce((sum, row) => sum + row.size, 0)
  const askTotal = asks.reduce((sum, row) => sum + row.size, 0)
  const bid2 = bids[0].size + bids[1].size
  const ask2 = asks[0].size + asks[1].size
  return {
    bid: bids[0].price, ask: asks[0].price, bid1: bids[0].size, ask1: asks[0].size,
    bidShare: 100 * bidTotal / (bidTotal + askTotal),
    bid2Share: 100 * bid2 / (bid2 + ask2),
    spreadBps: 10000 * (asks[0].price - bids[0].price) / ((asks[0].price + bids[0].price) / 2),
  }
}

function analyze(symbol) {
  const bars = candles(symbol)
  const buckets = new Map(bars.map(candle => [candle.at, { candle, samples: [], ofi: [], proxyVolume: 0, proxySigned: 0 }]))
  const depthFile = path.join(root, 'db', 'cash-depth', date, symbol, `${symbol}.jsonl`)
  let previous = null, lastTrade = null, tick = 0, firstDepth = null, lastDepth = null
  let validDepth = 0, distinctTrades = 0
  for (const line of lines(depthFile)) {
    const receivedMatch = line.match(/"receivedAt":"([^"]+)"/)
    if (!receivedMatch) continue
    const receivedAt = Date.parse(receivedMatch[1])
    if (receivedAt >= cutoff) break
    if (receivedAt < start) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    const current = book(row.data ?? {})
    if (!current) continue
    const bucket = buckets.get(Math.floor(receivedAt / minuteMs) * minuteMs)
    if (!bucket) continue
    firstDepth ??= receivedAt
    lastDepth = receivedAt
    validDepth++
    bucket.samples.push({ at: receivedAt, ...current })
    if (previous && receivedAt - previous.at <= 90_000) {
      const prior = previous.book
      const rawOfi = (current.bid >= prior.bid ? current.bid1 : 0) - (current.bid <= prior.bid ? prior.bid1 : 0) -
        (current.ask <= prior.ask ? current.ask1 : 0) + (current.ask >= prior.ask ? prior.ask1 : 0)
      bucket.ofi.push(rawOfi / ((current.bid1 + current.ask1 + prior.bid1 + prior.ask1) / 2 || 1))
    }
    previous = { at: receivedAt, book: current }

    const context = row.marketContext
    const tradeAt = Date.parse(context?.priceAt)
    const price = +context?.price, volume = +context?.cumulativeVolume
    if (!Number.isFinite(tradeAt) || tradeAt < start || tradeAt >= cutoff ||
        !Number.isFinite(price) || !Number.isFinite(volume) || (lastTrade && tradeAt <= lastTrade.at)) continue
    const tradeBucket = buckets.get(Math.floor(tradeAt / minuteMs) * minuteMs)
    if (!tradeBucket) continue
    distinctTrades++
    if (lastTrade) {
      if (price > lastTrade.price) tick = 1
      else if (price < lastTrade.price) tick = -1
      const delta = Math.max(0, volume - lastTrade.volume)
      tradeBucket.proxyVolume += delta
      tradeBucket.proxySigned += delta * tick
    }
    lastTrade = { at: tradeAt, price, volume }
  }

  const minutes = [...buckets].map(([at, bucket]) => {
    const candle = bucket.candle, samples = bucket.samples
    return {
      minute: clock(at).slice(0, 5), open: candle.open, high: candle.high, low: candle.low, close: candle.close,
      volume: candle.volume, candleReturnPct: round(pct(candle.close, candle.open)),
      closeLocationPct: round(candle.high > candle.low ? 100 * (candle.close - candle.low) / (candle.high - candle.low) : 50, 1),
      depthUpdates: samples.length,
      bidSharePct: round(mean(samples.map(row => row.bidShare)), 1),
      top2BidSharePct: round(mean(samples.map(row => row.bid2Share)), 1),
      bidDominantUpdatesPct: samples.length ? round(100 * samples.filter(row => row.bidShare > 50).length / samples.length, 1) : null,
      normalizedOfi: round(mean(bucket.ofi)),
      midMovePct: samples.length > 1 ? round(pct((samples.at(-1).bid + samples.at(-1).ask) / 2, (samples[0].bid + samples[0].ask) / 2)) : null,
      meanSpreadBps: round(mean(samples.map(row => row.spreadBps)), 2),
      tickProxyVolume: bucket.proxyVolume,
      tickProxyDeltaPct: bucket.proxyVolume ? round(100 * bucket.proxySigned / bucket.proxyVolume, 1) : null,
    }
  })
  const totalVolume = minutes.reduce((sum, row) => sum + (+row.volume || 0), 0)
  const proxyVolume = minutes.reduce((sum, row) => sum + row.tickProxyVolume, 0)
  const proxySigned = minutes.reduce((sum, row) => sum + row.tickProxyVolume * (row.tickProxyDeltaPct ?? 0) / 100, 0)
  const sampled = minutes.filter(row => row.depthUpdates)
  return {
    symbol, candleCount: bars.length, firstDepth: firstDepth ? clock(firstDepth) : null,
    lastDepth: lastDepth ? clock(lastDepth) : null, validDepthUpdates: validDepth, distinctTradeSnapshots: distinctTrades,
    windowReturnPct: bars.length ? round(pct(bars.at(-1).close, bars[0].open)) : null,
    totalCandleVolume: totalVolume, meanBidSharePct: round(mean(sampled.map(row => row.bidSharePct)), 1),
    meanNormalizedOfi: round(mean(sampled.map(row => row.normalizedOfi).filter(Number.isFinite))),
    tickProxyCoveragePct: totalVolume ? round(100 * proxyVolume / totalVolume, 1) : null,
    tickProxyDeltaPct: proxyVolume ? round(100 * proxySigned / proxyVolume, 1) : null,
    minutes,
  }
}

const report = {
  date, window: '09:15:00-09:19:59 IST; five completed one-minute candles',
  methodology: 'Every valid five-level depth update is sampled. Quote OFI measures top-level bid/ask changes. Tick-proxy delta signs changes in cumulative traded volume using the last-price tick direction.',
  caveat: 'Displayed depth changes can be cancellations or replacements; OFI and tick-rule delta are proxies, not exchange aggressor-side prints.',
  index: indexSymbols.map(symbol => {
    const rows = candles(symbol)
    return { symbol, candleCount: rows.length, windowReturnPct: rows.length ? round(pct(rows.at(-1).close, rows[0].open)) : null,
      minutes: rows.map(row => ({ minute: clock(row.at).slice(0, 5), open: row.open, high: row.high, low: row.low, close: row.close,
        volume: row.volume, candleReturnPct: round(pct(row.close, row.open)) })) }
  }),
  stocks: symbols.map(analyze),
}

let output = path.join(root, 'reports', `${date}-0915-0920-bank-candle-depth-flow.json`)
let suffix = 2
while (fs.existsSync(output)) output = path.join(root, 'reports', `${date}-0915-0920-bank-candle-depth-flow-${suffix++}.json`)
fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n')
console.log(`Saved ${output}`)
for (const row of report.stocks) console.log(`${row.symbol}: return ${row.windowReturnPct}%, bid share ${row.meanBidSharePct}%, OFI ${row.meanNormalizedOfi}, tick delta ${row.tickProxyDeltaPct}%, updates ${row.validDepthUpdates}`)
for (const row of report.index) console.log(`${row.symbol}: return ${row.windowReturnPct}%, candles ${row.candleCount}`)
