// Signals-only backend. PUBLIC read endpoints only. No Kalshi login/API key, NO orders of any kind.
// Role: (1) relay Kalshi public market data to the browser with CORS (Kalshi blocks browser CORS),
//       (2) log signals + settle them for the history/accuracy table.
const fs = require('fs'), http = require('http'), path = require('path');
const M = require('../model.js'), Guide = require('../guide.js');
const K = 'https://api.elections.kalshi.com/trade-api/v2', SERIES = 'KXBTC15M', PORT = +process.env.PORT || 8799;
const HIST = path.join(__dirname, 'history.json');
const log = m => console.log(new Date().toISOString(), m);
const j = async u => { const r = await fetch(u, { headers: { 'User-Agent': 'btc15-signals/1.0' }, signal: AbortSignal.timeout(12000) }); if (!r.ok) throw new Error(u + ' ' + r.status); return r.json(); };

let H = fs.existsSync(HIST) ? JSON.parse(fs.readFileSync(HIST)) : { entries: [] };
const saveH = () => { H.entries = H.entries.slice(0, 300); fs.writeFileSync(HIST, JSON.stringify(H)); };
const S = { market: null, kalshiAt: 0, spot: null, sigma: null, closes: [], trades: [] };

// ---- Coinbase trade stream (taker-side pressure for the logged reasons) ----
function ws() {
  const w = new WebSocket('wss://ws-feed.exchange.coinbase.com');
  w.onopen = () => w.send(JSON.stringify({ type: 'subscribe', product_ids: ['BTC-USD'], channels: ['matches'] }));
  w.onmessage = e => { const m = JSON.parse(e.data); if (m.type === 'match' || m.type === 'last_match') {
    const t = Date.parse(m.time), sz = +m.size, px = +m.price; S.spot = px;
    S.trades.push([t, m.side === 'buy' ? 0 : sz, m.side === 'buy' ? sz : 0]); // maker 'buy' => taker SOLD
    const cut = Date.now() - 120e3; while (S.trades.length && S.trades[0][0] < cut) S.trades.shift(); } };
  w.onclose = () => setTimeout(ws, 2000); w.onerror = () => { try { w.close() } catch (e) {} };
}
const pressureW = ms => { const c = Date.now() - ms; let b = 0, s = 0; for (const t of S.trades) if (t[0] >= c) { s += t[1]; b += t[2]; } return b + s > 0 ? b / (b + s) : null; };
const pressure = () => { const c = Date.now() - 60e3; let b = 0, s = 0; for (const t of S.trades) if (t[0] >= c) { s += t[1]; b += t[2]; } return b + s > 0 ? b / (b + s) : null; };

async function pollCandles() {
  try { const c = await j('https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60'); // newest first
    S.closes = c.slice(0, 90).reverse().map(x => x[4]); S.sigma = M.vol1m(S.closes); } catch (e) { log('candles ' + e.message); }
}
async function pollKalshi() {
  try {
    const ms = (await j(`${K}/markets?series_ticker=${SERIES}&status=open`)).markets.sort((a, b) => a.close_time < b.close_time ? -1 : 1);
    const m = ms.find(x => Date.parse(x.close_time) > Date.now()) || null;
    if (m) S.market = { ticker: m.ticker, strike: m.floor_strike || null, open: m.open_time, close: m.close_time,
      yesBid: +m.yes_bid_dollars, yesAsk: +m.yes_ask_dollars, noBid: +m.no_bid_dollars, noAsk: +m.no_ask_dollars,
      last: +m.last_price_dollars, volume: +m.volume_fp, oi: +m.open_interest_fp, title: m.title };
    S.kalshiAt = Date.now();
  } catch (e) { log('kalshi ' + e.message); }
}
function currentSignal() {
  const m = S.market; if (!m) return null;
  return M.signal({ spot: S.spot, strike: m.strike, minsLeft: (Date.parse(m.close) - Date.now()) / 60e3, sigma: S.sigma,
    yesAsk: m.yesAsk, noAsk: m.noAsk, pressure: pressure() });
}
const GG = Guide.create();
function guideTick() {
  const m = S.market; if (!m || !m.strike || S.spot == null || S.sigma == null) return;
  const left = (Date.parse(m.close) - Date.now()) / 60e3; if (left <= 0) return;
  if (Date.now() - S.kalshiAt > 30000) return;
  const sg = M.signal({ spot: S.spot, strike: m.strike, minsLeft: left, sigma: S.sigma, yesAsk: m.yesAsk, noAsk: m.noAsk, pressure: pressureW(30e3) });
  const n0 = GG.log.length, t0 = GG.ticker;
  Guide.step(GG, { ticker: m.ticker, now: Date.now(), sg, left, liveBuy: pressureW(10e3), yesBid: m.yesBid, yesAsk: m.yesAsk, noBid: m.noBid, noAsk: m.noAsk, fresh: true });
  let e = H.entries.find(x => x.ticker === m.ticker);
  if (!e) {
    if (!GG.log.length) return;
    e = { ticker: m.ticker, time: new Date().toISOString(), close: m.close, strike: m.strike, spot: S.spot, call: 'NO EDGE', conf: null, reason: 'no directional call logged', yesAsk: m.yesAsk, noAsk: m.noAsk, kalshiFav: m.yesAsk >= m.noAsk ? 'UP' : 'DOWN', minsLeft: +left.toFixed(2), result: null };
    H.entries.unshift(e);
  }
  const fresh = GG.ticker === t0 ? GG.log.slice(n0) : GG.log;
  if (fresh.length) {
    e.guide = e.guide || [];
    for (const x of fresh) e.guide.push({ t: new Date(x.t).toISOString(), state: x.state, reason: x.reason });
    if (GG.locked) { e.locked = GG.locked; e.lockedAt = e.lockedAt || new Date().toISOString(); }
    if (fresh.some(x => x.state === 'LOCK LOST')) e.lockLost = true;
    if (GG.entered && !e.entered) { e.entered = GG.entered; e.entryPrice = GG.entryPrice; }
    if (GG.exited) e.exited = true;
    saveH();
  }
}
const logged = () => H.entries.find.bind(H.entries);
function logger() {
  const m = S.market; if (!m || !m.strike || S.spot == null || S.sigma == null) return;
  const sig = currentSignal(), left = (Date.parse(m.close) - Date.now()) / 60e3;
  let e = H.entries.find(x => x.ticker === m.ticker);
  if (!e && left > 0.75 && (sig.call === 'UP' || sig.call === 'DOWN')) {
    e = { ticker: m.ticker, time: new Date().toISOString(), close: m.close, strike: m.strike, spot: S.spot, call: sig.call,
      conf: +sig.conf.toFixed(3), reason: sig.reason, yesAsk: m.yesAsk, noAsk: m.noAsk, kalshiFav: m.yesAsk >= m.noAsk ? 'UP' : 'DOWN', minsLeft: +left.toFixed(2), result: null };
    H.entries.unshift(e); saveH(); log('CALL ' + e.call + ' ' + e.ticker + ' ' + e.reason);
  } else if (!e && left <= 0.75 && left > 0) {
    e = { ticker: m.ticker, time: new Date().toISOString(), close: m.close, strike: m.strike, spot: S.spot, call: sig.call === 'COIN FLIP' ? 'COIN FLIP' : 'NO EDGE', conf: null,
      reason: sig.reason, yesAsk: m.yesAsk, noAsk: m.noAsk, kalshiFav: m.yesAsk >= m.noAsk ? 'UP' : 'DOWN', minsLeft: +left.toFixed(2), result: null };
    H.entries.unshift(e); saveH();
  }
}
async function settle() {
  for (const e of H.entries) {
    if (e.result || Date.now() < Date.parse(e.close) + 20e3) continue;
    try { const r = (await j(`${K}/markets/${e.ticker}`)).market; if (r.result === 'yes' || r.result === 'no') {
      e.result = r.result === 'yes' ? 'UP' : 'DOWN'; e.settleValue = r.expiration_value || null;
      e.correct = (e.call !== 'UP' && e.call !== 'DOWN') ? null : e.call === e.result;
      if (e.locked) e.lockCorrect = e.locked === e.result; saveH(); log('SETTLED ' + e.ticker + ' ' + e.result + ' call=' + e.call); } } catch (err) { log('settle ' + err.message); }
  }
}
function stats() {
  const c = H.entries.filter(e => (e.call === 'UP' || e.call === 'DOWN') && e.result), n = c.length, ok = c.filter(e => e.correct).length;
  const fav = c.filter(e => e.kalshiFav === e.result).length;
  return { settledCalls: n, correct: ok, accuracy: n ? ok / n : null, kalshiFavAccuracy: n ? fav / n : null,
    locks: (() => { const l = H.entries.filter(e => e.locked && e.result); return { n: l.length, ok: l.filter(e => e.lockCorrect).length }; })(),
    pendingCalls: H.entries.filter(e => (e.call === 'UP' || e.call === 'DOWN') && !e.result).length, noEdgeMarkets: H.entries.filter(e => e.call === 'NO EDGE').length, coinFlipMarkets: H.entries.filter(e => e.call === 'COIN FLIP').length };
}
const state = () => ({ serverTime: Date.now(), kalshiAt: S.kalshiAt, market: S.market, spot: S.spot, sigma: S.sigma, signal: currentSignal(),
  history: H.entries.slice(0, 60), stats: stats() });
module.exports = { state };

if (require.main === module) {
  http.createServer((q, r) => {
    const h = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', 'Content-Type': 'application/json' };
    if (q.method === 'OPTIONS') { r.writeHead(204, { ...h, 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': '*' }); return r.end(); }
    if (q.url.startsWith('/api/state')) { r.writeHead(200, h); return r.end(JSON.stringify(state())); }
    if (q.url.startsWith('/health')) { r.writeHead(200, h); return r.end('{"ok":true}'); }
    r.writeHead(404, h); r.end('{}');
  }).listen(PORT, '127.0.0.1', () => log('signals server on ' + PORT));
  ws(); pollCandles();
  setInterval(guideTick, 1000); setInterval(pollCandles, 30e3);
  (async function l() { await pollKalshi(); logger(); setTimeout(l, 3000); })();
  setInterval(() => { logger(); settle(); }, 5000);
}
