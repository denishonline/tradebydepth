import fs from 'node:fs'

const date = '2026-12-11'
const groups = { GODREJCP: 1, FORCEMOT: 1, PAYTM: 1, LTF: 2, BAJAJHLDNG: 2, TVSMOTOR: 2, GLENMARK: 2 }
const start = Date.parse(`${date}T09:15:00+05:30`)
const end = Date.parse(`${date}T11:15:00+05:30`)
const clock = ms => new Date(ms + 330 * 60000).toISOString().slice(11, 16)
const pct = (a, b) => 100 * (a / b - 1)
const avg = xs => xs.reduce((a, b) => a + b, 0) / xs.length
const rows = []
const candlesBySymbol = {}
for (const [symbol, group] of Object.entries(groups)) {
  const depth = JSON.parse(fs.readFileSync(`reports/${date}-${symbol}-0930-1000-vs-1000-1101-depth.json`, 'utf8'))
  const byTime = new Map(depth.minutes.map(m => [m.time, m]))
  const candles = fs.readFileSync(`db/candles/${symbol}.jsonl`, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse)
    .filter(c => c.time * 1000 >= start && c.time * 1000 < end).sort((a, b) => a.time - b.time)
  candlesBySymbol[symbol] = candles
  let ema10 = candles[0]?.close, ema20 = ema10
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i], t = clock(c.time * 1000), d = byTime.get(t)
    ema10 += 2 / 11 * (c.close - ema10)
    ema20 += 2 / 21 * (c.close - ema20)
    if (!d || i < 20 || t < '09:30' || t > '11:00') continue
    const prev = candles.slice(i - 20, i)
    const prior5 = prev.slice(-5), prior10 = prev.slice(-10)
    const d3 = candles.slice(i - 2, i + 1).map(x => byTime.get(clock(x.time * 1000)))
    if (d3.some(x => !x)) continue
    const high10 = Math.max(...prior10.map(x => x.high)), low5 = Math.min(...prior5.map(x => x.low))
    const volumeX10 = c.volume / avg(prior10.map(x => x.volume))
    const f = {
      red: c.close < c.open, ret1: pct(c.close, c.open), ret3: pct(c.close, candles[i - 3].close), ret5: pct(c.close, candles[i - 5].close),
      ret10: pct(c.close, candles[i - 10].close), belowEma10: c.close < ema10, belowEma20: c.close < ema20,
      emaBear: ema10 < ema20, breakdown5: c.close < low5, nearHigh10: pct(c.close, high10),
      volumeX10, rangePct: pct(c.high, c.low), closeLocation: (c.close - c.low) / (c.high - c.low || 1),
      imb1: d.imbalance5, imb3: avg(d3.map(x => x.imbalance5)), top2: d.imbalance2,
      mid3: pct(d.lastMid, d3[0].firstMid),
    }
    rows.push({ symbol, group, index: i, time: t, availableAt: clock(c.time * 1000 + 60000), f,
      entry: candles[i + 1]?.close ?? null, exit10: candles[i + 11]?.close ?? null })
  }
}
const gates = [
  ['red', f => f.red], ['ret1<=-0.10', f => f.ret1 <= -.10], ['ret1<=-0.20', f => f.ret1 <= -.20],
  ['ret3<=-0.15', f => f.ret3 <= -.15], ['ret3<=-0.30', f => f.ret3 <= -.30],
  ['ret5<=-0.25', f => f.ret5 <= -.25], ['ret5<=-0.50', f => f.ret5 <= -.50],
  ['ret10<=-0.30', f => f.ret10 <= -.30], ['belowEma10', f => f.belowEma10], ['belowEma20', f => f.belowEma20],
  ['emaBear', f => f.emaBear], ['breakdown5', f => f.breakdown5],
  ['nearHigh10<=-0.3', f => f.nearHigh10 <= -.3], ['nearHigh10<=-0.5', f => f.nearHigh10 <= -.5],
  ['volumeX10>=1.5', f => f.volumeX10 >= 1.5], ['volumeX10>=2', f => f.volumeX10 >= 2],
  ['rangePct>=0.2', f => f.rangePct >= .2], ['closeLocation<=0.25', f => f.closeLocation <= .25],
  ['imb1>=10', f => f.imb1 >= 10], ['imb1>=20', f => f.imb1 >= 20], ['imb3>=10', f => f.imb3 >= 10],
  ['imb3>=20', f => f.imb3 >= 20], ['top2>=10', f => f.top2 >= 10], ['mid3<=-0.2', f => f.mid3 <= -.2],
]
const candidates = []
const earlyDeadlines = { GODREJCP: '10:10', FORCEMOT: '10:00', PAYTM: '09:56' }
const targetWindows = { GODREJCP: ['10:05', '10:10'], FORCEMOT: ['09:55', '10:00'], PAYTM: ['09:48', '09:56'] }
const inspect = chosen => {
  const hits = rows.filter(r => chosen.every(([, test]) => test(r.f)))
  const first = Object.fromEntries(Object.keys(groups).map(s => [s, hits.find(r => r.symbol === s)]))
  const covered = Object.entries(groups).filter(([s, g]) => g === 1 && first[s]).length
  const group2 = Object.entries(groups).filter(([s, g]) => g === 2 && first[s]).length
  const group2Hits = hits.filter(r => r.group === 2).length
  if (covered < 3) return
  candidates.push({ gates: chosen.map(g => g[0]), group2, group2Hits, first: Object.fromEntries(Object.entries(first).map(([s, r]) => [s, r?.availableAt ?? null])),
    group1Returns: Object.entries(groups).filter(([, g]) => g === 1).map(([s]) => { const r = first[s]; return { symbol: s, signal: r.availableAt, short10Pct: r.entry && r.exit10 ? -pct(r.exit10, r.entry) : null } }) })
}
for (let a = 0; a < gates.length; a++) {
  inspect([gates[a]])
  for (let b = a + 1; b < gates.length; b++) {
    inspect([gates[a], gates[b]])
    for (let c = b + 1; c < gates.length; c++) inspect([gates[a], gates[b], gates[c]])
  }
}
candidates.sort((a, b) => a.group2 - b.group2 || a.group2Hits - b.group2Hits || a.gates.length - b.gates.length)
const early = candidates.filter(c => Object.entries(earlyDeadlines).every(([s, cutoff]) => c.first[s] && c.first[s] <= cutoff))
early.sort((a, b) => a.group2 - b.group2 || a.group2Hits - b.group2Hits || a.gates.length - b.gates.length)
const onsetCandidates = []
for (let a = 0; a < gates.length; a++) for (let b = a; b < gates.length; b++) for (let c = b; c < gates.length; c++) {
  const chosen = [...new Set([a,b,c])].map(i => gates[i])
  const hits = rows.filter(r => chosen.every(([, test]) => test(r.f)))
  const onset = Object.fromEntries(Object.entries(targetWindows).map(([s, [lo, hi]]) => [s, hits.find(r => r.symbol === s && r.availableAt >= lo && r.availableAt <= hi)]))
  if (Object.values(onset).some(v => !v)) continue
  const group2Hits = hits.filter(r => r.group === 2).length
  onsetCandidates.push({ gates: chosen.map(g => g[0]), group2Hits,
    signals: Object.fromEntries(Object.entries(onset).map(([s, r]) => [s, { time: r.availableAt, short10Pct: r.entry && r.exit10 ? -pct(r.exit10, r.entry) : null }])) })
}
onsetCandidates.sort((a,b) => a.group2Hits - b.group2Hits || a.gates.length - b.gates.length)
const selected = onsetCandidates[0]
const selectedGates = selected?.gates.map(name => gates.find(g => g[0] === name)) ?? []
const selectedHits = rows.filter(r => selectedGates.every(([, test]) => test(r.f))).map(r => {
  const path = candlesBySymbol[r.symbol].slice(r.index + 1, r.index + 12)
  return { symbol: r.symbol, group: r.group, signalAt: r.availableAt, entryAt: clock(candlesBySymbol[r.symbol][r.index + 1]?.time * 1000 + 60000),
    volumeX10: Number(r.f.volumeX10.toFixed(2)), rangePct: Number(r.f.rangePct.toFixed(3)),
    short10Pct: r.entry && r.exit10 ? -pct(r.exit10, r.entry) : null,
    adversePct: r.entry && path.length === 11 ? Math.max(0, pct(Math.max(...path.map(c => c.high)), r.entry)) : null }
})
const evaluated = selectedHits.filter(r => r.short10Pct !== null)
const tradeMetrics = { trades: evaluated.length, winRatePct: 100 * evaluated.filter(r => r.short10Pct > 0).length / (evaluated.length || 1),
  averageReturnPct: evaluated.length ? avg(evaluated.map(r => r.short10Pct)) : null,
  totalReturnPct: evaluated.reduce((s,r) => s + r.short10Pct, 0),
  maximumAdverseExcursionPct: Math.max(0, ...evaluated.map(r => r.adversePct)), worstDay: date }
const report = { date, scope: Object.keys(groups), scanMinutes: ['09:30', '11:00'],
  timing: 'Candle at HH:MM closes at HH:MM+1; signal available then. Entry is next completed candle close. Ten-minute exit is ten subsequent candles after entry.',
  tested: candidates.length, earlyDeadlines, targetWindows, selected, selectedHits, tradeMetrics,
  onsetCandidates: onsetCandidates.slice(0, 20), earlyCandidates: early.slice(0, 20), best: candidates.slice(0, 20) }
let out = `reports/${date}-seven-stock-early-short-candle-depth.json`
for (let i = 2; fs.existsSync(out); i++) out = `reports/${date}-seven-stock-early-short-candle-depth-${i}.json`
fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ out, rows: rows.length, ...report }, null, 2))
