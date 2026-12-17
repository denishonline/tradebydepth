import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { test } from "node:test"
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

test("scanner selects the option premium SL before a cash-stock exit", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "scan-option-sl-"))
  try {
    const candlesDir = path.join(root, "db", "candles")
    const optionDir = path.join(root, "option-candles")
    const reportsDir = path.join(root, "reports")
    mkdirSync(candlesDir, { recursive: true })
    mkdirSync(optionDir)
    mkdirSync(reportsDir)
    const start = Date.parse("2026-10-05T09:30:00+05:30") / 1000
    const candleRows = (prices) => prices.map((close, index) => JSON.stringify({
      time: start + index * 60, open: close, high: close, low: close, close,
    })).join("\n") + "\n"
    writeFileSync(path.join(candlesDir, "FOO.jsonl"), candleRows([100, 99.9, 99.8, 99.7]))
    writeFileSync(path.join(optionDir, "FOO26OCT100PE.jsonl"), candleRows([100, 90, 88, 87]))
    const entries = path.join(root, "entries.csv")
    writeFileSync(entries, "date,symbol,side,entry_time,entry_price,option_symbol,option_side,option_entry_price\n" +
      "2026-10-05,FOO-EQ,SELL,09:30,100,FOO26OCT100PE,BUY,100\n")
    const scanner = fileURLToPath(new URL("../scripts/scan-short-exits.js", import.meta.url))
    const stdout = execFileSync(process.execPath, [scanner, "2026-10-05 09:33", "FOO-EQ",
      "--entries", entries, "--option-candles-dir", optionDir], { cwd: root, encoding: "utf8" })
    assert.match(stdout, /FOO-EQ\s+09:32/)
    const report = JSON.parse(readFileSync(path.join(reportsDir, readdirSync(reportsDir)[0]), "utf8"))
    assert.equal(report.results[0].status, "SL_TRIGGERED")
    assert.equal(report.results[0].returnBasis, "OPTION_PREMIUM")
    assert.equal(report.results[0].grossReturnPct, -12)
    assert.equal(report.results[0].exit.reason, "POSITION_LOSS_12_PERCENT")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
