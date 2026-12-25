import fs from 'node:fs'
import path from 'node:path'
const ROOT=process.cwd(),DATE='2026-12-22',sessionStart=Date.parse(`${DATE}T09:15:00+05:30`)
const root=path.join(ROOT,'db','candles'),round=(x,d=4)=>Number.isFinite(x)?Number(x.toFixed(d)):null
function ema(values,period){const k=2/(period+1);let e=values[0];const out=[e];for(let i=1;i<values.length;i++){e=values[i]*k+e*(1-k);out.push(e)}return out}
const rows=[]
for(const file of fs.readdirSync(root).filter(x=>x.endsWith('.jsonl'))){
 const symbol=file.slice(0,-6), data=[]
 for(const line of fs.readFileSync(path.join(root,file),'utf8').split(/\r?\n/)){if(!line.trim())continue;let x;try{x=JSON.parse(line)}catch{continue};if(Number.isFinite(+x.time)&&Number.isFinite(+x.close))data.push({time:+x.time,close:+x.close})}
 data.sort((a,b)=>a.time-b.time);const today=data.filter(x=>x.time*1000>=sessionStart);if(today.length<35)continue
 const closes=data.map(x=>x.close),e12=ema(closes,12),e26=ema(closes,26),line=closes.map((_,i)=>e12[i]-e26[i]),sig=ema(line,9),i=data.length-1,cur=data[i]
 if(cur.time*1000<sessionStart)continue
 const hist=line[i]-sig[i];rows.push({symbol,time:new Date(cur.time*1000).toISOString(),close:cur.close,macd:line[i],signal:sig[i],histogram:hist,histBps:10000*hist/cur.close})
}
const red=rows.filter(x=>x.histogram<0).sort((a,b)=>a.histBps-b.histBps)
const report={date:DATE,method:'MACD(12,26,9) on each stock candle history through the latest available 2026-12-22 candle; RED = histogram (MACD line - signal) < 0.',stocksScanned:rows.length,redCount:red.length,latestTime:red[0]?.time||null,topRed:red}
const out=path.join(ROOT,'reports','2026-12-22-macd-red-latest.json');fs.writeFileSync(out,JSON.stringify(report,null,2));console.log(JSON.stringify({date:DATE,stocksScanned:rows.length,redCount:red.length,topRed:red.slice(0,30)},null,2))
