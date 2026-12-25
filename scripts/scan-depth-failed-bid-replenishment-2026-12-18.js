import fs from 'node:fs';
import readline from 'node:readline';

const day = '2026-12-18';
const start = '2026-12-18T03:45:';
const end = '2026-12-18T04:00:';
const startMin = 9 * 60 + 15, endMin = 9 * 60 + 30;

function istMinuteFromEpoch(sec) {
  const d = new Date(Number(sec) * 1000 + 330 * 60000);
  return { day: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes() };
}
function minuteFromIso(s) { const d = new Date(s); const z = new Date(d.getTime() + 330 * 60000); return z.getUTCHours() * 60 + z.getUTCMinutes(); }
function n(x) { return Number(x) || 0; }
function readJsonl(file, cb) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
    rl.on('line', line => { if (line) { try { cb(JSON.parse(line)); } catch {} } });
    rl.on('close', resolve);
    rl.on('error', resolve);
  });
}
function snapshot(x) {
  const b = [], a = [];
  for (let i=1;i<=5;i++) { b.push(n(x.data[`bid_size${i}`])); a.push(n(x.data[`ask_size${i}`])); }
  const bs=b.reduce((p,v)=>p+v,0), as=a.reduce((p,v)=>p+v,0);
  return { ts:x.receivedAt, bid:n(x.data.bid_price1), ask:n(x.data.ask_price1), bidSize:b[0], askSize:a[0], bid5:bs, ask5:as, imb:(bs-as)/(bs+as||1) };
}
async function main() {
  const dirs = (await fs.promises.readdir('db/cash-depth/2026-12-18', {withFileTypes:true})).filter(x=>x.isDirectory()).map(x=>x.name);
  const rows=[];
  for (let ix=0;ix<dirs.length;ix++) {
    const symbol=dirs[ix];
    const candles=[]; const depth=[];
    await readJsonl(`db/candles/${symbol}.jsonl`, x => { const t=istMinuteFromEpoch(x.time); if(t.day===day&&t.min>=startMin&&t.min<=endMin)candles.push(x); });
    if(!candles.length) continue;
    await readJsonl(`db/cash-depth/${day}/${symbol}/${symbol}.jsonl`, x => { if(x.receivedAt && x.receivedAt>=start && x.receivedAt<=end+'99.999Z') depth.push(snapshot(x)); });
    if(depth.length<3) continue;
    depth.sort((a,b)=>a.ts.localeCompare(b.ts)); candles.sort((a,b)=>a.time-b.time);
    const avg=k=>depth.reduce((s,x)=>s+x[k],0)/depth.length;
    const byMin={}; for(const x of depth){const m=minuteFromIso(x.ts);(byMin[m]??=[]).push(x);}
    const mins=Object.values(byMin).map(a=>({imb: a.reduce((s,x)=>s+x.imb,0)/a.length, bid:a[0].bid, lastBid:a.at(-1).bid}));
    const closeWeak=candles.filter(x=>x.close<=x.open).length;
    const ret=(candles.at(-1).close/candles[0].open-1)*100;
    const first=depth[0], last=depth.at(-1), firstMid=(first.bid+first.ask)/2, lastMid=(last.bid+last.ask)/2;
    let replenishments=0, bidDownEvents=0;
    for(let i=1;i<depth.length;i++) { const p=depth[i-1], x=depth[i]; if(x.bid<p.bid)bidDownEvents++; if(x.bid<=p.bid && x.bidSize>p.bidSize)replenishments++; }
    const avgImb=avg('imb'), positiveMins=mins.filter(x=>x.imb>0.05).length;
    const score=(ret<0?2:0)+(lastMid<firstMid?2:0)+(avgImb>0.05?2:0)+(positiveMins>=5?1:0)+(closeWeak>=7?1:0)+(replenishments>=Math.max(3,depth.length*0.04)?1:0);
    rows.push({symbol,candles:candles.length,retPct:ret,lowPct:(Math.min(...candles.map(x=>x.low))/candles[0].open-1)*100,volume:candles.reduce((s,x)=>s+n(x.volume),0),depth:depth.length,quoteMovePct:(lastMid/firstMid-1)*100,firstBid:first.bid,lastBid:last.bid,firstAsk:first.ask,lastAsk:last.ask,avgImb,positiveImbMinutes:positiveMins,weakCloses:closeWeak,replenishments,bidDownEvents,score});
    if(ix%25===0) console.error(`scanned ${ix+1}/${dirs.length}`);
  }
  rows.sort((a,b)=>b.score-a.score || a.retPct-b.retPct);
  await fs.promises.mkdir('reports',{recursive:true});
  await fs.promises.writeFile('reports/2026-12-18-0915-0930-failed-bid-replenishment-scan.json',JSON.stringify({day,window:'09:15-09:30 IST',definition:'downward first-level quote migration + positive top-five imbalance + weak candle closes + bid-size increases at same/lower bid quote',rows},null,2));
  console.log(rows.slice(0,30).map(x=>JSON.stringify(x)).join('\n'));
}
main();
