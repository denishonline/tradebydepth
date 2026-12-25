import fs from 'node:fs'
import path from 'node:path'
const [symbol,cutoffText,lookbackText]=process.argv.slice(2)
if(!symbol||!cutoffText)throw new Error('Usage: node scripts/inspect-symbol-signal.js SYMBOL "YYYY-MM-DD HH:mm"')
const lookbackMinutes=Math.max(1,Number(lookbackText)||5)
const [date,time]=cutoffText.split(/\s+/),cutoff=Date.parse(`${date}T${time}:00+05:30`),start=cutoff-lookbackMinutes*60000,prev=start-lookbackMinutes*60000,root=process.cwd()
const ema=(a,p)=>{const k=2/(p+1);let e=a[0],o=[e];for(let i=1;i<a.length;i++){e=a[i]*k+e*(1-k);o.push(e)}return o}
const candles=fs.readFileSync(path.join(root,'db','candles',`${symbol}.jsonl`),'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse).filter(x=>x.time*1000<cutoff).sort((a,b)=>a.time-b.time)
const c=candles.map(x=>+x.close),e12=ema(c,12),e20=ema(c,20),e26=ema(c,26),line=e12.map((x,i)=>x-e26[i]),sig=ema(line,9),i=c.length-1,hist=line[i]-sig[i]
let pv=0,cv=0;for(const x of candles){const at=x.time*1000;if(at>=prev&&at<start)pv+=+x.volume||0;if(at>=start&&at<cutoff)cv+=+x.volume||0}
const state={},rows=[],file=path.join(root,'db','cash-depth',date,symbol,`${symbol}.jsonl`)
for(const lineText of fs.readFileSync(file,'utf8').split(/\r?\n/)){if(!lineText.trim())continue;let e;try{e=JSON.parse(lineText)}catch{continue};const at=Date.parse(e.receivedAt);if(!Number.isFinite(at)||at>=cutoff)continue;if(e.kind==='checkpoint'||e.book)for(const k of Object.keys(state))delete state[k];Object.assign(state,e.data||{});if(at<start)continue;const bids=[],asks=[];let ok=true;for(let l=1;l<=5;l++){const bp=+state[`bid_price${l}`],ap=+state[`ask_price${l}`],bs=+state[`bid_size${l}`],as=+state[`ask_size${l}`];if(![bp,ap,bs,as].every(Number.isFinite)||ap<=bp){ok=false;break}bids.push({p:bp,s:bs});asks.push({p:ap,s:as})}if(ok)rows.push({at,bids,asks})}
let bc=0,ac=0,ba=0,aa=0;const signals=[];for(let j=1;j<rows.length;j++){const p=rows[j-1],q=rows[j];for(const side of ['bids','asks']){const old=new Map(p[side].map(x=>[x.p,x.s])),now=new Map(q[side].map(x=>[x.p,x.s]));let d=0,a=0;for(const [price,size] of old){const n=now.get(price);if(n==null)continue;if(size>n)d+=size-n;else a+=n-size}if(side==='bids'){bc+=d;ba+=a}else{ac+=d;aa+=a}}if(j>=4&&ba>0&&bc>0){const ar=aa/ba,cr=ac/bc;if(ar+cr>14)signals.push({time:new Date(q.at).toISOString(),additionsRatio:ar,consumptionRatio:cr,sum:ar+cr})}}
const windowRows=candles.filter(x=>x.time*1000>=start), trendAngle=values=>{const n=values.length,m=(n-1)/2,mean=values.reduce((a,b)=>a+b,0)/n,slope=values.reduce((s,v,j)=>s+(j-m)*(v-mean),0)/values.reduce((s,_,j)=>s+(j-m)**2,0);return {values,slopePerMinute:slope,angleDegrees:Math.atan(slope)*180/Math.PI,direction:slope>0?'POSITIVE':slope<0?'NEGATIVE':'FLAT'}}
let pvi=1000;const pvis=candles.map((x,j)=>{if(j&&(+x.volume||0)>(+candles[j-1].volume||0))pvi*=+x.close/+candles[j-1].close;return pvi}),cmfs=candles.map((_,j)=>{const w=candles.slice(Math.max(0,j-39),j+1);let mf=0,v=0;for(const x of w){const h=+x.high,l=+x.low,cl=+x.close,vol=+x.volume||0;mf+=(h===l?0:(2*cl-h-l)/(h-l))*vol;v+=vol}return v?mf/v:null}),wi=windowRows.map(x=>candles.indexOf(x)),pviTrend=trendAngle(wi.map(j=>pvis[j])),cmfTrend=trendAngle(wi.map(j=>cmfs[j])),ema20Trend=trendAngle(wi.map(j=>e20[j]))
const positiveDepth=ba+ac,negativeDepth=aa+bc,positiveNegativeDepthRatio=negativeDepth?positiveDepth/negativeDepth:null
const signedDepthBalancePercent=positiveDepth+negativeDepth?(positiveDepth-negativeDepth)/(positiveDepth+negativeDepth)*100:null
const firstWindowClose=windowRows.length?+windowRows[0].close:null,lastWindowClose=windowRows.length?+windowRows[windowRows.length-1].close:null,increasedPercent=firstWindowClose?((lastWindowClose-firstWindowClose)/firstWindowClose)*100:null
const result={symbol,cutoff:cutoffText,macd:{time:new Date(candles[i].time*1000).toISOString(),close:c[i],line:line[i],signal:sig[i],histogram:hist,color:hist<0?'RED':'GREEN'},depth:{snapshots:rows.length,additionsRatio:ba?aa/ba:null,consumptionRatio:bc?ac/bc:null,ratioSum:(ba?aa/ba:0)+(bc?ac/bc:0),positiveDepth,negativeDepth,positiveNegativeDepthRatio,signedDepthBalancePercent,strongestChronologicalSignal:signals.sort((x,y)=>y.sum-x.sum)[0]||null},volume:{previous:pv,current:cv,volumeX:pv?cv/pv:null},price:{firstClose:firstWindowClose,lastClose:lastWindowClose,increasedPercent},pviTrend,cmfTrend,ema20Trend}
if(process.argv.includes('--json')){console.log(JSON.stringify(result));process.exit(0)}
const fmt=(value,digits=2)=>value==null?'N/A':Number(value).toFixed(digits)
console.log(`\\n${symbol} | ${cutoffText} | ${lookbackMinutes}-minute window`)
console.table([
  {Metric:'MACD',Value:result.macd.color},
  {Metric:'Combined ratioSum',Value:fmt(result.depth.ratioSum)},
  {Metric:'VolumeX',Value:fmt(result.volume.volumeX)},
  {Metric:'PVI Trend angle',Value:`${fmt(result.pviTrend.angleDegrees)}°`},
  {Metric:'CMF Trend angle',Value:`${fmt(result.cmfTrend.angleDegrees)}°`},
  {Metric:'EMA20 Trend angle',Value:`${fmt(result.ema20Trend.angleDegrees)}°`},
  {Metric:'Signed depth balance',Value:result.depth.signedDepthBalancePercent==null?'N/A':`${result.depth.signedDepthBalancePercent>0?'+':''}${fmt(result.depth.signedDepthBalancePercent)}%`},
  {Metric:'Increased %',Value:`${fmt(result.price.increasedPercent)}%`}
])
