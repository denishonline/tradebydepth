import fs from 'node:fs'
import { depthUpdateFields } from '../ui/market-depth.js'

const symbols = (process.argv[2] ?? 'MAZDOCK,CUMMINSIND,TITAGARH,RVNL,TITAN,NBCC,LODHA').split(',').map(s=>s.replace(/^NSE:/,'').replace(/-EQ$/,'').toUpperCase())
const sessions = process.argv[3] === 'pre' ? [['2026-12-09','2026-12-08'],['2026-12-10','2026-12-09']] : [['2026-12-10','2026-12-09'],['2026-12-11','2026-12-10']]
const istDate = ms => new Date(ms+330*60000).toISOString().slice(0,10)
const istTime = ms => new Date(ms+330*60000).toISOString().slice(11,16)
const mean = xs => xs.reduce((a,b)=>a+b,0)/xs.length
const round = x => Number.isFinite(x) ? Number(x.toFixed(2)) : null
const rows=[]
for(const symbol of symbols){
  const candleFile=`db/candles/${symbol}.jsonl`
  if(!fs.existsSync(candleFile)){for(const [date] of sessions)rows.push({symbol,date,error:'Missing candle file'});continue}
  const candles=fs.readFileSync(candleFile,'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse)
  for(const [date,priorDate] of sessions){
    const prior=candles.filter(c=>istDate(c.time*1000)===priorDate).sort((a,b)=>a.time-b.time).at(-1)
    const today=candles.filter(c=>istDate(c.time*1000)===date)
    const closeAt=t=>today.find(c=>istTime(c.time*1000)===t)?.close
    const depthFile=`db/cash-depth/${date}/${symbol}/${symbol}.jsonl`
    if(!prior||!fs.existsSync(depthFile)){rows.push({symbol,date,error:'Missing candle or depth'});continue}
    const state={}, buckets=new Map()
    let valid=0
    for(const line of fs.readFileSync(depthFile,'utf8').split(/\r?\n/)){
      if(!line)continue
      const record=JSON.parse(line),time=istTime(Date.parse(record.receivedAt))
      if(time>'11:00')continue
      if(record.kind==='checkpoint')for(const key of Object.keys(state))delete state[key]
      const changes=depthUpdateFields(record.data)
      if(!changes)continue
      for(const [key,value]of changes)state[key]=value
      if(time<'09:30')continue
      const bids=Array.from({length:5},(_,i)=>state[`bid_size${i+1}`])
      const asks=Array.from({length:5},(_,i)=>state[`ask_size${i+1}`])
      if(![...bids,...asks,state.bid_price1,state.ask_price1].every(Number.isFinite)||state.ask_price1<=state.bid_price1)continue
      const bid=bids.reduce((a,b)=>a+b,0),ask=asks.reduce((a,b)=>a+b,0)
      if(!buckets.has(time))buckets.set(time,[])
      buckets.get(time).push(100*bid/(bid+ask))
      valid++
    }
    const minuteShares=[...buckets.values()].map(mean)
    rows.push({symbol,date,priorClose:prior.close,priorLastTime:istTime(prior.time*1000),
      green0930Pct:round(100*(closeAt('09:30')/prior.close-1)),green1100Pct:round(100*(closeAt('11:00')/prior.close-1)),
      bidPct:round(mean(minuteShares)),depthMinutes:minuteShares.length,snapshots:valid})
  }
}
const averages=symbols.map(symbol=>{const found=rows.filter(r=>r.symbol===symbol&&!r.error);return {symbol,sessions:found.length,green0930AvgPct:found.length===2?round(mean(found.map(r=>r.green0930Pct))):null,green1100AvgPct:found.length===2?round(mean(found.map(r=>r.green1100Pct))):null,bidAvgPct:found.length===2?round(mean(found.map(r=>r.bidPct))):null}})
let out=`reports/${sessions[0][0]}-to-${sessions[1][0]}-${symbols.length}-stock-green-bid.json`
for(let i=2;fs.existsSync(out);i++)out=`reports/${sessions[0][0]}-to-${sessions[1][0]}-${symbols.length}-stock-green-bid-${i}.json`
fs.writeFileSync(out,JSON.stringify({window:'09:30–11:00 IST',bidPctDefinition:'Equal-weight mean across minutes of snapshot-level bid quantity / (bid + ask quantity) at best five levels',rows,averages},null,2)+'\n',{flag:'wx'})
console.table(rows)
console.table(averages)
console.log(out)
