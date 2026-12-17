import fs from "node:fs"
import path from "node:path"
const root = process.cwd(), date = process.argv[2] || "2026-12-17", start = Date.parse(`${date}T09:15:00+05:30`) / 1000, end = Date.parse(`${date}T10:01:00+05:30`) / 1000
const ema = (values, length) => { const alpha = 2 / (length + 1); let value = values[0]; return values.map((item, i) => i ? (value += alpha * (item - value)) : value) }
const direction = values => { let up = 0, down = 0; for (let i = 1; i < values.length; i++) values[i] > values[i - 1] ? up++ : values[i] < values[i - 1] ? down++ : 0; const n = values.length - 1; return { positive: 100 * up / n, negative: 100 * down / n } }
const files = fs.readdirSync(path.join(root, "db", "candles")).filter(x => x.endsWith(".jsonl") && !x.startsWith("NIFTY"))
const result = []
for (const file of files) {
  const all = fs.readFileSync(path.join(root, "db", "candles", file), "utf8").split(/\r?\n/).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } }).sort((a, b) => a.time - b.time), today = all.filter(x => x.time >= start && x.time < end), window = [...all.filter(x => x.time < start).slice(-10), ...today]
  if (today.length < 6 || today.filter(x => Number(x.close) > Number(x.open)).length < 4 || 100 * (today.at(-1).close / today[0].open - 1) <= 1) continue
  const close = all.map(x => +x.close), fast = ema(close, 12), slow = ema(close, 26), macd = fast.map((x, i) => x - slow[i]); let pvi = 1000
  const pvis = all.map((x, i) => { if (i && x.volume > all[i - 1].volume) pvi *= x.close / all[i - 1].close; return pvi })
  const cmf = all.map((x, i) => { const w = all.slice(Math.max(0, i - 39), i + 1), v = w.reduce((s, y) => s + y.volume, 0); return w.reduce((s, y) => s + (((y.close - y.low) - (y.high - y.close)) / (y.high - y.low || 1)) * y.volume, 0) / (v || 1) })
  const index = new Map(all.map((x, i) => [x.time, i])), d = key => direction(window.map(x => key[index.get(x.time)])), p = d(pvis), m = d(macd), c = d(cmf)
  result.push({ symbol: file.slice(0, -6), todayGainPct: 100 * (today.at(-1).close / today[0].open - 1), pviPositivePct: p.positive, macdPositivePct: m.positive, cmfPositivePct: c.positive, combinedPositivePct: (p.positive + m.positive + c.positive) / 3, pviNegativePct: p.negative, macdNegativePct: m.negative, cmfNegativePct: c.negative })
}
console.log(JSON.stringify(result.sort((a, b) => b.combinedPositivePct - a.combinedPositivePct || b.todayGainPct - a.todayGainPct).slice(0, 10), null, 2))
