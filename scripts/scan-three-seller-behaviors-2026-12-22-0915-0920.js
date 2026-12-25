import fs from 'node:fs'
import path from 'node:path'
const ROOT=process.cwd(),DATE='2026-12-22',startAt=Date.parse(`${DATE}T09:15:00+05:30`),endAt=Date.parse(`${DATE}T09:20:00+05:30`)
const root=path.join(ROOT,'db','cash-depth',DATE),round=(x,d=3)=>Number.isFinite(x)?Number(x.toFixed(d)):null
function scan(symbol){
 const file=path.join(root,symbol,`${symbol}.jsonl`);if(!fs.existsSync(file))return null
 const state={},rows=[]
 for(const line of fs.readFileSync(file,'utf8').split(/\r?\n/)){
  if(!line.trim())continue;let e;try{e=JSON.parse(line)}catch{continue}
  const at=Date.parse(e.receivedAt);if(!Number.isFinite(at)||at<startAt||at>=endAt)continue
  if(e.kind==='checkpoint'||e.book)for(const k of Object.keys(state))delete state[k]
  Object.assign(state,e.data||{})
  const bp=+state.bid_price1,ap=+state.ask_price1,bs=+state.bid_size1,as=+state.ask_size1
  if(![bp,ap,bs,as].every(Number.isFinite)||ap<=bp||bs<0||as<0)continue
  rows.push({at,bid:bp,ask:ap,bidSize:bs,askSize:as,mid:(bp+ap)/2})
 }
 if(rows.length<5)return null
 let askPull=0,askPullQty=0,askReprice=0,askRepricePct=0,bidHit=0,bidHitQty=0,down=0
 for(let i=1;i<rows.length;i++){
  const p=rows[i-1],c=rows[i];if(c.at-p.at>90000)continue
  const downMid=c.mid<p.mid
  if(downMid)down++
  if(c.ask===p.ask&&c.askSize<p.askSize&&c.mid<=p.mid){askPull++;askPullQty+=p.askSize-c.askSize}
  if(c.ask<p.ask&&downMid){askReprice++;askRepricePct+=(p.ask-c.ask)/p.ask*100}
  if(c.bid===p.bid&&c.bidSize<p.bidSize&&downMid){bidHit++;bidHitQty+=p.bidSize-c.bidSize}
 }
 const mins=Math.max((rows.at(-1).at-rows[0].at)/60000,1/60)
 if(!askPull||!askReprice||!bidHit)return null
 const score=(askPull/mins)*(askRepricePct/mins)*(bidHit/mins)
 return {symbol,snapshots:rows.length,observedMinutes:round(mins,2),askPullEvents:askPull,askPullQty,askPullPerMinute:round(askPull/mins,2),askLowerRepriceEvents:askReprice,askLowerRepricePct:round(askRepricePct),askLowerRepricePctPerMinute:round(askRepricePct/mins),bidHitEvents:bidHit,bidHitQty,bidHitPerMinute:round(bidHit/mins,2),downMidTransitions:down,midStart:rows[0].mid,midEnd:rows.at(-1).mid,midReturnPct:round(100*(rows.at(-1).mid/rows[0].mid-1)),combinedScore:score}
}
const symbols=fs.readdirSync(root,{withFileTypes:true}).filter(x=>x.isDirectory()).map(x=>x.name)
const rows=symbols.map(scan).filter(x=>x&&x.midReturnPct<0&&x.bidHitPerMinute>=6).sort((a,b)=>b.combinedScore-a.combinedScore)
const report={date:DATE,window:'09:15-09:20 IST',symbolsScanned:symbols.length,qualifyingStocks:rows.length,filter:'All three behaviors present, overall midpoint return negative, and bid hits/min >= 6.',definitions:{askPull:'best ask size decreased while ask price stayed unchanged and midpoint did not rise',askReprice:'best ask price decreased while midpoint decreased',bidHit:'best bid size decreased while bid price stayed unchanged and midpoint decreased',warning:'These are displayed-book proxies; cancellations and executions cannot be separated.'},top10:rows.slice(0,10)}
const out=path.join(ROOT,'reports','2026-12-22-0915-to-0920-three-seller-behaviors-bidhits6-top10.json');fs.writeFileSync(out,JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2))
