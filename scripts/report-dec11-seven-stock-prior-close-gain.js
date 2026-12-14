import fs from 'node:fs'

const [currentDate='2026-12-11', priorDate='2026-12-10', symbolArg] = process.argv.slice(2)
const symbols = symbolArg ? Object.fromEntries(symbolArg.split(',').map(s => [s.replace(/-EQ$/,'').toUpperCase(),1])) : { GODREJCP: 1, FORCEMOT: 1, PAYTM: 1, LTF: 2, BAJAJHLDNG: 2, TVSMOTOR: 2, GLENMARK: 2 }
const day = ms => new Date(ms + 330 * 60000).toISOString().slice(0, 10)
const minute = ms => new Date(ms + 330 * 60000).toISOString().slice(11, 16)
const round = n => Number(n.toFixed(3))
const rows = []
for (const [symbol, group] of Object.entries(symbols)) {
  const candles = fs.readFileSync(`db/candles/${symbol}.jsonl`, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse)
  const prior = candles.filter(c => day(c.time * 1000) === priorDate).sort((a,b) => a.time-b.time)
  const current = candles.filter(c => day(c.time * 1000) === currentDate && minute(c.time * 1000) >= '09:15' && minute(c.time * 1000) <= '11:00').sort((a,b) => a.time-b.time)
  if (!prior.length || !current.length) throw new Error(`Missing candles for ${symbol}`)
  const last = prior.at(-1), price = last.close
  const at = t => current.find(c => minute(c.time * 1000) === t)?.close
  const peak = current.reduce((best,c) => c.high > best.high ? c : best)
  rows.push({ group, symbol, priorLastMinute: minute(last.time * 1000), priorClose: price,
    close0930: at('09:30'), gain0930Pct: round(100*(at('09:30')/price-1)),
    close1000: at('10:00'), gain1000Pct: round(100*(at('10:00')/price-1)),
    close1100: at('11:00'), gain1100Pct: round(100*(at('11:00')/price-1)),
    peakTime: minute(peak.time * 1000), peakHigh: peak.high, peakGainPct: round(100*(peak.high/price-1)) })
}
let out=`reports/${currentDate}-${Object.keys(symbols).length}-stock-prior-day-close-gains.json`
for(let i=2;fs.existsSync(out);i++)out=`reports/${currentDate}-${Object.keys(symbols).length}-stock-prior-day-close-gains-${i}.json`
fs.writeFileSync(out,JSON.stringify({referenceDate:priorDate,date:currentDate,timezone:'Asia/Kolkata',rows},null,2)+'\n',{flag:'wx'})
console.table(rows)
console.log(out)
