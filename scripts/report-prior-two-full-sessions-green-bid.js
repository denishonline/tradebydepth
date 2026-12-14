import fs from 'node:fs'
import { depthUpdateFields } from '../ui/market-depth.js'

const symbols=(process.argv[2]??'GODREJCP,FORCEMOT,ICICILIFE,PAYTM,LTF,BAJAJHLDNG,TVSMOTOR,GLENMARK').split(',').map(s=>s.replace(/-EQ$/,'').toUpperCase())
const dates=(process.argv[3]??'2026-12-09,2026-12-10').split(',')
const referenceDate=process.argv[4]??'2026-12-08'
const istDate=ms=>new Date(ms+330*60000).toISOString().slice(0,10)
const istTime=ms=>new Date(ms+330*60000).toISOString().slice(11,16)
const mean=xs=>xs.reduce((a,b)=>a+b,0)/xs.length
const round=x=>Number.isFinite(x)?Number(x.toFixed(2)):null
const rows=[]
for(const symbol of symbols){
  const candleFile=`db/candles/${symbol}.jsonl`
  if(!fs.existsSync(candleFile)){rows.push({symbol,error:'Missing candle file'});continue}
  const candles=fs.readFileSync(candleFile,'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse)
  const candleOn=date=>candles.filter(c=>istDate(c.time*1000)===date).sort((a,b)=>a.time-b.time)
  const reference=candleOn(referenceDate).at(-1),last=candleOn(dates.at(-1)).at(-1)
  if(!reference||!last){rows.push({symbol,error:'Missing reference or final candle'});continue}
  const shares=[];const daily=[]
  let snapshots=0
  for(const date of dates){
    const file=`db/cash-depth/${date}/${symbol}/${symbol}.jsonl`
    if(!fs.existsSync(file)){daily.push({date,error:'Missing depth file'});continue}
    const state={}, buckets=new Map()
    for(const line of fs.readFileSync(file,'utf8').split(/\r?\n/)){
      if(!line)continue
      const record=JSON.parse(line),t=istTime(Date.parse(record.receivedAt))
      if(t<'09:15'||t>'15:29')continue
      if(record.kind==='checkpoint')for(const key of Object.keys(state))delete state[key]
      const changes=depthUpdateFields(record.data)
      if(!changes)continue
      for(const [key,value]of changes)state[key]=value
      const bids=Array.from({length:5},(_,i)=>state[`bid_size${i+1}`]),asks=Array.from({length:5},(_,i)=>state[`ask_size${i+1}`])
      if(![...bids,...asks,state.bid_price1,state.ask_price1].every(Number.isFinite)||state.ask_price1<=state.bid_price1)continue
      const bid=bids.reduce((a,b)=>a+b,0),ask=asks.reduce((a,b)=>a+b,0)
      if(!buckets.has(t))buckets.set(t,[])
      buckets.get(t).push(100*bid/(bid+ask))
      snapshots++
    }
    const minuteShares=[...buckets.values()].map(mean)
    shares.push(...minuteShares)
    const today=candleOn(date).at(-1)
    daily.push({date,close:today?.close,bidPct:round(mean(minuteShares)),depthMinutes:minuteShares.length})
  }
  rows.push({symbol,referenceClose:reference.close,referenceTime:istTime(reference.time*1000),finalClose:last.close,finalTime:istTime(last.time*1000),
    totalGreenPct:round(100*(last.close/reference.close-1)),bidPct:shares.length?round(mean(shares)):null,
    depthMinutes:shares.length,snapshots,daily})
}
let out=`reports/${dates[0]}-to-${dates.at(-1)}-${symbols.length}-stock-full-session-green-bid.json`
for(let i=2;fs.existsSync(out);i++)out=`reports/${dates[0]}-to-${dates.at(-1)}-${symbols.length}-stock-full-session-green-bid-${i}.json`
fs.writeFileSync(out,JSON.stringify({priceReference:`${referenceDate} 15:29 IST close`,priceFinal:`${dates.at(-1)} 15:29 IST close`,depthWindow:`${dates.join(' and ')}, available depth minutes 09:15–15:14 IST`,bidDefinition:'Mean of per-minute mean five-level bid quantity share',rows},null,2)+'\n',{flag:'wx'})
console.table(rows.map(({symbol,referenceClose,finalClose,totalGreenPct,bidPct,depthMinutes,error})=>({symbol,referenceClose,finalClose,totalGreenPct,bidPct,depthMinutes,error})))
console.log(out)
