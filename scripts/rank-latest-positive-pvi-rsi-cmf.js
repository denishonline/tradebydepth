#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd(), symbols = JSON.parse(fs.readFileSync(path.join(root, 'db', 'stocks'), 'utf8'))
const local = t => new Date(t * 1000 + 330 * 60000)
const round = x => Number(x.toFixed(3))
const files = symbols.map(symbol => path.join(root, 'db', 'candles', `${symbol}.jsonl`)).filter(fs.existsSync)
const latest = files.map(file => JSON.parse(fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).at(-1)).time).sort((a, b) => a - b)[Math.floor(files.length * .1)]
const cutoff = latest + 60
const angle = (rows, key, normalize = false) => { const mid = (rows.length - 1) / 2, mean = rows.reduce((s, x) => s + x[key], 0) / rows.length; let n = 0, d = 0; rows.forEach((x, i) => { n += (i - mid) * (x[key] - mean); d += (i - mid) ** 2 }); return Math.atan(n / d * (normalize ? 100 / rows[0][key] : 1)) * 180 / Math.PI }
const results = []
for (const symbol of symbols) {
  const file = path.join(root, 'db', 'candles', `${symbol}.jsonl`); if (!fs.existsSync(file)) continue
  const candles = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).map(JSON.parse).filter(x => x.time < cutoff).sort((a, b) => a.time - b.time)
  let pvi = 1000, gain = null, loss = null, prev = null, changes = []
  const values = []
  for (const c of candles) { if (prev) { if (c.volume > prev.volume) pvi *= c.close / prev.close; const change = c.close - prev.close; if (gain === null) { changes.push(change); if (changes.length === 30) { gain = changes.reduce((s, v) => s + Math.max(v, 0), 0) / 30; loss = changes.reduce((s, v) => s + Math.max(-v, 0), 0) / 30 } } else { gain = (gain * 29 + Math.max(change, 0)) / 30; loss = (loss * 29 + Math.max(-change, 0)) / 30 } } const w = candles.slice(Math.max(0, values.length - 29), values.length + 1); const volume = w.reduce((s, x) => s + x.volume, 0); const flow = w.reduce((s, x) => s + (x.high === x.low ? 0 : (2 * x.close - x.high - x.low) / (x.high - x.low) * x.volume), 0); values.push({ pvi, rsi: gain === null ? null : loss ? 100 - 100 / (1 + gain / loss) : gain ? 100 : 50, cmf: w.length === 30 && volume ? flow / volume : null }); prev = c }
  const last = values.slice(-30); if (last.length < 30 || last.some(x => x.rsi === null || x.cmf === null)) continue
  const pvi30 = angle(last, 'pvi', true), rsi30 = angle(last, 'rsi'), cmf30 = angle(last, 'cmf')
  if (pvi30 > 0 && rsi30 > 0 && cmf30 > 0) results.push({ symbol, pvi30: round(pvi30), rsi30: round(rsi30), cmf30: round(cmf30), combined: round(pvi30 + rsi30 + cmf30) })
}
results.sort((a, b) => b.combined - a.combined || a.symbol.localeCompare(b.symbol))
console.log(`Latest common completed data through ${local(cutoff - 60).toISOString().slice(0, 16).replace('T', ' ')} IST`)
console.table(results.slice(0, 10))
