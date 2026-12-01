import fs from 'node:fs'
import path from 'node:path'

// Usage:
//   node scripts/scan-seller-pressure-volume-signals.js "2026-11-19 9:26"
// Optional:
//   --symbols "NSE:BOSCHLTD-EQ,NSE:BDL-EQ,NSE:NYKAA-EQ"
//   --volume-multiple 2 --min-occurrences 4 --min-candle-return -0.05

const ROOT = process.cwd()
const IST_OFFSET_MS = 330 * 60_000
const OPEN_MINUTE = 9 * 60 + 15

function option(name, fallback = null) {
  const prefix = `--${name}=`
  const inline = process.argv.find(value => value.startsWith(prefix))
  if (inline) return inline.slice(prefix.length)
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 ? process.argv[index + 1] : fallback
}

function parseCutoff(value) {
  const match = String(value ?? '').trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*IST)?$/i)
  if (!match) throw new Error('Usage: node scripts/scan-seller-pressure-volume-signals.js "YYYY-MM-DD H:MM" [--symbols "NSE:AAA-EQ,..."]')
  const hour = Number(match[2]), minute = Number(match[3]), second = Number(match[4] ?? 0)
  if (hour > 23 || minute > 59 || second > 59) throw new Error('Invalid cutoff time.')
  return { date: match[1], minute: hour * 60 + minute, label: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`, second }
}

const positional = process.argv.slice(2).filter(value => !value.startsWith('--') && !['symbols', 'volume-multiple', 'min-occurrences', 'min-candle-return'].some(name => process.argv[process.argv.indexOf(value) - 1] === `--${name}`))
const cutoffText = positional.length >= 2 && /^\d{4}-\d{2}-\d{2}$/.test(positional[0]) ? `${positional[0]} ${positional[1]}` : positional[0]
const cutoff = parseCutoff(cutoffText)
if (cutoff.minute <= OPEN_MINUTE) throw new Error('Cutoff must be later than 09:15 IST.')

const minVolumeMultiple = Number(option('volume-multiple', 2))
const minOccurrences = Number(option('min-occurrences', 4))
const minCandleReturn = Number(option('min-candle-return', -0.05))
if (!(minVolumeMultiple > 0) || !(minOccurrences >= 1) || !(minCandleReturn < 0)) throw new Error('Invalid numeric rule parameter.')
const refinedRules = {
  minRangePct: 1.30, maxRangePct: 2.10, maxOneMinuteBodyPct: 0.60, minRangeVsPriorFive: 0.90,
  pressureCloseMinLocationPct: 5, pressureCloseMaxLocationPct: 55,
  recoveryCloseMinLocationPct: 90, recoveryMinRangeVsPriorFive: 1.30,
  minPriceVsVwapPct: -0.60,
  maxOccurrencesAtSignal: 8,
}

const normalize = value => String(typeof value === 'string' ? value : value?.symbol ?? value?.name ?? value?.ticker ?? '')
  .trim().toUpperCase().replace(/^NSE:/, '').replace(/-EQ$/, '')
const requested = option('symbols', '')
const sectorBuckets = JSON.parse(fs.readFileSync(path.join(ROOT, 'db', 'stocks_sector_wise'), 'utf8'))
const fullUniverse = [...new Set(Object.entries(sectorBuckets).filter(([key]) => key !== '_meta').flatMap(([, values]) => values).map(normalize).filter(Boolean))].sort()
const symbols = requested ? [...new Set(String(requested).split(',').map(normalize).filter(Boolean))] : fullUniverse

const round = (value, places = 3) => Number.isFinite(value) ? Number(value.toFixed(places)) : null
const minuteLabel = minute => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`
const localParts = seconds => {
  const shifted = new Date(Number(seconds) * 1000 + IST_OFFSET_MS)
  return { date: shifted.toISOString().slice(0, 10), minute: shifted.getUTCHours() * 60 + shifted.getUTCMinutes() }
}

function readTail(file, maxBytes = 2_000_000) {
  const size = fs.statSync(file).size, bytes = Math.min(size, maxBytes)
  const handle = fs.openSync(file, 'r'), buffer = Buffer.alloc(bytes)
  fs.readSync(handle, buffer, 0, bytes, size - bytes); fs.closeSync(handle)
  return buffer.toString('utf8').split(/\r?\n/).slice(bytes === size ? 0 : 1)
}

function readCandles(symbol) {
  const file = path.join(ROOT, 'db', 'candles', `${symbol}.jsonl`)
  if (!fs.existsSync(file)) return new Map()
  const byDate = new Map()
  for (const line of readTail(file)) {
    if (!line.trim()) continue
    let raw
    try { raw = JSON.parse(line) } catch { continue }
    const { date, minute } = localParts(raw.time)
    if (![raw.open, raw.high, raw.low, raw.close, raw.volume].every(value => Number.isFinite(+value))) continue
    const rows = byDate.get(date) ?? []
    rows.push({ minute, time: minuteLabel(minute), open: +raw.open, high: +raw.high, low: +raw.low, close: +raw.close, volume: +raw.volume })
    byDate.set(date, rows)
  }
  for (const rows of byDate.values()) rows.sort((a, b) => a.minute - b.minute)
  return byDate
}

function readDepthMinutes(symbol) {
  const file = path.join(ROOT, 'db', 'cash-depth', cutoff.date, symbol, `${symbol}.jsonl`)
  if (!fs.existsSync(file)) return { minutes: new Map(), firstDepth: null, incompleteMinute: null }
  const state = {}, groups = new Map(); let firstDepth = null
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    const at = Date.parse(event.receivedAt)
    if (!Number.isFinite(at)) continue
    const shifted = new Date(at + IST_OFFSET_MS), date = shifted.toISOString().slice(0, 10)
    const minute = shifted.getUTCHours() * 60 + shifted.getUTCMinutes(), second = shifted.getUTCSeconds()
    if (date !== cutoff.date || minute >= cutoff.minute) continue
    if (event.kind === 'checkpoint') for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, event.data ?? {})
    if (minute < OPEN_MINUTE) continue
    let bidSize = 0, askSize = 0, valid = true
    for (let level = 1; level <= 5; level++) {
      const bidPrice = +state[`bid_price${level}`], askPrice = +state[`ask_price${level}`]
      const bid = +state[`bid_size${level}`], ask = +state[`ask_size${level}`]
      if (![bidPrice, askPrice, bid, ask].every(Number.isFinite) || bidPrice <= 0 || askPrice <= bidPrice || bid < 0 || ask < 0) { valid = false; break }
      bidSize += bid; askSize += ask
    }
    if (!valid || bidSize + askSize <= 0) continue
    if (!firstDepth) firstDepth = { minute, second, time: `${minuteLabel(minute)}:${String(second).padStart(2, '0')}` }
    const values = groups.get(minute) ?? []
    values.push(100 * bidSize / (bidSize + askSize)); groups.set(minute, values)
  }
  return {
    minutes: new Map([...groups].map(([minute, values]) => [minute, values.reduce((sum, value) => sum + value, 0) / values.length])),
    firstDepth: firstDepth?.time ?? null,
    incompleteMinute: firstDepth && firstDepth.second > 5 ? firstDepth.minute : null,
  }
}

function scan(symbol) {
  const byDate = readCandles(symbol)
  const expectedCandles = cutoff.minute - OPEN_MINUTE
  const today = (byDate.get(cutoff.date) ?? []).filter(row => row.minute >= OPEN_MINUTE && row.minute < cutoff.minute)
  if (today.length < expectedCandles) return { skipped: `candles ${today.length}/${expectedCandles}` }
  const priorDates = [...byDate.keys()].filter(date => date < cutoff.date)
    .filter(date => (byDate.get(date) ?? []).filter(row => row.minute >= OPEN_MINUTE && row.minute < cutoff.minute).length >= expectedCandles)
    .sort().slice(-5)
  if (priorDates.length < 5) return { skipped: `prior sessions ${priorDates.length}/5` }

  const depth = readDepthMinutes(symbol)
  const occurrences = today.flatMap(candle => {
    const returnPct = 100 * (candle.close / candle.open - 1)
    if (returnPct > minCandleReturn) return []
    const bidShare = depth.minutes.get(candle.minute)
    const depthClass = !Number.isFinite(bidShare) || candle.minute === depth.incompleteMinute
      ? 'DEPTH_UNAVAILABLE_OR_PARTIAL' : bidShare >= 50 ? 'CONSUMING_DISPLAYED_BIDS' : 'SELLER_DOMINANT_BOOK'
    return [{ time: candle.time, minute: candle.minute, returnPct: round(returnPct), bidShare: round(bidShare), depthClass }]
  })
  const occurrenceMinutes = new Set(occurrences.map(row => row.minute))
  const windowVolume = (date, throughMinute = cutoff.minute - 1) => (byDate.get(date) ?? [])
    .filter(row => row.minute >= OPEN_MINUTE && row.minute <= throughMinute).reduce((sum, row) => sum + row.volume, 0)
  const windowFeatures = (date, throughMinute = cutoff.minute - 1) => {
    const rows = (byDate.get(date) ?? []).filter(row => row.minute >= OPEN_MINUTE && row.minute <= throughMinute)
    if (!rows.length) return null
    const first = rows[0], last = rows.at(-1), high = Math.max(...rows.map(row => row.high)), low = Math.min(...rows.map(row => row.low))
    const volume = rows.reduce((sum, row) => sum + row.volume, 0)
    const vwap = rows.reduce((sum, row) => sum + ((row.high + row.low + row.close) / 3) * row.volume, 0) / (volume || 1)
    return {
      rangePct: 100 * (high - low) / first.open,
      maxBodyPct: Math.max(...rows.map(row => Math.abs(100 * (row.close / row.open - 1)))),
      closeLocationPct: 100 * (last.close - low) / (high - low || 1),
      vwap, priceVsVwapPct: 100 * (last.close / vwap - 1),
    }
  }
  const refinedState = (throughMinute = cutoff.minute - 1) => {
    const current = windowFeatures(cutoff.date, throughMinute)
    const prior = priorDates.map(date => windowFeatures(date, throughMinute)).filter(Boolean)
    const priorRangeMean = prior.reduce((sum, row) => sum + row.rangePct, 0) / prior.length
    const rangeVsPriorFive = current.rangePct / priorRangeMean
    const pressureClose = current.closeLocationPct >= refinedRules.pressureCloseMinLocationPct && current.closeLocationPct <= refinedRules.pressureCloseMaxLocationPct
    const recoveryClose = current.closeLocationPct >= refinedRules.recoveryCloseMinLocationPct && rangeVsPriorFive >= refinedRules.recoveryMinRangeVsPriorFive
    return {
      pass: current.rangePct >= refinedRules.minRangePct && current.rangePct <= refinedRules.maxRangePct && current.maxBodyPct <= refinedRules.maxOneMinuteBodyPct && rangeVsPriorFive >= refinedRules.minRangeVsPriorFive && current.priceVsVwapPct > refinedRules.minPriceVsVwapPct && (pressureClose || recoveryClose),
      profile: pressureClose ? 'PRESSURE_CLOSE' : recoveryClose ? 'RECOVERY_CLOSE' : 'NO_CLOSE_PROFILE',
      rangePct: current.rangePct, maxBodyPct: current.maxBodyPct, closeLocationPct: current.closeLocationPct, rangeVsPriorFive, vwap: current.vwap, priceVsVwapPct: current.priceVsVwapPct,
    }
  }
  const todayVolume = windowVolume(cutoff.date)
  const priorVolumes = priorDates.map(date => windowVolume(date))
  const priorVolumeMean = priorVolumes.reduce((sum, value) => sum + value, 0) / priorVolumes.length
  const volumeMultiple = todayVolume / priorVolumeMean
  const finalRefined = refinedState()

  let runningOccurrences = 0, signal = null
  for (const candle of today) {
    if (occurrenceMinutes.has(candle.minute)) runningOccurrences++
    const todayCumulative = windowVolume(cutoff.date, candle.minute)
    const priorCumulative = priorDates.map(date => windowVolume(date, candle.minute))
    const priorCumulativeMean = priorCumulative.reduce((sum, value) => sum + value, 0) / priorCumulative.length
    const liveVolumeMultiple = todayCumulative / priorCumulativeMean
    const liveRefined = refinedState(candle.minute)
    if (!signal && runningOccurrences >= minOccurrences && runningOccurrences <= refinedRules.maxOccurrencesAtSignal && liveVolumeMultiple > minVolumeMultiple && liveRefined.pass) {
      signal = { qualifyingCandle: candle.time, signalTime: minuteLabel(candle.minute + 1), occurrences: runningOccurrences, volumeMultiple: round(liveVolumeMultiple, 2), refined: liveRefined }
    }
  }
  if (!signal) return { skipped: 'no causal signal point' }
  return {
    signal: {
      Stock: symbol,
      'Signal time': signal.signalTime,
      'Trigger candle': signal.qualifyingCandle,
      'Volume multiple at signal': signal.volumeMultiple,
      'Occurrences at signal': signal.occurrences,
      'Occurrences at cutoff': occurrences.length,
      'Volume multiple at cutoff': round(volumeMultiple, 2),
      Profile: signal.refined.profile,
      'Price vs VWAP %': round(signal.refined.priceVsVwapPct),
      'Range %': round(signal.refined.rangePct),
      'Range / prior 5': round(signal.refined.rangeVsPriorFive, 2),
      'Max 1m body %': round(signal.refined.maxBodyPct),
      'Close location %': round(signal.refined.closeLocationPct, 1),
      'Consumed-bid occurrences': occurrences.filter(row => row.depthClass === 'CONSUMING_DISPLAYED_BIDS').length,
      'Seller-dominant occurrences': occurrences.filter(row => row.depthClass === 'SELLER_DOMINANT_BOOK').length,
      'Depth unavailable/partial': occurrences.filter(row => row.depthClass === 'DEPTH_UNAVAILABLE_OR_PARTIAL').length,
    },
    detail: { symbol, priorDates, todayVolume, priorFiveVolumeMean: round(priorVolumeMean), volumeMultiple: round(volumeMultiple, 3), refinedAtSignal: signal.refined, refinedAtCutoff: finalRefined, firstDepth: depth.firstDepth, occurrences },
  }
}

const signals = [], details = [], skipped = []
for (let index = 0; index < symbols.length; index++) {
  const symbol = symbols[index]
  process.stdout.write(`\r\x1b[2KScanning... ${index + 1}/${symbols.length} ${symbol}`)
  try {
    const result = scan(symbol)
    if (result.signal) { signals.push(result.signal); details.push(result.detail) }
    else if (result.skipped) skipped.push({ symbol, reason: result.skipped })
  } catch (error) { skipped.push({ symbol, reason: error.message }) }
}
process.stdout.write('\r\x1b[2K')

signals.sort((left, right) => left['Signal time'].localeCompare(right['Signal time']) || left.Stock.localeCompare(right.Stock))
console.log(`Seller-pressure + >${minVolumeMultiple}x volume signals through ${cutoff.date} ${cutoff.label} IST`)
console.table(signals)
const nseSymbols = signals.map(row => `NSE:${row.Stock}-EQ`).join(', ')
console.log(`NSE signals: ${nseSymbols || 'No signals'}`)

fs.mkdirSync(path.join(ROOT, 'reports'), { recursive: true })
let sequence = 1, output
do {
  const suffix = sequence === 1 ? '' : `-${sequence}`
  output = path.join(ROOT, 'reports', `${cutoff.date}-${cutoff.label.replace(':', '')}-seller-pressure-volume-signals${suffix}.json`)
  sequence++
} while (fs.existsSync(output))
const report = {
  cutoff: `${cutoff.date} ${cutoff.label} IST`, universeSource: requested ? '--symbols' : 'db/stocks_sector_wise', scannedSymbols: symbols.length,
  chronology: 'Candles are replayed from 09:15 through the supplied cutoff. Signal time is one minute after the first qualifying candle, when that candle is complete. The volume and VWAP tests use only data available through that candle. A triggered signal is retained even if a condition changes later before the cutoff.',
  rules: { openingStart: '09:15 IST', volumeMultiple: `strictly > ${minVolumeMultiple} versus previous five complete candle sessions, same elapsed window`, sellerPressureOccurrence: `one-minute close/open return <= ${minCandleReturn}%`, minimumOccurrences: `>= ${minOccurrences}`, refinedRules },
  signals, details, skipped,
}
fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' })
console.log(`Report: ${output}`)
