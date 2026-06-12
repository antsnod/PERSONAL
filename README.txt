B.T.M. COMMAND CENTER — DEPLOY GUIDE

FILES:
  mission_control.js  - the server (gate + dashboard + trade memory)
  insights.js         - live learning engine (auto-loaded)
  baseline.json       - what "normal" looks like (update after sim week)
  package.json        - tells the host how to run it

DEPLOY (Render.com, ~15 minutes, no coding):
  1. github.com -> create free account -> New repository
     -> name it btm-command-center -> Create
  2. Click "uploading an existing file" -> drag all 4 files -> Commit
  3. render.com -> sign in with GitHub -> New -> Web Service
     -> pick the btm-command-center repo
  4. Settings: Runtime Node, Build: npm install, Start: npm start
     PLAN: pick Starter (paid). The free tier SLEEPS when idle and a
     sleeping server misses entry webhooks. This box guards a $150K
     account - pay the few dollars.
  5. Environment tab -> add:
       WEBHOOK_SECRET   = invent a long random string
                          (same string goes in the Pine "Webhook Secret" input)
       TRADERSPOST_URL  = your strategy webhook URL from TradersPost
     (skip ANTHROPIC_API_KEY for week one - deterministic mode)
  6. Deploy. You get https://YOUR-APP.onrender.com

WIRE TRADINGVIEW (3 alerts on the V8.2 strategy):
  A. ENTRIES -> webhook URL: https://YOUR-APP.onrender.com/webhook/entry
     message: {{strategy.order.alert_message}}
  B. EXITS   -> your TradersPost webhook URL (DIRECT - never the server)
  C. ALL ORDER FILLS -> https://YOUR-APP.onrender.com/webhook/log
     message: {{strategy.order.alert_message}}

YOUR COMMAND CENTER:
  https://YOUR-APP.onrender.com/dashboard
  -> open on your phone -> Share -> Add to Home Screen
  KILL SWITCH and RESUME buttons are on the dashboard (asks for your secret).

WEEK ONE: run on TradersPost paper trading. Then export the TradingView
CSV, bring it + the dashboard data back to Claude, set the real baseline.
