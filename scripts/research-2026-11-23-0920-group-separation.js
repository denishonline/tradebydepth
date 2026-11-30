import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const DATE = '2026-11-23'
const SIGNAL_CUTOFF = '09:20' // Exclusive: only completed 09:15-09:19 candles/books create the signal.
const GROUP1 = ['TATASTEEL', 'ADANIPOWER', 'RVNL', 'RELIANCE']
const GROUP2 = ['SHRIRAMFIN', 'IDFCFIRSTB', 'FEDERALBNK', 'AUBANK']
const SYMBOLS = [...GROUP1, ...GROUP2]
const REPORT_STEM = '2026-11-23-0920-group1-vs-group2-live-replay'

const localStamp = epoch => new Date(epoch * 1000 + 330 * 60_000).toISOString().slice(0, 16).replace('T', ' ')
const sum = xs => xs.reduce((a, b) => a + b, 0)
const mean = xs => xs.length ? sum(xs) / xs.length : NaN
const median = xs => {
  const sorted = xs.filter(Number.isFinite).slice().sort((a, b) => a - b)
  if (!sorted.length) return NaN
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}
const round = (value, digits = 4) => Number.isFinite(value) ? +value.toFixed(digits) : null
const pct = (value, base) => base ? 100 * (value / base - 1) : NaN
const emaSeries = (values, period) => {
  const alpha = 2 / (period + 1), result = []
  let current
  for (const value of values) { current = current == null ? value : alpha * value + (1 - alpha) * current; result.push(current) }
  return result
}
const rsiSeries = (values, period = 14) => {
  const output = Array(values.length).fill(NaN)
  if (values.length <= period) return output
  let gain = 0, loss = 0
  for (let index = 1; index <= period; index++) {
    const change = values[index] - values[index - 1]
    gain += Math.max(change, 0); loss += Math.max(-change, 0)
  }
  gain /= period; loss /= period
  output[period] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss)
  for (let index = period + 1; index < values.length; index++) {
    const change = values[index] - values[index - 1]
    gain = (gain * (period - 1) + Math.max(change, 0)) / period
    loss = (loss * (period - 1) + Math.max(-change, 0)) / period
    output[index] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss)
  }
  return output
}
const normalizedSlopePct = values => {
  if (values.length < 2 || values.some(value => !(value > 0))) return NaN
  const center = (values.length - 1) / 2, average = mean(values)
  const denominator = sum(values.map((_, index) => (index - center) ** 2))
  const slope = sum(values.map((value, index) => (index - center) * (value - average))) / denominator
  return 100 * slope / average
}
const summarize = rows => {
  const high = Math.max(...rows.map(row => row.high)), low = Math.min(...rows.map(row => row.low))
  const volume = sum(rows.map(row => row.volume))
  return { open: rows[0].open, high, low, close: rows.at(-1).close, volume,
    returnPct: pct(rows.at(-1).close, rows[0].open), rangePct: 100 * (high - low) / rows[0].open,
    vwap: sum(rows.map(row => ((row.high + row.low + row.close) / 3) * row.volume)) / volume }
}

function loadCandles(symbol) {
  const unique = new Map()
  const file = path.join(ROOT, 'db', 'candles', `${symbol}.jsonl`)
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    let raw; try { raw = JSON.parse(line) } catch { continue }
    const stamp = localStamp(+raw.time), date = stamp.slice(0, 10), minute = stamp.slice(11)
    if (date > DATE || minute < '09:15' || minute > '15:29') continue
    unique.set(stamp, { stamp, date, minute, open: +raw.open, high: +raw.high, low: +raw.low, close: +raw.close, volume: +raw.volume })
  }
  return [...unique.values()].sort((left, right) => left.stamp.localeCompare(right.stamp))
}

function parseBook(data) {
  const bids = [], asks = []
  for (let level = 1; level <= 5; level++) {
    const bid = { price: +data?.[`bid_price${level}`], size: +data?.[`bid_size${level}`], orders: +data?.[`bid_order${level}`] }
    const ask = { price: +data?.[`ask_price${level}`], size: +data?.[`ask_size${level}`], orders: +data?.[`ask_order${level}`] }
    if (![bid.price, bid.size, ask.price, ask.size].every(Number.isFinite) || bid.price <= 0 || ask.price <= bid.price) return null
    bids.push(bid); asks.push(ask)
  }
  const bidSize = sum(bids.map(row => row.size)), askSize = sum(asks.map(row => row.size))
  const bidOrders = sum(bids.map(row => Number.isFinite(row.orders) ? row.orders : 0))
  const askOrders = sum(asks.map(row => Number.isFinite(row.orders) ? row.orders : 0))
  const mid = (bids[0].price + asks[0].price) / 2
  const microprice = (asks[0].price * bids[0].size + bids[0].price * asks[0].size) / (bids[0].size + asks[0].size)
  return { bestBid: bids[0].price, bestAsk: asks[0].price, bid1: bids[0].size, ask1: asks[0].size, mid,
    bidShare: 100 * bidSize / (bidSize + askSize), bidOrderShare: 100 * bidOrders / (bidOrders + askOrders),
    spreadBps: 10_000 * (asks[0].price - bids[0].price) / mid, micropriceBiasBps: 10_000 * (microprice - mid) / mid }
}

function loadDepth(symbol) {
  const file = path.join(ROOT, 'db', 'cash-depth', DATE, symbol, `${symbol}.jsonl`)
  const start = Date.parse(`${DATE}T09:15:00+05:30`), end = Date.parse(`${DATE}T${SIGNAL_CUTOFF}:00+05:30`)
  const samples = []
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    let raw; try { raw = JSON.parse(line) } catch { continue }
    const at = Date.parse(raw.receivedAt)
    if (at < start || at >= end) continue
    const book = parseBook(raw.data)
    if (book) samples.push({ at, minute: new Date(at + 330 * 60_000).toISOString().slice(11, 16), ...book })
  }
  samples.sort((left, right) => left.at - right.at)
  const minuteLast = [...new Map(samples.map(sample => [sample.minute, sample])).values()]
  const midpointChanges = minuteLast.slice(1).map((row, index) => pct(row.mid, minuteLast[index].mid))
  const normalizedOfi = []
  for (let index = 1; index < samples.length; index++) {
    const previous = samples[index - 1], current = samples[index]
    const ofi = (current.bestBid >= previous.bestBid ? current.bid1 : 0) -
      (current.bestBid <= previous.bestBid ? previous.bid1 : 0) -
      (current.bestAsk <= previous.bestAsk ? current.ask1 : 0) +
      (current.bestAsk >= previous.bestAsk ? previous.ask1 : 0)
    normalizedOfi.push(ofi / ((current.bid1 + current.ask1 + previous.bid1 + previous.ask1) / 2 || 1))
  }
  return {
    depth_updates: samples.length, depth_minutes: minuteLast.length,
    depth_midpoint_return_pct: minuteLast.length > 1 ? pct(minuteLast.at(-1).mid, minuteLast[0].mid) : NaN,
    depth_down_transitions: midpointChanges.filter(value => value < 0).length,
    depth_up_transitions: midpointChanges.filter(value => value > 0).length,
    depth_average_bid_share_pct: mean(minuteLast.map(row => row.bidShare)),
    depth_ending_bid_share_pct: minuteLast.at(-1)?.bidShare,
    depth_ask_dominant_minutes: minuteLast.filter(row => row.bidShare < 50).length,
    depth_average_bid_order_share_pct: mean(minuteLast.map(row => row.bidOrderShare)),
    depth_average_spread_bps: mean(minuteLast.map(row => row.spreadBps)),
    depth_average_microprice_bias_bps: mean(minuteLast.map(row => row.micropriceBiasBps)),
    depth_normalized_ofi: mean(normalizedOfi)
  }
}

function analyze(symbol) {
  const all = loadCandles(symbol), dates = [...new Set(all.map(row => row.date))].sort(), dateIndex = dates.indexOf(DATE)
  if (dateIndex < 10) throw new Error(`${symbol}: fewer than ten prior sessions`)
  const priorDates = dates.slice(dateIndex - 10, dateIndex)
  const today = all.filter(row => row.date === DATE)
  const signalBars = today.filter(row => row.minute >= '09:15' && row.minute < SIGNAL_CUTOFF)
  if (signalBars.length !== 5) throw new Error(`${symbol}: expected five completed signal bars, got ${signalBars.length}`)
  const signal = summarize(signalBars)
  const previous = all.filter(row => row.date === priorDates.at(-1)), previousSummary = summarize(previous)
  const previousHigh = previousSummary.high, previousLow = previousSummary.low
  const priorThree = all.filter(row => priorDates.slice(-3).includes(row.date))
  const priorFive = all.filter(row => priorDates.slice(-5).includes(row.date))
  const priorOpenings = priorDates.map(date => summarize(all.filter(row => row.date === date && row.minute >= '09:15' && row.minute < SIGNAL_CUTOFF)))
  const priorVolumes = priorOpenings.map(row => row.volume)
  const volumeRank = 1 + priorVolumes.filter(volume => volume > signal.volume).length

  const throughSignal = all.filter(row => row.date < DATE || (row.date === DATE && row.minute < SIGNAL_CUTOFF))
  const closes = throughSignal.map(row => row.close)
  const ema10 = emaSeries(closes, 10), ema20 = emaSeries(closes, 20), ema50 = emaSeries(closes, 50), ema100 = emaSeries(closes, 100), ema200 = emaSeries(closes, 200)
  const end = closes.length - 1, current = signal.close
  const rsi14 = rsiSeries(closes, 14).at(-1)
  const previousLast10 = previous.slice(-10), previousLast15 = previous.slice(-15)
  const nextCompleted = today.find(row => row.minute === SIGNAL_CUTOFF)
  if (!nextCompleted) throw new Error(`${symbol}: missing next completed 09:20 candle`)
  const afterEntry = today.filter(row => row.minute > SIGNAL_CUTOFF)
  const closeAt = minute => today.find(row => row.minute === minute)?.close
  const entry = nextCompleted.close, postHigh = Math.max(entry, ...afterEntry.map(row => row.high)), postLow = Math.min(entry, ...afterEntry.map(row => row.low))
  const redBars = signalBars.filter(row => row.close < row.open).length
  const lowerCloses = signalBars.slice(1).filter((row, index) => row.close < signalBars[index].close).length
  const lowerHighs = signalBars.slice(1).filter((row, index) => row.high < signalBars[index].high).length
  const lowerLows = signalBars.slice(1).filter((row, index) => row.low < signalBars[index].low).length
  const threeMinute = summarize(signalBars.slice(-3)), lastOne = signalBars.at(-1)
  const emaValues = [ema10[end], ema20[end], ema50[end], ema100[end], ema200[end]]
  return {
    group: GROUP1.includes(symbol) ? 'Group1' : 'Group2', symbol,
    signal_return_1m_pct: round(pct(lastOne.close, lastOne.open)), signal_return_3m_pct: round(threeMinute.returnPct), signal_return_5m_pct: round(signal.returnPct),
    signal_range_5m_pct: round(signal.rangePct), signal_close_location_pct: round(100 * (signal.close - signal.low) / (signal.high - signal.low)),
    signal_red_bars: redBars, signal_lower_close_transitions: lowerCloses, signal_lower_high_transitions: lowerHighs, signal_lower_low_transitions: lowerLows,
    signal_close_vs_vwap_pct: round(pct(signal.close, signal.vwap)), signal_gap_pct: round(pct(signal.open, previousSummary.close)),
    signal_volume_ratio_prior10: round(signal.volume / mean(priorVolumes)), signal_volume_rank_prior10: volumeRank,
    signal_close_vs_prev_low_pct: round(pct(signal.close, previousLow)), signal_close_vs_prev_high_pct: round(pct(signal.close, previousHigh)),
    signal_close_position_prev_range_pct: round(100 * (signal.close - previousLow) / (previousHigh - previousLow)),
    signal_close_vs_3d_low_pct: round(pct(signal.close, Math.min(...priorThree.map(row => row.low)))),
    signal_close_vs_5d_low_pct: round(pct(signal.close, Math.min(...priorFive.map(row => row.low)))),
    signal_previous_day_return_pct: round(previousSummary.returnPct), signal_previous_last10m_return_pct: round(summarize(previousLast10).returnPct),
    signal_previous_last15m_return_pct: round(summarize(previousLast15).returnPct), signal_rsi14: round(rsi14),
    signal_close_vs_ema10_pct: round(pct(current, emaValues[0])), signal_close_vs_ema20_pct: round(pct(current, emaValues[1])),
    signal_close_vs_ema50_pct: round(pct(current, emaValues[2])), signal_close_vs_ema100_pct: round(pct(current, emaValues[3])),
    signal_close_vs_ema200_pct: round(pct(current, emaValues[4])), signal_bearish_ema_count: emaValues.filter(value => current < value).length,
    signal_ema10_slope_5bar_pct_per_bar: round(normalizedSlopePct(ema10.slice(-5))), signal_ema20_slope_5bar_pct_per_bar: round(normalizedSlopePct(ema20.slice(-5))),
    signal_ema50_slope_5bar_pct_per_bar: round(normalizedSlopePct(ema50.slice(-5))),
    ...Object.fromEntries(Object.entries(loadDepth(symbol)).map(([key, value]) => [`signal_${key}`, round(value)])),
    outcome_entry_0920_close: round(entry), outcome_short_return_1000_pct: round(pct(entry, closeAt('10:00'))),
    outcome_short_return_day_close_pct: round(pct(entry, today.at(-1).close)), outcome_short_mfe_pct: round(pct(entry, postLow)),
    outcome_short_mae_pct: round(pct(entry, postHigh)), outcome_session_close: round(today.at(-1).close)
  }
}

const rows = SYMBOLS.map(analyze)
const signalNumeric = Object.keys(rows[0]).filter(key => key.startsWith('signal_') && rows.every(row => Number.isFinite(row[key])))
const groupRows = name => rows.filter(row => row.group === name)
const featureSummary = signalNumeric.map(feature => {
  const group1 = groupRows('Group1').map(row => row[feature]), group2 = groupRows('Group2').map(row => row[feature])
  const group1Mean = mean(group1), group2Mean = mean(group2)
  const pooled = Math.sqrt((sum(group1.map(value => (value - group1Mean) ** 2)) + sum(group2.map(value => (value - group2Mean) ** 2))) / 6)
  const group1Min = Math.min(...group1), group1Max = Math.max(...group1), group2Min = Math.min(...group2), group2Max = Math.max(...group2)
  let separator = ''
  if (group1Max < group2Min) separator = `< ${(group1Max + group2Min) / 2}`
  if (group1Min > group2Max) separator = `> ${(group1Min + group2Max) / 2}`
  return { feature, group1_median: round(median(group1)), group2_median: round(median(group2)), group1_min: round(group1Min), group1_max: round(group1Max),
    group2_min: round(group2Min), group2_max: round(group2Max), effect_size: round(pooled ? (group1Mean - group2Mean) / pooled : 0), perfect_sample_separator: separator }
}).sort((left, right) => Math.abs(right.effect_size) - Math.abs(left.effect_size))

function outcomeSummary(group) {
  const selected = groupRows(group), returns = selected.map(row => row.outcome_short_return_day_close_pct)
  return { group, trade_count: selected.length, wins: returns.filter(value => value > 0).length, win_rate_pct: round(100 * returns.filter(value => value > 0).length / returns.length),
    average_return_pct: round(mean(returns)), total_return_pct: round(sum(returns)), maximum_adverse_excursion_pct: round(Math.min(...selected.map(row => row.outcome_short_mae_pct))),
    average_mfe_pct: round(mean(selected.map(row => row.outcome_short_mfe_pct))), worst_day: DATE }
}

const candidateRules = [
  { name: 'structural breakdown or failed three-minute recovery', test: row => row.closeLocation3mPct <= 25 || row.closeVsPrior2HighPct <= -5,
    expression: '09:17-09:19 close location <= 25% OR 09:19 close >= 5% below the prior two-session high' },
  { name: 'near prior-day support + stalled final minute', test: row => row.last1ReturnPct <= 0.15 && row.closeVsPreviousLowPct <= 2.5,
    expression: '09:19 candle return <= +0.15% AND 09:19 close <= 2.50% above previous-session low' },
  { name: 'weak prior day + stalled final minute', test: row => row.last1ReturnPct <= 0.15 && row.previousDayReturnPct <= 1,
    expression: '09:19 candle return <= +0.15% AND previous-session return <= +1.00%' }
]

function historicalCandidateRows() {
  const output = []
  for (const symbol of SYMBOLS) {
    const all = loadCandles(symbol), dates = [...new Set(all.map(row => row.date))].sort(), targetIndex = dates.indexOf(DATE)
    for (const date of dates.slice(Math.max(2, targetIndex - 20), targetIndex)) {
      const index = dates.indexOf(date), previousDate = dates[index - 1]
      const today = all.filter(row => row.date === date), previous = all.filter(row => row.date === previousDate)
      const signalBars = today.filter(row => row.minute >= '09:15' && row.minute < SIGNAL_CUTOFF)
      const entryBar = today.find(row => row.minute === SIGNAL_CUTOFF)
      if (signalBars.length !== 5 || !entryBar || !previous.length) continue
      const signal = summarize(signalBars), previousSummary = summarize(previous), afterEntry = today.filter(row => row.minute > SIGNAL_CUTOFF)
      const priorTwoRows = dates.slice(index - 2, index).flatMap(priorDate => all.filter(row => row.date === priorDate))
      const lastThree = summarize(signalBars.slice(-3))
      const postHigh = Math.max(entryBar.close, ...afterEntry.map(row => row.high)), postLow = Math.min(entryBar.close, ...afterEntry.map(row => row.low))
      output.push({ symbol, date, last1ReturnPct: pct(signalBars.at(-1).close, signalBars.at(-1).open),
        closeVsPreviousLowPct: pct(signal.close, previousSummary.low), previousDayReturnPct: previousSummary.returnPct,
        closeLocation3mPct: 100 * (lastThree.close - lastThree.low) / (lastThree.high - lastThree.low || 1),
        closeVsPrior2HighPct: pct(signal.close, Math.max(...priorTwoRows.map(row => row.high))),
        shortReturnPct: pct(entryBar.close, today.at(-1).close), shortMfePct: pct(entryBar.close, postLow), shortMaePct: pct(entryBar.close, postHigh) })
    }
  }
  return output
}

const historicalRows = historicalCandidateRows()
const ruleValidation = candidateRules.map(rule => {
  const selected = historicalRows.filter(rule.test), returns = selected.map(row => row.shortReturnPct)
  const worst = selected.slice().sort((left, right) => left.shortReturnPct - right.shortReturnPct)[0]
  return { rule: rule.name, expression: rule.expression, sessions_tested: historicalRows.length, trade_count: selected.length,
    wins: returns.filter(value => value > 0).length, win_rate_pct: round(100 * returns.filter(value => value > 0).length / returns.length),
    average_return_pct: round(mean(returns)), total_return_pct: round(sum(returns)),
    maximum_adverse_excursion_pct: round(Math.min(...selected.map(row => row.shortMaePct))), average_mfe_pct: round(mean(selected.map(row => row.shortMfePct))),
    worst_day: worst?.date ?? null, worst_symbol: worst?.symbol ?? null, worst_return_pct: round(worst?.shortReturnPct) }
})

const csv = data => {
  const columns = Object.keys(data[0])
  const escape = value => /[",\n]/.test(String(value ?? '')) ? `"${String(value ?? '').replaceAll('"', '""')}"` : String(value ?? '')
  return [columns.join(','), ...data.map(row => columns.map(column => escape(row[column])).join(','))].join('\n') + '\n'
}
let suffix = 1, detailFile, summaryFile, jsonFile
do {
  const version = suffix === 1 ? '' : `-${suffix}`
  detailFile = path.join(ROOT, 'reports', `${REPORT_STEM}${version}-detail.csv`)
  summaryFile = path.join(ROOT, 'reports', `${REPORT_STEM}${version}-feature-summary.csv`)
  jsonFile = path.join(ROOT, 'reports', `${REPORT_STEM}${version}.json`)
  suffix++
} while ([detailFile, summaryFile, jsonFile].some(file => fs.existsSync(file)))
const report = { date: DATE, signalTime: SIGNAL_CUTOFF, cutoffExclusive: true, signalBars: '09:15-09:19 completed one-minute candles',
  entryRule: 'next completed candle: 09:20 close', group1: GROUP1, group2: GROUP2,
  dataLimitations: ['Stored depth has five-level book updates but no executed-trade context; true footprint/aggressor delta is unavailable.', 'Only four stocks per group; separators are descriptive and not validated trading rules.'],
  outcomeSummary: [outcomeSummary('Group1'), outcomeSummary('Group2')], priorSessionRuleValidation: ruleValidation,
  strongestFeatures: featureSummary.slice(0, 15), rows }
fs.writeFileSync(detailFile, csv(rows), { flag: 'wx' })
fs.writeFileSync(summaryFile, csv(featureSummary), { flag: 'wx' })
fs.writeFileSync(jsonFile, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })

console.table(rows.map(row => ({ group: row.group, symbol: row.symbol, ret5m: row.signal_return_5m_pct, closeLoc: row.signal_close_location_pct,
  lowerCloses: row.signal_lower_close_transitions, vwap: row.signal_close_vs_vwap_pct, prevLow: row.signal_close_vs_prev_low_pct,
  emaBear: row.signal_bearish_ema_count, bidShare: row.signal_depth_average_bid_share_pct, midRet: row.signal_depth_midpoint_return_pct,
  short1000: row.outcome_short_return_1000_pct, shortClose: row.outcome_short_return_day_close_pct, mfe: row.outcome_short_mfe_pct, mae: row.outcome_short_mae_pct })))
console.log('\nStrongest signal-time differences (descriptive, n=4+4):')
console.table(featureSummary.slice(0, 15))
console.log('\nOutcome audit (short at next completed 09:20 candle close, exit session close):')
console.table(report.outcomeSummary)
console.log('\nCandidate separator validation on up to the preceding twenty sessions of the same eight stocks:')
console.table(ruleValidation)
console.log(`\nSaved ${detailFile}\nSaved ${summaryFile}\nSaved ${jsonFile}`)
