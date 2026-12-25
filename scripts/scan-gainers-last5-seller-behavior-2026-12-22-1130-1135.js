import fs from 'node:fs'
import path from 'node:path'
const ROOT=process.cwd(),DATE='2026-12-22'
const sessionStart=Date.parse(`${DATE}T09:15:00+05:30`),lastStart=Date.parse(`${DATE}T11:30:00+05:30`),endAt=Date.parse(`${DATE}T11:35:00+05:30`)
const depthRoot=path.join(ROOT,'db','cash-depth',DATE),candleRoot=path.join(ROOT,'db','candles'),round=(x,d=3)=>Number.isFinite(x)?Number(x.toFixed(d)):null
function depth(symbol){
 const file=path.join(depthRoot,symbol,`${symbol}.jsonl`);if(!fs.existsSync(file))return null
 const state={},rows=[]
 for(const line of fs.readFileSync(file,'utf8').split(/\r?\n/)){
  if(!line.trim())continue;let e;try{e=JSON.parse(line)}catch{continue}
  const at=Date.parse(e.receivedAt);if(!Number.isFinite(at)||at<lastStart||at>=endAt)continue
  if(e.kind==='checkpoint'||e.book)for(const k of Object.keys(state))delete state[k]
  Object.assign(state,e.data||{})
  const bids=[],asks=[];let valid=true
  for(let l=1;l<=5;l++){
   const bp=+state[`bid_price${l}`],ap=+state[`ask_price${l}`],bs=+state[`bid_size${l}`],as=+state[`ask_size${l}`]
   if(![bp,ap,bs,as].every(Number.isFinite)||ap<=bp||bs<0||as<0){valid=false;break}
   bids.push({p:bp,s:bs});asks.push({p:ap,s:as})
  }
  if(valid)rows.push({at,bids,asks,mid:(bids[0].p+asks[0].p)/2,bidTotal:bids.reduce((s,x)=>s+x.s,0),askTotal:asks.reduce((s,x)=>s+x.s,0)})
 }
 if(rows.length<5)return null
 let bidC=0,askC=0,bidA=0,askA=0
 for(let i=1;i<rows.length;i++){
  const p=rows[i-1],c=rows[i];if(c.at-p.at>90000)continue
  for(const side of ['bids','asks']){
   const old=new Map(p[side].map(x=>[x.p,x.s])),now=new Map(c[side].map(x=>[x.p,x.s]));let dec=0,inc=0
   for(const [price,size] of old){const n=now.get(price);if(n==null)continue;if(size>n)dec+=size-n;else inc+=n-size}
   if(side==='bids'){bidC+=dec;bidA+=inc}else{askC+=dec;askA+=inc}
  }
 }
 const minutes=Math.max((rows.at(-1).at-rows[0].at)/60000,1/60),midRet=100*(rows.at(-1).mid/rows[0].mid-1)
 return {snapshots:rows.length,observedMinutes:round(minutes,2),midReturnPct:round(midRet),bidConsumedPerMinute:round(bidC/minutes,1),askConsumedPerMinute:round(askC/minutes,1),bidAddedPerMinute:round(bidA/minutes,1),askAddedPerMinute:round(askA/minutes,1),askToBidAdded:bidA?round(askA/bidA,2):null,askToBidConsumed:bidC?round(askC/bidC,2):null,averageBidTop5:round(rows.reduce((s,x)=>s+x.bidTotal,0)/rows.length,1),averageAskTop5:round(rows.reduce((s,x)=>s+x.askTotal,0)/rows.length,1),startMid:rows[0].mid,endMid:rows.at(-1).mid}
}
function candles(symbol){
 const file=path.join(candleRoot,`${symbol}.jsonl`);if(!fs.existsSync(file))return null
 const rows=fs.readFileSync(file,'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse).filter(x=>x.time*1000>=sessionStart&&x.time*1000<endAt).sort((a,b)=>a.time-b.time)
 if(rows.length<2)return null
 const open=+rows[0].open,close=+rows.at(-1).close
 return {candles:rows.length,sessionOpen:open,sessionClose:close,sessionGainPct:100*(close/open-1),lastCandleTime:new Date(rows.at(-1).time*1000).toISOString()}
}
const symbols=fs.readdirSync(depthRoot,{withFileTypes:true}).filter(x=>x.isDirectory()).map(x=>x.name)
const all=symbols.map(symbol=>{const d=depth(symbol),c=candles(symbol);return d&&c?{symbol,session:c,last5:d}:null}).filter(x=>x&&x.session.sessionGainPct>1)
const matches=all.filter(x=>x.last5.midReturnPct<0&&x.last5.askAddedPerMinute>x.last5.bidAddedPerMinute&&x.last5.askConsumedPerMinute>x.last5.bidConsumedPerMinute&&x.last5.averageAskTop5>x.last5.averageBidTop5).sort((a,b)=>(b.last5.askToBidAdded*b.last5.askToBidConsumed)- (a.last5.askToBidAdded*a.last5.askToBidConsumed))
const report={date:DATE,sessionWindow:'09:15-11:35 IST',last5Window:'11:30-11:35 IST',symbolsScanned:symbols.length,gainersOver1Pct:all.length,matches:matches.length,definition:'Matches require session gain >1%, falling last-five-minute midpoint, ask additions > bid additions, ask consumption > bid consumption, and heavier average ask top-five depth.',topMatches:matches}
const out=path.join(ROOT,'reports','2026-12-22-gainers-over1pct-1130-to-1135-seller-behavior.json');fs.writeFileSync(out,JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2))
