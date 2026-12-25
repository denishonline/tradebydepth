import fs from 'node:fs'
import path from 'node:path'

const [date, cutoffText = '10:00'] = process.argv.slice(2)
if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') || !/^\d{2}:\d{2}$/.test(cutoffText)) {
  throw new Error('Usage: node scripts/scan-gradual-resistance-breakouts.js YYYY-MM-DD [HH:MM]')
}
const root = process.cwd(), start = 555, cutoff = Number(cutoffText.slice(0, 2)) * 60 + Number(cutoffText.slice(3))
if (cutoff < 600) throw new Error('Cutoff must be at least 10:00 IST.')
const blocks = [[555, 570], [570, 585], [585, cutoff]]
const stocks = JSON.parse(fs.readFileSync(path.join(root, 'db', 'stocks'), 'utf8')).sort()
const round = (v, p = 2) => Number.isFinite(v) ? Number(v.toFixed(p)) : null
const mean = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : null
const local = seconds => { const d = new Date(seconds * 1000 + 330 * 60_000); return { date: d.toISOString().slice(0, 10), minute: d.getUTCHours() * 60 + d.getUTCMinutes() } }
const pct = (a, b) => Number.isFinite(a) && Number.isFinite(b) && b !== 0 ? 100 * (a / b - 1) : null

function candleRows(symbol) {
  const file = path.join(root, 'db', 'candles', `${symbol}.jsonl`)
  if (!fs.existsSync(file)) return []
  const out = []
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const x = JSON.parse(line), t = local(Number(x.time))
      if (['open', 'high', 'low', 'close', 'volume'].some(k => !Number.isFinite(+x[k]))) continue
      if (t.minute >= start && t.minute < cutoff) out.push({ ...t, open: +x.open, high: +x.high, low: +x.low, close: +x.close, volume: +x.volume })
    } catch {}
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.minute - b.minute)
}

function depthMinutes(symbol) {
  const file = path.join(root, 'db', 'cash-depth', date, symbol, `${symbol}.jsonl`)
  if (!fs.existsSync(file)) return new Map()
  const state = {}, buckets = new Map()
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    let e; try { e = JSON.parse(line) } catch { continue }
    const at = Date.parse(e.receivedAt); if (!Number.isFinite(at)) continue
    const t = local(at / 1000); if (t.date !== date || t.minute < start || t.minute >= cutoff) continue
    if (e.kind === 'checkpoint' || e.book) for (const k of Object.keys(state)) delete state[k]
    Object.assign(state, e.data ?? {})
    let bid = 0, ask = 0, valid = true
    for (let level = 1; level <= 5; level++) {
      const bp = +state[`bid_price${level}`], ap = +state[`ask_price${level}`], bs = +state[`bid_size${level}`], as = +state[`ask_size${level}`]
      if (![bp, ap, bs, as].every(Number.isFinite) || ap <= bp) { valid = false; break }
      bid += bs; ask += as
    }
    if (!valid || bid + ask <= 0) continue
    const bucket = buckets.get(t.minute) ?? []
    bucket.push({ bidShare: 100 * bid / (bid + ask), mid: (+state.bid_price1 + +state.ask_price1) / 2 })
    buckets.set(t.minute, bucket)
  }
  return new Map([...buckets].map(([minute, rows]) => [minute, { bidShare: mean(rows.map(x => x.bidShare)), mid: mean(rows.map(x => x.mid)) }]))
}

function blockMetric(rows, depth, resistance, from, to) {
  const b = rows.filter(x => x.date === date && x.minute >= from && x.minute < to)
  if (!b.length) return null
  const high = Math.max(...b.map(x => x.high)), close = b.at(-1).close, open = b[0].open
  const path = b.slice(1).reduce((s, x, i) => s + Math.abs(x.close - b[i].close), Math.abs(b[0].close - open))
  const breakEfficiency = high > resistance ? Math.max(0, Math.min(1, (close - resistance) / (high - resistance))) : 0
  const breakoutEfficiency = Math.max(0, Math.min(1, (close - open) / (path || 1)))
  const d = [...depth].filter(([minute]) => minute >= from && minute < to).map(([, x]) => x)
  return { open, high, close, returnPct: pct(close, open), breakEfficiency, breakoutEfficiency, bidShare: mean(d.map(x => x.bidShare)), midpointMovePct: d.length > 1 ? pct(d.at(-1).mid, d[0].mid) : null }
}

function analyze(symbol) {
  const rows = candleRows(symbol), days = [...new Set(rows.map(x => x.date))].filter(x => x < date).sort()
  const priorDate = days.at(-1), prior = rows.filter(x => x.date === priorDate && x.minute < 570)
  const today = rows.filter(x => x.date === date)
  if (!priorDate || prior.length < 5 || today.length < cutoff - start) return null
  const resistance = Math.max(...prior.map(x => x.high)), depth = depthMinutes(symbol)
  const endpoints = [570, 585, cutoff]
  const metrics = endpoints.map(to => {
    const cumulative = blockMetric(rows, new Map(), resistance, start, to)
    const lateDepth = blockMetric(rows, depth, resistance, Math.max(start, to - 15), to)
    return cumulative && lateDepth ? { ...cumulative, bidShare: lateDepth.bidShare, midpointMovePct: lateDepth.midpointMovePct } : null
  })
  if (metrics.some(x => !x)) return null
  const improving = metrics[1].breakEfficiency >= metrics[0].breakEfficiency && metrics[2].breakEfficiency >= metrics[1].breakEfficiency && metrics[1].breakoutEfficiency >= metrics[0].breakoutEfficiency && metrics[2].breakoutEfficiency >= metrics[1].breakoutEfficiency && (metrics[2].breakEfficiency > metrics[0].breakEfficiency || metrics[2].breakoutEfficiency > metrics[0].breakoutEfficiency)
  const final = metrics.at(-1), confirmed = final.close > resistance && final.high > resistance && (final.bidShare == null || final.bidShare >= 50) && (final.midpointMovePct == null || final.midpointMovePct > 0)
  if (!improving || !confirmed) return null
  return { symbol, resistance: round(resistance), finalClose: round(final.close), totalReturnPct: round(pct(final.close, metrics[0].open), 3), breakEfficiency: metrics.map(x => round(100 * x.breakEfficiency, 1)), breakoutEfficiency: metrics.map(x => round(100 * x.breakoutEfficiency, 1)), bidShare: metrics.map(x => round(x.bidShare, 1)), midpointMovePct: metrics.map(x => round(x.midpointMovePct, 3)), improvementScore: round((metrics[2].breakEfficiency - metrics[0].breakEfficiency) * 100 + (metrics[2].breakoutEfficiency - metrics[0].breakoutEfficiency) * 100, 1) }
}

const results = []
for (let i = 0; i < stocks.length; i += 8) {
  const batch = stocks.slice(i, i + 8)
  results.push(...batch.map(analyze).filter(Boolean))
  process.stdout.write(`\r\x1b[2KScanning... ${Math.min(i + batch.length, stocks.length)}/${stocks.length}`)
}
process.stdout.write('\n')
results.sort((a, b) => b.improvementScore - a.improvementScore || b.totalReturnPct - a.totalReturnPct)
console.log(`${date} IST | gradual resistance/breakout improvement | blocks 09:15-09:30, 09:30-09:45, 09:45-${cutoffText}`)
console.log('Resistance = prior session 09:15-09:30 high. Cumulative efficiencies must be non-decreasing through the three checkpoints, with at least one improvement; final block must close above resistance with buyer-supported depth.')
console.table(results.slice(0, 20).map((x, i) => ({ '#': i + 1, Stock: x.symbol, Resistance: x.resistance, Close: x.finalClose, ReturnPct: x.totalReturnPct, 'Resistance %': x.breakEfficiency.join(' > '), 'Breakout %': x.breakoutEfficiency.join(' > '), 'BidShare %': x.bidShare.join(' / '), 'MidMove %': x.midpointMovePct.join(' / ') })))
console.log(`Stocks: ${results.slice(0, 20).map(x => `NSE:${x.symbol}-EQ`).join(', ') || 'None'}`)
