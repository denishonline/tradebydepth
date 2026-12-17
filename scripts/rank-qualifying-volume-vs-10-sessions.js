import fs from "node:fs"
import path from "node:path"
const root = process.cwd(), date = "2026-12-16", input = JSON.parse(fs.readFileSync("reports/2026-12-16-negative-indicator-windows-50-50-50.json", "utf8").replace(/^\uFEFF/, ""))
const dates = fs.readdirSync(path.join(root, "db", "cash-depth")).filter(item => /^\d{4}-\d{2}-\d{2}$/.test(item) && item <= date).sort(), prior = dates.filter(item => item < date).slice(-10)
const epoch = text => Date.parse(`${text}:00+05:30`) / 1000
const cutoff = text => epoch(`${date}T${text}`)
const volumeThrough = (rows, endText) => rows.filter(row => row.time >= epoch(`${row.date}T09:15`) && row.time < epoch(`${row.date}T${endText}`)).reduce((sum, row) => sum + Number(row.volume || 0), 0)
const load = symbol => fs.readFileSync(path.join(root, "db", "candles", `${symbol}.jsonl`), "utf8").split(/\r?\n/).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
const results = input.map(item => {
  const rows = load(item.symbol).map(row => ({ ...row, date: new Date(row.time * 1000).toISOString().slice(0, 10) }))
  const end = item.range.slice(-5), today = rows.filter(row => row.date === date), historical = prior.map(day => ({ date: day, volume: volumeThrough(rows.filter(row => row.date === day), end) }))
  const todayVolume = volumeThrough(today, end), all = [...historical.map(row => row.volume), todayVolume].sort((a, b) => b - a), rank = all.indexOf(todayVolume) + 1
  const average = historical.reduce((sum, row) => sum + row.volume, 0) / historical.length
  return { ...item, cutoff: end, todayVolume, prior10Average: Math.round(average), volumeVsPriorAvgPct: Number((100 * (todayVolume / average - 1)).toFixed(2)), volumeRank: `${rank}/${all.length}`, prior10Volumes: historical.map(row => `${row.date}:${row.volume}`).join(", ") }
})
console.log(JSON.stringify({ date, priorSessions: prior, results }, null, 2))
