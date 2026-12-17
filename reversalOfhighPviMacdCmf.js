import fs from 'node:fs'
import path from 'node:path'

// Chronological reversal scanner. Historical returns are evaluated separately.
const root = process.cwd()
const minuteMs = 60_000
const args = process.argv.slice(2)
const option = name => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const date = option('date') ?? new Date().toISOString().slice(0, 10)
const startText = option('start') ?? '09:15'
const endText = option('end') ?? '10:30'
const side = option('side') ?? 'sell'
const afterText = option('after') ?? startText
const gainersMode = args.includes('--gainers')
const symbols = gainersMode ? fs.readdirSync(path.join(root, 'db', 'candles')).filter(x => x.endsWith('.jsonl')).map(x => x.slice(0, -6)) : args.filter(x => !x.startsWith('--') && x !== option('date') && x !== option('start') && x !== option('end') && x !== option('side') && x !== option('after'))

const fail = message => { console.error(message); process.exitCode = 1 }
if (!symbols.length) {
  fail('Usage: node reversalOfhighPviMacdCmf.js ABB SIEMENS --date 2026-12-17')
  process.exit()
}
if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(startText) || !/^\d{2}:\d{2}$/.test(endText)) {
  fail('Use --date YYYY-MM-DD and --start/--end HH:MM.')
  process.exit()
}
if (!['sell', 'buy'].includes(side)) { fail('--side must be sell or buy'); process.exit() }

const istMs = text => Date.parse(`${date}T${text}:00+05:30`)
const start = istMs(startText), end = istMs(endText) + minuteMs
const minuteOf = at => new Date(at).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })
const readJsonl = file => fs.readFileSync(file, 'utf8').split(/\r?\n/).flatMap(line => {
  try { return line.trim() ? [JSON.parse(line)] : [] } catch { return [] }
})
const finite = x => Number.isFinite(Number(x))
const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null
const round = (x, p = 3) => Number.isFinite(x) ? Number(x.toFixed(p)) : null
const pct = (to, from) => from ? 100 * (to / from - 1) : null

function candles(symbol) {
  const file = path.join(root, 'db', 'candles', `${symbol}.jsonl`)
  if (!fs.existsSync(file)) return []
  return readJsonl(file).flatMap(row => {
    const at = Number(row.time) * 1000
    if (!Number.isFinite(at) || at < start || at >= end) return []
    if (![row.open, row.high, row.low, row.close, row.volume].every(finite)) return []
    return [{ at, minute: minuteOf(at), open: +row.open, high: +row.high, low: +row.low, close: +row.close, volume: +row.volume }]
  }).sort((a, b) => a.at - b.at)
}

function depthByMinute(symbol) {
  const file = path.join(root, 'db', 'cash-depth', date, symbol, `${symbol}.jsonl`)
  if (!fs.existsSync(file)) return new Map()
  const state = {}, buckets = new Map()
  for (const event of readJsonl(file)) {
    const at = Date.parse(event.receivedAt)
    if (!Number.isFinite(at) || at < start || at >= end) continue
    if (event.kind === 'checkpoint') for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, event.data ?? {})
    const bidPrices = Array.from({ length: 5 }, (_, i) => +state[`bid_price${i + 1}`])
    const askPrices = Array.from({ length: 5 }, (_, i) => +state[`ask_price${i + 1}`])
    const bids = Array.from({ length: 5 }, (_, i) => +state[`bid_size${i + 1}`])
    const asks = Array.from({ length: 5 }, (_, i) => +state[`ask_size${i + 1}`])
    if (![...bidPrices, ...askPrices, ...bids, ...asks].every(Number.isFinite) || askPrices[0] <= bidPrices[0]) continue
    const bidTotal = bids.reduce((a, b) => a + b, 0), askTotal = asks.reduce((a, b) => a + b, 0)
    const minute = minuteOf(at), row = buckets.get(minute) ?? { bidShare: [], bidTotal: [], askTotal: [], bestBid: [], bestAsk: [] }
    row.bidShare.push(100 * bidTotal / (bidTotal + askTotal || 1))
    row.bidTotal.push(bidTotal); row.askTotal.push(askTotal); row.bestBid.push(bidPrices[0]); row.bestAsk.push(askPrices[0])
    buckets.set(minute, row)
  }
  return new Map([...buckets].map(([minute, row]) => [minute, {
    minute, bidShare: mean(row.bidShare), bidTotal: mean(row.bidTotal), askTotal: mean(row.askTotal),
    bestBid: mean(row.bestBid), bestAsk: mean(row.bestAsk), samples: row.bidShare.length
  }]))
}

function ema(values, period) {
  if (!values.length) return []
  const alpha = 2 / (period + 1), out = [values[0]]
  for (let i = 1; i < values.length; i++) out.push(alpha * values[i] + (1 - alpha) * out[i - 1])
  return out
}

function indicators(rows) {
  const closes = rows.map(x => x.close), volumes = rows.map(x => x.volume)
  const e12 = ema(closes, 12), e26 = ema(closes, 26), macd = closes.map((_, i) => e12[i] - e26[i]), signal = ema(macd, 9)
  const cmf = rows.map((_, i) => {
    const from = Math.max(0, i - 19), window = rows.slice(from, i + 1)
    const mfv = window.reduce((sum, x) => sum + (x.high === x.low ? 0 : ((2 * x.close - x.high - x.low) / (x.high - x.low)) * x.volume), 0)
    return mfv / (window.reduce((sum, x) => sum + x.volume, 0) || 1)
  })
  const pvi = [1000]
  for (let i = 1; i < rows.length; i++) pvi.push(pvi[i - 1] + (volumes[i] > volumes[i - 1] ? pct(closes[i], closes[i - 1]) / 100 * pvi[i - 1] : 0))
  return { macd, signal, cmf, pvi }
}

function scan(symbol) {
  symbol = symbol.replace(/-EQ$/i, '')
  const rows = candles(symbol)
  const opening = rows.find(x => x.minute === startText)
  const openingGainPct = opening ? 100 * (Math.max(...rows.map(x => x.high)) - opening.open) / opening.open : null
  if (gainersMode && (openingGainPct == null || openingGainPct <= 0.8)) return null
  const depth = depthByMinute(symbol)
  if (rows.length < 10) return { symbol, status: 'insufficient candles', candleCount: rows.length }
  const ind = indicators(rows)
  const candidates = []
  const signals = []
  for (let i = 5; i < rows.length - 1; i++) {
    if (rows[i].at < istMs(afterText) || rows[i].at >= end) continue
    const prior = rows.slice(Math.max(0, i - 5), i), current = rows[i], confirm = rows[i + 1]
    if (confirm.at >= end || confirm.at !== current.at + minuteMs) continue
    // The local high is the recent swing high immediately before the break;
    // the break candle itself need not print a new high.
    const recentHigh = side === 'sell' ? Math.max(...prior.map(x => x.high)) : Math.min(...prior.map(x => x.low))
    const localHigh = side === 'sell' ? recentHigh > current.close : recentHigh < current.close
    const breakLow = side === 'sell' ? current.close < rows[i - 1].low : current.close > rows[i - 1].high
    const followThrough = side === 'sell' ? confirm.close < current.close : confirm.close > current.close
    if (!breakLow || !followThrough) continue
    const d0 = depth.get(current.minute), d1 = depth.get(confirm.minute)
    const depthBearish = Boolean(d0 && d1 && d0.bidShare < 45 && d1.bidShare < 45 && d1.bestBid <= d0.bestBid && d1.askTotal >= d1.bidTotal)
    const priorVolume = mean(rows.slice(Math.max(0, i - 5), i).map(x => x.volume))
    const volumeExpansion = current.volume >= priorVolume
    const macdBearish = ind.macd[i + 1] < ind.signal[i + 1] && ind.macd[i + 1] <= ind.macd[i]
    const cmfBearish = ind.cmf[i + 1] < 0
    const pviBearish = ind.pvi[i + 1] <= ind.pvi[Math.max(0, i - 2)]
    const indicatorScore = [macdBearish, cmfBearish, pviBearish].filter(Boolean).length
    const dropFromHighPct = side === 'sell' ? 100 * (recentHigh - confirm.close) / recentHigh : 100 * (confirm.close - recentHigh) / recentHigh
    const liveSignal = localHigh && dropFromHighPct >= 0.4 && d0 && d1 && (side === 'sell' ? d1.bestBid < d0.bestBid && ind.macd[i + 1] < ind.macd[i] : d1.bestAsk > d0.bestAsk && ind.macd[i + 1] > ind.macd[i]) && volumeExpansion
    if (args.includes('--diagnose')) candidates.push({ time: current.minute, confirm: confirm.minute, close: current.close, dropFromHighPct: round(100 * (Math.max(...prior.map(x=>x.high)) - confirm.close) / Math.max(...prior.map(x=>x.high)), 3), bid0: round(d0?.bidShare,1), bid1:round(d1?.bidShare,1), bidDown: d0 && d1 ? d1.bestBid < d0.bestBid : null, vol: round(current.volume/priorVolume,2), macd:round(ind.macd[i+1]-ind.signal[i+1],3), macdSlope:round(ind.macd[i+1]-ind.macd[i],3), cmf:round(ind.cmf[i+1],3), pvi:round(ind.pvi[i+1]-ind.pvi[i-2],3) })
    if (!liveSignal) continue
    const signal = {
      symbol, side: side.toUpperCase(), status: 'LIVE_SIGNAL', openingGainPct: round(openingGainPct, 3),
      signalTime: confirm.minute, breakTime: current.minute, nextCompletedCandleTime: minuteOf(confirm.at + minuteMs),
      signalPrice: confirm.close, moveFromExtremePct: round(dropFromHighPct),
      bidShareAtBreak: round(d0?.bidShare, 2), bidShareAtConfirm: round(d1?.bidShare, 2),
      depthBearish, volumeExpansion, indicatorScore, indicators: { macdBearish, cmfBearish, pviBearish },
      note: 'Signal is available at the end of the confirmation candle; entry price is not known yet.'
    }
    if (!args.includes('--all')) return signal
    signals.push(signal)
  }
  if (signals.length) return signals
  return { symbol, status: 'no confirmed reversal', openingGainPct: round(openingGainPct, 3), ...(args.includes('--diagnose') ? { candidates } : {}) }
}

const results = symbols.flatMap(scan).filter(Boolean)
const report = { date, windowIST: `${startText}-${endText}`, universe: symbols.length, gainers: gainersMode ? new Set(results.map(x => x.symbol)).size : null, signals: results.filter(x => x.status === 'LIVE_SIGNAL').length, rule: {
  candle: side === 'sell' ? 'recent high, close below previous low, next candle lower' : 'recent low, close above previous high, next candle higher',
  depth: side === 'sell' ? 'best bid falls between break and confirmation minutes' : 'best ask rises between break and confirmation minutes',
  volume: 'break-candle volume >= prior five-candle average',
  indicators: `MACD line ${side === 'sell' ? 'falls' : 'rises'} at confirmation; PVI and CMF are diagnostic only`,
  chronological: 'No candle or depth record after the confirmation minute is used to create the signal; execution is evaluated at the next completed candle.'
}, results }
if (gainersMode) {
  const reports = path.join(root, 'reports')
  let n = 1, file
  do { file = path.join(reports, `${date}-opening-gainers-reversal${n === 1 ? '' : `-${n}`}.json`); n++ } while (fs.existsSync(file))
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' })
  console.log(JSON.stringify({ report: file, universe: report.universe, gainers: report.gainers, signals: report.signals, results: results.filter(x => x.status === 'LIVE_SIGNAL') }, null, 2))
} else console.log(JSON.stringify(report, null, 2))
