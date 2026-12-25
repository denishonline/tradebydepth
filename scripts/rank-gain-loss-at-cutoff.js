import fs from 'node:fs'
import path from 'node:path'

const [date, cutoffText = '11:00'] = process.argv.slice(2)
if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') || !/^\d{2}:\d{2}$/.test(cutoffText)) throw new Error('Usage: node scripts/rank-gain-loss-at-cutoff.js YYYY-MM-DD [HH:MM]')
const root = process.cwd(), start = 555, cutoff = Number(cutoffText.slice(0, 2)) * 60 + Number(cutoffText.slice(3))
const stocks = JSON.parse(fs.readFileSync(path.join(root, 'db', 'stocks'), 'utf8')).sort()
const local = seconds => { const d = new Date(seconds * 1000 + 330 * 60_000); return { date: d.toISOString().slice(0, 10), minute: d.getUTCHours() * 60 + d.getUTCMinutes() } }
const round = (v, p = 2) => Number.isFinite(v) ? Number(v.toFixed(p)) : null
function read(symbol) { const file = path.join(root, 'db', 'candles', `${symbol}.jsonl`); if (!fs.existsSync(file)) return null; const rows = []; for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) { if (!line.trim()) continue; try { const x = JSON.parse(line), t = local(+x.time); if (t.date === date && t.minute >= start && t.minute < cutoff && Number.isFinite(+x.open) && Number.isFinite(+x.close)) rows.push({ ...t, open: +x.open, high: +x.high, low: +x.low, close: +x.close, volume: +x.volume }) } catch {} }; if (!rows.length) return null; rows.sort((a, b) => a.minute - b.minute); const first = rows[0], last = rows.at(-1); return { symbol, open: first.open, close: last.close, changePct: 100 * (last.close / first.open - 1), high: Math.max(...rows.map(x => x.high)), low: Math.min(...rows.map(x => x.low)), volume: rows.reduce((s, x) => s + x.volume, 0) } }
const results = []
for (let i = 0; i < stocks.length; i += 16) { const batch = stocks.slice(i, i + 16); results.push(...batch.map(read).filter(Boolean)); process.stdout.write(`\r\x1b[2KScanning... ${Math.min(i + batch.length, stocks.length)}/${stocks.length}`) }
process.stdout.write('\n')
const gainers = results.filter(x => x.changePct > 0).sort((a, b) => b.changePct - a.changePct), losers = results.filter(x => x.changePct < 0).sort((a, b) => a.changePct - b.changePct)
const table = (rows, sign) => rows.slice(0, 10).map((x, i) => ({ '#': i + 1, Stock: x.symbol, Open: round(x.open), Close: round(x.close), 'Gain/Loss %': `${sign}${Math.abs(round(x.changePct, 3))}%`, High: round(x.high), Low: round(x.low), Volume: x.volume }))
console.log(`${date} IST | 09:15-${cutoffText} completed candles | ordered by gain/loss`)
console.log('Gainers (descending)'); console.table(table(gainers, '+'))
console.log('Losers (ascending)'); console.table(table(losers, '-'))
console.log(`Gainers: ${gainers.slice(0, 10).map(x => `NSE:${x.symbol}-EQ`).join(', ') || 'None'}`)
console.log(`Losers: ${losers.slice(0, 10).map(x => `NSE:${x.symbol}-EQ`).join(', ') || 'None'}`)
