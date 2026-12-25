import fs from 'node:fs'
import path from 'node:path'
const ROOT=process.cwd(), DATE='2026-12-22', SYMBOL=process.argv[2]||'SRF'
const startAt=Date.parse(`${DATE}T09:15:00+05:30`), endAt=Date.parse(`${DATE}T09:30:00+05:30`)
const file=path.join(ROOT,'db','cash-depth',DATE,SYMBOL,`${SYMBOL}.jsonl`)
const state={}, rows=[]
for(const line of fs.readFileSync(file,'utf8').split(/\r?\n/)){
 if(!line.trim()) continue
 let e; try{e=JSON.parse(line)}catch{continue}
 const at=Date.parse(e.receivedAt); if(!Number.isFinite(at)||at<startAt||at>=endAt) continue
 if(e.kind==='checkpoint'||e.book) for(const k of Object.keys(state)) delete state[k]
 Object.assign(state,e.data||{})
 const bids=[],asks=[]; let valid=true
 for(let l=1;l<=5;l++){
  const bp=+state[`bid_price${l}`],ap=+state[`ask_price${l}`],bs=+state[`bid_size${l}`],as=+state[`ask_size${l}`]
  if(![bp,ap,bs,as].every(Number.isFinite)||bp<=0||ap<=bp||bs<0||as<0){valid=false;break}
  bids.push({p:bp,s:bs}); asks.push({p:ap,s:as})
 }
 if(valid) rows.push({at,bids,asks,mid:(bids[0].p+asks[0].p)/2})
}
function segment(list){
 if(list.length<2)return null
 let bid=0,ask=0,bidEvents=0,askEvents=0
 for(let i=1;i<list.length;i++){
  const prev=list[i-1],cur=list[i]; if(cur.at-prev.at>90000)continue
  for(const side of ['bids','asks']){
   const old=new Map(prev[side].map(x=>[x.p,x.s])), now=new Map(cur[side].map(x=>[x.p,x.s])); let c=0
   for(const [p,s] of old){const n=now.get(p);if(n!=null&&s>n)c+=s-n}
   if(side==='bids'){bid+=c;if(c)bidEvents++}else{ask+=c;if(c)askEvents++}
  }
 }
 const minutes=(list.at(-1).at-list[0].at)/60000||1, ret=(list[0].mid?100*(list.at(-1).mid/list[0].mid-1):0)
 return {snapshots:list.length,observedMinutes:minutes,bidAccepted:bid,askAccepted:ask,bidPerMinute:bid/minutes,askPerMinute:ask/minutes,bidEvents,askEvents,bidVsAsk:ask?bid/ask:null,startMid:list[0].mid,endMid:list.at(-1).mid,midReturnPct:ret}
}
const overall=segment(rows), buckets=new Map()
for(const r of rows){const k=Math.floor((r.at-startAt)/60000);if(!buckets.has(k))buckets.set(k,[]);buckets.get(k).push(r)}
const byMinute=[...buckets].sort((a,b)=>a[0]-b[0]).map(([k,v])=>({minute:`09:${String(15+k).padStart(2,'0')}`,...segment(v)}))
const candlesPath=path.join(ROOT,'db','candles',`${SYMBOL}.jsonl`)
const candles=fs.readFileSync(candlesPath,'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse).filter(x=>x.time*1000>=startAt&&x.time*1000<endAt)
const report={date:DATE,symbol:`${SYMBOL}-EQ`,window:'09:15-09:30 IST',overall,byMinute,candles,interpretation:overall?.bidPerMinute>overall?.askPerMinute?'Bids were consumed faster, consistent with stronger aggressive selling, subject to cancellation caveat.':'Asks were consumed faster, consistent with stronger aggressive buying, subject to cancellation caveat.',method:'Same-price displayed quantity reductions across top five levels; cancellations cannot be separated from executions.'}
const out=path.join(ROOT,'reports',`2026-12-22-${SYMBOL}-0915-to-0930-depth-analysis.json`);fs.writeFileSync(out,JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2))
