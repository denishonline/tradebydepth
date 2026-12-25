import fs from 'node:fs'
import path from 'node:path'
const ROOT=process.cwd(), DATE='2026-12-22'
const startAt=Date.parse(`${DATE}T09:15:00+05:30`), endAt=Date.parse(`${DATE}T10:00:00+05:30`)
const depthRoot=path.join(ROOT,'db','cash-depth',DATE), candleRoot=path.join(ROOT,'db','candles')
const round=(x,d=3)=>Number.isFinite(x)?Number(x.toFixed(d)):null
function depth(symbol){
 const file=path.join(depthRoot,symbol,`${symbol}.jsonl`); if(!fs.existsSync(file))return null
 const state={}, crosses=[]; let total=0, first=null,last=null
 for(const line of fs.readFileSync(file,'utf8').split(/\r?\n/)){
  if(!line.trim())continue;let e;try{e=JSON.parse(line)}catch{continue}
  const at=Date.parse(e.receivedAt);if(!Number.isFinite(at)||at<startAt||at>=endAt)continue
  if(e.kind==='checkpoint'||e.book)for(const k of Object.keys(state))delete state[k]
  Object.assign(state,e.data||{})
  const bp=+state.bid_price1, ap=+state.ask_price1
  if(!Number.isFinite(bp)||!Number.isFinite(ap))continue
  total++;if(first==null)first=at;last=at
  if(bp>=ap)crosses.push({at,bid:bp,ask:ap,excess:bp-ap})
 }
 if(!total)return null
 const unique=[...new Set(crosses.map(x=>x.at))]
 return {symbol,snapshots:total,from:new Date(first).toISOString(),to:new Date(last).toISOString(),crossedSnapshots:crosses.length,crossedPct:100*crosses.length/total,firstCross:crosses[0]?new Date(crosses[0].at).toISOString():null,lastCross:crosses.at(-1)?new Date(crosses.at(-1).at).toISOString():null,maxCross:crosses.length?Math.max(...crosses.map(x=>x.excess)):0}
}
function candleReturn(symbol){
 const file=path.join(candleRoot,`${symbol}.jsonl`);if(!fs.existsSync(file))return null
 const rows=fs.readFileSync(file,'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse).filter(x=>x.time*1000>=startAt&&x.time*1000<endAt).sort((a,b)=>a.time-b.time)
 if(!rows.length)return null
 const open=+rows[0].open, close=+rows.at(-1).close
 return {candles:rows.length,open,close,returnPct:open?100*(close/open-1):null,high:Math.max(...rows.map(x=>+x.high)),low:Math.min(...rows.map(x=>+x.low)),volume:rows.reduce((s,x)=>s+(+x.volume||0),0)}
}
const symbols=fs.readdirSync(depthRoot,{withFileTypes:true}).filter(x=>x.isDirectory()).map(x=>x.name)
const scanned=symbols.map(s=>{const d=depth(s);if(!d)return null;const c=candleReturn(s);return {...d,candle:c}}).filter(Boolean)
const crossed=scanned.filter(x=>x.crossedSnapshots>0).sort((a,b)=>b.crossedSnapshots-a.crossedSnapshots||b.maxCross-a.maxCross)
const report={date:DATE,window:'09:15-10:00 IST',symbolsScanned:scanned.length,crossedBookCount:crossed.length,definition:'Crossed book = best bid >= best ask in the same depth snapshot. A bid above the last traded candle price is not treated as an arbitrage signal.',crossedBooks:crossed}
const out=path.join(ROOT,'reports','2026-12-22-0915-to-1000-crossed-books-returns.json');fs.writeFileSync(out,JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2))
