import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()
const DATE = '2026-12-22'
const startAt = Date.parse(`${DATE}T09:15:00+05:30`)
const cutoffAt = Date.parse(`${DATE}T10:10:00+05:30`)
const dir = path.join(ROOT, 'db', 'cash-depth', DATE)
const round = (x, d=2) => Number.isFinite(x) ? Number(x.toFixed(d)) : null

function readBook(symbol) {
  const file = path.join(dir, symbol, `${symbol}.jsonl`)
  if (!fs.existsSync(file)) return []
  const state = {}
  const rows = []
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    const at = Date.parse(event.receivedAt)
    if (!Number.isFinite(at) || at < startAt || at >= cutoffAt) continue
    if (event.kind === 'checkpoint' || event.book) for (const key of Object.keys(state)) delete state[key]
    Object.assign(state, event.data ?? {})
    const bids = [], asks = []
    let valid = true
    for (let level=1; level<=5; level++) {
      const bp=+state[`bid_price${level}`], ap=+state[`ask_price${level}`]
      const bs=+state[`bid_size${level}`], as=+state[`ask_size${level}`]
      if (![bp,ap,bs,as].every(Number.isFinite) || bp<=0 || ap<=bp || bs<0 || as<0) { valid=false; break }
      bids.push({p:bp,s:bs}); asks.push({p:ap,s:as})
    }
    if (valid) rows.push({at,bids,asks,mid:(bids[0].p+asks[0].p)/2})
  }
  return rows
}

function metrics(rows) {
  if (rows.length < 10) return null
  let bidAccepted=0, askAccepted=0, bidEvents=0, askEvents=0
  for (let i=1;i<rows.length;i++) {
    const prev=rows[i-1], cur=rows[i]
    if (cur.at-prev.at > 90000) continue
    for (const side of ['bids','asks']) {
      const old = new Map(prev[side].map(x=>[x.p,x.s]))
      const now = new Map(cur[side].map(x=>[x.p,x.s]))
      let consumed=0
      for (const [price,size] of old) {
        const next=now.get(price)
        if (next != null && size>next) consumed += size-next
      }
      if (side==='bids') { bidAccepted += consumed; if(consumed>0) bidEvents++ }
      else { askAccepted += consumed; if(consumed>0) askEvents++ }
    }
  }
  const seconds=Math.max((rows.at(-1).at-rows[0].at)/1000,1)
  const bidPerMin=bidAccepted/seconds*60, askPerMin=askAccepted/seconds*60
  const midReturnPct=(rows[0].mid>0 ? (rows.at(-1).mid/rows[0].mid-1)*100 : 0)
  return {snapshots:rows.length, observedMinutes:round(seconds/60,2), from:new Date(rows[0].at).toISOString(), to:new Date(rows.at(-1).at).toISOString(), startMid:rows[0].mid, endMid:rows.at(-1).mid, midReturnPct, bidAccepted, askAccepted, bidEvents, askEvents, bidAcceptedPerMinute:bidPerMin, askAcceptedPerMinute:askPerMin, bidVsAsk:askPerMin>0?bidPerMin/askPerMin:null, askVsBid:bidPerMin>0?askPerMin/bidPerMin:null, sellerCombinedScore:midReturnPct<0?bidPerMin*(-midReturnPct):0, buyerCombinedScore:midReturnPct>0?askPerMin*midReturnPct:0}
}

const symbols=fs.readdirSync(dir,{withFileTypes:true}).filter(x=>x.isDirectory()).map(x=>x.name)
const all=symbols.map(symbol=>{const m=metrics(readBook(symbol)); return m?{symbol,...m}:null}).filter(Boolean)
const bidTop=[...all].sort((a,b)=>b.bidAcceptedPerMinute-a.bidAcceptedPerMinute).slice(0,5)
const askTop=[...all].sort((a,b)=>b.askAcceptedPerMinute-a.askAcceptedPerMinute).slice(0,5)
const bidDominant=[...all].filter(x=>x.bidVsAsk>1).sort((a,b)=>b.bidVsAsk-a.bidVsAsk).slice(0,5)
const askDominant=[...all].filter(x=>x.askVsBid>1).sort((a,b)=>b.askVsBid-a.askVsBid).slice(0,5)
const sellerCombined=[...all].filter(x=>x.sellerCombinedScore>0).sort((a,b)=>b.sellerCombinedScore-a.sellerCombinedScore).slice(0,5)
const buyerCombined=[...all].filter(x=>x.buyerCombinedScore>0).sort((a,b)=>b.buyerCombinedScore-a.buyerCombinedScore).slice(0,5)
const report={date:DATE,window:'09:15-10:10 IST',symbolsWithSufficientDepth:all.length,method:'Acceptance proxy = displayed quantity reduction at an unchanged price across the top five bid/ask levels; normalized per observed minute. Combined seller score = bid acceptance/min × falling midpoint return %. Combined buyer score = ask acceptance/min × rising midpoint return %. Cancellations cannot be separated from executions.',top5BidAcceptance:bidTop,top5AskAcceptance:askTop,top5BidFasterThanAsk:bidDominant,top5AskFasterThanBid:askDominant,top5SellerAggression:sellerCombined,top5BuyerAggression:buyerCombined}
const out=path.join(ROOT,'reports','2026-12-22-0915-to-1010-depth-acceptance-price-confirmed-v4.json')
fs.writeFileSync(out,JSON.stringify(report,null,2))
console.log(JSON.stringify(report,null,2))
