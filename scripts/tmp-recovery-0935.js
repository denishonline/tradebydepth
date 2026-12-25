import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const DATE = '2026-12-21'
const CUTOFF = '09:35'
const IST = 330 * 60_000
const toLocal = t => new Date(Number(t) * 1000 + IST).toISOString().slice(0, 16).replace('T', ' ')
const pct = (a, b) => b ? 100 * (a / b - 1) : null
const files = fs.readdirSync(path.join(ROOT, 'db', 'candles')).filter(x => x.endsWith('.jsonl'))
const out = []
for (const file of files) {
  const symbol = file.slice(0, -6)
  let rows = []
  for (const line of fs.readFileSync(path.join(ROOT, 'db', 'candles', file), 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const r = JSON.parse(line), local = toLocal(r.time), date = local.slice(0, 10), minute = local.slice(11)
      if (date === DATE || (date < DATE && minute >= '09:15' && minute <= '15:29')) rows.push({ date, minute, open:+r.open, high:+r.high, low:+r.low, close:+r.close, volume:+r.volume||0 })
    } catch {}
  }
  const dates = [...new Set(rows.map(r=>r.date))].sort(), prevDate = dates.filter(d=>d<DATE).at(-1)
  const prev = rows.filter(r=>r.date===prevDate).sort((a,b)=>a.minute.localeCompare(b.minute)), cur = rows.filter(r=>r.date===DATE && r.minute<'09:35').sort((a,b)=>a.minute.localeCompare(b.minute))
  if (!prev.length || !cur.length) continue
  const prevLast = prev.at(-1), first = cur[0], last = cur.at(-1), volumes = cur.map(r=>r.volume), avgVol = volumes.length ? volumes.reduce((a,b)=>a+b,0)/volumes.length : 0
  out.push({symbol, prevClose:prevLast.close, current:last.close, lossPct:pct(last.close,prevLast.close), openGapPct:pct(first.open,prevLast.close), bars:cur.length, vol:volumes.reduce((a,b)=>a+b,0), avgVol, high:Math.max(...cur.map(r=>r.high)), low:Math.min(...cur.map(r=>r.low)), last3:cur.slice(-3)})
}
out.sort((a,b)=>a.lossPct-b.lossPct)
console.log(JSON.stringify({date:DATE, cutoff:CUTOFF, count:out.length, top10:out.slice(0,10)}, null, 2))
for (const s of out.slice(0,10).map(x=>x.symbol)) {
  const d = path.join(ROOT,'db','cash-depth',DATE,s)
  if (fs.existsSync(d)) {
    const names = fs.readdirSync(d)
    console.error('DEPTH',s,names.slice(0,3),names.length)
    if (names[0]) console.error(fs.readFileSync(path.join(d,names[0]),'utf8').slice(0,500))
  } else console.error('NO_DEPTH_DIR',s)
}
