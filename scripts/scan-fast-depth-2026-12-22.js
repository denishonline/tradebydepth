import fs from 'node:fs';
import path from 'node:path';

const root = path.join('db','cash-depth','2026-12-22');
const out = path.join('reports','2026-12-22-fastest-depth-bids-asks.json');
const symbols = fs.readdirSync(root, {withFileTypes:true}).filter(x=>x.isDirectory()).map(x=>x.name);

function scan(symbol){
  const file = path.join(root,symbol,`${symbol}.jsonl`);
  if(!fs.existsSync(file)) return null;
  const rows = fs.readFileSync(file,'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse)
    .map(x=>({t:Date.parse(x.receivedAt), data:x.data||{}, book:x.book}))
    .filter(x=>Number.isFinite(x.t));
  if(rows.length<2) return null;
  const calc = side => {
    let depletion=0, additions=0, transitions=0, first=rows[0].t, last=rows.at(-1).t;
    let prev=null;
    for(const r of rows){
      const levels = r.book?.[side] || [1,2,3,4,5].map(i=>({price:r.data[`${side==='bids'?'bid':'ask'}_price${i}`], size:r.data[`${side==='bids'?'bid':'ask'}_size${i}`]})).filter(x=>x.price!=null);
      const cur = new Map(levels.map(x=>[x.price,Number(x.size)||0]));
      if(prev){
        for(const [p,s] of prev){ const n=cur.get(p); if(n==null) continue; if(s>n) depletion+=s-n; else additions+=n-s; }
        transitions++;
      }
      prev=cur;
    }
    const seconds=Math.max((last-first)/1000,1);
    return {depletion, additions, net:depletion-additions, snapshots:rows.length, seconds, depletionPerSecond:depletion/seconds, depletionPerMinute:depletion/seconds*60, first:new Date(first).toISOString(), last:new Date(last).toISOString()};
  };
  return {symbol, bid:calc('bids'), ask:calc('asks')};
}
const results=symbols.map(scan).filter(Boolean);
const rank=(side)=>results.filter(x=>x[side].depletion>0 && x[side].snapshots>=10).sort((a,b)=>b[side].depletionPerSecond-a[side].depletionPerSecond).slice(0,20);
const report={date:'2026-12-22',method:'same-price displayed depth reductions between consecutive snapshots; cancellations cannot be separated from executions',symbolsScanned:results.length,top5Bids:rank('bid').slice(0,5),top5Asks:rank('ask').slice(0,5)};
fs.mkdirSync('reports',{recursive:true});
fs.writeFileSync(out,JSON.stringify(report,null,2));
console.log(JSON.stringify(report,null,2));
