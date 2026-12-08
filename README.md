# BTC 15-min Signals (Kalshi KXBTC15M)
Signals-only dashboard. **No trading, no Kalshi login/API key.** Informational, not financial advice.
- `index.html` + `app.js` + `model.js`: static site (TradingView lightweight-charts, Coinbase WebSocket in the browser).
- `server/`: small always-on helper (outbound HTTPS only) that reads Kalshi's public market data (Kalshi blocks browser CORS), logs signals, settles them, and force-pushes the latest state every ~4s to the single-commit `data` branch as immutable per-slot files (`s/<slot>.json`), which the page reads via raw.githubusercontent.com (that CDN caches by path for ~5 min, hence unique files).
