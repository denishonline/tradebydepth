import fs from 'node:fs'
import path from 'node:path'

const [date, cutoffText = '09:45'] = process.argv.slice(2)
if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') || !/^\d{2}:\d{2}$/.test(cutoffText)) throw new Error('Usage: node scripts/scan-buyer-heavy-ema-support-breaks.js YYYY-MM-DD [HH:MM]')
const root = process.cwd(), start = 555, cutoff = Number(cutoffText.slice(0, 2)) * 60 + Number(cutoffText.slice(3))
const stocks = JSON.parse(fs.readFileSync(path.join(root, 'db', 'stocks'), 'utf8')).sort()
const round = (v, p = 2) => Number.isFinite(v) ? Number(v.toFixed(p)) : null
const mean = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : null
const local = seconds => { const d = new Date(seconds * 1000 + 330 * 60_000); return { date: d.toISOString().slice(0, 10), minute: d.getUTCHours() * 60 + d.getUTCMinutes() } }
const angle = values => { const m = (values.length - 1) / 2, avg = mean(values); let cov = 0, variance = 0; values.forEach((v, i) => { cov += (i - m) * (v - avg); variance += (i - m) ** 2 }); return Math.atan(cov / (variance || 1)) * 180 / Math.PI }

function candles(symbol) {
  const file = path.join(root, 'db', 'candles', `${symbol}.jsonl`); if (!fs.existsSync(file)) return []
  const rows = []
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) { if (!line.trim()) continue; try { const x = JSON.parse(line), t = local(+x.time); if (t.minute >= start && t.minute < cutoff && ['open', 'high', 'low', 'close', 'volume'].every(k => Number.isFinite(+x[k]))) rows.push({ ...t, open: +x.open, high: +x.high, low: +x.low, close: +x.close, volume: +x.volume }) } catch {} }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.minute - b.minute)
}

function depth(symbol) {
  const file = path.join(root, 'db', 'cash-depth', date, symbol, `${symbol}.jsonl`); if (!fs.existsSync(file)) return []
  const state = {}, rows = []
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) { if (!line.trim()) continue; let e; try { e = JSON.parse(line) } catch { continue }; const at = Date.parse(e.receivedAt); if (!Number.isFinite(at)) continue; const t = local(at / 1000); if (t.date !== date || t.minute < start || t.minute >= cutoff) continue; if (e.kind === 'checkpoint' || e.book) for (const k of Object.keys(state)) delete state[k]; Object.assign(state, e.data ?? {}); let bid = 0, ask = 0, valid = true; for (let level = 1; level <= 5; level++) { const bp = +state[`bid_price${level}`], ap = +state[`ask_price${level}`], bs = +state[`bid_size${level}`], as = +state[`ask_size${level}`]; if (![bp, ap, bs, as].every(Number.isFinite) || ap <= bp) { valid = false; break }; bid += bs; ask += as }; if (valid && bid + ask > 0) rows.push({ bidShare: 100 * bid / (bid + ask), mid: (+state.bid_price1 + +state.ask_price1) / 2 }) }
  return rows
}

function analyze(symbol) {
  const rows = candles(symbol), today = rows.filter(x => x.date === date), dates = [...new Set(rows.map(x => x.date))].filter(x => x < date).sort(), previous = dates.at(-1), prior = rows.filter(x => x.date === previous && x.minute < 570)
  if (today.length < cutoff - start || prior.length < 5) return null
  const support = Math.min(...prior.map(x => x.low)), closes = today.map(x => x.close), ema = []
  let e = closes[0]; for (const close of closes) { e = ema.length ? e + (close - e) * 2 / 21 : close; ema.push(e) }
  const d = depth(symbol), last = today.at(-1), emaAngle = angle(ema), fallingBars = ema.slice(1).filter((v, i) => v < ema[i]).length / Math.max(1, ema.length - 1) * 100
  if (!(last.close < support && emaAngle < 0 && ema.at(-1) < ema[0] && fallingBars >= 55 && mean(d.map(x => x.bidShare)) > 50)) return null
  return { symbol, support: round(support), close: round(last.close), breakPct: round(100 * (last.close / support - 1), 3), emaAngle: round(emaAngle), emaMovePct: round(100 * (ema.at(-1) / ema[0] - 1), 3), emaFallingPct: round(fallingBars, 1), meanBidShare: round(mean(d.map(x => x.bidShare)), 1), depthSnapshots: d.length, midpointMovePct: d.length > 1 ? round(100 * (d.at(-1).mid / d[0].mid - 1), 3) : null }
}

const results = []
for (let i = 0; i < stocks.length; i += 8) { const batch = stocks.slice(i, i + 8); results.push(...batch.map(analyze).filter(Boolean)); process.stdout.write(`\r\x1b[2KScanning... ${Math.min(i + batch.length, stocks.length)}/${stocks.length}`) }
process.stdout.write('\n')
results.sort((a, b) => a.emaAngle - b.emaAngle || a.breakPct - b.breakPct)
console.log(`${date} IST | buyer-heavy depth + support break + downward EMA20 through ${cutoffText}`)
console.log('Rules: final close below prior session 09:15-09:30 low; EMA20 angle < 0, EMA20 ends below start, at least 55% falling EMA steps; mean five-level bid share > 50%.')
console.table(results.map((x, i) => ({ '#': i + 1, Stock: x.symbol, Support: x.support, Close: x.close, 'Break %': x.breakPct, 'EMA20 angle': x.emaAngle, 'EMA move %': x.emaMovePct, 'EMA falling %': x.emaFallingPct, 'Mean bid %': x.meanBidShare, 'Mid move %': x.midpointMovePct, Snapshots: x.depthSnapshots })))
console.log(`Stocks: ${results.map(x => `NSE:${x.symbol}-EQ`).join(', ') || 'None'}`)
