import fs from 'node:fs'
import path from 'node:path'
const ROOT=process.cwd(), DATE='2026-12-22'
const startAt=Date.parse(`${DATE}T09:15:00+05:30`), endAt=Date.parse(`${DATE}T09:20:00+05:30`)
const root=path.join(ROOT,'db','cash-depth',DATE)
const round=(x,d=3)=>Number.isFinite(x)?Number(x.toFixed(d)):null
function scan(symbol){
 const file=path.join(root,symbol,`${symbol}.jsonl`);if(!fs.existsSync(file))return null
 const state={}, rows=[]
 for(const line of fs.readFileSync(file,'utf8').split(/\r?\n/)){
  if(!line.trim())continue;let e;try{e=JSON.parse(line)}catch{continue}
  const at=Date.parse(e.receivedAt);if(!Number.isFinite(at)||at<startAt||at>=endAt)continue
  if(e.kind==='checkpoint'||e.book)for(const k of Object.keys(state))delete state[k]
  Object.assign(state,e.data||{})
  const bp=+state.bid_price1,ap=+state.ask_price1
  if(!Number.isFinite(bp)||!Number.isFinite(ap)||ap<=bp)continue
  rows.push({at,bid:bp,ask:ap,mid:(bp+ap)/2})
 }
 if(rows.length<5)return null
 let askDown=0,askDownPct=0,aligned=0,alignedPct=0,midDown=0
 for(let i=1;i<rows.length;i++){
  const p=rows[i-1],c=rows[i];if(c.at-p.at>90000)continue
  const askDrop=(p.ask-c.ask)/p.ask*100
  if(c.ask<p.ask){askDown++;askDownPct+=askDrop;if(c.mid<p.mid){aligned++;alignedPct+=askDrop}}
  if(c.mid<p.mid)midDown++
 }
 const minutes=Math.max((rows.at(-1).at-rows[0].at)/60000,1/60), midReturn=(rows[0].mid?100*(rows.at(-1).mid/rows[0].mid-1):0)
 return {symbol,snapshots:rows.length,observedMinutes:round(minutes,2),from:new Date(rows[0].at).toISOString(),to:new Date(rows.at(-1).at).toISOString(),askDownMoves:askDown,alignedAskDownMoves:aligned,askDownRepricePct:round(askDownPct),alignedAskDownRepricePct:round(alignedPct),alignedAskDownPctPerMinute:round(alignedPct/minutes),midDownTransitions:midDown,midReturnPct:round(midReturn),startAsk:rows[0].ask,endAsk:rows.at(-1).ask,startMid:rows[0].mid,endMid:rows.at(-1).mid}
}
const symbols=fs.readdirSync(root,{withFileTypes:true}).filter(x=>x.isDirectory()).map(x=>x.name)
const all=symbols.map(scan).filter(Boolean)
const top=[...all].filter(x=>x.alignedAskDownMoves>0&&x.midReturnPct<0).sort((a,b)=>b.alignedAskDownPctPerMinute-a.alignedAskDownPctPerMinute||b.alignedAskDownMoves-a.alignedAskDownMoves).slice(0,10)
const report={date:DATE,window:'09:15-09:20 IST',symbolsScanned:all.length,definition:'Ask repricing lower = best ask price decreased while the midpoint also decreased in the same consecutive depth update. Ranked by aligned ask repricing percentage per observed minute.',top10:top}
const out=path.join(ROOT,'reports','2026-12-22-0915-to-0920-ask-repricing-lower-top10.json');fs.writeFileSync(out,JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2))
