import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const symbols = ['VMM', 'SBILIFE', 'HCLTECH', 'UNIONBANK', 'SBIN', 'LODHA', 'MCX', 'TATAELXSI', 'SWIGGY', 'INFY']
const candleDir = path.join(root, 'db', 'candles')
const istParts = time => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(time * 1000))
  const get = type => parts.find(part => part.type === type)?.value
  return { date: `${get('year')}-${get('month')}-${get('day')}`, minute: Number(get('hour')) * 60 + Number(get('minute')) }
}
const data = new Map()
const sampleRaw = JSON.parse(fs.readFileSync(path.join(candleDir, `${symbols[0]}.jsonl`), 'utf8').split(/\r?\n/)[0])
for (const symbol of symbols) {
  const file = path.join(candleDir, `${symbol}.jsonl`)
  const rows = fs.readFileSync(file, 'utf8').split(/\r?\n/).flatMap(line => { try { return line.trim() ? [JSON.parse(line)] : [] } catch { return [] } })
  const byDate = new Map()
  for (const row of rows) {
    const { date, minute } = istParts(row.time)
    if (minute < 555 || minute >= 570) continue
    byDate.set(date, (byDate.get(date) ?? 0) + Number(row.volume ?? 0))
  }
  data.set(symbol, byDate)
}
const commonDates = [...data.values()].slice(1).reduce((set, byDate) => new Set([...set].filter(date => byDate.has(date))), new Set([...data.values()][0].keys()))
const sessions = [...commonDates].sort().reverse().slice(0, 10).sort()
const ranked = symbols.map(symbol => {
  const volumes = sessions.map(date => data.get(symbol).get(date) ?? 0)
  const total = volumes.reduce((sum, value) => sum + value, 0)
  return { symbol, avgVolume: Math.round(total / sessions.length), latestVolume: volumes.at(-1), volumes }
}).sort((a, b) => b.avgVolume - a.avgVolume).map((row, index) => ({ rank: index + 1, ...row }))
console.log(JSON.stringify({ sampleRaw, sampleIST: istParts(sampleRaw.time), sessions, window: '09:15-09:29 IST', availableDateCounts: Object.fromEntries([...data].map(([symbol, byDate]) => [symbol, byDate.size])), sampleDates: [...(data.get('VMM')?.keys() ?? [])].slice(-5), ranked }, null, 2))
