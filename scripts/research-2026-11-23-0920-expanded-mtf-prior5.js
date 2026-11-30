import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd(), TARGET_DATE = '2026-11-23', CUTOFF = '09:20'
const GROUP1 = ['TATASTEEL', 'ADANIPOWER', 'RVNL', 'RELIANCE']
const GROUP2 = ['SHRIRAMFIN', 'IDFCFIRSTB', 'FEDERALBNK', 'AUBANK']
const TARGETS = [...GROUP1, ...GROUP2]
const sectorBuckets = JSON.parse(fs.readFileSync(path.join(ROOT, 'db', 'stocks_sector_wise'), 'utf8'))
const sectorFor = symbol => Object.entries(sectorBuckets).find(([name, symbols]) => name !== '_meta' && Array.isArray(symbols) && symbols.includes(symbol))?.[0]
const targetSector = Object.fromEntries(TARGETS.map(symbol => [symbol, sectorFor(symbol)]))
const IST = 330 * 60_000
const stamp = epoch => new Date(epoch * 1000 + IST).toISOString().slice(0, 16).replace('T', ' ')
const sum = values => values.reduce((total, value) => total + value, 0)
const mean = values => values.length ? sum(values) / values.length : NaN
const median = values => { const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b); if (!sorted.length) return NaN; const middle = Math.floor(sorted.length / 2); return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2 }
const standardDeviation = values => { const average = mean(values); return Math.sqrt(mean(values.map(value => (value - average) ** 2))) }
const round = (value, digits = 4) => Number.isFinite(value) ? +value.toFixed(digits) : null
const pct = (value, base) => base ? 100 * (value / base - 1) : NaN
const correlation = (xs, ys) => {
  const pairs = xs.map((x, index) => [x, ys[index]]).filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y))
  if (pairs.length < 5) return NaN
  const mx = mean(pairs.map(pair => pair[0])), my = mean(pairs.map(pair => pair[1]))
  const numerator = sum(pairs.map(([x, y]) => (x - mx) * (y - my)))
  const denominator = Math.sqrt(sum(pairs.map(([x]) => (x - mx) ** 2)) * sum(pairs.map(([, y]) => (y - my) ** 2)))
  return denominator ? numerator / denominator : 0
}
const summarize = rows => {
  if (!rows.length) return null
  const high = Math.max(...rows.map(row => row.high)), low = Math.min(...rows.map(row => row.low)), volume = sum(rows.map(row => row.volume))
  const vwap = volume ? sum(rows.map(row => ((row.high + row.low + row.close) / 3) * row.volume)) / volume : rows.at(-1).close
  return { open: rows[0].open, high, low, close: rows.at(-1).close, volume, returnPct: pct(rows.at(-1).close, rows[0].open),
    rangePct: 100 * (high - low) / rows[0].open, closeLocationPct: high > low ? 100 * (rows.at(-1).close - low) / (high - low) : 50,
    closeVsVwapPct: pct(rows.at(-1).close, vwap) }
}
const emaSeries = (values, period) => { const alpha = 2 / (period + 1), output = []; let value; for (const input of values) { value = value == null ? input : alpha * input + (1 - alpha) * value; output.push(value) } return output }

const candleCache = new Map()
function load(symbol) {
  if (candleCache.has(symbol)) return candleCache.get(symbol)
  const file = path.join(ROOT, 'db', 'candles', `${symbol}.jsonl`)
  if (!fs.existsSync(file)) { candleCache.set(symbol, []); return [] }
  const unique = new Map()
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    let raw; try { raw = JSON.parse(line) } catch { continue }
    const local = stamp(+raw.time), date = local.slice(0, 10), minute = local.slice(11)
    if (date > TARGET_DATE || minute < '09:15' || minute > '15:29') continue
    unique.set(local, { date, minute, time: +raw.time, open: +raw.open, high: +raw.high, low: +raw.low, close: +raw.close, volume: +raw.volume || 0 })
  }
  const rows = [...unique.values()].sort((left, right) => left.time - right.time)
  candleCache.set(symbol, rows); return rows
}

const groupedCache = new Map()
function grouped(symbol) {
  if (!groupedCache.has(symbol)) groupedCache.set(symbol, Map.groupBy(load(symbol), row => row.date))
  return groupedCache.get(symbol)
}

const timeframeCache = new Map()
function allTimeframeBars(symbol, size) {
  const key = `${symbol}|${size}`
  if (timeframeCache.has(key)) return timeframeCache.get(key)
  const rows = load(symbol)
  const bars = []
  for (const [sessionDate, sessionRows] of Map.groupBy(rows, row => row.date)) {
    for (let start = 555; start + size <= 930; start += size) {
      const end = start + size
      const block = sessionRows.filter(row => { const [hour, minute] = row.minute.split(':').map(Number), value = hour * 60 + minute; return value >= start && value < end })
      if (block.length === size) bars.push({ ...summarize(block), date: sessionDate, start, end })
    }
  }
  timeframeCache.set(key, bars)
  return bars
}
function completedTimeframeBars(symbol, date, size) {
  return allTimeframeBars(symbol, size).filter(bar => bar.date < date || (bar.date === date && bar.end <= 560))
}

const sectorSnapshotCache = new Map()
function sectorSnapshot(sector, date) {
  const key = `${sector}|${date}`
  if (sectorSnapshotCache.has(key)) return sectorSnapshotCache.get(key)
  const features = (sectorBuckets[sector] ?? []).flatMap(symbol => {
    const bars = (grouped(symbol).get(date) ?? []).filter(row => row.minute >= '09:15' && row.minute < CUTOFF)
    return bars.length === 5 ? [summarize(bars)] : []
  })
  const result = { sector_opening_return_median_pct: median(features.map(row => row.returnPct)),
    sector_opening_negative_breadth_pct: features.length ? 100 * features.filter(row => row.returnPct < 0).length / features.length : NaN,
    sector_opening_vwap_median_pct: median(features.map(row => row.closeVsVwapPct)), sector_constituents: features.length }
  sectorSnapshotCache.set(key, result); return result
}

function features(symbol, date) {
  const byDate = grouped(symbol), dates = [...byDate.keys()].filter(value => value <= date).sort(), dateIndex = dates.indexOf(date)
  if (dateIndex < 6) return null
  const today = byDate.get(date) ?? [], signalBars = today.filter(row => row.minute >= '09:15' && row.minute < CUTOFF)
  const entry = today.find(row => row.minute === CUTOFF)
  if (signalBars.length !== 5 || !entry) return null
  const signal = summarize(signalBars), priorDates = dates.slice(dateIndex - 6, dateIndex), prior = priorDates.map(day => summarize(byDate.get(day) ?? []))
  if (prior.some(row => !row)) return null
  const row = { symbol, date }
  for (let window = 1; window <= 5; window++) {
    const rolling = summarize(signalBars.slice(-window))
    row[`current_return_${window}m_pct`] = rolling.returnPct
    row[`current_close_location_${window}m_pct`] = rolling.closeLocationPct
  }
  row.current_gap_pct = pct(signal.open, prior.at(-1).close)
  row.current_close_vs_vwap_pct = signal.closeVsVwapPct
  row.current_range_5m_pct = signal.rangePct
  row.current_volume_5m_ratio_prior5 = signal.volume / mean(priorDates.slice(-5).map(day => summarize((byDate.get(day) ?? []).filter(item => item.minute >= '09:15' && item.minute < CUTOFF))?.volume).filter(Number.isFinite))
  for (let lag = 1; lag <= 5; lag++) {
    const day = prior.at(-lag), dayRows = byDate.get(priorDates.at(-lag)) ?? []
    const opening = summarize(dayRows.filter(item => item.minute >= '09:15' && item.minute < CUTOFF))
    const closing5 = summarize(dayRows.slice(-5)), closing15 = summarize(dayRows.slice(-15))
    row[`prior${lag}_day_return_pct`] = day.returnPct
    row[`prior${lag}_day_close_location_pct`] = day.closeLocationPct
    row[`prior${lag}_day_range_pct`] = day.rangePct
    row[`prior${lag}_opening_5m_return_pct`] = opening?.returnPct
    row[`prior${lag}_closing_5m_return_pct`] = closing5?.returnPct
    row[`prior${lag}_closing_15m_return_pct`] = closing15?.returnPct
  }
  for (let sessions = 1; sessions <= 5; sessions++) {
    const selectedDates = priorDates.slice(-sessions), selectedRows = selectedDates.flatMap(day => byDate.get(day) ?? [])
    const high = Math.max(...selectedRows.map(item => item.high)), low = Math.min(...selectedRows.map(item => item.low))
    row[`current_close_vs_prior${sessions}_low_pct`] = pct(signal.close, low)
    row[`current_close_vs_prior${sessions}_high_pct`] = pct(signal.close, high)
    row[`current_position_prior${sessions}_range_pct`] = 100 * (signal.close - low) / (high - low)
    row[`prior${sessions}_session_close_return_pct`] = pct(prior.at(-1).close, prior.at(-sessions).close)
  }
  for (const size of [1, 3, 5, 10, 15]) {
    const bars = completedTimeframeBars(symbol, date, size), closes = bars.map(bar => bar.close), ema20 = emaSeries(closes, 20)
    row[`tf${size}_last_completed_return_pct`] = bars.at(-1)?.returnPct
    row[`tf${size}_signal_close_vs_ema20_pct`] = pct(signal.close, ema20.at(-1))
    row[`tf${size}_ema20_slope3_pct_per_bar`] = ema20.length >= 4 ? pct(ema20.at(-1), ema20.at(-4)) / 3 : NaN
  }
  const niftyBars = (grouped('NIFTY50').get(date) ?? []).filter(item => item.minute >= '09:15' && item.minute < CUTOFF)
  const nifty = niftyBars.length === 5 ? summarize(niftyBars) : null
  row.current_relative_strength_vs_nifty_pct = nifty ? signal.returnPct - nifty.returnPct : NaN
  const sector = targetSector[symbol], sectorData = sectorSnapshot(sector, date)
  Object.assign(row, sectorData)
  row.current_relative_strength_vs_sector_pct = signal.returnPct - sectorData.sector_opening_return_median_pct
  const afterEntry = today.filter(item => item.minute > CUTOFF)
  row.outcome_short_1000_pct = pct(entry.close, today.find(item => item.minute === '10:00')?.close)
  row.outcome_short_day_pct = pct(entry.close, today.at(-1).close)
  row.outcome_short_mfe_pct = pct(entry.close, Math.min(entry.close, ...afterEntry.map(item => item.low)))
  row.outcome_short_mae_pct = pct(entry.close, Math.max(entry.close, ...afterEntry.map(item => item.high)))
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === 'number' ? round(value) : value]))
}

const currentRows = TARGETS.map(symbol => ({ group: GROUP1.includes(symbol) ? 'Group1' : 'Group2', sector: targetSector[symbol], ...features(symbol, TARGET_DATE) }))
const historicalRows = TARGETS.flatMap(symbol => {
  const dates = [...grouped(symbol).keys()].filter(date => date < TARGET_DATE).sort().slice(-20)
  return dates.flatMap(date => { const row = features(symbol, date); return row ? [{ ...row, group: GROUP1.includes(symbol) ? 'Group1' : 'Group2', sector: targetSector[symbol] }] : [] })
})
const featureNames = Object.keys(currentRows[0]).filter(key => !['group', 'sector', 'symbol', 'date'].includes(key) && !key.startsWith('outcome_') && currentRows.every(row => Number.isFinite(row[key])))
const featureStudy = featureNames.map(feature => {
  const group1 = currentRows.filter(row => row.group === 'Group1').map(row => row[feature]), group2 = currentRows.filter(row => row.group === 'Group2').map(row => row[feature])
  const mean1 = mean(group1), mean2 = mean(group2), pooled = Math.sqrt((sum(group1.map(value => (value - mean1) ** 2)) + sum(group2.map(value => (value - mean2) ** 2))) / 6)
  const historyValues = historicalRows.map(row => row[feature])
  const dayCorrelation = correlation(historyValues, historicalRows.map(row => row.outcome_short_day_pct))
  const mfeCorrelation = correlation(historyValues, historicalRows.map(row => row.outcome_short_mfe_pct))
  const effect = pooled ? (mean1 - mean2) / pooled : 0
  return { feature, group1_median: round(median(group1)), group2_median: round(median(group2)), target_effect_size: round(effect),
    historical_short_day_correlation: round(dayCorrelation), historical_short_mfe_correlation: round(mfeCorrelation),
    aligned_day_score: round(effect * dayCorrelation), aligned_mfe_score: round(effect * mfeCorrelation) }
}).sort((left, right) => Math.abs(right.aligned_mfe_score) - Math.abs(left.aligned_mfe_score))

const predictiveFeatures = featureStudy.filter(row => Math.abs(row.historical_short_mfe_correlation) >= 0.12).sort((left, right) => Math.abs(right.historical_short_mfe_correlation) - Math.abs(left.historical_short_mfe_correlation)).slice(0, 12)
for (const row of currentRows) {
  let weighted = 0, weight = 0
  for (const feature of predictiveFeatures) {
    const history = historicalRows.map(item => item[feature.feature]).filter(Number.isFinite), center = mean(history), deviation = standardDeviation(history)
    if (!deviation) continue
    weighted += feature.historical_short_mfe_correlation * ((row[feature.feature] - center) / deviation)
    weight += Math.abs(feature.historical_short_mfe_correlation)
  }
  row.historical_downside_score = round(weight ? weighted / weight : 0)
}

const groupOutcome = ['Group1', 'Group2'].map(group => {
  const rows = currentRows.filter(row => row.group === group), returns = rows.map(row => row.outcome_short_day_pct)
  return { group, trades: rows.length, wins: returns.filter(value => value > 0).length, win_rate_pct: round(100 * returns.filter(value => value > 0).length / returns.length),
    average_return_pct: round(mean(returns)), total_return_pct: round(sum(returns)), maximum_adverse_excursion_pct: round(Math.min(...rows.map(row => row.outcome_short_mae_pct))),
    average_mfe_pct: round(mean(rows.map(row => row.outcome_short_mfe_pct))), worst_day: TARGET_DATE }
})
const report = { date: TARGET_DATE, signalKnownAt: '09:20 IST', causalCutoff: 'exclusive; completed 09:15-09:19 one-minute candles only',
  higherTimeframePolicy: 'Only fully completed session-aligned bars are used. At 09:20 there is one completed 5m bar, one completed 3m bar (09:15-09:17), and no completed current-session 10m/15m bar; 10m/15m indicators therefore contain prior-session bars plus the live signal close comparison.',
  priorSessionPolicy: 'Separate lag features for each of the previous 1, 2, 3, 4 and 5 sessions; current support/range position measured against rolling 1-5-session extremes.',
  historicalValidation: { sessions: historicalRows.length, stocks: TARGETS.length, maximumPriorSessionsPerStock: 20, note: 'Correlations are descriptive, trained only on sessions before 2026-11-23.' },
  sectors: targetSector, groupOutcome, predictiveFeatures, strongestAlignedFeatures: featureStudy.filter(row => row.aligned_mfe_score > 0).slice(0, 25), currentRows }

const escape = value => /[",\n]/.test(String(value ?? '')) ? `"${String(value ?? '').replaceAll('"', '""')}"` : String(value ?? '')
const csv = rows => { const columns = Object.keys(rows[0]); return [columns.join(','), ...rows.map(row => columns.map(column => escape(row[column])).join(','))].join('\n') + '\n' }
let version = 1, jsonFile, currentFile, featureFile
do {
  const suffix = version === 1 ? '' : `-${version}`
  jsonFile = path.join(ROOT, 'reports', `2026-11-23-0920-expanded-mtf-prior5${suffix}.json`)
  currentFile = path.join(ROOT, 'reports', `2026-11-23-0920-expanded-mtf-prior5${suffix}-stocks.csv`)
  featureFile = path.join(ROOT, 'reports', `2026-11-23-0920-expanded-mtf-prior5${suffix}-features.csv`)
  version++
} while ([jsonFile, currentFile, featureFile].some(file => fs.existsSync(file)))
fs.writeFileSync(jsonFile, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
fs.writeFileSync(currentFile, csv(currentRows), { flag: 'wx' })
fs.writeFileSync(featureFile, csv(featureStudy), { flag: 'wx' })

console.table(currentRows.map(row => ({ group: row.group, symbol: row.symbol, sector: row.sector.replace('NIFTY_', ''), ret1m: row.current_return_1m_pct,
  ret3m: row.current_return_3m_pct, ret5m: row.current_return_5m_pct, prior1: row.prior1_day_return_pct, prior3: row.prior3_session_close_return_pct,
  sectorRet: row.sector_opening_return_median_pct, sectorBear: row.sector_opening_negative_breadth_pct, relativeSector: row.current_relative_strength_vs_sector_pct,
  downsideScore: row.historical_downside_score, shortMfe: row.outcome_short_mfe_pct, shortClose: row.outcome_short_day_pct })))
console.log('\nHistorically aligned differences (target difference points in the historically bearish direction):')
console.table(report.strongestAlignedFeatures.slice(0, 20))
console.log('\nHistorically most predictive features used in downside score:')
console.table(predictiveFeatures)
console.log('\nOutcome audit:')
console.table(groupOutcome)
console.log(`\nSaved ${jsonFile}\nSaved ${currentFile}\nSaved ${featureFile}`)
