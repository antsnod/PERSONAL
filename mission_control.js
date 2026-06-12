// ═══════════════════════════════════════════════════════════════════
//  B.T.M. MISSION CONTROL v2.2 — COMMAND CENTER (insights integrated)
//  Entry gate + trade memory + live learning + dashboard + phone brake
//
//  ROUTING LAW:
//    ENTRY alerts -> POST /webhook/entry  (gated, forwarded to TradersPost)
//    EXIT alerts  -> DIRECT to TradersPost (never through this server)
//    FILL alerts  -> POST /webhook/log    (telemetry mirror, log-only)
// ═══════════════════════════════════════════════════════════════════

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const insights = require("./insights");

const CONFIG = {
  PORT: process.env.PORT || 3000,
  WEBHOOK_SECRET: process.env.WEBHOOK_SECRET || "CHANGE_ME_NOW",
  TRADERSPOST_URL: process.env.TRADERSPOST_URL || "",
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || "",
  AI_FAILURE_MODE: process.env.AI_FAILURE_MODE || "approve",
  AI_TIMEOUT_MS: 2000,
  MAX_ENTRIES_PER_DAY: 8,
  TRADING_WINDOWS_ET: [[9 * 60 + 30, 11 * 60], [13 * 60, 15 * 60 + 30]],
  NEWS_EVENTS_ET: process.env.NEWS_EVENTS ? process.env.NEWS_EVENTS.split(",") : [],
  NEWS_BLACKOUT_MIN: 3,
  TPT: { maxDD: 9000, target: 9000, contractLimit: 15, pointValue: 20 },
  STATE_FILE: path.join(__dirname, "state.json"),
  TRADES_FILE: path.join(__dirname, "trades.jsonl"),
  LOG_FILE: path.join(__dirname, "decisions.jsonl"),
};

let state = {
  killSwitch: false, day: "", entriesToday: 0,
  recentDecisions: [], seenIds: {},
  openTrades: {}, firstPrice: null, lastPrice: null,
};
let closedTrades = [];

function loadAll() {
  try { state = { ...state, ...JSON.parse(fs.readFileSync(CONFIG.STATE_FILE)) }; } catch (_) {}
  try {
    closedTrades = fs.readFileSync(CONFIG.TRADES_FILE, "utf8")
      .split("\n").filter(Boolean).map(JSON.parse);
  } catch (_) {}
}
function saveState() { fs.writeFileSync(CONFIG.STATE_FILE, JSON.stringify(state, null, 2)); }
loadAll();

function nowET() { return new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" })); }
function rollDay() {
  const today = nowET().toISOString().slice(0, 10);
  if (state.day !== today) {
    state.day = today; state.entriesToday = 0;
    const cutoff = Date.now() - 48 * 3600 * 1000;
    for (const k of Object.keys(state.seenIds)) if (state.seenIds[k] < cutoff) delete state.seenIds[k];
    saveState();
  }
}
function logDecision(e) {
  const r = { ts: new Date().toISOString(), ...e };
  fs.appendFileSync(CONFIG.LOG_FILE, JSON.stringify(r) + "\n");
  state.recentDecisions.push(r);
  if (state.recentDecisions.length > 20) state.recentDecisions.shift();
  saveState(); return r;
}

// ════════════════════════ TRADE RATING ENGINE ════════════════════════
function rateTrade(t) {
  let capture = 0, heat = 0, context = 0, process = 0;
  const stopBudget = (t.entry.stopPts || 18) * CONFIG.TPT.pointValue * (t.qty || 1);
  if (t.pnl > 0) {
    const mfe = Math.max(t.mfe || t.pnl, t.pnl);
    capture = Math.round(40 * Math.min(1, t.pnl / mfe));
  } else {
    capture = Math.abs(t.pnl) <= stopBudget * 1.15 ? 35 : Math.abs(t.pnl) <= stopBudget * 1.5 ? 20 : 5;
  }
  const mae = Math.abs(t.mae || 0);
  heat = mae <= stopBudget ? 20 : mae <= stopBudget * 1.3 ? 10 : 0;
  const regime = (t.entry.regime || "").toUpperCase();
  context = regime === "QUIET" || regime === "NORMAL" ? 25 : regime === "ELEVATED" ? 15 : 5;
  process = (t.entry.inSession !== false ? 8 : 0) + ((t.entry.tradeNum || 1) <= CONFIG.MAX_ENTRIES_PER_DAY ? 7 : 0);
  const score = capture + heat + context + process;
  const grade = score >= 85 ? "A" : score >= 70 ? "B" : score >= 55 ? "C" : score >= 40 ? "D" : "F";
  return { score, grade, breakdown: { capture, heat, context, process } };
}

// ════════════════════════ ANALYTICS ════════════════════════
function tradeStats(trades) {
  const n = trades.length;
  if (!n) return null;
  const wins = trades.filter(t => t.pnl > 0), losses = trades.filter(t => t.pnl < 0);
  const gp = wins.reduce((s, t) => s + t.pnl, 0), gl = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
  return {
    n, netPnl: +(gp - gl).toFixed(2),
    winRate: +(wins.length / n * 100).toFixed(1),
    profitFactor: gl > 0 ? +(gp / gl).toFixed(2) : null,
    avgWin: wins.length ? +(gp / wins.length).toFixed(0) : 0,
    avgLoss: losses.length ? +(-gl / losses.length).toFixed(0) : 0,
    avgGrade: +(trades.reduce((s, t) => s + (t.rating?.score || 0), 0) / n).toFixed(0),
  };
}

function buyHoldBenchmark() {
  if (state.firstPrice == null || state.lastPrice == null) return null;
  return +((state.lastPrice - state.firstPrice) * CONFIG.TPT.pointValue).toFixed(0);
}

function monteCarlo(trades, sims = 2000, horizonDays = 15) {
  if (trades.length < 20) return { ready: false, need: 20 - trades.length };
  const pnls = trades.map(t => t.pnl);
  const perDay = Math.max(1, Math.round(trades.length / Math.max(1, new Set(trades.map(t => (t.exitTs || "").slice(0, 10))).size)));
  let passEval = 0, hitFloor = 0;
  for (let s = 0; s < sims; s++) {
    let equity = 0, peak = 0, dead = false, passed = false;
    for (let d = 0; d < horizonDays && !dead && !passed; d++) {
      for (let k = 0; k < perDay; k++) {
        equity += pnls[Math.floor(Math.random() * pnls.length)];
        peak = Math.max(peak, equity);
        if (equity - peak <= -CONFIG.TPT.maxDD) { dead = true; break; }
        if (equity >= CONFIG.TPT.target) { passed = true; break; }
      }
    }
    if (passed) passEval++; if (dead) hitFloor++;
  }
  return { ready: true, pPassEval15d: +(passEval / sims * 100).toFixed(1), pHitFloor15d: +(hitFloor / sims * 100).toFixed(1) };
}

function sizingLadder(trades, buffer) {
  const stats = tradeStats(trades);
  let p = 0.80, b = 0.55;
  if (stats && stats.n >= 50 && stats.avgLoss < 0) {
    p = Math.min(0.88, stats.winRate / 100 * 0.92);
    b = Math.min(1.5, Math.abs(stats.avgWin / stats.avgLoss) * 0.9);
  }
  const stopPts = 18, pv = CONFIG.TPT.pointValue;
  let recommended = 1;
  const ladder = [];
  for (let c = 1; c <= CONFIG.TPT.contractLimit; c++) {
    const rpt = c * stopPts * pv;
    const units = buffer / rpt;
    const q = p * b > (1 - p) ? (1 - p) / (p * b) : 1;
    const ror = units >= 1 ? Math.pow(q, units) : 1;
    ladder.push({ contracts: c, riskPerTrade: rpt, ror: +(ror * 100).toFixed(2) });
    if (ror < 0.01) recommended = c;
  }
  return { recommended: Math.min(recommended, 14), ladder, inputs: { p: +p.toFixed(2), b: +b.toFixed(2) } };
}

// ════════════════════════ GATES ════════════════════════
function deterministicGates() {
  const now = nowET(), m = now.getHours() * 60 + now.getMinutes();
  if (state.killSwitch) return { pass: false, gate: "KILL_SWITCH" };
  if (!CONFIG.TRADING_WINDOWS_ET.some(([s, e]) => m >= s && m < e)) return { pass: false, gate: "SESSION" };
  for (const evt of CONFIG.NEWS_EVENTS_ET) {
    const t = new Date(new Date(evt).toLocaleString("en-US", { timeZone: "America/New_York" }));
    if (Math.abs(now - t) / 60000 <= CONFIG.NEWS_BLACKOUT_MIN) return { pass: false, gate: "NEWS_BLACKOUT", reason: evt };
  }
  if (state.entriesToday >= CONFIG.MAX_ENTRIES_PER_DAY) return { pass: false, gate: "TRADE_CAP" };
  return { pass: true };
}

async function aiGate(alert) {
  if (!CONFIG.ANTHROPIC_API_KEY) return { action: "approve", source: "ai-disabled" };
  const prompt = `You are an anomaly filter for an automated NQ futures system on a TPT $150K funded account. The signal already passed deterministic gates. ONLY flag concrete anomalies (alert floods, inconsistent quantity, malfunction patterns). Signal: ${JSON.stringify({ action: alert.action, quantity: alert.quantity })}. Entries today: ${state.entriesToday}. Recent: ${JSON.stringify(state.recentDecisions.slice(-8))}. Reply ONLY JSON: {"action":"approve"} or {"action":"downsize","quantity":N,"reason":"..."} or {"action":"block","reason":"..."}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CONFIG.AI_TIMEOUT_MS);
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", signal: ctrl.signal,
      headers: { "Content-Type": "application/json", "x-api-key": CONFIG.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-haiku-4-5-20251001", max_tokens: 200, messages: [{ role: "user", content: prompt }] }),
    });
    clearTimeout(timer);
    const data = await res.json();
    const v = JSON.parse((data.content || []).map(c => c.text || "").join("").replace(/```json|```/g, "").trim());
    if (v.action === "downsize") {
      const q = Math.floor(Number(v.quantity));
      if (!Number.isFinite(q) || q < 1 || q >= Number(alert.quantity)) return { action: "approve", source: "ai-invalid" };
      return { action: "downsize", quantity: q, reason: v.reason, source: "ai" };
    }
    return v.action === "block" ? { action: "block", reason: v.reason || "unspecified", source: "ai" } : { action: "approve", source: "ai" };
  } catch (e) { clearTimeout(timer); return { action: CONFIG.AI_FAILURE_MODE, source: "ai-error" }; }
}

// ════════════════════════ SERVER ════════════════════════
const app = express();
app.use(express.json());

function authed(body) {
  return body.secret && crypto.timingSafeEqual(
    Buffer.from(String(body.secret).padEnd(64).slice(0, 64)),
    Buffer.from(String(CONFIG.WEBHOOK_SECRET).padEnd(64).slice(0, 64)));
}

app.post("/webhook/entry", async (req, res) => {
  rollDay();
  const alert = req.body || {};
  if (!authed(alert)) { logDecision({ result: "REJECTED", gate: "AUTH" }); return res.status(401).json({ ok: false }); }
  delete alert.secret;
  const id = alert.alertId || crypto.createHash("sha256").update(JSON.stringify(alert) + Math.floor(Date.now() / 5000)).digest("hex");
  if (state.seenIds[id]) { logDecision({ result: "REJECTED", gate: "DUPLICATE" }); return res.json({ ok: false, reason: "duplicate" }); }
  state.seenIds[id] = Date.now();
  const det = deterministicGates();
  if (!det.pass) { logDecision({ result: "BLOCKED", ...det, alert }); return res.json({ ok: false, blocked: det.gate }); }
  const ai = await aiGate(alert);
  if (ai.action === "block") { logDecision({ result: "BLOCKED", gate: "AI", reason: ai.reason, alert }); return res.json({ ok: false, blocked: "AI" }); }
  if (ai.action === "downsize") alert.quantity = ai.quantity;
  try {
    const r = await fetch(CONFIG.TRADERSPOST_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(alert) });
    state.entriesToday += 1;
    logDecision({ result: "FORWARDED", quantity: alert.quantity, tpStatus: r.status, alert });
    return res.json({ ok: true, quantity: alert.quantity });
  } catch (e) {
    logDecision({ result: "FORWARD_FAILED", error: String(e) });
    return res.status(502).json({ ok: false });
  }
});

app.post("/webhook/log", (req, res) => {
  rollDay();
  const a = req.body || {};
  if (!authed(a)) return res.status(401).json({ ok: false });
  delete a.secret;
  if (a.price) { if (state.firstPrice == null) state.firstPrice = a.price; state.lastPrice = a.price; }

  if (a.event === "entry") {
    state.openTrades[a.orderId] = {
      orderId: a.orderId, dir: a.dir, qty: a.qty, entryPrice: a.price, entryTs: new Date().toISOString(),
      entry: {
        reason: a.reason, regime: a.regime, atr: a.atr, rsi: a.rsi,
        stopPts: a.stopPts, inSession: a.inSession !== false, tradeNum: state.entriesToday,
      },
    };
    saveState();
  } else if (a.event === "exit") {
    const open = state.openTrades[a.orderId];
    const dirMult = open && open.dir === "Short" ? -1 : 1;
    const pnl = open ? +((a.price - open.entryPrice) * CONFIG.TPT.pointValue * (open.qty || 1) * dirMult / 2).toFixed(2) : 0;
    const trade = {
      ...(open || { orderId: a.orderId, entry: {} }),
      exitPrice: a.price, exitTs: new Date().toISOString(),
      exitReason: a.exitReason, pnl, mfe: null, mae: null,
    };
    trade.rating = rateTrade(trade);
    if ((a.marketPos || "flat") === "flat") delete state.openTrades[a.orderId];
    closedTrades.push(trade);
    fs.appendFileSync(CONFIG.TRADES_FILE, JSON.stringify(trade) + "\n");
    saveState();
    // LIVE LEARNING: every closed trade feeds the insights engine
    insights.onTradeClosed(trade, closedTrades, state, saveState, logDecision);
  }
  res.json({ ok: true });
});

app.post("/admin/kill", (req, res) => { if (req.headers["x-secret"] !== CONFIG.WEBHOOK_SECRET) return res.status(401).end(); state.killSwitch = true; saveState(); logDecision({ result: "KILL_SWITCH_ON" }); res.json({ ok: true }); });
app.post("/admin/resume", (req, res) => { if (req.headers["x-secret"] !== CONFIG.WEBHOOK_SECRET) return res.status(401).end(); state.killSwitch = false; saveState(); logDecision({ result: "KILL_SWITCH_OFF" }); res.json({ ok: true }); });

app.get("/api/summary", (_req, res) => {
  rollDay();
  const todayTrades = closedTrades.filter(t => (t.exitTs || "").slice(0, 10) === state.day);
  const equityCurve = []; let cum = 0;
  for (const t of closedTrades) { cum += t.pnl; equityCurve.push({ ts: t.exitTs, equity: +cum.toFixed(0) }); }
  const peak = Math.max(0, ...equityCurve.map(e => e.equity));
  const buffer = Math.max(1000, CONFIG.TPT.maxDD - (peak - cum));
  const bh = buyHoldBenchmark();
  res.json({
    status: { killSwitch: state.killSwitch, day: state.day, entriesToday: state.entriesToday, openPositions: Object.keys(state.openTrades).length },
    today: tradeStats(todayTrades),
    allTime: tradeStats(closedTrades),
    equityCurve: equityCurve.slice(-300),
    recentTrades: closedTrades.slice(-20).reverse(),
    benchmark: bh == null ? null : { buyHold: bh, system: +cum.toFixed(0), edge: +(cum - bh).toFixed(0) },
    monteCarlo: monteCarlo(closedTrades),
    sizing: sizingLadder(closedTrades, buffer),
    decisions: state.recentDecisions.slice(-10).reverse(),
    insights: insights.latest(),
  });
});

app.get("/dashboard", (_req, res) => {
  res.type("html").send(`<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<title>B.T.M. Command Center</title>
<script src="https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.js"></script>
<style>
body{font-family:-apple-system,system-ui,sans-serif;background:#0d1117;color:#e6edf3;margin:0;padding:20px}
h1{font-size:18px;margin:0 0 16px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.pill{font-size:11px;padding:4px 10px;border-radius:20px;font-weight:600}
.on{background:#1f6f4a;color:#fff}.off{background:#8b2e2e;color:#fff}
.btn{font-size:12px;padding:6px 14px;border-radius:8px;border:1px solid #30363d;background:#21262d;color:#e6edf3;cursor:pointer}
.btn.danger{background:#8b2e2e;border-color:#a23535}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:16px}
.card{background:#161b22;border:1px solid #21262d;border-radius:10px;padding:14px}
.card .l{font-size:11px;color:#8b949e;margin-bottom:4px}.card .v{font-size:20px;font-weight:600}
.g{color:#3fb950}.r{color:#f85149}.section{margin-bottom:18px}
h2{font-size:13px;color:#8b949e;text-transform:uppercase;letter-spacing:.06em;margin:0 0 8px}
table{width:100%;border-collapse:collapse;font-size:12px}
th{color:#8b949e;text-align:left;padding:6px 8px;border-bottom:1px solid #21262d;font-weight:500}
td{padding:6px 8px;border-bottom:1px solid #1b2129}
.grade{font-weight:700;padding:1px 8px;border-radius:4px}
.gA{background:#1f6f4a}.gB{background:#2d5f8a}.gC{background:#7a6520}.gD{background:#8a4a1f}.gF{background:#8b2e2e}
.ins{padding:10px 12px;border-radius:8px;margin-bottom:8px;font-size:13px;border-left:3px solid}
.iCRITICAL{background:#2d1517;border-color:#f85149}
.iWARNING{background:#2b2111;border-color:#d29922}
.iINFO{background:#11202d;border-color:#388bfd}
canvas{background:#161b22;border-radius:10px;padding:8px}
</style></head><body>
<h1>B.T.M. COMMAND CENTER <span id="ks" class="pill on">LIVE</span>
<button class="btn danger" onclick="brake(true)">KILL SWITCH</button>
<button class="btn" onclick="brake(false)">RESUME</button>
<span id="day" style="font-size:12px;color:#8b949e"></span></h1>
<div class="section"><h2>Live findings — the system learning in real time</h2><div id="insights"></div></div>
<div class="grid" id="cards"></div>
<div class="section"><h2>Equity curve</h2><canvas id="eq" height="90"></canvas></div>
<div class="grid">
  <div class="card"><div class="l">Buy/hold same period</div><div class="v" id="bh">—</div></div>
  <div class="card"><div class="l">Edge vs buy/hold</div><div class="v g" id="edge">—</div></div>
  <div class="card"><div class="l">P(pass eval, 15d)</div><div class="v" id="ppass">—</div></div>
  <div class="card"><div class="l">P(hit floor, 15d)</div><div class="v" id="pfloor">—</div></div>
  <div class="card"><div class="l">Contracts cleared</div><div class="v" id="size">—</div></div>
</div>
<div class="section"><h2>Trade intelligence — why in, why out, grade</h2>
<table><thead><tr><th>Time</th><th>Dir</th><th>Why in</th><th>Why out</th><th>P&L</th><th>Grade</th></tr></thead><tbody id="rows"></tbody></table></div>
<div class="section"><h2>Gate decisions</h2><table><tbody id="dec"></tbody></table></div>
<script>
let chart;
async function brake(on){
  const s = prompt('Webhook secret to confirm:');
  if(!s) return;
  await fetch(on?'/admin/kill':'/admin/resume',{method:'POST',headers:{'x-secret':s}});
  tick();
}
async function tick(){
  const d = await (await fetch('/api/summary')).json();
  document.getElementById('ks').className = 'pill ' + (d.status.killSwitch?'off':'on');
  document.getElementById('ks').textContent = d.status.killSwitch?'HALTED':'LIVE';
  document.getElementById('day').textContent = d.status.day + ' · entries ' + d.status.entriesToday + '/8 · open ' + d.status.openPositions;
  document.getElementById('insights').innerHTML = (d.insights&&d.insights.length)?
    d.insights.map(i=>'<div class="ins i'+i.severity+'"><b>'+i.type+'</b> · '+i.ts.slice(5,16).replace('T',' ')+'<br>'+i.message+'</div>').join('')
    :'<div class="ins iINFO">No findings yet — engine is watching every trade.</div>';
  const t=d.today, a=d.allTime;
  document.getElementById('cards').innerHTML = [
    ['Today P&L', t? '$'+t.netPnl.toLocaleString():'$0', t&&t.netPnl<0?'r':'g'],
    ['Today trades', t? t.n:0,''],
    ['All-time net', a? '$'+a.netPnl.toLocaleString():'—', a&&a.netPnl<0?'r':'g'],
    ['Win rate', a? a.winRate+'%':'—',''],
    ['Profit factor', a? (a.profitFactor??'—'):'—',''],
    ['Avg process grade', a? a.avgGrade:'—',''],
  ].map(c=>'<div class="card"><div class="l">'+c[0]+'</div><div class="v '+c[2]+'">'+c[1]+'</div></div>').join('');
  if(d.benchmark){document.getElementById('bh').textContent='$'+d.benchmark.buyHold.toLocaleString();
    document.getElementById('edge').textContent='$'+d.benchmark.edge.toLocaleString();}
  if(d.monteCarlo.ready){document.getElementById('ppass').textContent=d.monteCarlo.pPassEval15d+'%';
    document.getElementById('pfloor').textContent=d.monteCarlo.pHitFloor15d+'%';}
  else{document.getElementById('ppass').textContent='need '+d.monteCarlo.need+' more trades';}
  document.getElementById('size').textContent=d.sizing.recommended+' / 15';
  document.getElementById('rows').innerHTML=(d.recentTrades||[]).map(t=>
    '<tr><td>'+(t.exitTs||'').slice(5,16).replace('T',' ')+'</td><td>'+(t.dir||'')+'</td><td>'+((t.entry||{}).reason||'—')+
    '</td><td>'+(t.exitReason||'—')+'</td><td class="'+(t.pnl>=0?'g':'r')+'">$'+(t.pnl||0).toLocaleString()+
    '</td><td><span class="grade g'+(t.rating?t.rating.grade:'F')+'">'+(t.rating?t.rating.grade:'?')+' '+(t.rating?t.rating.score:'')+'</span></td></tr>').join('');
  document.getElementById('dec').innerHTML=(d.decisions||[]).map(x=>
    '<tr><td>'+x.ts.slice(5,19).replace('T',' ')+'</td><td>'+x.result+'</td><td>'+(x.gate||x.reason||'')+'</td></tr>').join('');
  const labels=d.equityCurve.map(p=>p.ts?p.ts.slice(5,10):''), data=d.equityCurve.map(p=>p.equity);
  if(!chart){chart=new Chart(document.getElementById('eq'),{type:'line',
    data:{labels,datasets:[{data,borderColor:'#3fb950',pointRadius:0,tension:.2,fill:false,borderWidth:2}]},
    options:{plugins:{legend:{display:false}},scales:{x:{ticks:{color:'#8b949e',maxTicksLimit:10},grid:{color:'#21262d'}},y:{ticks:{color:'#8b949e'},grid:{color:'#21262d'}}}}});}
  else{chart.data.labels=labels;chart.data.datasets[0].data=data;chart.update('none');}
}
tick(); setInterval(tick,5000);
</script></body></html>`);
});

app.get("/health", (_req, res) => { rollDay(); res.json({ ok: true, killSwitch: state.killSwitch, entriesToday: state.entriesToday, closedTrades: closedTrades.length }); });

app.listen(CONFIG.PORT, () => {
  console.log("B.T.M. COMMAND CENTER on :" + CONFIG.PORT);
  console.log("Dashboard: /dashboard | Entry gate: /webhook/entry | Log mirror: /webhook/log");
});
