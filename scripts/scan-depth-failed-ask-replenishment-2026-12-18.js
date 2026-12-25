import fs from 'node:fs';
import readline from 'node:readline';
const day='2026-12-18', start='2026-12-18T03:45:', end='2026-12-18T04:00:';
const startMin=555,endMin=570;
function epochMin(sec){const d=new Date(Number(sec)*1000+330*60000);return{day:d.toISOString().slice(0,10),min:d.getUTCHours()*60+d.getUTCMinutes()};}
function isoMin(s){const d=new Date(new Date(s).getTime()+330*60000);return d.getUTCHours()*60+d.getUTCMinutes();}
const n=x=>Number(x)||0;
function read(file,cb){return new Promise(resolve=>{const rl=readline.createInterface({input:fs.createReadStream(file),crlfDelay:Infinity});rl.on('line',l=>{if(l)try{cb(JSON.parse(l))}catch{}});rl.on('close',resolve);rl.on('error',resolve);});}
function snap(x){let b=0,a=0;for(let i=1;i<=5;i++){b+=n(x.data[`bid_size${i}`]);a+=n(x.data[`ask_size${i}`]);}return{ts:x.receivedAt,bid:n(x.data.bid_price1),ask:n(x.data.ask_price1),bidSize:n(x.data.bid_size1),askSize:n(x.data.ask_size1),imb:(b-a)/(b+a||1)};}
async function main(){
 const dirs=(await fs.promises.readdir('db/cash-depth/2026-12-18',{withFileTypes:true})).filter(x=>x.isDirectory()).map(x=>x.name), rows=[];
 for(let ix=0;ix<dirs.length;ix++){const symbol=dirs[ix],c=[],d=[];
  await read(`db/candles/${symbol}.jsonl`,x=>{const t=epochMin(x.time);if(t.day===day&&t.min>=startMin&&t.min<=endMin)c.push(x)}); if(!c.length)continue;
  await read(`db/cash-depth/${day}/${symbol}/${symbol}.jsonl`,x=>{if(x.receivedAt&&x.receivedAt>=start&&x.receivedAt<=end+'99.999Z')d.push(snap(x))}); if(d.length<3)continue;
  c.sort((a,b)=>a.time-b.time);d.sort((a,b)=>a.ts.localeCompare(b.ts));
  const avg=k=>d.reduce((s,x)=>s+x[k],0)/d.length, mins={}; for(const x of d)(mins[isoMin(x.ts)]??=[]).push(x);
  const ma=Object.values(mins).map(a=>a.reduce((s,x)=>s+x.imb,0)/a.length), ret=(c.at(-1).close/c[0].open-1)*100, first=d[0],last=d.at(-1), fm=(first.bid+first.ask)/2,lm=(last.bid+last.ask)/2;
  let askRep=0,askUp=0;for(let i=1;i<d.length;i++){const p=d[i-1],x=d[i];if(x.ask>p.ask)askUp++;if(x.ask>=p.ask&&x.askSize>p.askSize)askRep++;}
  const strong=c.filter(x=>x.close>=x.open).length, negM=ma.filter(x=>x<-.05).length;
  rows.push({symbol,candles:c.length,retPct:ret,highPct:(Math.max(...c.map(x=>x.high))/c[0].open-1)*100,volume:c.reduce((s,x)=>s+n(x.volume),0),depth:d.length,quoteMovePct:(lm/fm-1)*100,firstBid:first.bid,lastBid:last.bid,firstAsk:first.ask,lastAsk:last.ask,avgImb:avg('imb'),negativeImbMinutes:negM,strongCloses:strong,askReplenishments:askRep,askUpEvents:askUp,score:(ret>1?2:0)+(lm>fm?2:0)+(avg('imb')<-.05?2:0)+(negM>=8?1:0)+(strong>=10?1:0)+(askRep>=Math.max(3,d.length*.04)?1:0)});
  if(ix%25===0)console.error(`scanned ${ix+1}/${dirs.length}`);
 }
 rows.sort((a,b)=>b.score-a.score||b.retPct-a.retPct);await fs.promises.mkdir('reports',{recursive:true});await fs.promises.writeFile('reports/2026-12-18-0915-0930-bullish-failed-ask-replenishment-scan.json',JSON.stringify({day,window:'09:15-09:30 IST',definition:'upward first-level quote migration + negative top-five imbalance + strong candle closes + ask-size increases at same/higher ask quote',rows},null,2));console.log(rows.slice(0,35).map(x=>JSON.stringify(x)).join('\n'));
}
main();
