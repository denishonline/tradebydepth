#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = process.cwd(), IST = 330 * 60_000
const arg = name => { const index = process.argv.indexOf(name); return index >= 0 ? process.argv[index + 1] : null }
const DATE = arg('--date') ?? '2026-11-23'
const CUTOFF = arg('--cutoff') ?? '09:20'
const JSON_ONLY = arg('--json') === 'true'
const SIDE = (arg('--side') ?? 'both').toLowerCase()
const PROFILE = (arg('--profile') ?? 'strict').toLowerCase()
const PROFILES = {
  strict: { recoveryMax: 0.15, previousSessionMax: 1.00, nearLow: 0.00, nearHigh: 0.10, deepHighMax: -3.50 },
  balanced: { recoveryMax: 0.20, previousSessionMax: 1.50, nearLow: -0.25, nearHigh: 0.25, deepHighMax: -3.00 },
  broad: { recoveryMax: 0.25, previousSessionMax: 2.00, nearLow: -0.50, nearHigh: 0.50, deepHighMax: -2.50 }
}
if (!PROFILES[PROFILE]) throw new Error(`Unknown --profile ${PROFILE}; use strict, balanced, or broad`)
if (!['sell', 'buy', 'both'].includes(SIDE)) throw new Error(`Unknown --side ${SIDE}; use sell, buy, or both`)

if (SIDE === 'both') {
  const script = fileURLToPath(import.meta.url), forwarded = process.argv.slice(2)
  const reports = {}
  for (const side of ['sell', 'buy']) {
    if (!JSON_ONLY) console.log(`\n${side.toUpperCase()} SIDE — ${PROFILE.toUpperCase()} PROFILE`)
    const result = spawnSync(process.execPath, [script, ...forwarded, '--side', side], JSON_ONLY
      ? { cwd: ROOT, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 }
      : { cwd: ROOT, stdio: 'inherit' })
    if (result.error) throw result.error
    if (result.status !== 0) {
      if (result.stdout) process.stdout.write(result.stdout)
      if (result.stderr) process.stderr.write(result.stderr)
      throw new Error(`${side.toUpperCase()} scan exited with code ${result.status}`)
    }
    if (JSON_ONLY) reports[side] = JSON.parse(result.stdout.trim())
  }
  if (JSON_ONLY) console.log(JSON.stringify({ date: DATE, signalKnownAt: `${CUTOFF} IST`, profile: PROFILE, ...reports }))
  process.exit(0)
}
const TARGETS = SIDE === 'sell' ? new Set(['TATASTEEL', 'ADANIPOWER', 'RVNL', 'RELIANCE']) : new Set()
const sectors = JSON.parse(fs.readFileSync(path.join(ROOT, 'db', 'stocks_sector_wise'), 'utf8'))
const symbols = [...new Set(Object.entries(sectors).flatMap(([name, values]) => name === '_meta' || !Array.isArray(values) ? [] : values))].sort()
const stamp = epoch => new Date(epoch * 1000 + IST).toISOString().slice(0, 16).replace('T', ' ')
const pct = (value, base) => base ? 100 * (value / base - 1) : NaN
const round = (value, digits = 4) => Number.isFinite(value) ? +value.toFixed(digits) : null
const summary = rows => rows.length ? { open: rows[0].open, high: Math.max(...rows.map(row => row.high)), low: Math.min(...rows.map(row => row.low)), close: rows.at(-1).close, volume: rows.reduce((total, row) => total + row.volume, 0) } : null

function load(symbol) {
  const file = path.join(ROOT, 'db', 'candles', `${symbol}.jsonl`)
  if (!fs.existsSync(file)) return []
  const unique = new Map()
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    let raw; try { raw = JSON.parse(line) } catch { continue }
    const local = stamp(+raw.time), date = local.slice(0, 10), minute = local.slice(11)
    if (date > DATE || minute < '09:15' || minute > '15:29') continue
    unique.set(local, { date, minute, open: +raw.open, high: +raw.high, low: +raw.low, close: +raw.close, volume: +raw.volume || 0 })
  }
  return [...unique.values()].sort((left, right) => `${left.date} ${left.minute}`.localeCompare(`${right.date} ${right.minute}`))
}

function analyze(symbol) {
  const rows = load(symbol), byDate = Map.groupBy(rows, row => row.date), dates = [...byDate.keys()].sort(), index = dates.indexOf(DATE)
  if (index < 10) return null
  const current = (byDate.get(DATE) ?? []).filter(row => row.minute >= '09:15' && row.minute < CUTOFF)
  const entryBar = (byDate.get(DATE) ?? []).find(row => row.minute === CUTOFF)
  if (current.length !== 5) return null
  const previous = summary(byDate.get(dates[index - 1]) ?? [])
  const priorTwo = dates.slice(index - 2, index).flatMap(date => byDate.get(date) ?? [])
  const priorFive = dates.slice(index - 5, index).flatMap(date => byDate.get(date) ?? [])
  const priorOpeningVolumes = dates.slice(index - 10, index).map(date => summary((byDate.get(date) ?? []).filter(row => row.minute >= '09:15' && row.minute < CUTOFF))?.volume).filter(Number.isFinite)
  if (!previous || !priorTwo.length || !priorFive.length) return null
  const close = current.at(-1).close
  const currentVolume = current.reduce((total, row) => total + row.volume, 0)
  const lastThree = current.slice(-3), lastThreeHigh = Math.max(...lastThree.map(row => row.high)), lastThreeLow = Math.min(...lastThree.map(row => row.low))
  const features = {
    finalMinuteReturnPct: pct(close, current.at(-1).open),
    closeVsPrior2HighPct: pct(close, Math.max(...priorTwo.map(row => row.high))),
    closeVsPrior5HighPct: pct(close, Math.max(...priorFive.map(row => row.high))),
    closeVsPrior2LowPct: pct(close, Math.min(...priorTwo.map(row => row.low))),
    closeVsPrior5LowPct: pct(close, Math.min(...priorFive.map(row => row.low))),
    previousSessionReturnPct: pct(previous.close, previous.open),
    volumeRankPrior10: priorOpeningVolumes.length === 10 ? 1 + priorOpeningVolumes.filter(volume => volume > currentVolume).length : null,
    lastThreeMinuteRangePct: 100 * (lastThreeHigh - lastThreeLow) / lastThree[0].open
  }
  const commonPass = features.lastThreeMinuteRangePct >= 0.10 && features.volumeRankPrior10 === 1
  const directionalPass = profile => SIDE === 'sell'
    ? features.finalMinuteReturnPct <= profile.recoveryMax && features.previousSessionReturnPct <= profile.previousSessionMax &&
      ((features.closeVsPrior2HighPct >= profile.nearLow && features.closeVsPrior2HighPct <= profile.nearHigh) || features.closeVsPrior5HighPct <= profile.deepHighMax)
    : features.finalMinuteReturnPct >= -profile.recoveryMax && features.previousSessionReturnPct >= -profile.previousSessionMax &&
      ((features.closeVsPrior2LowPct >= -profile.nearHigh && features.closeVsPrior2LowPct <= -profile.nearLow) || features.closeVsPrior5LowPct >= -profile.deepHighMax)
  const profilePass = Object.fromEntries(Object.entries(PROFILES).map(([name, profile]) => [name, commonPass && directionalPass(profile)]))
  const chosen = PROFILES[PROFILE]
  const nearTwoSessionLevel = SIDE === 'sell'
    ? features.closeVsPrior2HighPct >= chosen.nearLow && features.closeVsPrior2HighPct <= chosen.nearHigh
    : features.closeVsPrior2LowPct >= -chosen.nearHigh && features.closeVsPrior2LowPct <= -chosen.nearLow
  const deepFiveSessionDistance = SIDE === 'sell' ? features.closeVsPrior5HighPct <= chosen.deepHighMax : features.closeVsPrior5LowPct >= -chosen.deepHighMax
  const checks = {
    activeLastThreeMinutes: features.lastThreeMinuteRangePct >= 0.10,
    highestOpeningVolumeInElevenSessions: features.volumeRankPrior10 === 1,
    finalMinuteDirectionCheck: SIDE === 'sell' ? features.finalMinuteReturnPct <= chosen.recoveryMax : features.finalMinuteReturnPct >= -chosen.recoveryMax,
    structuralLevelBranch: nearTwoSessionLevel || deepFiveSessionDistance,
    previousSessionMomentumCheck: SIDE === 'sell' ? features.previousSessionReturnPct <= chosen.previousSessionMax : features.previousSessionReturnPct >= -chosen.previousSessionMax
  }
  const today = byDate.get(DATE) ?? [], afterEntry = today.filter(row => row.minute > CUTOFF)
  const outcome = entryBar && afterEntry.length
    ? SIDE === 'sell'
      ? { returnDayPct: pct(entryBar.close, today.at(-1).close), mfePct: pct(entryBar.close, Math.min(entryBar.close, ...afterEntry.map(row => row.low))), adversePct: Math.max(0, pct(Math.max(entryBar.close, ...afterEntry.map(row => row.high)), entryBar.close)) }
      : { returnDayPct: pct(today.at(-1).close, entryBar.close), mfePct: pct(Math.max(entryBar.close, ...afterEntry.map(row => row.high)), entryBar.close), adversePct: Math.max(0, pct(entryBar.close, Math.min(entryBar.close, ...afterEntry.map(row => row.low)))) }
    : { returnDayPct: NaN, mfePct: NaN, adversePct: NaN }
  outcome.straightDirection = outcome.mfePct >= 2.50 && outcome.adversePct <= 0.75 && outcome.returnDayPct >= 2.00
  return { symbol, target: TARGETS.has(symbol), ...Object.fromEntries(Object.entries(features).map(([key, value]) => [key, round(value)])), checks,
    structuralBranch: nearTwoSessionLevel ? (SIDE === 'sell' ? 'FAILED_NEAR_2_SESSION_HIGH' : 'FAILED_NEAR_2_SESSION_LOW')
      : deepFiveSessionDistance ? (SIDE === 'sell' ? 'DEEP_BELOW_5_SESSION_HIGH' : 'FAR_ABOVE_5_SESSION_LOW') : 'NONE',
    profilePass, outcome: { ...Object.fromEntries(Object.entries(outcome).map(([key, value]) => [key, typeof value === 'number' ? round(value) : value])) },
    score: Object.values(checks).filter(Boolean).length, selected: profilePass[PROFILE] }
}

const analyzed = []
for (const [index, symbol] of symbols.entries()) {
  if (!JSON_ONLY) {
    const completed = index + 1, percent = (100 * completed / symbols.length).toFixed(1)
    process.stdout.write(`\r\x1b[2K[${SIDE.toUpperCase()}/${PROFILE.toUpperCase()}] ${completed}/${symbols.length} (${percent}%) ${symbol}`)
  }
  const row = analyze(symbol)
  if (row) analyzed.push(row)
}
if (!JSON_ONLY) process.stdout.write('\r\x1b[2K')
const selected = analyzed.filter(row => row.selected).sort((left, right) => (SIDE === 'sell' ? left.finalMinuteReturnPct - right.finalMinuteReturnPct : right.finalMinuteReturnPct - left.finalMinuteReturnPct) || left.symbol.localeCompare(right.symbol))
const profileAudit = Object.keys(PROFILES).map(profile => {
  const rows = analyzed.filter(row => row.profilePass[profile]), straight = rows.filter(row => row.outcome.straightDirection)
  return { profile, selected: rows.length, straightDirection: straight.length, precisionPct: rows.length ? round(100 * straight.length / rows.length, 1) : null,
    requestedTargets: SIDE === 'sell' ? [...TARGETS].filter(symbol => rows.some(row => row.symbol === symbol)).length : null, names: rows.map(row => row.symbol) }
})
const report = { date: DATE, signalKnownAt: `${CUTOFF} IST`, cutoffExclusive: true,
  side: SIDE.toUpperCase(), methodology: `Uses only completed 09:15-09:19 one-minute candles plus the previous ten completed sessions. ${SIDE.toUpperCase()} applies the exact directional mirror of the opposite side. Thresholds are not an independently validated strategy.`,
  selectedProfile: PROFILE, profiles: PROFILES, rules: { dataQuality: 'last completed three-minute price range >= 0.10%', volumeRankPrior10: 'rank 1',
    structuralLevelBranch: SIDE === 'sell' ? 'profile-specific near-two-session-high band OR materially below the five-session high' : 'mirrored profile-specific near-two-session-low band OR materially above the five-session low',
    selection: 'Data-quality guard plus all four signal conditions required' },
  outcomeDefinition: `Evaluation only: ${SIDE === 'sell' ? 'short downside' : 'long upside'} MFE >= 2.50%, adverse excursion <= 0.75%, and direction-adjusted close return >= 2.00%.`,
  profileAudit, universe: symbols.length, analyzed: analyzed.length, selectedCount: selected.length, requestedTargetsSelected: [...TARGETS].filter(symbol => selected.some(row => row.symbol === symbol)), selected }
let version = 1, output
do { const suffix = version === 1 ? '' : `-${version}`; output = path.join(ROOT, 'reports', `${DATE}-${CUTOFF.replace(':', '')}-opening-recovery-structure-${SIDE}-scan${suffix}.json`); version++ } while (fs.existsSync(output))
fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
if (JSON_ONLY) console.log(JSON.stringify(report))
else {
  console.table(selected.map(row => ({ Stock: row.symbol, Target: row.target ? 'YES' : '', 'Volume rank': row.volumeRankPrior10, Branch: row.structuralBranch, 'Last 3m range %': row.lastThreeMinuteRangePct, '09:19 return %': row.finalMinuteReturnPct,
    [SIDE === 'sell' ? 'vs prior 2-session high %' : 'vs prior 2-session low %']: SIDE === 'sell' ? row.closeVsPrior2HighPct : row.closeVsPrior2LowPct,
    [SIDE === 'sell' ? 'vs prior 5-session high %' : 'vs prior 5-session low %']: SIDE === 'sell' ? row.closeVsPrior5HighPct : row.closeVsPrior5LowPct,
    'previous session %': row.previousSessionReturnPct, [SIDE === 'sell' ? 'Straight down' : 'Straight up']: row.outcome.straightDirection ? 'YES' : '' })))
  console.table(profileAudit.map(row => ({ Profile: row.profile, Selected: row.selected, [SIDE === 'sell' ? 'Straight down' : 'Straight up']: row.straightDirection, 'Precision %': row.precisionPct, 'Targets found': SIDE === 'sell' ? `${row.requestedTargets}/4` : 'n/a' })))
  console.log(`Selected ${selected.length}/${analyzed.length}; requested targets ${report.requestedTargetsSelected.length}/4; saved ${output}`)
}
