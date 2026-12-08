# BTC 15-min Signals (Kalshi KXBTC15M)
Signals-only dashboard. **No trading, no Kalshi login/API key.** Informational, not financial advice.
- `index.html` + `app.js` + `model.js`: static site (TradingView lightweight-charts, Coinbase WebSocket in the browser).
- `server/`: small always-on helper (outbound HTTPS only) that reads Kalshi's public market data (Kalshi blocks browser CORS), logs signals, settles them, and force-pushes the latest state every ~4s to the single-commit `data` branch as immutable per-slot files (`s/<slot>.json`), which the page reads via raw.githubusercontent.com (that CDN caches by path for ~5 min, hence unique files).

## Odds transport & reliability (Dec 8)
Root cause of recurring "odds offline": the box VM is periodically frozen for ~2-5 minutes (dmesg: "random: crng reseeded due to virtual machine fork"; diag logs show every box process stalled at once: a 272s Kalshi poll cycle, a 271s publish gap, even an independent probe's 12s timeout firing 4.5 min late). While frozen, the relay + publisher cannot refresh odds.
Fixes: (1) the page reads Kalshi's public API *directly from the browser* (through the keyless CORS-enabled r.jina.ai reader) whenever the relay's odds are >12s old, so a frozen box no longer takes odds offline; (2) every browser fetch has a hard timeout and the pollers cannot be blocked by a hung request; wake/online/visibility handlers re-poll; last-resort auto-reload after 2 min stale; (3) server: per-cycle diagnostics (diag/*.jsonl), hard deadlines, ticker-based market fallback; supervisor+watchdog in run.sh.
