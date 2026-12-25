import fs from 'node:fs';
import readline from 'node:readline';

const day = '2026-12-18';
const startMin = 9 * 60 + 15;
const endMin = 9 * 60 + 25;
const symbols = ['WAAREEENER', 'PREMIERENE'];

function istMinute(iso) {
  const d = new Date(iso);
  const ist = new Date(d.getTime() + 330 * 60000);
  return { day: ist.toISOString().slice(0, 10), min: ist.getUTCHours() * 60 + ist.getUTCMinutes(), sec: ist.getUTCSeconds() };
}
function epochIstMinute(sec) {
  const d = new Date(Number(sec) * 1000);
  const ist = new Date(d.getTime() + 330 * 60000);
  return { day: ist.toISOString().slice(0, 10), min: ist.getUTCHours() * 60 + ist.getUTCMinutes() };
}
function n(v) { return Number(v) || 0; }
function sum(book) { return (book || []).reduce((a, x) => a + n(x.size), 0); }
function levels(data, side) {
  const out = [];
  for (let i = 1; i <= 5; i++) out.push({ price: n(data[`${side}_price${i}`]), size: n(data[`${side}_size${i}`]), orders: n(data[`${side}_order${i}`]) });
  return out;
}
function stats(data) {
  const bids = levels(data, 'bid'); const asks = levels(data, 'ask');
  const bs = sum(bids), as = sum(asks);
  return { bid1: bids[0].price, ask1: asks[0].price, spread: asks[0].price - bids[0].price, bid5: bs, ask5: as, imb: (bs - as) / (bs + as || 1), bid1s: bids[0].size, ask1s: asks[0].size, bids, asks };
}
async function readJsonl(file, fn) {
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) { if (!line) continue; try { await fn(JSON.parse(line)); } catch {} }
}
async function main() {
  const result = { day, window: '09:15-09:25 IST', symbols: {} };
  for (const symbol of symbols) {
    const candles = [];
    await readJsonl(`db/candles/${symbol}.jsonl`, x => {
      const t = epochIstMinute(x.time); if (t.day === day && t.min >= startMin && t.min <= endMin) candles.push(x);
    });
    candles.sort((a,b) => a.time-b.time);
    const depth = [];
    await readJsonl(`db/cash-depth/${day}/${symbol}/${symbol}.jsonl`, x => {
      const t = istMinute(x.receivedAt); if (t.day === day && t.min >= startMin && t.min <= endMin) depth.push({ ts:x.receivedAt, kind:x.kind, ...stats(x.data) });
    });
    depth.sort((a,b) => a.ts.localeCompare(b.ts));
    const byMin = {};
    for (const x of depth) { const t=istMinute(x.ts); const k=String(t.min); (byMin[k] ||= []).push(x); }
    const depthSummary = Object.fromEntries(Object.entries(byMin).map(([k, arr]) => {
      const avg = key => arr.reduce((s,x)=>s+n(x[key]),0)/arr.length;
      return [k, { snapshots:arr.length, first:arr[0].ts, last:arr.at(-1).ts, avgBid5:avg('bid5'), avgAsk5:avg('ask5'), avgImbalance:avg('imb'), minImbalance:Math.min(...arr.map(x=>x.imb)), maxImbalance:Math.max(...arr.map(x=>x.imb)), avgSpread:avg('spread'), firstBid1:arr[0].bid1, lastBid1:arr.at(-1).bid1, firstAsk1:arr[0].ask1, lastAsk1:arr.at(-1).ask1 }];
    }));
    const changes = [];
    for (let i=1;i<depth.length;i++) { const a=depth[i-1], b=depth[i]; changes.push({ts:b.ts, bidPriceMove:b.bid1-a.bid1, askPriceMove:b.ask1-a.ask1, bidSizeChange:b.bid1s-a.bid1s, askSizeChange:b.ask1s-a.ask1s, imb:b.imb}); }
    result.symbols[symbol] = { candles, candleReturnPct: candles.length ? (candles.at(-1).close/candles[0].open-1)*100 : null, candleHigh: candles.length?Math.max(...candles.map(x=>x.high)):null, candleLow:candles.length?Math.min(...candles.map(x=>x.low)):null, depthCount:depth.length, depthSummary, firstDepth:depth[0]||null, lastDepth:depth.at(-1)||null, changes:changes.filter(x=>x.bidPriceMove!==0||x.askPriceMove!==0).slice(0,100) };
  }
  fs.mkdirSync('reports', {recursive:true});
  fs.writeFileSync('reports/2026-12-18-0915-0925-depth-candle-WAAREEENER-PREMIERENE.json', JSON.stringify(result,null,2));
  console.log(JSON.stringify(result,null,2));
}
main();
