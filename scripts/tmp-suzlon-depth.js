import fs from 'node:fs';
import path from 'node:path';
const candlePath = path.join('db','candles','SUZLON.jsonl');
const depthPath = path.join('db','cash-depth','2026-12-18','SUZLON','SUZLON.jsonl');
const start = Date.parse('2026-12-18T03:45:00Z');
const end = Date.parse('2026-12-18T03:47:00Z');
const candles = fs.readFileSync(candlePath,'utf8').trim().split(/\r?\n/).map(JSON.parse)
  .filter(x => x.time*1000 >= start && x.time*1000 < end);
const rows = fs.readFileSync(depthPath,'utf8').trim().split(/\r?\n/).map(JSON.parse)
  .filter(x => Date.parse(x.receivedAt) >= start && Date.parse(x.receivedAt) < end)
  .map(x => ({t:Date.parse(x.receivedAt), bids:(x.book?.bids || [1,2,3,4,5].map(i=>({p:x.data?.[`bid_price${i}`],s:x.data?.[`bid_size${i}`]}))).filter(b=>b.p!=null)}));
const mins = [start,end];
function calc(a,b){
  const rs = rows.filter(x=>x.t>=a && x.t<b);
  let prev = null, depletion=0, add=0, events=0, bestDown=0, bestUp=0;
  for (const r of rs) {
    if(prev){
      const old = new Map(prev.bids.map(x=>[x.p,x.s]));
      const cur = new Map(r.bids.map(x=>[x.p,x.s]));
      for(const [p,s] of old){ const n=cur.get(p); if(n!=null){ if(s>n) depletion+=s-n; else add+=n-s; } }
      const ob=prev.bids[0]?.p, nb=r.bids[0]?.p;
      if(ob!=null&&nb!=null){ if(nb<ob) bestDown+=ob-nb; if(nb>ob) bestUp+=nb-ob; }
      events++;
    }
    prev=r;
  }
  const first=rs[0], last=rs[rs.length-1];
  return {snapshots:rs.length, first:first?.t?new Date(first.t).toISOString():null,last:last?.t?new Date(last.t).toISOString():null,depletion,add,net:depletion-add,bestBidStart:first?.bids[0],bestBidEnd:last?.bids[0],bestDown,bestUp};
}
console.log(JSON.stringify({candles, totalSnapshots:rows.length, m0915:calc(start,start+60000), m0916:calc(start+60000,end)},null,2));
