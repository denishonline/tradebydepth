import fs from 'node:fs';
import readline from 'node:readline';
const day='2026-12-18', startMin=555, splitMin=562, endMin=570;
const n=x=>Number(x)||0;
function ist(sec){const d=new Date(Number(sec)*1000+330*60000);return{day:d.toISOString().slice(0,10),min:d.getUTCHours()*60+d.getUTCMinutes()};}
function read(file,cb){return new Promise(resolve=>{const rl=readline.createInterface({input:fs.createReadStream(file),crlfDelay:Infinity});rl.on('line',l=>{if(l)try{cb(JSON.parse(l))}catch{}});rl.on('close',resolve);rl.on('error',resolve);});}
async function main(){
 const files=(await fs.promises.readdir('db/candles')).filter(x=>x.endsWith('.jsonl')&&!x.includes('.tmp')), rows=[];
 for(const file of files){const c=[];await read(`db/candles/${file}`,x=>{const t=ist(x.time);if(t.day===day&&t.min>=startMin&&t.min<=endMin)c.push({...x,min:t.min})});if(c.length<15)continue;c.sort((a,b)=>a.time-b.time);
  const first=c[0], split=c.find(x=>x.min===splitMin), last=c.at(-1);if(!split)continue;
  const open=first.open, close=last.close, firstLeg=(split.close/open-1)*100, secondLeg=(close/split.close-1)*100, total=(close/open-1)*100;
  const low=Math.min(...c.map(x=>x.low)), high=Math.max(...c.map(x=>x.high)), lowC=c.find(x=>x.low===low), highC=c.find(x=>x.high===high);
  const bull=firstLeg<0&&secondLeg>0, bear=firstLeg>0&&secondLeg<0;
  if(bull||bear) rows.push({symbol:file.replace('.jsonl',''),open,close,totalPct:total,firstLegPct:firstLeg,secondLegPct:secondLeg,low,lowTime:lowC.min,high,highTime:highC.min,rangePct:(high/low-1)*100,volume:c.reduce((s,x)=>s+n(x.volume),0),direction:bull?'bullish':'bearish',reversalScore:bull?(-firstLeg+secondLeg):(firstLeg-secondLeg)});
 }
 const bullish=rows.filter(x=>x.direction==='bullish'&&x.firstLegPct<=-0.5&&x.secondLegPct>=0.5).sort((a,b)=>b.reversalScore-a.reversalScore).slice(0,10), bearish=rows.filter(x=>x.direction==='bearish'&&x.firstLegPct>=0.5&&x.secondLegPct<=-0.5).sort((a,b)=>b.reversalScore-a.reversalScore).slice(0,10);
 const out={day,window:'09:15-09:30 IST',definition:'first leg 09:15 open to 09:22 close; second leg 09:22 close to 09:30 close; reversal attempt requires both legs >=0.5% in opposite directions; totalPct shows whether the stock fully crossed its opening price',bullish,bearish};
 await fs.promises.mkdir('reports',{recursive:true});await fs.promises.writeFile('reports/2026-12-18-0915-0930-top-reversals.json',JSON.stringify(out,null,2));console.log(JSON.stringify(out,null,2));
}
main();
