// Signals-only backend. PUBLIC read endpoints only. No Kalshi login/API key, NO orders of any kind.
// Role: (1) relay Kalshi public market data to the browser with CORS (Kalshi blocks browser CORS),
//       (2) log signals + settle them for the history/accuracy table.
const fs = require('fs'), http = require('http'), path = require('path');
const M = require('../model.js'), Guide = require('../guide.js'), Confluence = require('../confluence.js'), CI = require('../confl_inputs.js');
const K = 'https://api.elections.kalshi.com/trade-api/v2', SERIES = 'KXBTC15M', PORT = +process.env.PORT || 8799;
const HIST = path.join(__dirname, 'history.json');
const log = m => console.log(new Date().toISOString(), m);
const j = async u => { const r = await fetch(u, { headers: { 'User-Agent': 'btc15-signals/1.0' }, signal: AbortSignal.timeout(12000) }); if (!r.ok) throw new Error(u + ' ' + r.status); return r.json(); };

let H = fs.existsSync(HIST) ? JSON.parse(fs.readFileSync(HIST)) : { entries: [] };
const saveH = () => { H.entries = H.entries.slice(0, 300); fs.writeFileSync(HIST, JSON.stringify(H)); };
const S = { market: null, kalshiAt: 0, spot: null, sigma: null, closes: [], trades: [], c1: [], book: null, bookAt: 0 };

// ---- Coinbase trade stream (taker-side pressure for the logged reasons) ----
function ws() {
  const w = new WebSocket('wss://ws-feed.exchange.coinbase.com');
  w.onopen = () => w.send(JSON.stringify({ type: 'subscribe', product_ids: ['BTC-USD'], channels: ['matches'] }));
  w.onmessage = e => { const m = JSON.parse(e.data); if (m.type === 'match' || m.type === 'last_match') {
    const t = Date.parse(m.time), sz = +m.size, px = +m.price; S.spot = px;
    S.trades.push([t, m.side === 'buy' ? 0 : sz, m.side === 'buy' ? sz : 0, px]); // maker 'buy' => taker SOLD
    const cut = Date.now() - 240e3; while (S.trades.length && S.trades[0][0] < cut) S.trades.shift(); } };
  w.onclose = () => setTimeout(ws, 2000); w.onerror = () => { try { w.close() } catch (e) {} };
}
const pressureW = ms => { const c = Date.now() - ms; let b = 0, s = 0; for (const t of S.trades) if (t[0] >= c) { s += t[1]; b += t[2]; } return b + s > 0 ? b / (b + s) : null; };
const pressure = () => { const c = Date.now() - 60e3; let b = 0, s = 0; for (const t of S.trades) if (t[0] >= c) { s += t[1]; b += t[2]; } return b + s > 0 ? b / (b + s) : null; };

async function pollCandles() {
  try { const c = await j('https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60'); // newest first
    S.closes = c.slice(0, 90).reverse().map(x => x[4]); S.c1 = c.slice(0, 90).reverse().map(x => ({ t: x[0], l: x[1], h: x[2], o: x[3], c: x[4] })); S.sigma = M.vol1m(S.closes); } catch (e) { log('candles ' + e.message); }
}
async function pollBook() {
  try { const b = await j('https://api.exchange.coinbase.com/products/BTC-USD/book?level=2');
    if (S.spot) { const lo = S.spot * 0.999, hi = S.spot * 1.001; let bd = 0, ak = 0;
      for (const [p, q] of b.bids) if (+p >= lo) bd += +q; for (const [p, q] of b.asks) if (+p <= hi) ak += +q;
      S.book = bd + ak > 0 ? bd / (bd + ak) : null; S.bookAt = Date.now(); }
  } catch (e) { log('book ' + e.message); }
}
const MK_CACHE = path.join(__dirname, 'market_cache.json');
try { const c = JSON.parse(fs.readFileSync(MK_CACHE, 'utf8')); if (c && c.market) { S.market = c.market; S.nextMarket = c.nextMarket || null; } } catch (e) {}
const mkView = m => ({ ticker: m.ticker, strike: m.floor_strike || null, open: m.open_time, close: m.close_time,
  yesBid: +m.yes_bid_dollars, yesAsk: +m.yes_ask_dollars, noBid: +m.no_bid_dollars, noAsk: +m.no_ask_dollars,
  last: +m.last_price_dollars, volume: +m.volume_fp, oi: +m.open_interest_fp, title: m.title, status: m.status });
const MET = fs.createWriteStream(path.join(__dirname, '..', 'diag', 'srv.jsonl'), { flags: 'a' });
const M_ = o => MET.write(JSON.stringify({ t: Date.now(), ...o }) + '\n');
// hard deadline independent of AbortSignal (guards against any hang in DNS/TLS/body read)
const withDeadline = (p, ms, what) => Promise.race([p, new Promise((_, rj) => setTimeout(() => rj(new Error(what + ' hard deadline ' + ms + 'ms')), ms))]);
const etTicker = closeMs => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: '2-digit', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(closeMs)).map(x => [x.type, x.value])); return `${SERIES}-${p.year}${p.month.toUpperCase()}${p.day}${p.hour}${p.minute}-${p.minute}`; };
let kPolling = false;
async function pollKalshi() {
  if (kPolling) return; kPolling = true;
  const t0 = Date.now(); let n = null, err = null, used = 'open';
  try {
    let ms = [];
    try { ms = (await withDeadline(j(`${K}/markets?series_ticker=${SERIES}&status=open&limit=100`), 9000, 'kalshi open')).markets || []; n = ms.length; } catch (e) { err = e.message; log('kalshi open ' + e.message); }
    if (!ms.length) { used = 'all'; try { ms = ((await withDeadline(j(`${K}/markets?series_ticker=${SERIES}&limit=200`), 9000, 'kalshi all')).markets || []).filter(x => ['active', 'open'].includes(x.status)); } catch (e) { err = (err ? err + ' | ' : '') + e.message; log('kalshi all ' + e.message); } }
    let now = Date.now();
    ms = ms.filter(x => x.close_time && Date.parse(x.close_time) > now).sort((a, b) => Date.parse(a.close_time) - Date.parse(b.close_time));
    if (!ms.length) { // 3rd fallback: fetch the current round directly by its deterministic ticker (ET close time)
      used = 'ticker';
      const c0 = Math.ceil((Date.now() + 1000) / 900000) * 900000;
      for (const c of [c0, c0 + 900000]) { try { const r = (await withDeadline(j(`${K}/markets/${etTicker(c)}`), 8000, 'kalshi ticker')).market; if (r && r.close_time && (['active', 'open'].includes(r.status) || (r.status === 'initialized' && Date.parse(r.open_time) <= Date.now() + 1500))) ms.push(r); } catch (e) { err = (err ? err + ' | ' : '') + 'ticker ' + e.message; }
        if (ms.some(x => Date.parse(x.open_time) <= Date.now() && Date.now() < Date.parse(x.close_time))) break; }
      now = Date.now();
    }
    const cur = ms.find(x => Date.parse(x.open_time) <= now && now < Date.parse(x.close_time));
    const m = cur || ms[0] || null;
    if (m) {
      S.market = mkView(m);
      const nx = ms.find(x => Date.parse(x.open_time) >= Date.parse(m.close_time));
      S.nextMarket = nx ? mkView(nx) : (S.nextMarket && Date.parse(S.nextMarket.open) >= Date.parse(m.close_time) ? S.nextMarket : null);
      S.kalshiAt = now;
      try { fs.writeFileSync(MK_CACHE, JSON.stringify({ market: S.market, nextMarket: S.nextMarket })); } catch (e) {}
    } else if (S.market && Date.parse(S.market.close) <= now && S.nextMarket && Date.parse(S.nextMarket.open) <= now && now < Date.parse(S.nextMarket.close)) {
      S.market = S.nextMarket; S.nextMarket = null; S.kalshiAt = now;
    }
    M_({ k: 'kalshi', ms: Date.now() - t0, n, used, found: !!m, err });
  } catch (e) { log('kalshi ' + e.message); M_({ k: 'kalshi', ms: Date.now() - t0, err: e.message }); }
  finally { kPolling = false; }
}
function currentSignal() {
  const m = S.market; if (!m) return null;
  return M.signal({ spot: S.spot, strike: m.strike, minsLeft: (Date.parse(m.close) - Date.now()) / 60e3, sigma: S.sigma,
    yesAsk: m.yesAsk, noAsk: m.noAsk, pressure: pressure() });
}
const GG_FILE = path.join(__dirname, 'guide_state.json');
let GG = Guide.create();
try { const g = JSON.parse(fs.readFileSync(GG_FILE, 'utf8')); if (g && g.ticker) GG = Object.assign(Guide.create(), g); } catch (e) {}
let ggSaved = '';
setInterval(() => { try { const j = JSON.stringify(GG); if (j !== ggSaved) { fs.writeFileSync(GG_FILE, j); ggSaved = j; } } catch (e) {} }, 2000);
process.on('uncaughtException', e => { log('uncaughtException ' + (e && e.stack || e)); process.exit(1); });
process.on('unhandledRejection', e => { log('unhandledRejection ' + (e && e.stack || e)); });
const pressObj = () => ({ live: pressureW(10e3), m1: pressureW(60e3), m3: pressureW(180e3), book: S.book });
function c5FromTrades() { // 5s bars from stored trades [t, sell, buy, px]
  const m = new Map();
  for (const [t, , , px] of [...S.trades].sort((a, b) => a[0] - b[0])) { const k = Math.floor(t / 5000) * 5; let c = m.get(k); if (!c) m.set(k, c = { t: k, o: px, h: px, l: px, c: px }); c.h = Math.max(c.h, px); c.l = Math.min(c.l, px); c.c = px; }
  return [...m.values()];
}
function serverConfluence(m, sg) {
  const c1 = S.c1; if (c1.length < 25 || !m.strike || !S.spot) return { call: null, factors: null };
  const z = CI.zones1m(c1, S.spot);
  return Confluence.evaluate({ c1, c5: c5FromTrades(), strike: m.strike, spot: S.spot, atr1m: z.atr, p: pressObj(), zones: { demand: z.demand, supply: z.supply },
    model: { pUp: sg.pUp, yesAsk: m.yesAsk, noAsk: m.noAsk } });
}
function serverLock(m, sg) {
  const c1 = S.c1; if (c1.length < 25 || !m.strike || !S.spot || sg.pUpRaw == null) return null;
  const z = CI.zones1m(c1, S.spot);
  return Confluence.lockCheck({ c1, strike: m.strike, spot: S.spot, p: pressObj(), zones: { demand: z.demand, supply: z.supply, atr: z.atr }, pUpRaw: sg.pUpRaw, z: sg.z, flipChance: sg.flipChance, flipWarn: sg.flipWarn && sg.call !== "COIN FLIP" ? sg.flipWarn : null });
}
function guideTick() {
  const m = S.market; if (!m || !m.strike || S.spot == null || S.sigma == null) return;
  const left = (Date.parse(m.close) - Date.now()) / 60e3; if (left <= 0) return;
  if (Date.now() - S.kalshiAt > 30000) return;
  const sg = M.signal({ spot: S.spot, strike: m.strike, minsLeft: left, sigma: S.sigma, yesAsk: m.yesAsk, noAsk: m.noAsk, pressure: pressureW(30e3) });
  const n0 = GG.log.length, t0 = GG.ticker;
  const cf = serverConfluence(m, sg);
  const ex = GG.entered ? Confluence.exitSignals({ p: pressObj(), c1: S.c1 }, GG.entered) : {};
  const gvR = Guide.step(GG, { ticker: m.ticker, now: Date.now(), sg, left, liveBuy: pressureW(10e3), yesBid: m.yesBid, yesAsk: m.yesAsk, noBid: m.noBid, noAsk: m.noAsk, fresh: true,
    confluenceCall: cf.call, confluenceReason: cf.call === 'UP' ? cf.reasonUp : cf.call === 'DOWN' ? cf.reasonDn : '', pressureFlip: ex.pressureFlip, chartBreak: ex.chartBreak, lockChk: serverLock(m, sg) });
  S.cf = cf;
  let e = H.entries.find(x => x.ticker === m.ticker);
  if (!e) {   // every round gets a history entry so each round has a lock status (locked / no lock)
    e = { ticker: m.ticker, time: new Date().toISOString(), close: m.close, strike: m.strike, spot: S.spot, call: 'NO EDGE', conf: null, reason: 'no directional call logged', yesAsk: m.yesAsk, noAsk: m.noAsk, kalshiFav: m.yesAsk >= m.noAsk ? 'UP' : 'DOWN', minsLeft: +left.toFixed(2), result: null };
    H.entries.unshift(e);
  }
  const lkg = serverLock(m, sg);
  if (e.gradeV !== 3) { delete e.gradeScore; delete e.grade; delete e.gradeSide; e.gradeV = 3; }
  if (lkg && lkg.score != null && (!e.gradeScore || lkg.score > e.gradeScore)) { e.gradeScore = +lkg.score.toFixed(3); e.grade = lkg.grade; e.gradeSide = lkg.leader; }
  const nearlySide = gvR && gvR.nearly && gvR.lockChk ? gvR.lockChk.leader : null;
  if (!e && nearlySide) { e = { ticker: m.ticker, time: new Date().toISOString(), close: m.close, strike: m.strike, spot: S.spot, call: 'NO EDGE', conf: null, reason: 'no directional call logged', yesAsk: m.yesAsk, noAsk: m.noAsk, kalshiFav: m.yesAsk >= m.noAsk ? 'UP' : 'DOWN', result: null }; H.entries.unshift(e); }
  if (e && nearlySide && !e.nearly) { e.nearly = nearlySide; e.nearlyMissing = gvR.lockChk.missing; saveH(); }
  const fresh = GG.ticker === t0 ? GG.log.slice(n0) : GG.log;
  if (fresh.length) {
    e.guide = e.guide || [];
    for (const x of fresh) e.guide.push({ t: new Date(x.t).toISOString(), state: x.state, reason: x.reason });
    if (GG.locked) { e.locked = GG.locked; e.lockedAt = e.lockedAt || new Date().toISOString(); }
    if (GG.locked && e.lockConf == null && GG.lockConf != null) e.lockConf = +GG.lockConf.toFixed(3);
    if (GG.locked && !e.lockRule) e.lockRule = 'lock-v2-95';
    if (fresh.some(x => x.state === 'LOCK LOST')) e.lockLost = true;
    if (GG.entered && !e.entered) { e.entered = GG.entered; e.entryPrice = GG.entryPrice; e.rule = 'confluence-v1';
      if (S.cf) { const c = GG.entered === 'UP' ? S.cf.confUp : S.cf.confDn; e.entryConf = c != null ? +c.toFixed(3) : null; e.entryConfLabel = GG.entered === 'UP' ? S.cf.labelUp : S.cf.labelDn; } }
    if (GG.exited) e.exited = true;
    saveH();
  }
}
const logged = () => H.entries.find.bind(H.entries);
function logger() {
  const m = S.market; if (!m || !m.strike || S.spot == null || S.sigma == null) return;
  const sig = currentSignal(), left = (Date.parse(m.close) - Date.now()) / 60e3;
  let e = H.entries.find(x => x.ticker === m.ticker);
  const held = GG.entered != null;           // guide confirmed a confluence ENTER (held 5s)
  const base = (extra) => ({ ticker: m.ticker, time: new Date().toISOString(), close: m.close, strike: m.strike, spot: S.spot,
      yesAsk: m.yesAsk, noAsk: m.noAsk, kalshiFav: m.yesAsk >= m.noAsk ? 'UP' : 'DOWN', minsLeft: +left.toFixed(2), result: null, rule: 'confluence-v1', ...extra });
  if (!e && held) {
    const r = S.cf ? (GG.entered === 'UP' ? S.cf.reasonUp : S.cf.reasonDn) : '';
    e = base({ call: GG.entered, conf: null, reason: r }); H.entries.unshift(e); saveH(); log('CALL ' + e.call + ' ' + e.ticker + ' ' + r);
  } else if (!e && left <= 0.75 && left > 0) {
    e = base({ call: sig.call === 'COIN FLIP' ? 'COIN FLIP' : 'NO EDGE', conf: null, reason: sig.reason }); H.entries.unshift(e); saveH();
  }
  if (e && held && !['UP', 'DOWN'].includes(e.call)) { e.call = GG.entered; e.rule = 'confluence-v1'; saveH(); }
}
async function settle() {
  for (const e of H.entries) {
    if (e.result || Date.now() < Date.parse(e.close) + 20e3) continue;
    try { const r = (await j(`${K}/markets/${e.ticker}`)).market; if (r.result === 'yes' || r.result === 'no') {
      e.result = r.result === 'yes' ? 'UP' : 'DOWN'; e.settleValue = r.expiration_value || null;
      e.correct = (e.call !== 'UP' && e.call !== 'DOWN') ? null : e.call === e.result;
      if (e.locked) e.lockCorrect = e.locked === e.result; else e.noLock = true; saveH(); log('SETTLED ' + e.ticker + ' ' + e.result + ' call=' + e.call); } } catch (err) { log('settle ' + err.message); }
  }
}
function stats() {
  const c = H.entries.filter(e => (e.call === 'UP' || e.call === 'DOWN') && e.result), n = c.length, ok = c.filter(e => e.correct).length;
  const fav = c.filter(e => e.kalshiFav === e.result).length;
  return { settledCalls: n, correct: ok, accuracy: n ? ok / n : null, kalshiFavAccuracy: n ? fav / n : null,
    locks: (() => { const l = H.entries.filter(e => e.locked && e.result); return { n: l.length, ok: l.filter(e => e.lockCorrect).length }; })(),
    nearly: (() => { const l = H.entries.filter(e => e.nearly && !e.locked && e.result); return { n: l.length, ok: l.filter(e => e.nearly === e.result).length }; })(),
confBuckets: (() => { const b = { HIGH: [0, 0], MEDIUM: [0, 0], LOW: [0, 0] }; for (const e of H.entries) if (e.entered && e.result && e.entryConfLabel) { b[e.entryConfLabel][1]++; if (e.entered === e.result) b[e.entryConfLabel][0]++; } return b; })(),
    pendingCalls: H.entries.filter(e => (e.call === 'UP' || e.call === 'DOWN') && !e.result).length, noEdgeMarkets: H.entries.filter(e => e.call === 'NO EDGE').length, coinFlipMarkets: H.entries.filter(e => e.call === 'COIN FLIP').length };
}
const state = () => ({ serverTime: Date.now(), kalshiAt: S.kalshiAt, market: S.market, spot: S.spot, sigma: S.sigma, signal: currentSignal(),
  history: H.entries.slice(0, 60), stats: stats(), confluence: S.cf || null, nextMarket: S.nextMarket || null });
module.exports = { state };

if (require.main === module) {
  http.createServer((q, r) => {
    const h = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', 'Content-Type': 'application/json' };
    if (q.method === 'OPTIONS') { r.writeHead(204, { ...h, 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': '*' }); return r.end(); }
    if (q.url.startsWith('/api/state')) { r.writeHead(200, h); return r.end(JSON.stringify(state())); }
    if (q.url.startsWith('/health')) { r.writeHead(200, h); return r.end('{"ok":true}'); }
    r.writeHead(404, h); r.end('{}');
  }).listen(PORT, '127.0.0.1', () => log('signals server on ' + PORT));
  ws(); pollCandles(); pollBook(); setInterval(pollBook, 5000);
  setInterval(() => { try { guideTick(); } catch (e) { log('guideTick ' + (e && e.stack || e)); } }, 1000); setInterval(pollCandles, 30e3);
  let lastPollOk = Date.now(), pollLoopBeat = Date.now();
(async function l() {
  try { await pollKalshi(); if (S.kalshiAt && Date.now() - S.kalshiAt < 20000) lastPollOk = Date.now(); logger(); }
  catch (e) { log('poll loop ' + (e && e.stack || e)); }
  finally { pollLoopBeat = Date.now(); // poll every 1s from 20s before a round closes until the new round has a live strike (the rollover window), else every 3s
    const mm = S.market, nowT = Date.now(), cl = mm ? Date.parse(mm.close) : 0;
    const fast = !mm || cl - nowT < 20000 || !mm.strike || mm.yesAsk == null;
    setTimeout(l, fast ? 1000 : 3000); }
})();
// internal self-watchdog: if no successful Kalshi poll for 30s (or the poll loop stopped beating), exit so the supervisor restarts us
setInterval(() => {
  const a = (Date.now() - lastPollOk) / 1000, b = (Date.now() - pollLoopBeat) / 1000;
  if (a > 30 || b > 60) { log(`self-watchdog: no successful Kalshi poll for ${Math.round(a)}s (loop beat ${Math.round(b)}s), exiting`); process.exit(4); }
}, 5000);
  setInterval(() => { try { logger(); settle(); } catch (e) { log('logger ' + (e && e.stack || e)); } }, 5000);
}
