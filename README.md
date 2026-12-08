# BTC 15-min Signals (Kalshi KXBTC15M)
Signals-only dashboard. **No trading, no Kalshi login/API key.** Informational, not financial advice.
- `index.html` + `app.js` + `model.js`: static site (TradingView lightweight-charts, Coinbase WebSocket in the browser).
- `server/`: tiny relay on a box that proxies Kalshi's public market data (Kalshi blocks browser CORS), logs signals and settles them. `endpoint.json` holds the relay URL; `snapshot.json` is a stale fallback.
