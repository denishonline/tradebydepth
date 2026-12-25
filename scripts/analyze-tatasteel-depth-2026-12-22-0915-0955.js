import fs from 'node:fs'
import path from 'node:path'
const ROOT=process.cwd(),DATE='2026-12-22',SYMBOL='TATASTEEL'
const startAt=Date.parse(`${DATE}T09:15:00+05:30`),midAt=Date.parse(`${DATE}T09:50:00+05:30`),endAt=Date.parse(`${DATE}T09:55:00+05:30`)
const depthFile=path.join(ROOT,'db','cash-depth',DATE,SYMBOL,`${SYMBOL}.jsonl`)
const state={},rows=[]
for(const line of fs.readFileSync(depthFile,'utf8').split(/\r?\n/)){
 if(!line.trim())continue;let e;try{e=JSON.parse(line)}catch{continue}
 const at=Date.parse(e.receivedAt);if(!Number.isFinite(at)||at<startAt||at>=endAt)continue
 if(e.kind==='checkpoint'||e.book)for(const k of Object.keys(state))delete state[k]
 Object.assign(state,e.data||{})
 const bids=[],asks=[];let valid=true
 for(let l=1;l<=5;l++){
  const bp=+state[`bid_price${l}`],ap=+state[`ask_price${l}`],bs=+state[`bid_size${l}`],as=+state[`ask_size${l}`]
  if(![bp,ap,bs,as].every(Number.isFinite)||ap<=bp||bs<0||as<0){valid=false;break}
  bids.push({p:bp,s:bs});asks.push({p:ap,s:as})
 }
 if(valid)rows.push({at,bids,asks,mid:(bids[0].p+asks[0].p)/2,spread:asks[0].p-bids[0].p,bidTotal:bids.reduce((s,x)=>s+x.s,0),askTotal:asks.reduce((s,x)=>s+x.s,0)})
}
const mean=a=>a.length?a.reduce((s,x)=>s+x,0)/a.length:null,round=(x,d=3)=>Number.isFinite(x)?Number(x.toFixed(d)):null
function metrics(list){
 if(list.length<2)return null
 let bidConsumed=0,askConsumed=0,bidAdded=0,askAdded=0,bidDown=0,bidUp=0,askDown=0,askUp=0
 for(let i=1;i<list.length;i++){
  const p=list[i-1],c=list[i];if(c.at-p.at>90000)continue
  for(const side of ['bids','asks']){
   const old=new Map(p[side].map(x=>[x.p,x.s])),now=new Map(c[side].map(x=>[x.p,x.s]));let dec=0,inc=0
   for(const [price,size] of old){const n=now.get(price);if(n==null)continue;if(size>n)dec+=size-n;else inc+=n-size}
   if(side==='bids'){bidConsumed+=dec;bidAdded+=inc}else{askConsumed+=dec;askAdded+=inc}
  }
  if(c.bids[0].p<p.bids[0].p)bidDown++;if(c.bids[0].p>p.bids[0].p)bidUp++
  if(c.asks[0].p<p.asks[0].p)askDown++;if(c.asks[0].p>p.asks[0].p)askUp++
 }
 const minutes=Math.max((list.at(-1).at-list[0].at)/60000,1/60),midReturn=100*(list.at(-1).mid/list[0].mid-1)
 return {snapshots:list.length,observedMinutes:round(minutes,2),from:new Date(list[0].at).toISOString(),to:new Date(list.at(-1).at).toISOString(),startMid:list[0].mid,endMid:list.at(-1).mid,midReturnPct:round(midReturn),bidConsumed,askConsumed,bidConsumedPerMinute:round(bidConsumed/minutes,1),askConsumedPerMinute:round(askConsumed/minutes,1),bidAdded,askAdded,bidAddedPerMinute:round(bidAdded/minutes,1),askAddedPerMinute:round(askAdded/minutes,1),bidVsAskConsumption:askConsumed?round(bidConsumed/askConsumed,3):null,bidDown,bidUp,askDown,askUp,averageSpread:round(mean(list.map(x=>x.spread)),3),averageBidTop5:round(mean(list.map(x=>x.bidTotal)),1),averageAskTop5:round(mean(list.map(x=>x.askTotal)),1)}
}
const all=metrics(rows),prior=metrics(rows.filter(x=>x.at<midAt)),last5=metrics(rows.filter(x=>x.at>=midAt))
const fiveMin=[]
for(let i=0;i<8;i++){const a=startAt+i*300000,b=a+300000;fiveMin.push({window:`${new Date(a+19800000).toISOString().slice(11,16)}-${new Date(b+19800000).toISOString().slice(11,16)}`,depth:metrics(rows.filter(x=>x.at>=a&&x.at<b))})}
const candleFile=path.join(ROOT,'db','candles',`${SYMBOL}.jsonl`)
const candles=fs.readFileSync(candleFile,'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse).filter(x=>x.time*1000>=startAt&&x.time*1000<endAt).sort((a,b)=>a.time-b.time)
function candleSummary(list){if(!list.length)return null;return {count:list.length,open:list[0].open,close:list.at(-1).close,high:Math.max(...list.map(x=>+x.high)),low:Math.min(...list.map(x=>+x.low)),returnPct:round(100*(list.at(-1).close/list[0].open-1)),volume:list.reduce((s,x)=>s+(+x.volume||0),0),candles:list}}
const report={date:DATE,symbol:'TATASTEEL-EQ',window:'09:15-09:55 IST',depth:{overall:all,prior09_15to09_50:prior,last5_09_50to09_55:last5,fiveMinuteBlocks:fiveMin},candles:{overall:candleSummary(candles),prior09_15to09_50:candleSummary(candles.filter(x=>x.time*1000<midAt)),last5_09_50to09_55:candleSummary(candles.filter(x=>x.time*1000>=midAt))},method:'Depth consumption/addition is calculated from same-price displayed quantity changes across five levels; repricing counts track best bid/ask moves. Cancellations cannot be separated from executions.'}
const out=path.join(ROOT,'reports','2026-12-22-TATASTEEL-0915-to-0955-depth-candle-analysis-v2.json');fs.writeFileSync(out,JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2))
