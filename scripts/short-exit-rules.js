const MINUTE_MS = 60_000

export const SHORT_EXIT_RULE = Object.freeze({
  adverseClosePct: 0.5,
  depthArmProfitPct: 0.5,
  depthReversalPct: 0.4,
  depthSharePct: 75,
  depthMinutes: 3,
  profitLockArmPct: 1.5,
  profitLockReversalPct: 0.15,
})

export function istMinute(at) {
  return new Date(at + 330 * MINUTE_MS).toISOString().slice(11, 16)
}

export function optionPremiumReturnPct(entryPrice, currentPrice, side) {
  if (!(Number.isFinite(entryPrice) && entryPrice > 0 && Number.isFinite(currentPrice) && currentPrice >= 0) ||
    !["BUY", "SELL"].includes(side)) return null
  return 100 * (currentPrice - entryPrice) / entryPrice * (side === "BUY" ? 1 : -1)
}

export function evaluateOptionPremiumStop({ candles, entryAt, entryPrice, side, asOfAt }) {
  const completed = candles.filter((row) => row.at >= entryAt && row.at + MINUTE_MS <= asOfAt)
    .sort((left, right) => left.at - right.at)
  const entryCandle = completed.find((row) => row.at === entryAt)
  const premium = entryPrice ?? entryCandle?.close
  if (!(premium > 0)) return { status: "ENTRY_NOT_COMPLETED", stop: null }
  for (const row of completed) {
    if (row.at === entryAt) continue
    const returnPct = optionPremiumReturnPct(premium, row.close, side)
    if (returnPct === null) return { status: "INVALID_OPTION_SIDE", stop: null }
    if (returnPct <= -12) return { status: "SL_TRIGGERED", entryPrice: premium,
      stop: { at: row.at, candle: istMinute(row.at), price: row.close, returnPct,
        reason: "POSITION_LOSS_12_PERCENT" } }
  }
  return { status: "ACTIVE", entryPrice: premium, stop: null }
}

export function evaluateShortExit({ candles, depthByMinute, entryAt, entryPrice, asOfAt }) {
  const completed = candles
    .filter((row) => row.at >= entryAt && row.at + MINUTE_MS <= asOfAt)
    .sort((left, right) => left.at - right.at)
  const entryCandle = completed.find((row) => row.at === entryAt)
  if (!entryCandle) return { status: "ENTRY_NOT_COMPLETED", exit: null }

  const sellPrice = entryPrice ?? entryCandle.close
  if (!(Number.isFinite(sellPrice) && sellPrice > 0))
    return { status: "INVALID_ENTRY_PRICE", exit: null }

  let lowestClose = sellPrice
  for (let i = 1; i < completed.length; i++) {
    const current = completed[i]
    const previous = completed[i - 1]
    lowestClose = Math.min(lowestClose, current.close)
    const maxProfitPct = 100 * (sellPrice - lowestClose) / sellPrice
    let reason = null
    let bidSharePct = null

    if (current.close >= sellPrice * (1 + SHORT_EXIT_RULE.adverseClosePct / 100)) {
      reason = "ADVERSE_CLOSE"
    } else {
      if (i >= SHORT_EXIT_RULE.depthMinutes - 1) {
        const depthCandles = completed.slice(i - SHORT_EXIT_RULE.depthMinutes + 1, i + 1)
        const shares = depthCandles.map((row) => depthByMinute.get(row.at)?.bidSharePct)
        if (depthCandles.every((row, index) => index === 0 || row.at - depthCandles[index - 1].at === MINUTE_MS) &&
          shares.every(Number.isFinite))
          bidSharePct = shares.reduce((sum, share) => sum + share, 0) / shares.length
      }
      if (maxProfitPct >= SHORT_EXIT_RULE.depthArmProfitPct &&
        current.close >= lowestClose * (1 + SHORT_EXIT_RULE.depthReversalPct / 100) &&
        i >= 2 && current.close > previous.close && previous.close > completed[i - 2].close &&
        bidSharePct !== null && bidSharePct >= SHORT_EXIT_RULE.depthSharePct)
        reason = "DEPTH_REVERSAL"
      if (!reason && maxProfitPct >= SHORT_EXIT_RULE.profitLockArmPct &&
        current.close >= lowestClose * (1 + SHORT_EXIT_RULE.profitLockReversalPct / 100) &&
        current.close > previous.close)
        reason = "PROFIT_REBOUND"
    }

    if (!reason) continue
    const next = completed[i + 1]
    if (!next) {
      const sessionDate = new Date(entryAt + 330 * MINUTE_MS).toISOString().slice(0, 10)
      const sessionEnd = Date.parse(`${sessionDate}T15:30:00+05:30`)
      if (asOfAt >= sessionEnd)
        return { status: "EXIT", entryPrice: sellPrice, signal: null,
          exit: { candle: istMinute(current.at), at: current.at, price: current.close, reason: "SESSION_END" } }
      return { status: "SIGNAL_PENDING_NEXT_CANDLE", exit: null,
        pendingSignal: { candle: istMinute(current.at), reason } }
    }
    return { status: "EXIT", entryPrice: sellPrice, signal: { candle: istMinute(current.at), reason,
      lowestClose, maxProfitPct, bidSharePct },
    exit: { candle: istMinute(next.at), at: next.at, price: next.close, reason } }
  }

  // The fallback is an actual session-end decision only once the session is over.
  const sessionDate = new Date(entryAt + 330 * MINUTE_MS).toISOString().slice(0, 10)
  const sessionEnd = Date.parse(`${sessionDate}T15:30:00+05:30`)
  if (asOfAt >= sessionEnd && completed.length > 1) {
    const last = completed.at(-1)
    return { status: "EXIT", entryPrice: sellPrice, signal: null,
      exit: { candle: istMinute(last.at), at: last.at, price: last.close, reason: "SESSION_END" } }
  }
  return { status: "NO_EXIT_YET", entryPrice: sellPrice, exit: null }
}

// Exact BUY-side mirror: adverse price moves down, favorable price moves up,
// and buyer exits look for ask-side depth rather than bid-side depth.
export function evaluateLongExit({ candles, depthByMinute, entryAt, entryPrice, asOfAt }) {
  const completed = candles
    .filter((row) => row.at >= entryAt && row.at + MINUTE_MS <= asOfAt)
    .sort((left, right) => left.at - right.at)
  const entryCandle = completed.find((row) => row.at === entryAt)
  if (!entryCandle) return { status: "ENTRY_NOT_COMPLETED", exit: null }

  const buyPrice = entryPrice ?? entryCandle.close
  if (!(Number.isFinite(buyPrice) && buyPrice > 0))
    return { status: "INVALID_ENTRY_PRICE", exit: null }

  let highestClose = buyPrice
  for (let i = 1; i < completed.length; i++) {
    const current = completed[i]
    const previous = completed[i - 1]
    highestClose = Math.max(highestClose, current.close)
    const maxProfitPct = 100 * (highestClose - buyPrice) / buyPrice
    let reason = null
    let askSharePct = null

    if (current.close <= buyPrice * (1 - SHORT_EXIT_RULE.adverseClosePct / 100)) {
      reason = "ADVERSE_CLOSE"
    } else {
      if (i >= SHORT_EXIT_RULE.depthMinutes - 1) {
        const depthCandles = completed.slice(i - SHORT_EXIT_RULE.depthMinutes + 1, i + 1)
        const shares = depthCandles.map((row) => depthByMinute.get(row.at)?.askSharePct)
        if (depthCandles.every((row, index) => index === 0 || row.at - depthCandles[index - 1].at === MINUTE_MS) &&
          shares.every(Number.isFinite))
          askSharePct = shares.reduce((sum, share) => sum + share, 0) / shares.length
      }
      if (maxProfitPct >= SHORT_EXIT_RULE.depthArmProfitPct &&
        current.close <= highestClose * (1 - SHORT_EXIT_RULE.depthReversalPct / 100) &&
        i >= 2 && current.close < previous.close && previous.close < completed[i - 2].close &&
        askSharePct !== null && askSharePct >= SHORT_EXIT_RULE.depthSharePct)
        reason = "DEPTH_REVERSAL"
      if (!reason && maxProfitPct >= SHORT_EXIT_RULE.profitLockArmPct &&
        current.close <= highestClose * (1 - SHORT_EXIT_RULE.profitLockReversalPct / 100) &&
        current.close < previous.close)
        reason = "PROFIT_PULLBACK"
    }

    if (!reason) continue
    const next = completed[i + 1]
    if (!next) {
      const sessionDate = new Date(entryAt + 330 * MINUTE_MS).toISOString().slice(0, 10)
      const sessionEnd = Date.parse(`${sessionDate}T15:30:00+05:30`)
      if (asOfAt >= sessionEnd)
        return { status: "EXIT", entryPrice: buyPrice, signal: null,
          exit: { candle: istMinute(current.at), at: current.at, price: current.close, reason: "SESSION_END" } }
      return { status: "SIGNAL_PENDING_NEXT_CANDLE", exit: null,
        pendingSignal: { candle: istMinute(current.at), reason } }
    }
    return { status: "EXIT", entryPrice: buyPrice, signal: { candle: istMinute(current.at), reason,
      highestClose, maxProfitPct, askSharePct },
      exit: { candle: istMinute(next.at), at: next.at, price: next.close, reason } }
  }

  const sessionDate = new Date(entryAt + 330 * MINUTE_MS).toISOString().slice(0, 10)
  const sessionEnd = Date.parse(`${sessionDate}T15:30:00+05:30`)
  if (asOfAt >= sessionEnd && completed.length > 1) {
    const last = completed.at(-1)
    return { status: "EXIT", entryPrice: buyPrice, signal: null,
      exit: { candle: istMinute(last.at), at: last.at, price: last.close, reason: "SESSION_END" } }
  }
  return { status: "NO_EXIT_YET", entryPrice: buyPrice, exit: null }
}
