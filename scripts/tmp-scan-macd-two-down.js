const fs=require('fs'),path=require('path');
const root=process.cwd(), dir=path.join(root,'db','candles');
const date='2026-12-17';
const fmt=t=>new Date(t*1000).toLocaleString('sv-SE',{timeZone:'Asia/Kolkata'});
const ema=(v,p)=>{let z=v[0];return v.map((x,i)=>i?(z+=2/(p+1)*(x-z)):z)};
const out=[];
for(const file of fs.readdirSync(dir).filter(x=>x.endsWith('.jsonl'))){
 let rows; try{rows=fs.readFileSync(path.join(dir,file),'utf8').trim().split(/\r?\n/).map(JSON.parse)}catch{continue}
 rows.sort((a,b)=>a.time-b.time);
 const ix=rows.findIndex(x=>fmt(x.time).startsWith(date+' 09:15:00')); if(ix<0)continue;
 const w=rows.slice(ix).filter(x=>{const s=fmt(x.time);return s>=date+' 09:15:00'&&s<=date+' 09:45:00'});
 if(w.length<31)continue;
 const c=rows.slice(0,ix+31).map(x=>+x.close), f=ema(c,12),s=ema(c,26),m=f.map((x,i)=>x-s[i]),sig=ema(m,9), crosses=[];
 for(let i=ix+1;i<=ix+30;i++)if(m[i]<sig[i]&&m[i-1]>=sig[i-1])crosses.push(fmt(rows[i].time).slice(11,16));
 const gain=100*(w.at(-1).close/w[0].open-1);
 if(gain>1&&crosses.length>=2)out.push({symbol:file.replace('.jsonl',''),gain:+gain.toFixed(2),crosses});
}
console.log(JSON.stringify(out,null,2));
