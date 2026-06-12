// ═══════════════════════════════════════════════════════════════════
//  B.T.M. LIVE INSIGHTS ENGINE — drop-in module for Mission Control
//
//  What it does, continuously:
//    - Recomputes rolling performance after EVERY closed trade
//    - Detects drift: live results diverging from the validated baseline
//    - Detects execution decay: fills worse than designed stops
//    - Detects statistical anomalies: loss streaks that shouldn't happen
//    - AUTO-BRAKE: flips the kill switch when evidence says stop
//    - Queues steering recommendations for the weekly review
//
//  The live loop's only actuator is the BRAKE. It can stop the system;
//  it can never modify the strategy. Steering happens on Sunday with
//  full-sample evidence. Stopping is always safe; mutating never is.
//
//  INSTALL (3 steps):
//    1. Save this file as insights.js next to mission_control.js
//    2. In mission_control.js add at top:
//         const insights = require("./insights");
//       and inside the /webhook/log exit branch, AFTER closedTrades.push(trade):
//         insights.onTradeClosed(trade, closedTrades, state, saveState, logDecision);
//       and in /api/summary response object add:
//         insights: insights.latest(),
//    3. Create baseline.json next to the server (validated sim/backtest
//       expectations — update it each time a new version is validated):
//         { "winRate": 80, "profitFactor": 2.0, "avgLoss": -420, "stopPts": 18 }
// ═══════════════════════════════════════════════════════════════════

const fs = require("fs");
const path = require("path");

const INSIGHTS_FILE = path.join(__dirname, "insights.jsonl");
const BASELINE_FILE = path.join(__dirname, "baseline.json");

const SETTINGS = {
  AUTO_BRAKE: true,          // live anomalies flip the kill switch
  WINDOW: 30,                // rolling window for drift tests
  WR_DRIFT_PTS: 15,          // brake if Wilson-upper WR < baseline - this
  LOSS_OVERSHOOT: 1.5,       // flag fills worse than 1.5x designed stop
  STREAK_BRAKE: 3,           // consecutive losses that trigger the brake
  POINT_VALUE: 20,
};

let recent = [];             // last 50 insights, newest first

function baseline() {
  try { return JSON.parse(fs.readFileSync(BASELINE_FILE)); }
  catch (_) { return { winRate: 80, profitFactor: 2.0, avgLoss: -420, stopPts: 18 }; }
}

function wilsonUpper(wins, n, z = 1.96) {
  if (n === 0) return 1;
  const p = wins / n, d = 1 + z * z / n;
  return (p + z * z / (2 * n) + z * Math.sqrt((p * (1 - p) + z * z / (4 * n)) / n)) / d;
}

function record(type, severity, message, data, state, saveState, logDecision) {
  const insight = { ts: new Date().toISOString(), type, severity, message, data };
  fs.appendFileSync(INSIGHTS_FILE, JSON.stringify(insight) + "\n");
  recent.unshift(insight);
  if (recent.length > 50) recent.pop();

  if (severity === "CRITICAL" && SETTINGS.AUTO_BRAKE && !state.killSwitch) {
    state.killSwitch = true;
    saveState();
    logDecision({ result: "AUTO_BRAKE", trigger: type, message });
    recent.unshift({
      ts: new Date().toISOString(), type: "AUTO_BRAKE", severity: "CRITICAL",
      message: "Kill switch engaged automatically: " + message +
        " — new entries halted. Open positions exit normally via their own stops/trails. Review before /admin/resume.",
    });
  }
  return insight;
}

// ════════════════ CHECKS — run after every closed trade ════════════════

function checkWinRateDrift(window, base, ctx) {
  const wins = window.filter(t => t.pnl > 0).length;
  const upper = wilsonUpper(wins, window.length) * 100;
  if (window.length >= SETTINGS.WINDOW && upper < base.winRate - SETTINGS.WR_DRIFT_PTS) {
    record("WR_DRIFT", "CRITICAL",
      `Live win rate has statistically diverged from baseline: even the optimistic bound of the last ${window.length} trades (${upper.toFixed(0)}%) is ${SETTINGS.WR_DRIFT_PTS}+ pts below the validated ${base.winRate}%. The edge may have decayed or the market changed.`,
      { wilsonUpper: +upper.toFixed(1), baseline: base.winRate, n: window.length }, ...ctx);
  }
}

function checkExecutionDecay(trade, base, ctx) {
  if (trade.pnl >= 0) return;
  const planned = (trade.entry?.stopPts || base.stopPts) * SETTINGS.POINT_VALUE * ((trade.qty || 2) / 2);
  if (Math.abs(trade.pnl) > planned * SETTINGS.LOSS_OVERSHOOT) {
    record("EXECUTION_DECAY", "WARNING",
      `Loss exceeded designed stop by ${((Math.abs(trade.pnl) / planned - 1) * 100).toFixed(0)}% ($${Math.abs(trade.pnl)} vs planned ~$${planned.toFixed(0)}). Likely slippage or fast-market stop blowthrough. If this repeats, widen the EXTREME regime cutoff or reduce size — queued for Sunday.`,
      { pnl: trade.pnl, planned: +planned.toFixed(0), exitReason: trade.exitReason }, ...ctx);
  }
}

function checkLossStreak(trades, base, ctx) {
  let streak = 0;
  for (let i = trades.length - 1; i >= 0; i--) {
    if (trades[i].pnl < 0) streak++; else break;
  }
  if (streak >= SETTINGS.STREAK_BRAKE) {
    const p = 1 - base.winRate / 100;
    record("LOSS_STREAK", "CRITICAL",
      `${streak} consecutive losses. At the validated ${base.winRate}% win rate this has ~${(Math.pow(p, streak) * 100).toFixed(2)}% probability per sequence — strong evidence current conditions don't match the validated regime.`,
      { streak, pPerSequence: +(Math.pow(p, streak) * 100).toFixed(3) }, ...ctx);
  }
}

function checkRegimePerformance(window, ctx) {
  const byRegime = {};
  for (const t of window) {
    const r = (t.entry?.regime || "UNKNOWN");
    byRegime[r] = byRegime[r] || { n: 0, pnl: 0 };
    byRegime[r].n++; byRegime[r].pnl += t.pnl;
  }
  for (const [r, s] of Object.entries(byRegime)) {
    if (s.n >= 10 && s.pnl < 0) {
      record("REGIME_LEAK", "INFO",
        `${r} regime is net -$${Math.abs(s.pnl).toFixed(0)} over its last ${s.n} trades. Watching. If it persists at n>=30 across the week, Sunday recommendation will be to tighten the regime filter.`,
        { regime: r, n: s.n, pnl: +s.pnl.toFixed(0) }, ...ctx);
    }
  }
}

function checkSessionEdge(window, ctx) {
  const byHour = {};
  for (const t of window) {
    const h = (t.exitTs || "").slice(11, 13);
    byHour[h] = byHour[h] || { n: 0, pnl: 0 };
    byHour[h].n++; byHour[h].pnl += t.pnl;
  }
  for (const [h, s] of Object.entries(byHour)) {
    if (s.n >= 12 && s.pnl < 0) {
      record("HOUR_LEAK", "INFO",
        `Hour ${h}:00 is net -$${Math.abs(s.pnl).toFixed(0)} over ${s.n} recent trades. Building evidence — queued for Sunday session-filter review.`,
        { hour: h, n: s.n, pnl: +s.pnl.toFixed(0) }, ...ctx);
    }
  }
}

// ════════════════ PUBLIC API ════════════════

function onTradeClosed(trade, closedTrades, state, saveState, logDecision) {
  const ctx = [state, saveState, logDecision];
  const base = baseline();
  const window = closedTrades.slice(-SETTINGS.WINDOW);
  try {
    checkExecutionDecay(trade, base, ctx);
    checkLossStreak(closedTrades, base, ctx);
    checkWinRateDrift(window, base, ctx);
    checkRegimePerformance(closedTrades.slice(-100), ctx);
    checkSessionEdge(closedTrades.slice(-150), ctx);
  } catch (e) {
    // The insights engine must NEVER break trade logging.
    console.error("insights error:", e.message);
  }
}

function latest() {
  return recent.slice(0, 12);
}

module.exports = { onTradeClosed, latest };
