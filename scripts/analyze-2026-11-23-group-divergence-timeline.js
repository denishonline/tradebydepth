import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd(), DATE = '2026-11-23'
const GROUP1 = ['TATASTEEL', 'ADANIPOWER', 'RVNL', 'RELIANCE']
const GROUP2 = ['SHRIRAMFIN', 'IDFCFIRSTB', 'FEDERALBNK', 'AUBANK']
const IST = 330 * 60_000
const stamp = epoch => new Date(epoch * 1000 + IST).toISOString().slice(0, 16).replace('T', ' ')
const pct = (value, base) => 100 * (value / base - 1)
const mean = values => values.reduce((total, value) => total + value, 0) / values.length
const median = values => { const sorted = values.slice().sort((a, b) => a - b); return (sorted[1] + sorted[2]) / 2 }
const round = value => +value.toFixed(4)

function candles(symbol) {
  const unique = new Map()
  for (const line of fs.readFileSync(path.join(ROOT, 'db', 'candles', `${symbol}.jsonl`), 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    let raw; try { raw = JSON.parse(line) } catch { continue }
    const local = stamp(+raw.time), date = local.slice(0, 10), minute = local.slice(11)
    if (date === DATE && minute >= '09:15' && minute <= '15:29') unique.set(minute, { minute, open: +raw.open, high: +raw.high, low: +raw.low, close: +raw.close })
  }
  return unique
}

const data = new Map([...GROUP1, ...GROUP2].map(symbol => [symbol, candles(symbol)]))
const baselines = new Map([...data].map(([symbol, rows]) => [symbol, rows.get('09:20').close]))
const minuteRows = [...data.get(GROUP1[0]).keys()].filter(minute => minute >= '09:20').sort()
const timeline = minuteRows.map(minute => {
  const returns = Object.fromEntries([...data].map(([symbol, rows]) => [symbol, pct(rows.get(minute).close, baselines.get(symbol))]))
  const group1 = GROUP1.map(symbol => returns[symbol]), group2 = GROUP2.map(symbol => returns[symbol])
  const group1Short = group1.map(value => -value), group2Short = group2.map(value => -value)
  return { minute, group1_mean_short_pct: round(mean(group1Short)), group2_mean_short_pct: round(mean(group2Short)),
    mean_short_difference_pct: round(mean(group1Short) - mean(group2Short)), group1_median_short_pct: round(median(group1Short)), group2_median_short_pct: round(median(group2Short)),
    group1_all_down: group1.every(value => value < 0), group2_all_down: group2.every(value => value < 0),
    group1_worst_long_return_pct: round(Math.min(...group1)), group1_best_long_return_pct: round(Math.max(...group1)),
    group2_worst_long_return_pct: round(Math.min(...group2)), group2_best_long_return_pct: round(Math.max(...group2)) }
})
const firstAt = threshold => timeline.find(row => row.mean_short_difference_pct >= threshold)?.minute ?? null
const checkpoints = ['09:20', '09:25', '09:30', '09:35', '09:40', '09:45', '10:00', '10:30', '11:00', '12:00', '13:00', '14:00', '15:00', '15:29'].map(minute => timeline.find(row => row.minute === minute)).filter(Boolean)
const report = { date: DATE, baseline: 'Each stock 09:20 completed-candle close; every timeline row uses that minute close only.',
  firstMeanSeparation: { halfPercent: firstAt(.5), onePercent: firstAt(1), oneAndHalfPercent: firstAt(1.5), twoPercent: firstAt(2) }, checkpoints, timeline }
let version = 1, jsonFile, csvFile
do { const suffix = version === 1 ? '' : `-${version}`; jsonFile = path.join(ROOT, 'reports', `2026-11-23-group-divergence-timeline${suffix}.json`); csvFile = path.join(ROOT, 'reports', `2026-11-23-group-divergence-timeline${suffix}.csv`); version++ } while (fs.existsSync(jsonFile) || fs.existsSync(csvFile))
const columns = Object.keys(timeline[0])
fs.writeFileSync(jsonFile, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
fs.writeFileSync(csvFile, columns.join(',') + '\n' + timeline.map(row => columns.map(column => row[column]).join(',')).join('\n') + '\n', { flag: 'wx' })
console.log(JSON.stringify(report.firstMeanSeparation, null, 2))
console.table(checkpoints)
console.log(`Saved ${jsonFile}\nSaved ${csvFile}`)
