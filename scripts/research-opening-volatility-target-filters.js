import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd(), IST = 330 * 60_000, OPEN = 9 * 60 + 15
const [date, cutoffText] = String(process.argv[2] ?? '').split(/[ T]/)
const cutoff = Number(cutoffText?.split(':')[0]) * 60 + Number(cutoffText?.split(':')[1])
const symbols = String(process.argv[3] ?? '').split(',').map(value => value.trim().toUpperCase().replace(/^NSE:/, '').replace(/-EQ$/, '')).filter(Boolean)
if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(cutoff) || !symbols.length) throw new Error('Usage: node scripts/research-opening-volatility-target-filters.js "YYYY-MM-DD HH:MM" "NSE:AAA-EQ,..."')
const round = (value, places = 3) => Number.isFinite(value) ? Number(value.toFixed(places)) : null
const mean = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null

function rows(symbol) {
  const file = path.join(ROOT, 'db', 'candles', `${symbol}.jsonl`), byDay = new Map()
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    let raw
    try { raw = JSON.parse(line) } catch { continue }
    const shifted = new Date(Number(raw.time) * 1000 + IST), day = shifted.toISOString().slice(0, 10), minute = shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
    if (![raw.open, raw.high, raw.low, raw.close, raw.volume].every(value => Number.isFinite(+value))) continue
    const values = byDay.get(day) ?? []
    values.push({ minute, open: +raw.open, high: +raw.high, low: +raw.low, close: +raw.close, volume: +raw.volume }); byDay.set(day, values)
  }
  return byDay
}

function features(all, day) {
  const data = (all.get(day) ?? []).filter(row => row.minute >= OPEN && row.minute < cutoff).sort((a, b) => a.minute - b.minute)
  if (!data.length) return null
  const first = data[0], last = data.at(-1), high = Math.max(...data.map(row => row.high)), low = Math.min(...data.map(row => row.low))
  const returns = data.map(row => 100 * (row.close / row.open - 1)), absReturns = returns.map(Math.abs)
  const ranges = data.map(row => 100 * (row.high - row.low) / row.open)
  const totalAbs = absReturns.reduce((sum, value) => sum + value, 0), bearishAbs = returns.filter(value => value < 0).reduce((sum, value) => sum + Math.abs(value), 0)
  return {
    rangePct: 100 * (high - low) / first.open,
    maxBodyPct: Math.max(...absReturns), meanBodyPct: mean(absReturns), maxRangePct: Math.max(...ranges),
    realizedVolPct: Math.sqrt(returns.reduce((sum, value) => sum + value * value, 0)),
    netReturnPct: 100 * (last.close / first.open - 1), closeLocationPct: 100 * (last.close - low) / (high - low || 1),
    pathEfficiencyPct: 100 * Math.abs(last.close - first.open) / (data.reduce((sum, row) => sum + Math.abs(row.close - row.open), 0) || 1),
    bearishBodySharePct: 100 * bearishAbs / (totalAbs || 1), bigBodyCount: absReturns.filter(value => value >= .20).length,
  }
}

const output = []
for (const symbol of symbols) {
  const all = rows(symbol), priorDays = [...all.keys()].filter(day => day < date && features(all, day)).sort().slice(-5)
  const current = features(all, date), prior = priorDays.map(day => features(all, day))
  if (!current || prior.length < 5) continue
  const priorMean = Object.fromEntries(Object.keys(current).map(key => [key, mean(prior.map(row => row[key]))]))
  output.push({
    Stock: symbol,
    Range: round(current.rangePct), 'Range/5d': round(current.rangePct / priorMean.rangePct, 2),
    'Max body': round(current.maxBodyPct), 'Max body/5d': round(current.maxBodyPct / priorMean.maxBodyPct, 2),
    'Mean body': round(current.meanBodyPct), 'Realized vol': round(current.realizedVolPct), 'Vol/5d': round(current.realizedVolPct / priorMean.realizedVolPct, 2),
    'Net return': round(current.netReturnPct), 'Close location': round(current.closeLocationPct, 1), 'Path efficiency': round(current.pathEfficiencyPct, 1),
    'Bear body share': round(current.bearishBodySharePct, 1), 'Big bodies': current.bigBodyCount,
  })
}
console.table(output)
const report = path.join(ROOT, 'reports', `${date}-${String(cutoffText).replace(':', '')}-opening-volatility-target-research.json`)
fs.writeFileSync(report, `${JSON.stringify({ date, cutoff: cutoffText, output }, null, 2)}\n`)
console.log(report)
