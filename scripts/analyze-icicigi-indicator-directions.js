import fs from "node:fs"
const symbol = process.argv[2] || "ICICIGI"
const all = fs.readFileSync(`db/candles/${symbol}.jsonl`, "utf8").split(/\r?\n/).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } }).sort((a, b) => a.time - b.time)
const startText = process.argv[3] || "09:44", endText = process.argv[4] || "10:18"
const start = Date.parse(`2026-12-16T${startText}:00+05:30`) / 1000
const end = Date.parse(`2026-12-16T${endText}:00+05:30`) / 1000
const window = all.filter(row => row.time >= start && row.time < end)
const ema = (values, length) => { const alpha = 2 / (length + 1); let value = values[0]; return values.map((item, i) => i ? (value += alpha * (item - value)) : value) }
const fast = ema(all.map(row => row.close), 12), slow = ema(all.map(row => row.close), 26), macd = fast.map((value, i) => value - slow[i])
let pvi = 1000
const pvis = all.map((row, i) => { if (i && row.volume > all[i - 1].volume && all[i - 1].close) pvi *= row.close / all[i - 1].close; return pvi }), pvi255 = ema(pvis, 255)
const cmf = all.map((row, i) => { const rows = all.slice(Math.max(0, i - 39), i + 1), volume = rows.reduce((s, x) => s + x.volume, 0); return volume ? rows.reduce((s, x) => s + (((x.close - x.low) - (x.high - x.close)) / (x.high - x.low || 1)) * x.volume, 0) / volume : 0 })
const direction = values => { const series = window.map(row => values[all.indexOf(row)]); let up = 0, down = 0, flat = 0; for (let i = 1; i < series.length; i++) series[i] > series[i - 1] ? up++ : series[i] < series[i - 1] ? down++ : flat++; return { positivePct: 100 * up / (series.length - 1), negativePct: 100 * down / (series.length - 1), flatPct: 100 * flat / (series.length - 1), start: series[0], end: series.at(-1) } }
console.log(JSON.stringify({ symbol: `${symbol}-EQ`, window: `${startText}–${endText} IST`, comparisons: { "PVI raw": direction(pvis), "PVI(255) EMA": direction(pvi255), "MACD(12)": direction(macd), "CMF(40)": direction(cmf) } }, null, 2))
