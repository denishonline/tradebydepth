import fs from 'node:fs'
import path from 'node:path'
const ROOT=process.cwd(),DATE='2026-12-22',startAt=Date.parse(`${DATE}T09:15:00+05:30`)
const root=path.join(ROOT,'db','cash-depth',DATE),round=(x,d=3)=>Number.isFinite(x)?Number(x.toFixed(d)):null
function scan(symbol){
 const file=path.join(root,symbol,`${symbol}.jsonl`);if(!fs.existsSync(file))return []
 const state={},buckets=new Map()
 for(const line of fs.readFileSync(file,'utf8').split(/\r?\n/)){
  if(!line.trim())continue;let e;try{e=JSON.parse(line)}catch{continue}
  const at=Date.parse(e.receivedAt);if(!Number.isFinite(at)||at<startAt)continue
  if(e.kind==='checkpoint'||e.book)for(const k of Object.keys(state))delete state[k]
  Object.assign(state,e.data||{})
  const bids=[],asks=[];let valid=true
  for(let l=1;l<=5;l++){
   const bp=+state[`bid_price${l}`],ap=+state[`ask_price${l}`],bs=+state[`bid_size${l}`],as=+state[`ask_size${l}`]
   if(![bp,ap,bs,as].every(Number.isFinite)||ap<=bp||bs<0||as<0){valid=false;break}
   bids.push({p:bp,s:bs});asks.push({p:ap,s:as})
  }
  if(!valid)continue
  const index=Math.floor((at-startAt)/300000),row={at,bids,asks,mid:(bids[0].p+asks[0].p)/2,bidTotal:bids.reduce((s,x)=>s+x.s,0),askTotal:asks.reduce((s,x)=>s+x.s,0)}
  if(!buckets.has(index))buckets.set(index,[]);buckets.get(index).push(row)
 }
 const matches=[]
 for(const [index,rows] of buckets){
  if(rows.length<5)continue
  let bidC=0,askC=0,bidA=0,askA=0
  for(let i=1;i<rows.length;i++){
   const p=rows[i-1],c=rows[i];if(c.at-p.at>90000)continue
   for(const side of ['bids','asks']){
    const old=new Map(p[side].map(x=>[x.p,x.s])),now=new Map(c[side].map(x=>[x.p,x.s]));let dec=0,inc=0
    for(const [price,size] of old){const n=now.get(price);if(n==null)continue;if(size>n)dec+=size-n;else inc+=n-size}
    if(side==='bids'){bidC+=dec;bidA+=inc}else{askC+=dec;askA+=inc}
   }
  }
  const mins=Math.max((rows.at(-1).at-rows[0].at)/60000,1/60),midRet=100*(rows.at(-1).mid/rows[0].mid-1),bidCp=bidC/mins,askCp=askC/mins,bidAp=bidA/mins,askAp=askA/mins,avgBid=rows.reduce((s,x)=>s+x.bidTotal,0)/rows.length,avgAsk=rows.reduce((s,x)=>s+x.askTotal,0)/rows.length
  if(midRet<0&&askAp>bidAp&&askCp>bidCp&&avgAsk>avgBid)matches.push({symbol,windowStart:new Date(startAt+index*300000+19800000).toISOString().slice(11,16),windowEnd:new Date(startAt+(index+1)*300000+19800000).toISOString().slice(11,16),snapshots:rows.length,midReturnPct:round(midRet),askAddedPerMinute:round(askAp,1),bidAddedPerMinute:round(bidAp,1),askConsumedPerMinute:round(askCp,1),bidConsumedPerMinute:round(bidCp,1),askToBidAdded:round(askA/(bidA||1),2),askToBidConsumed:round(askC/(bidC||1),2),averageAskTop5:round(avgAsk,1),averageBidTop5:round(avgBid,1),severity:(askA/(bidA||1))*(askC/(bidC||1))*(-midRet)})
 }
 return matches
}
const symbols=fs.readdirSync(root,{withFileTypes:true}).filter(x=>x.isDirectory()).map(x=>x.name),matches=symbols.flatMap(scan).sort((a,b)=>a.windowStart.localeCompare(b.windowStart)||a.symbol.localeCompare(b.symbol))
const strongest=[...matches].sort((a,b)=>b.severity-a.severity).slice(0,20)
const report={date:DATE,symbolsScanned:symbols.length,matchingWindows:matches.length,definition:'Five-minute window with falling midpoint, ask additions > bid additions, ask consumption > bid consumption, and average ask top-five depth > average bid top-five depth.',chronologicalMatches:matches,strongest20:strongest}
const out=path.join(ROOT,'reports','2026-12-22-chronological-seller-absorption-matches-v3.json');fs.writeFileSync(out,JSON.stringify(report,null,2));console.log(JSON.stringify({date:DATE,symbolsScanned:symbols.length,matchingWindows:matches.length,latest:matches.filter(x=>x.windowStart==='11:45').sort((a,b)=>b.severity-a.severity),strongest20:strongest},null,2))
