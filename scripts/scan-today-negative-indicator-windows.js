import fs from "node:fs"
import path from "node:path"
const date = process.argv[2] || "2026-12-16", pviThreshold = Number(process.argv[3] || 20), macdThreshold = Number(process.argv[4] || 80), cmfThreshold = Number(process.argv[5] || 40), IST = "+05:30", root = process.cwd()
const start = Date.parse(`${date}T09:15:00${IST}`) / 1000, end = Date.parse(`${date}T15:31:00${IST}`) / 1000
const ema = (values, length) => { const alpha = 2 / (length + 1); let value = values[0]; return values.map((item, i) => i ? (value += alpha * (item - value)) : value) }
const pct = (a, b) => 100 * (a / b - 1)
const direction = values => { let up = 0, down = 0; for (let i = 1; i < values.length; i++) values[i] > values[i - 1] ? up++ : values[i] < values[i - 1] ? down++ : 0; const n = values.length - 1; return { positive: 100 * up / n, negative: 100 * down / n } }
const symbols = fs.readdirSync(path.join(root, "db", "candles")).filter(file => file.endsWith(".jsonl") && !file.startsWith("NIFTY")).map(file => file.slice(0, -6))
const results = []
for (const symbol of symbols) {
  const all = fs.readFileSync(path.join(root, "db", "candles", `${symbol}.jsonl`), "utf8").split(/\r?\n/).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } }).sort((a, b) => a.time - b.time)
  const rows = all.filter(row => row.time >= start && row.time < end)
  if (rows.length < 30) continue
  const closes = all.map(row => +row.close), fast = ema(closes, 12), slow = ema(closes, 26), macd = fast.map((v, i) => v - slow[i])
  let pvi = 1000; const pvis = all.map((row, i) => { if (i && row.volume > all[i - 1].volume && all[i - 1].close) pvi *= row.close / all[i - 1].close; return pvi })
  const cmf = all.map((row, i) => { const source = all.slice(Math.max(0, i - 39), i + 1), volume = source.reduce((s, x) => s + x.volume, 0); return volume ? source.reduce((s, x) => s + (((x.close - x.low) - (x.high - x.close)) / (x.high - x.low || 1)) * x.volume, 0) / volume : 0 })
  const index = new Map(all.map((row, i) => [row.time, i])), open = rows[0].open
  for (const length of [15, 20, 30]) for (let i = length - 1; i < rows.length; i++) {
    const window = rows.slice(i - length + 1, i + 1), series = key => window.map(row => key[index.get(row.time)]), p = direction(series(() => 0))
    const pd = direction(series(() => 0))
    const pviD = direction(series(pvis)), macdD = direction(series(macd)), cmfD = direction(series(cmf))
    const returnPct = pct(window.at(-1).close, open)
    if (returnPct >= -1 || pviD.positive <= pviThreshold || macdD.positive <= macdThreshold || cmfD.positive <= cmfThreshold) continue
    const time = seconds => new Date(seconds * 1000 + 19800000).toISOString().slice(11, 16)
    results.push({ symbol, range: `${time(window[0].time)}-${time(window.at(-1).time)}`, minutes: length, dayReturnPct: Number(returnPct.toFixed(2)), pviPositivePct: Number(pviD.positive.toFixed(2)), pviNegativePct: Number(pviD.negative.toFixed(2)), macdPositivePct: Number(macdD.positive.toFixed(2)), cmfPositivePct: Number(cmfD.positive.toFixed(2)) })
  }
}
const firstByLength = new Map()
for (const row of results) { const key = `${row.symbol}|${row.minutes}`; if (!firstByLength.has(key)) firstByLength.set(key, row) }
console.log(JSON.stringify([...firstByLength.values()].sort((a, b) => a.symbol.localeCompare(b.symbol) || a.minutes - b.minutes), null, 2))
