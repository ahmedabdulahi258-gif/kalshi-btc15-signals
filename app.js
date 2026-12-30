(() => {
'use strict';
const $ = id => document.getElementById(id);
const CB = 'https://api.exchange.coinbase.com', WS_URL = 'wss://ws-feed.exchange.coinbase.com';
const fmtP = x => x == null ? '—' : '$' + x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmt0 = x => '$' + Math.abs(x).toLocaleString('en-US', { maximumFractionDigits: 0 });
const pad = n => String(n).padStart(2, '0');
const hhmm = ms => { const d = new Date(ms); return (d.getHours() % 12 || 12) + ':' + pad(d.getMinutes()) + (d.getHours() < 12 ? 'a' : 'p'); };
const hhmmss = ms => { const d = new Date(ms); return (d.getHours() % 12 || 12) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); };

// ---------------- data stores ----------------
const c1s = new Map(), c5 = new Map(), c1 = new Map(); // bucketStartSec -> candle (1s/5s/1m)
const flow = [];                                  // [tMs, buyVol, sellVol, buyUsd, sellUsd] last 5 min
const seen = new Set(); let earliestFlowT = Infinity, lastTradeT = 0, spot = null, lastPx = null;
let dirty = true, wsLast = 0, wsState = 'connecting', bookAt = 0;
let relayCb = null, relayCbAt = 0, relaySpotAt = 0; // relay fallback (chart/pressure/spot) when Coinbase WS is dead
const book = { bids: new Map(), asks: new Map() }; let bookImb = null;

function bucket(map, step, tSec) {
  const k = Math.floor(tSec / step) * step; let c = map.get(k);
  if (!c) { c = { t: k, o: null, h: -Infinity, l: Infinity, c: null, buy: 0, sell: 0, lt: 0, lp: null }; map.set(k, c); }
  return c;
}
function applyTrade(map, step, tMs, px, sz, takerBuy, isRest1m) {
  const c = bucket(map, step, tMs / 1000);
  if (c.o == null) c.o = px;
  if (!c.restOpen && tMs < (c.ft ?? Infinity)) { c.ft = tMs; if (!c.restOpen) c.o = px; }
  if (c.ft == null || tMs < c.ft) c.ft = tMs;
  c.hi = Math.max(c.hi ?? -Infinity, px); c.lo = Math.min(c.lo ?? Infinity, px);
  c.h = Math.max(c.h, px); c.l = Math.min(c.l, px);
  if (tMs >= c.lt) { c.lt = tMs; c.lp = px; c.c = px; }
  if (takerBuy) c.buy += sz; else c.sell += sz;
  { const bk = Math.round(px / BIN); (c.pb || (c.pb = {}))[bk] = (c.pb[bk] || 0) + (takerBuy ? sz : -sz); }
}
const BIN = 10; // $10 price bins for per-candle buy/sell by price
const tape = [];   // [tMs, px, buy, sell] for the volume profile
let live1 = false;
function ingest(id, tMs, px, sz, makerSide, isLive) {
  live1 = !!isLive;
  if (id != null) { if (seen.has(id)) return; seen.add(id); if (seen.size > 40000) { let n = 0; for (const x of seen) { seen.delete(x); if (++n > 10000) break; } } }
  const takerBuy = makerSide === 'sell';           // maker 'sell' => aggressive buyer
  applyTrade(c1s, 1, tMs, px, sz, takerBuy); applyTrade(c5, 5, tMs, px, sz, takerBuy); applyTrade(c1, 60, tMs, px, sz, takerBuy);
  flow.push([tMs, takerBuy ? sz : 0, takerBuy ? 0 : sz, takerBuy ? px * sz : 0, takerBuy ? 0 : px * sz]);
  tape.push([tMs, px, takerBuy ? sz : 0, takerBuy ? 0 : sz]);
  if (isLive) scheduleBars();
  if (tMs < earliestFlowT) earliestFlowT = tMs;
  if (tMs >= lastTradeT) { lastTradeT = tMs; if (isLive) mpTick(px); if (Date.now() - relaySpotAt > 30000) spot = px; /* BRTI-proxy relay spot wins while fresh */ if (Math.abs(Date.now() - tMs) < 3600e3 && live1) exOff = tMs - Date.now(); }
  dirty = true;
}
let barsQueued = false, lastBarDraw = 0;
function scheduleBars() { // ~8 fps max, driven by each live trade tick
  if (barsQueued) return; barsQueued = true;
  const wait = Math.max(0, 125 - (performance.now() - lastBarDraw));
  setTimeout(() => { barsQueued = false; lastBarDraw = performance.now(); try { drawBars(); } catch (e) {} }, wait);
}
function effectiveBook() {
  if (bookImb != null && Date.now() - bookAt < 20000) return bookImb;
  return relayCb && relayCb.pressure ? relayCb.pressure.book : bookImb;
}
function drawBars() { drawOrderFlow(); drawChecklist(); drawYtFilters(); drawPaper();
  setBar('p1', pressure(10e3)?.buy ?? null); setBar('p5', pressure(60e3)?.buy ?? null); setBar('p3', pressure(180e3)?.buy ?? null);
  const bi = effectiveBook();
  setBar('po', bi); if (bi != null) { $('pobt').textContent = 'BIDS ' + (bi * 100).toFixed(0) + '%'; $('post').textContent = 'ASKS ' + ((1 - bi) * 100).toFixed(0) + '%'; }
}
function pruneFlow() { const cut = Date.now() - 6 * 60e3; flow.sort((a, b) => a[0] - b[0]); while (flow.length && flow[0][0] < cut) flow.shift(); for (const [k] of c5) if (k < Date.now() / 1000 - 4000) c5.delete(k); for (const [k] of c1s) if (k < Date.now() / 1000 - 1800) c1s.delete(k); tape.sort((a, b) => a[0] - b[0]); const c2 = Date.now() - 60 * 60e3; while (tape.length && tape[0][0] < c2) tape.shift(); }

// fetch with a hard timeout (a hung connection after phone sleep / network switch / VM pause must never block polling)
function fetchT(u, ms = 6000, o = {}) { const c = new AbortController(), t = setTimeout(() => c.abort(), ms); return fetch(u, { cache: 'no-store', ...o, signal: c.signal }).finally(() => clearTimeout(t)); }
async function jget(u, hdr) { const r = await fetchT(u, 10000); if (!r.ok) throw new Error(r.status); return hdr ? [await r.json(), r.headers] : r.json(); }
async function loadCandles() {
  try {
    const r = await jget(CB + '/products/BTC-USD/candles?granularity=60'); // newest first [t,lo,hi,o,c,v]
    for (const [t, lo, hi, o, cl] of r) {
      let c = c1.get(t); if (!c) { c = { t, buy: 0, sell: 0, lt: 0, lp: null }; c1.set(t, c); }
      c.o = o; c.restOpen = true; c.h = Math.max(hi, c.hi ?? -Infinity); c.l = Math.min(lo, c.lo ?? Infinity);
      c.c = c.lp != null && c.lt > 0 ? c.lp : cl;
    }
    if (spot == null && r.length) spot = r[0][4]; dirty = true;
  } catch (e) { console.warn('candles', e); }
}
let backfilling = false;
async function backfillTrades(maxPages, minAgeMs) {
  if (backfilling) return; backfilling = true;
  try {
    let url = CB + '/products/BTC-USD/trades?limit=200';
    for (let i = 0; i < maxPages; i++) {
      const [arr, h] = await jget(url, true); if (!arr.length) break;
      let oldest = Infinity;
      for (const t of arr) { const ms = Date.parse(t.time); oldest = Math.min(oldest, ms); ingest(+t.trade_id, ms, +t.price, +t.size, t.side); }
      if (Date.now() - oldest > minAgeMs) break;
      const after = h.get('cb-after'); if (!after) break; url = CB + '/products/BTC-USD/trades?limit=200&after=' + after;
      await new Promise(r => setTimeout(r, 120));
    }
  } catch (e) { console.warn('backfill', e); } finally { backfilling = false; }
}

// ---------------- websocket (auto-reconnect) ----------------
let ws, backoff = 500, wsTimer, everLive = false;
function connect() {
  clearTimeout(wsTimer); wsState = 'connecting'; setStatus();
  try { ws && ws.close(); } catch (e) {}
  ws = new WebSocket(WS_URL);
  ws.onopen = () => { backoff = 500; ws.send(JSON.stringify({ type: 'subscribe', product_ids: ['BTC-USD'], channels: ['matches', 'level2_50', 'heartbeat', 'ticker'] })); };
  ws.onmessage = ev => {
    wsLast = Date.now(); if (wsState !== 'live') { wsState = 'live'; setStatus(); if (everLive) backfillTrades(3, 0); everLive = true; }
    const m = JSON.parse(ev.data);
    if (m.type === 'match' || m.type === 'last_match') ingest(+m.trade_id, Date.parse(m.time), +m.price, +m.size, m.side, m.type === 'match');
    else if (m.type === 'ticker' && m.price) { mpTick(+m.price); applyTrade(c1s, 1, Date.now(), +m.price, 0, true); if (Date.now() - relaySpotAt > 30000) spot = +m.price; dirty = true; }
    else if (m.type === 'snapshot') { bookAt = Date.now(); book.bids = new Map(m.bids.map(x => [x[0], +x[1]])); book.asks = new Map(m.asks.map(x => [x[0], +x[1]])); calcBook(); }
    else if (m.type === 'l2update') { bookAt = Date.now(); for (const [s, p, q] of m.changes) { const mp = s === 'buy' ? book.bids : book.asks; if (+q === 0) mp.delete(p); else mp.set(p, +q); } calcBook(); }
    else if (m.type === 'error') console.warn('ws error', m.message || m.reason || m);
  };
  ws.onclose = ws.onerror = () => { if (wsState === 'live' || wsState === 'connecting') { wsState = 'reconnecting'; setStatus(); } clearTimeout(wsTimer); wsTimer = setTimeout(connect, backoff); backoff = Math.min(backoff * 1.7, 8000); };
}
function calcBook() {
  if (spot == null) return; const lo = spot * 0.999, hi = spot * 1.001; let b = 0, a = 0;
  for (const [p, q] of book.bids) if (+p >= lo) b += q; for (const [p, q] of book.asks) if (+p <= hi) a += q;
  bookImb = b + a > 0 ? b / (a + b) : null;
}
setInterval(() => { if (wsState === 'live' && Date.now() - wsLast > 8000) { wsState = 'reconnecting'; setStatus(); connect(); } }, 2000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { loadCandles(); if (Date.now() - wsLast > 4000) connect(); } });

// ---------------- Kalshi state (published by the box to a data branch; read from raw.githubusercontent.com) ----------------
const RAW = 'https://raw.githubusercontent.com/ahmedabdulahi258-gif/kalshi-btc15-signals/data/s/';
let K = null, kMode = 'connecting', exOff = 0, kBusy = false, kSlot = 0;
const nowEx = () => Date.now() + exOff;                     // exchange-synced clock (fixes phone clock skew)
const kAge = () => K ? (nowEx() - K.kalshiAt) / 1000 : null; // seconds since the relay last read Kalshi
const LS_K = 'btc15_lastK';
try { const c = JSON.parse(localStorage.getItem(LS_K) || 'null'); if (c && c.market) { K = c; kMode = 'cached'; } } catch (e) {}
let kBusyAt = 0, kSrc = 'relay', directAt = 0, directBusy = false, directFails = 0;
function applyRelayCb(cb, publishedAt) {
  if (!cb) return;
  relayCb = cb; relayCbAt = publishedAt || Date.now();
  if (Date.now() - relayCbAt > 45000) return; // stale relay state: keep data for reference, don't drive spot/chart/pressure
  const wsStale = Date.now() - wsLast > 10000 || Date.now() - lastTradeT > 20000;
  if (cb.spot != null && (cb.spotSource === 'brti-proxy' || wsStale || spot == null)) {
    spot = cb.spot; relaySpotAt = Date.now(); mpAnchor(cb.spot);
  }
  const merge = (map, rows) => {
    if (!rows) return;
    for (const [t, o, h, l, c, buy, sell] of rows) {
      const ex = map.get(t);
      if (ex && ex.lt && publishedAt && ex.lt > publishedAt && !ex.relay) continue; // local live candle is newer
      if (!ex) map.set(t, { t, o, h, l, c, buy: buy || 0, sell: sell || 0, lt: publishedAt || 0, lp: c, relay: true });
      else if (ex.relay || wsStale) { ex.o = o; ex.h = h; ex.l = l; ex.c = c; ex.lp = c; if ((buy || 0) + (sell || 0) > 0) { ex.buy = buy; ex.sell = sell; } ex.relay = true; }
    }
  };
  merge(c5, cb.candles5s); merge(c1, cb.candles1m);
  // 1s candles arrive compact: {t0, p0, r:[[do,dh,dl,dc]|null,...]} offsets from p0
  const k1 = cb.candles1s;
  if (k1 && Array.isArray(k1.r)) {
    const rows = [];
    for (let i = 0; i < k1.r.length; i++) { const r = k1.r[i]; if (r) rows.push([k1.t0 + i, k1.p0 + r[0], k1.p0 + r[1], k1.p0 + r[2], k1.p0 + r[3], 0, 0]); }
    merge(c1s, rows);
  }
  dirty = true;
}
function acceptK(j, slot) {
  if (!j) return;
  // never replace a known market with a blank one while the known round is still running
  if (K && K.market && !j.market && Date.parse(K.market.close) > nowEx() - 20000) j = { ...j, market: K.market };
  if (K && j.market && K.market && j.publishedAt && K.publishedAt && j.publishedAt < K.publishedAt && (K.kalshiAt || 0) >= (j.kalshiAt || 0)) return;
  // if a direct-from-Kalshi read is fresher than the relay's odds, keep its odds and take everything else from the relay
  if (K && K.direct && K.kalshiAt >= (j.kalshiAt || 0)) j = { ...j, market: K.market, nextMarket: K.nextMarket, kalshiAt: K.kalshiAt, direct: true };
  else kSrc = 'relay';
  K = j; if (slot != null) kSlot = slot; kMode = 'ok'; dirty = true; applyRelayCb(j.cb, j.publishedAt);
  try { localStorage.setItem(LS_K, JSON.stringify(j)); } catch (e) {}
}
// Source #2 (independent of the box): Kalshi's public API read from the browser through the keyless r.jina.ai reader (CORS-enabled; limit ~20 req/min).
const mkViewC = m => ({ ticker: m.ticker, strike: m.floor_strike || null, open: m.open_time, close: m.close_time, yesBid: +m.yes_bid_dollars, yesAsk: +m.yes_ask_dollars, noBid: +m.no_bid_dollars, noAsk: +m.no_ask_dollars, last: +m.last_price_dollars, volume: +m.volume_fp, oi: +m.open_interest_fp, title: m.title, status: m.status });
// deterministic Kalshi ticker for the 15-min round that closes at closeMs (Eastern time)
function etTickerC(closeMs) { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: '2-digit', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(closeMs)).map(x => [x.type, x.value])); return `KXBTC15M-${p.year}${p.month.toUpperCase()}${p.day}${p.hour}${p.minute}-${p.minute}`; }
async function jinaJson(url) {
  const t = await (await fetchT('https://r.jina.ai/' + url + (url.includes('?') ? '&' : '?') + '_=' + Date.now(), 9000)).text();
  const i = t.indexOf('{'), k = t.lastIndexOf('}');
  if (i < 0 || k < i) throw new Error('no json');
  return JSON.parse(t.slice(i, k + 1));
}
async function directPoll(force) {
  if (directBusy && Date.now() - directAt < 15000) return;
  const rolling = !K || !K.market || Date.parse(K.market.close) <= nowEx() + 2000;   // round just closed / closing: look for the new round faster
  if (Date.now() - directAt < (force ? 3000 : rolling ? 3000 : 6500) + Math.min(directFails, 3) * 5000) return;
  directBusy = true; directAt = Date.now();
  try {
    const now = nowEx();
    let ms = [];
    try { ms = (await jinaJson('https://api.elections.kalshi.com/trade-api/v2/markets?series_ticker=KXBTC15M&status=open&limit=100')).markets || []; } catch (e) { ms = []; }
    // discover the current round by its deterministic ticker if the list is empty or has nothing covering now (rollover gap)
    const covers = ms.some(x => Date.parse(x.open_time) <= now && now < Date.parse(x.close_time));
    if (!covers) {
      const c0 = Math.ceil((now + 500) / 900000) * 900000;
      for (const c of [c0, c0 + 900000]) {
        try { const r = (await jinaJson('https://api.elections.kalshi.com/trade-api/v2/markets/' + etTickerC(c))).market; if (r && r.ticker) ms.push(r); } catch (e) {}
        if (ms.some(x => Date.parse(x.open_time) <= now && now < Date.parse(x.close_time))) break;
      }
    }
    const ok = ms.filter(x => x && x.close_time && Date.parse(x.close_time) > now - 60000 && ['active', 'open', 'initialized', 'closed', 'settled', 'determined'].includes(x.status || 'active'));
    const uniq = [...new Map(ok.map(x => [x.ticker, x])).values()].sort((x, y) => Date.parse(x.close_time) - Date.parse(y.close_time));
    const live = uniq.filter(x => Date.parse(x.close_time) > now);
    const m = live.find(x => Date.parse(x.open_time) <= now) || live[0] || uniq[uniq.length - 1];
    if (!m) throw new Error('no market');
    const nx = live.find(x => Date.parse(x.open_time) >= Date.parse(m.close_time));
    const nk = { ...(K || {}), market: mkViewC(m), nextMarket: nx ? mkViewC(nx) : null, kalshiAt: Date.now(), direct: true };
    // take the direct data when the relay's odds are older than 12s, or when the relay's market is a finished round
    const relayOld = !K || !K.market || (K.kalshiAt || 0) < Date.now() - 4000 || Date.parse(K.market.close) <= Date.now(); // freshest odds win: direct read replaces relay odds older than 4s
    if (relayOld) { K = nk; kSrc = 'direct'; kMode = 'ok'; dirty = true; try { localStorage.setItem(LS_K, JSON.stringify(K)); } catch (e) {} }
    directFails = 0;
  } catch (e) { directFails++; }
  directBusy = false;
}
async function kPoll() { // newest immutable 4s-slot files (each URL is fetched fresh; slots not yet published are skipped)
  if (kBusy && Date.now() - kBusyAt < 15000) return; kBusy = true; kBusyAt = Date.now();
  try {
    const top = Math.floor((Date.now() - 4000) / 4000);   // box clock ~ real clock; search a wide window so clock skew / slow publishes don't blank the page
    const tries = []; for (let i = 0; i < 12; i++) tries.push(top - i);
    const res = await Promise.all(tries.map(s => fetchT(RAW + s + '.json?cb=' + Date.now(), 6000).then(r => r.ok ? r.json().then(j => [s, j]) : null).catch(() => null)));
    const best = res.filter(Boolean).sort((x, y) => y[0] - x[0])[0];
    if (best) acceptK(best[1], best[0]);
    else if (!K || !K.market) {
      // fallback: ask GitHub's API which slot files exist (CORS ok; rate-limited so only when we have nothing)
      try {
        const l = await (await fetchT('https://api.github.com/repos/ahmedabdulahi258-gif/kalshi-btc15-signals/contents/s?ref=data', 6000)).json();
        const slots = l.map(x => +x.name.replace('.json', '')).filter(Boolean).sort((a, b) => b - a);
        if (slots.length) { const r = await fetchT(RAW + slots[0] + '.json', 6000); if (r.ok) acceptK(await r.json(), slots[0]); }
      } catch (e) {}
    }
    if (!best && K && kSlot && kSlot < top - 40) kMode = 'stale';
    { const ag = kAge(); if (ag == null || ag > 8 || (K && K.market && Date.parse(K.market.close) <= Date.now())) directPoll(); }
  } catch (e) { if (!K) kMode = 'offline'; }
  kBusy = false; setStatus();
}
setInterval(kPoll, 3000);
setInterval(() => { try { const ag = kAge(); if (ag == null || ag > 8 || (K && K.market && Date.parse(K.market.close) <= Date.now())) directPoll(); } catch (e) {} }, 2500);   // independent of kPoll so a stuck relay read can't block the direct source
function wake() {
  kBusy = false; directBusy = false; directAt = 0;
  try { kPoll(); directPoll(); } catch (e) {}
  // back in the foreground with stale odds => reload (fresh connections), at most once per 60s
  try { const ag = kAge(); if (ag != null && ag > 45) { const last = +(sessionStorage.getItem('btc15_wake_rl') || 0); if (Date.now() - last > 60000) { sessionStorage.setItem('btc15_wake_rl', Date.now()); location.reload(); } } } catch (e) {}
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
window.addEventListener('online', wake); window.addEventListener('pageshow', wake); window.addEventListener('focus', wake);
// last resort: odds stale for 2+ minutes in a visible tab => reload once per 3 minutes (clears dead connections)
setInterval(() => { try { const ag = kAge(); if (!document.hidden && ag != null && ag > 120) { const last = +(sessionStorage.getItem('btc15_rl') || 0); if (Date.now() - last > 180000) { sessionStorage.setItem('btc15_rl', Date.now()); location.reload(); } } } catch (e) {} }, 10000);

function setStatus() {
  const w = $('stWs'), k = $('stK');
  const live = wsState === 'live' && Date.now() - wsLast < 6000;
  const relayFresh = relayCb && Date.now() - relayCbAt < 30000;
  w.className = 'pill ' + (live || relayFresh ? 'on' : wsState === 'connecting' ? 'warn' : 'off');
  w.lastChild.textContent = live ? 'LIVE · BTC tick feed' : relayFresh ? 'BTC feed · relay (BRTI proxy)' : wsState === 'connecting' ? 'Connecting…' : 'Reconnecting…';
  const age = kAge();
  if (kMode === 'offline' && !K) { k.className = 'pill off'; k.lastChild.textContent = 'Kalshi OFFLINE'; }
  else if (age == null) { k.className = 'pill warn'; k.lastChild.textContent = 'Kalshi…'; }
  else if (age < 40) { k.className = 'pill on'; k.lastChild.textContent = 'Kalshi odds · ' + Math.max(0, Math.round(age)) + 's old' + (K && K.direct ? ' · direct' : ''); }
  else if (age < 120) { k.className = 'pill warn'; k.lastChild.textContent = 'Kalshi odds slow · ' + Math.round(age) + 's old' + (K && K.direct ? ' · direct' : ''); }
  else { k.className = 'pill off'; k.lastChild.textContent = 'Kalshi feed STALE · ' + Math.round(age / 60) + 'm old'; }
}
setInterval(setStatus, 1000);

// ---------------- chart ----------------
let tf = 5, chart, candleS, deltaS, strikeLine = null, curWinClose = null, fitDone = {};
function initChart() {
  const el = $('chart');
  chart = LightweightCharts.createChart(el, {
    layout: { background: { color: '#131a26' }, textColor: '#9aa6b8', fontSize: 11 },
    grid: { vertLines: { color: '#1b2433' }, horzLines: { color: '#1b2433' } },
    rightPriceScale: { borderColor: '#243044', scaleMargins: { top: 0.06, bottom: 0.28 } },
    timeScale: { borderColor: '#243044', timeVisible: true, secondsVisible: true, rightOffset: 2, tickMarkFormatter: (t, type) => { const d = new Date(t * 1000); return type >= 3 ? (d.getHours() % 12 || 12) + ':' + pad(d.getMinutes()) + (tf < 60 ? ':' + pad(d.getSeconds()) : '') : (d.getHours() % 12 || 12) + ':' + pad(d.getMinutes()); } },
    localization: { timeFormatter: t => { const d = new Date(t * 1000); return hhmmss(t * 1000); }, priceFormatter: p => p.toFixed(2) },
    crosshair: { mode: 0 },
    handleScroll: { vertTouchDrag: false, mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true },
    handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true },
    autoSize: true
  });
  candleS = chart.addCandlestickSeries({ upColor: '#22c55e', downColor: '#ef4444', borderUpColor: '#22c55e', borderDownColor: '#ef4444', wickUpColor: '#22c55e', wickDownColor: '#ef4444', priceLineVisible: true });
  deltaS = chart.addHistogramSeries({ priceScaleId: 'delta', priceFormat: { type: 'custom', formatter: v => (v >= 0 ? '+' : '') + v.toFixed(2) }, lastValueVisible: false, priceLineVisible: false });
  chart.priceScale('delta').applyOptions({ scaleMargins: { top: 0.76, bottom: 0.02 } });
  chart.subscribeCrosshairMove(p => { legendFor(p.time ? p : null); });
  chart.timeScale().subscribeVisibleTimeRangeChange(placeLines);
  new ResizeObserver(placeLines).observe(el);
  // any manual pan/zoom pauses follow-scroll until timeframe/round changes
  for (const ev of ['pointerdown', 'wheel', 'touchstart']) el.addEventListener(ev, () => { follow = false; }, { passive: true });
}
let lastBars = [];
const TF_MAP = () => tf === 1 ? c1s : tf === 5 ? c5 : c1;
function barsFor(frame) {
  const src0 = frame === 1 ? c1s : frame === 5 ? c5 : c1;
  let src = [...src0.values()].filter(c => c.o != null && c.c != null && isFinite(c.h) && isFinite(c.l) && isFinite(c.o) && isFinite(c.c)).sort((a, b) => a.t - b.t);
  const cut = frame === 1 ? 420 : frame === 5 ? 420 : 240;
  return src.slice(-cut);
}
// fill missing buckets with flat candles so the time axis stays honest
// (LightweightCharts spaces by index; gaps would compress time)
function fillBars(bars, frame) {
  if (!bars.length) return bars;
  const out = [bars[0]];
  for (let i = 1; i < bars.length; i++) {
    const prev = out[out.length - 1], c = bars[i];
    for (let t = prev.t + frame; t < c.t && out.length < (frame === 1 ? 480 : 1200); t += frame)
      out.push({ t, o: prev.c, h: prev.c, l: prev.c, c: prev.c, buy: 0, sell: 0, flat: true });
    out.push(c);
  }
  return out;
}
const flowFrom1m = () => isFinite(earliestFlowT) ? Math.ceil(earliestFlowT / 60000) * 60 : Infinity;
function hasFlow(c) { return !c.flat && c.flowOk !== false && (tf === 60 ? c.t >= flowFrom1m() : true) && (c.buy + c.sell) > 0; }
// ---- smooth live edge: interpolate displayed price toward spot and
// update only the last bar via series.update() in a rAF loop (~30fps),
// instead of full setData() redraws on every tick.
let dispPx = null, lastRenderedT = 0, lastFullRender = 0, follow = true, view = null;
const TF_WINDOW = () => tf === 1 ? 300 : tf === 5 ? 600 : 2700; // visible seconds
function liveBar() {
  const nowS = Math.floor(Date.now() / 1000), bucket = Math.floor(nowS / tf) * tf;
  const base = TF_MAP().get(bucket);
  const prev = lastBars.length ? lastBars[lastBars.length - 1] : null;
  const px = dispPx != null ? dispPx : spot;
  if (px == null) return null;
  if (base && base.o != null) return { t: bucket, o: base.o, h: Math.max(base.h, px), l: Math.min(base.l, px), c: px, buy: base.buy, sell: base.sell };
  if (prev && prev.t === bucket) return { ...prev, h: Math.max(prev.h, px), l: Math.min(prev.l, px), c: px };
  const o = prev ? prev.c : px;
  return { t: bucket, o, h: Math.max(o, px), l: Math.min(o, px), c: px, buy: 0, sell: 0 };
}
function renderLive() {
  if (!chart || !lastBars.length) return;
  const lb = liveBar(); if (!lb) return;
  if (lb.t < lastRenderedT) return;
  if (lb.t > lastRenderedT + tf) { render(true); return; } // gap: rebuild
  try {
    candleS.update({ time: lb.t, open: lb.o, high: lb.h, low: lb.l, close: lb.c });
    if (hasFlow(lb)) deltaS.update({ time: lb.t, value: lb.buy - lb.sell, color: lb.buy >= lb.sell ? 'rgba(34,197,94,.75)' : 'rgba(239,68,68,.75)' });
    lastRenderedT = lb.t;
    if (lastBars.length && lastBars[lastBars.length - 1].t === lb.t) lastBars[lastBars.length - 1] = lb; else { lastBars.push(lb); if (tf === 1 && lastBars.length > 480) lastBars.splice(0, lastBars.length - 480); }
  } catch (e) { render(true); }
}
let rafLast = 0, legendLast = 0, zonesDrawLast = 0, followLast = 0;
function smoothLoop(ts) {
  requestAnimationFrame(smoothLoop);
  if (document.hidden || !chart) return;
  const dt = ts - rafLast; if (dt < 33) return; rafLast = ts; // ~30fps cap
  if (spot != null) {
    if (dispPx == null || Math.abs(spot - dispPx) > 60) dispPx = spot;
    else {
      const wsLive = Date.now() - wsLast < 6000;
      const tau = wsLive ? 110 : 650; // relay spot steps every 15s: glide longer
      dispPx += (spot - dispPx) * (1 - Math.exp(-dt / tau));
      if (Math.abs(spot - dispPx) < 0.005) dispPx = spot;
    }
    renderLive();
  }
  if (follow && view && (tf !== 1 || ts - followLast > 66)) { followLast = ts;
    const nowS = Date.now() / 1000, win = TF_WINDOW();
    const close = K && K.market ? Math.floor(Date.parse(K.market.close) / 1000) : null;
    let to = nowS + win * 0.28; if (close) to = Math.min(close + tf * 2, Math.max(to, Math.min(close + tf * 2, nowS + tf * 4)));
    const from = to - win, k = 1 - Math.exp(-dt / 280);
    view.from += (from - view.from) * k; view.to += (to - view.to) * k;
    if (Math.abs(view.to - to) > 0.02) { try { chart.timeScale().setVisibleRange({ from: view.from, to: view.to }); } catch (e) {} }
  }
  if (zonesOn && ts - zonesDrawLast > 100) { zonesDrawLast = ts; drawZones(); }
  if (ts - legendLast > 300) { legendLast = ts; placeLines(); legendFor(null); }
}
function render(force) {
  if (!chart) return;
  const close = K && K.market ? Math.floor(Date.parse(K.market.close) / 1000) : null;
  const key = tf + ':' + (close || 0);
  if (tf === 1 && !force && fitDone[key] && lastBars.length && Date.now() - lastFullRender < 30000) { renderLive(); return; }
  const bars = fillBars(barsFor(tf), tf); if (!bars.length) return;
  const bucketRolled = bars[bars.length - 1].t !== lastRenderedT;
  // full setData only on tf/round change, bucket roll, or 5s refresh;
  // intra-bucket ticks go through the smooth rAF live-edge path
  if (!force && fitDone[key] && !bucketRolled && Date.now() - lastFullRender < 5000) { renderLive(); return; }
  lastBars = bars; lastFullRender = Date.now();
  const data = bars.map(c => ({ time: c.t, open: c.o, high: c.h, low: c.l, close: c.c }));
  const delta = bars.filter(hasFlow).map(c => ({ time: c.t, value: c.buy - c.sell, color: c.buy >= c.sell ? 'rgba(34,197,94,.75)' : 'rgba(239,68,68,.75)' }));
  try { candleS.setData(data); } catch (e) { console.error('E:candles', e.message); }
  try { deltaS.setData(delta); } catch (e) { console.error('E:delta', e.message); }
  lastRenderedT = bars[bars.length - 1].t;
  try { if (K && K.market && K.market.strike) {
    if (!strikeLine || strikeLine._v !== K.market.strike) { if (strikeLine) candleS.removePriceLine(strikeLine.l); strikeLine = { _v: K.market.strike, l: candleS.createPriceLine({ price: K.market.strike, color: '#f59e0b', lineWidth: 2, lineStyle: 2, axisLabelVisible: true, title: 'STRIKE' }) }; }
  } else if (strikeLine) { candleS.removePriceLine(strikeLine.l); strikeLine = null; } } catch (e) { console.error('E:strike', e.message); }
  if (!fitDone[key]) { fitDone = {}; fitDone[key] = 1; follow = true; try { fitRange(close); } catch (e) { console.error('E:fit', e.message); } }
  try { placeLines(); } catch (e) { console.error('E:lines', e.message); } try { legendFor(null); } catch (e) { console.error('E:legend', e.message); }
  renderLive();
}
function fitRange(close) {
  const win = TF_WINDOW(), now = Date.now() / 1000;
  let to = now + win * 0.28; if (close) to = Math.min(close + tf * 2, Math.max(to, Math.min(close + tf * 2, now + tf * 4)));
  view = { from: to - win, to };
  try { chart.timeScale().setVisibleRange(view); } catch (e) {}
}
let placeLast = 0;
function placeLines() {
  const nowMs = Date.now(); if (nowMs - placeLast < 100) return; placeLast = nowMs;
  const m = K && K.market; const vs = $('vS'), ve = $('vE');
  if (!m || !chart) { vs.style.display = ve.style.display = 'none'; return; }
  const ts = chart.timeScale(), open = Math.floor(Date.parse(m.open) / 1000), close = Math.floor(Date.parse(m.close) / 1000);
  const x1 = ts.timeToCoordinate(open), x2 = ts.timeToCoordinate(close), w = $('chart').clientWidth - 60;
  const put = (e, x, label) => { if (x == null || x < 0 || x > w) { e.style.display = 'none'; return; } e.style.display = 'block'; e.style.left = x + 'px'; e.firstChild.textContent = label; };
  put(vs, x1, 'START ' + hhmm(open * 1000)); put(ve, x2, 'END ' + hhmm(close * 1000));
}
function legendFor(p) {
  let c = null;
  if (p && p.seriesData) { const d = p.seriesData.get(candleS); if (d && d.open != null) c = lastBars.find(b => b.t === p.time); }
  const live = !c; if (!c) c = lastBars[lastBars.length - 1]; if (!c) return;
  const f = hasFlow(c) ? ` · buy ${c.buy.toFixed(2)} / sell ${c.sell.toFixed(2)} BTC · Δ ${(c.buy - c.sell >= 0 ? '+' : '')}${(c.buy - c.sell).toFixed(2)}` : '';
  $('legend').textContent = `${hhmmss(c.t * 1000)}${live ? ' (live)' : ''}  O ${c.o.toFixed(2)}  H ${c.h.toFixed(2)}  L ${c.l.toFixed(2)}  C ${c.c.toFixed(2)}${f}`;
}
$('tfs').addEventListener('click', e => { const b = e.target.closest('button'); if (!b || b.id === 'znBtn' || b.id === 'tgBtn') return; tf = +b.dataset.tf; [...$('tfs').children].filter(x => x.id !== 'znBtn' && x.id !== 'tgBtn').forEach(x => x.classList.toggle('on', x === b)); fitDone = {}; follow = true; dirty = true; render(true); });

// ---------------- pressure bars ----------------
function pressure(ms) {
  const cut = Date.now() - ms; let b = 0, s = 0;
  for (const f of flow) if (f[0] >= cut) { b += f[1]; s += f[2]; }
  if (b + s > 0 && Date.now() - lastTradeT < 20000 && (ms > 10000 || b + s >= 0.05)) return { buy: b / (b + s), vol: b + s };
  const rp = relayCb && relayCb.pressure;
  if (rp && Date.now() - relayCbAt < 45000) {
    const v = ms <= 10000 ? rp.live : ms <= 30000 ? rp.m30 : ms <= 60000 ? rp.m1 : rp.m3;
    if (v != null) return { buy: v, vol: 0, relay: true };
  }
  return b + s > 0 ? { buy: b / (b + s), vol: b + s } : null;
}
function orderFlow(ms) {
  const cut = Date.now() - ms; let b = 0, s = 0;
  for (const f of flow) if (f[0] >= cut) { b += f[3] || 0; s += f[4] || 0; }
  if (b + s > 0 && Date.now() - lastTradeT < 20000) return { buyUsd: Math.round(b), sellUsd: Math.round(s), share: b / (b + s), imb: (b - s) / (b + s) };
  const ro = relayCb && relayCb.orderFlow;
  if (ro && Date.now() - relayCbAt < 45000) { const v = ms <= 60000 ? ro.m1 : ro.m3; if (v && (v.buyUsd + v.sellUsd) > 0) return v; }
  return b + s > 0 ? { buyUsd: Math.round(b), sellUsd: Math.round(s), share: b / (b + s), imb: (b - s) / (b + s) } : null;
}
const fmtK = x => '$' + Math.round(x / 1000) + 'k';
function drawOrderFlow() {
  const el = $('ofLine'); if (!el) return;
  const o1 = orderFlow(60e3), o3 = orderFlow(180e3);
  if (!o1 && !o3) { el.textContent = 'Order flow: —'; return; }
  const part = (o, label) => o ? `${label} ${fmtK(o.buyUsd)} buy vs ${fmtK(o.sellUsd)} sell (${Math.round(o.share * 100)}% buy)` : '';
  el.textContent = 'Order flow $ · ' + [part(o1, '1m'), part(o3, '3m')].filter(Boolean).join(' · ');
  const imb = o1 ? o1.imb : o3.imb;
  el.style.color = imb > 0.1 ? '#22c55e' : imb < -0.1 ? '#ef4444' : '';
}

function drawChecklist() {
  const el = $('ckLine'); if (!el) return;
  const cf = lastCf || (K && K.confluence);
  const ck = cf && cf.checklist;
  if (!ck) { el.textContent = 'Setup checklist: —'; return; }
  const fav = ck.up.score >= ck.down.score ? 'up' : 'down';
  const c = ck[fav];
  const mark = ok => ok ? '✓' : '✗';
  const zn = fav === 'down' ? 'supply' : 'demand', wk = fav === 'down' ? 'upper wick' : 'lower wick';
  el.textContent = `Setup checklist ${fav.toUpperCase()} ${c.score}/5 · ${zn} ${mark(c.atZone)} · ${wk} ${mark(c.wick)} · close ${mark(c.closeBeyond)} · hold ${mark(c.hold)} · time ${mark(c.timeOk)}`;
  el.style.color = c.strong ? '#22c55e' : c.setup >= 3 ? '#f59e0b' : '';
}
function drawYtFilters() {
  const el = $('ytLine'); if (!el) return;
  const cf = lastCf || (K && K.confluence);
  if (!cf || (cf.rsi == null && cf.vwap == null)) { el.textContent = 'RSI/VWAP: —'; return; }
  const div = cf.divergence && cf.divergence.bear ? 'bearish RSI divergence' : cf.divergence && cf.divergence.bull ? 'bullish RSI divergence' : 'no divergence';
  const vw = cf.vwap != null ? `60m VWAP $${Math.round(cf.vwap).toLocaleString()} (spot ${cf.vwapDistAtr >= 0 ? '+' : ''}${cf.vwapDistAtr != null ? cf.vwapDistAtr.toFixed(1) : '—'} ATR)` : 'VWAP —';
  el.textContent = `RSI ${cf.rsi != null ? Math.round(cf.rsi) : '—'} · ${div} · ${vw}`;
  el.style.color = (cf.divergence && (cf.divergence.bear || cf.divergence.bull)) ? '#f59e0b' : '';
}
function drawPaperAcct(pre, p, label) {
  const el = $(pre + 'Line'); if (!el) return;
  if (!p) { el.textContent = label + ': —'; return; }
  const money = x => '$' + Number(x).toFixed(2);
  const wr = p.winRate == null ? '—' : Math.round(p.winRate * 100) + '%';
  el.textContent = `${label} balance ${money(p.balance)} · equity ${money(p.equity)} (${p.roiPct >= 0 ? '+' : ''}${p.roiPct}%) · ${p.wins}W-${p.losses}L (${wr}) · ${p.trades} trades · ${p.skips} skips`;
  el.style.color = p.equity > p.startBalance ? '#22c55e' : p.equity < p.startBalance ? '#ef4444' : '';
  const o = p.open, oe = $(pre + 'Open');
  if (oe) oe.textContent = o ? `Open: ${o.side} ${o.contracts} @ ${Math.round(o.entryAsk * 100)}¢ (signal ${Math.round((o.signalPrice || o.entryAsk) * 100)}¢) · cost ${money(o.cost + o.entryFee)}${o.mark != null ? ' · mark ' + money(o.mark) : ''} · zone-TP / 92¢ / stop ${o.stopLevel != null ? Math.round(o.stopLevel * 100) + '¢' : '—'} / settle` : 'Open: none — waiting for next ENTER';
  const te = $(pre + 'Trades');
  if (te) te.textContent = (p.lastTrades && p.lastTrades.length)
    ? 'Last: ' + p.lastTrades.slice(0, 5).map(t => `${t.side} ${Math.round(t.entryAsk * 100)}¢→${t.reason === 'settle' ? t.result : Math.round(t.exitPrice * 100) + '¢ ' + t.reason} ${t.pnl >= 0 ? '+' : ''}$${Number(t.pnl).toFixed(2)}`).join(' · ')
    : 'Last: no closed trades yet';
}
function drawPaper() {
  drawPaperAcct('paper', K && K.paper, 'Paper $200');
  drawPaperAcct('paper800', K && K.paper800, 'Paper $800');
}
function setBar(pre, p) {
  const b = p == null ? 50 : p * 100; $(pre + 'b').style.width = b + '%'; $(pre + 's').style.width = (100 - b) + '%';
  $(pre + 'bt').textContent = p == null ? '' : 'BUY ' + b.toFixed(0) + '%'; $(pre + 'st').textContent = p == null ? '' : 'SELL ' + (100 - b).toFixed(0) + '%';
}
function sigmaNow() { const cs = [...c1.values()].filter(c => c.c != null).sort((a, b) => a.t - b.t); const now = Math.floor(Date.now() / 60000) * 60; return Model.vol1m(cs.filter(c => c.t < now).map(c => c.c)); }

// ---------------- UI update ----------------
let lastSig = null;
function ui() {
  const nowS = nowEx;
  drawBars();
  $('kSpot').textContent = fmtP(dispPx != null ? dispPx : spot);
  { const bi = effectiveBook(); setBar('po', bi); if (bi != null) { $('pobt').textContent = 'BIDS ' + (bi * 100).toFixed(0) + '%'; $('post').textContent = 'ASKS ' + ((1 - bi) * 100).toFixed(0) + '%'; } }
  let m = K && K.market; const sc = $('signal'), main = $('sigMain');
  if (K && K.nextMarket && (!m || Date.parse(m.close) <= nowEx()) && Date.parse(K.nextMarket.open) <= nowEx() && nowEx() < Date.parse(K.nextMarket.close)) m = K.nextMarket;
  const fresh = K && kAge() < 60;
  if (!m) { sc.className = 'card sig wait'; main.textContent = K ? 'WAITING FOR NEXT ROUND' : 'CONNECTING TO KALSHI ODDS…'; $('sigReason').textContent = K ? 'No open 15‑minute market in the latest data — retrying automatically.' : 'Loading Kalshi odds from the relay… retrying automatically.'; return; }
  const closeMs = Date.parse(m.close), left = (closeMs - nowS()) / 60e3, total = (closeMs - Date.parse(m.open)) / 60e3;
  $('kStrike').textContent = m.strike ? fmtP(m.strike) : 'TBD';
  $('kWin').textContent = hhmm(Date.parse(m.open)) + ' → ' + hhmm(closeMs);
  $('kLeft').textContent = left > 0 ? Math.floor(left) + ':' + pad(Math.floor((left % 1) * 60)) : '0:00';
  $('kProg').style.width = Math.min(100, Math.max(0, (1 - left / total) * 100)) + '%';
  $('kYes').textContent = m.yesAsk ? Math.round(m.yesAsk * 100) + '¢' : '—'; $('kNo').textContent = m.noAsk ? Math.round(m.noAsk * 100) + '¢' : '—';
  if (spot && m.strike) { const d = spot - m.strike; $('kDist').textContent = (d >= 0 ? '▲ ' : '▼ ') + fmt0(d) + (d >= 0 ? ' above' : ' below') + ' strike' + (relayCb && relayCb.spotSource === 'brti-proxy' ? ' · BRTI proxy ±~$10' : ''); $('kDist').style.color = d >= 0 ? '#22c55e' : '#ef4444'; }
  // Inside the final minute, part of the 60s settlement average is already locked:
  // average the 1s closes inside the settlement window so far.
  let settleAvg = null;
  if (left < 1 && left > 0) {
    const winStart = closeMs / 1000 - 60, nowSec = nowS() / 1000, locked = [];
    for (const c of c1s.values()) if (c.t >= winStart && c.t < nowSec && c.c) locked.push(c.c);
    if (locked.length && locked.length >= 0.5 * Math.max(1, (1 - left) * 60)) settleAvg = locked.reduce((a, b) => a + b, 0) / locked.length;
  }
  const sg = Model.signal({ spot, strike: m.strike, minsLeft: left, sigma: sigmaNow() ?? K.sigma, yesAsk: m.yesAsk, noAsk: m.noAsk, settleAvg, pressure: pressure(30e3)?.buy ?? null });
  lastSig = sg;
  updateFlipBox(sg, m, left);
  if (sg.pUp != null) $('kModel').textContent = `Model: ${((sg.pUpShown ?? sg.pUp) * 100).toFixed(0)}% up · Kalshi YES ${Math.round(m.yesAsk * 100)}% (ask)`;
  const flip = $('sigFlip'), conf = $('sigConf');
  if (!m.strike) { sc.className = 'card sig wait'; main.textContent = 'WAITING FOR STRIKE'; $('sigReason').textContent = 'Kalshi hasn\'t published this round\'s target price yet.'; flip.classList.add('hide'); conf.classList.add('hide'); return; }
  if (left <= 0) { sc.className = 'card sig wait'; main.textContent = 'ROUND SETTLING…'; $('sigReason').textContent = 'Waiting for the next 15‑minute round.'; flip.classList.add('hide'); conf.classList.add('hide'); return; }
  // ---------- guidance state machine ----------
  const sim = new URLSearchParams(location.search).get('sim');
  let liveBuy = pressure(10e3)?.buy ?? null;
  const cf = clientConfluence(m, sg);
  lastCf = cf;
  const ex = GG.entered ? Confluence.exitSignals({ p: pressObjC(), c1: bars1m() }, GG.entered) : {};
  let gv = Guide.step(GG, { ticker: m.ticker, now: nowEx(), sg, left, liveBuy, yesBid: m.yesBid, yesAsk: m.yesAsk, noBid: m.noBid, noAsk: m.noAsk, fresh: true,
    confluenceCall: cf && cf.call, confluenceReason: cf ? (cf.call === 'UP' ? cf.reasonUp : cf.call === 'DOWN' ? cf.reasonDn : '') : '', pressureFlip: ex.pressureFlip, chartBreak: ex.chartBreak, lockChk: clientLock(m, sg) });
  if (sim) gv = simView(sim, gv, sg);
  // suppression: a flip-likely warning / elevated flip chance means it is not shown as locked
  const flipLikelyUi = !!((sg.flipWarn && sg.call !== 'COIN FLIP') || (sg.flipChance != null && sg.flipChance > 0.05));
  if (gv.state === 'LOCKED' && flipLikelyUi) gv = { ...gv, state: gv.G.entered && !gv.G.exited ? 'HOLD' : gv.G.entered ? 'EXIT' : 'NONE', side: gv.G.entered || null, lockSuppressed: true };
  renderGuidance(gv, sg, m);
  try { trackLock(gv, m); } catch (e) { console.error('E:lock', e.message); }
  window.__gv = gv; try { updateTargets(gv); } catch (e) { console.error('E:targets', e.message); } try { cpTick(); cpMarkers(); cpSegments(); } catch (e) { console.error('E:cp', e.message); }
  if (sim) { conf.classList.add('hide'); flip.classList.add('hide'); }
  else if (sg.pUpShown != null || sg.pUp != null) { const p = sg.pUpShown ?? sg.pUp; conf.textContent = `Model odds: Up ${(p * 100).toFixed(0)}% / Down ${((1 - p) * 100).toFixed(0)}%`; conf.classList.remove('hide'); } else conf.classList.add('hide');
  if (sg.flipWarn && sg.call !== 'COIN FLIP') flip.classList.remove('hide'); else flip.classList.add('hide');
  let reason = sg.reason + (sg.flipWarn && sg.call !== 'COIN FLIP' ? ' · Flip risk: ' + sg.flipWarn + '.' : '');
  if (lastCf && ['ENTER', 'HOLD'].includes(gv.state) && gv.side) { const r = gv.side === 'UP' ? lastCf.reasonUp : lastCf.reasonDn; if (r) reason = r.charAt(0).toUpperCase() + r.slice(1) + '.'; }
  else if (lastCf && gv.state === 'NONE' && (sg.call === 'UP' || sg.call === 'DOWN')) reason = 'Chart/pressure confluence not confirmed — ' + reason;
  const oddsAge = kAge();
  if (oddsAge != null && oddsAge >= 60) {
    const note = `⚠ Kalshi odds stale · ${Math.round(oddsAge)}s old`;
    if (oddsAge >= 90 && gv.state !== 'LOCKED') {
      sc.className = 'card sig wait'; main.textContent = 'PAUSED — ODDS OFFLINE';
      reason = 'Kalshi odds are stale, so no new signal. BTC price & chart below are still live. ' + note;
    } else reason = note + (gv.state === 'LOCKED' ? ' — lock still shown from BTC price, chart and pressure' : ' — signal shown from BTC price, chart and pressure') + '. ' + reason;
  }
  $('sigReason').textContent = reason;
  const e = (K.history || []).find(x => x.ticker === m.ticker);
  $('sigLogged').textContent = e ? `Tracker logged this round at ${hhmmss(Date.parse(e.time))}: ${e.call === 'UP' || e.call === 'DOWN' ? 'ENTER ' + e.call : e.call + ' (skip)'}` : 'Tracker has not logged a call for this round yet.';
}
// ---------------- confluence inputs ----------------
let lastCf = null;
const bars1m = () => [...c1.values()].filter(c => c.o != null && c.c != null && isFinite(c.h) && isFinite(c.l)).sort((a, b) => a.t - b.t).map(c => ({ t: c.t, o: c.o, h: c.h, l: c.l, c: c.c }));
const bars5s = () => [...c5.values()].filter(c => c.o != null && c.c != null).sort((a, b) => a.t - b.t).map(c => ({ t: c.t, o: c.o, h: c.h, l: c.l, c: c.c }));
const pressObjC = () => ({ live: pressure(10e3)?.buy ?? null, m1: pressure(60e3)?.buy ?? null, m3: pressure(180e3)?.buy ?? null, book: effectiveBook() });
function clientLock(m, sg) {
  const c1b = bars1m(); if (c1b.length < 25 || !m.strike || spot == null || sg.pUpRaw == null) return null;
  const z = ConfInputs.zones1m(c1b, spot);
  return Confluence.lockCheck({ c1: c1b, strike: m.strike, spot, p: pressObjC(), zones: { demand: z.demand, supply: z.supply, atr: z.atr }, pUpRaw: sg.pUpRaw, z: sg.z, flipChance: sg.flipChance, flipWarn: sg.flipWarn && sg.call !== "COIN FLIP" ? sg.flipWarn : null });
}
function clientConfluence(m, sg) {
  const c1b = bars1m(); if (c1b.length < 25 || !m.strike || spot == null) return null;
  const z = ConfInputs.zones1m(c1b, spot);
  return Confluence.evaluate({ c1: c1b, c5: bars5s(), strike: m.strike, spot, atr1m: z.atr, p: pressObjC(), minsLeft: (Date.parse(m.close) - nowEx()) / 60e3, nowMs: nowEx(), of: { m1: orderFlow(60e3), m3: orderFlow(180e3) }, vwap: relayCb && relayCb.vwap60 ? relayCb.vwap60 : null, zones: { demand: z.demand, supply: z.supply }, model: { pUp: sg.pUp, yesAsk: m.yesAsk, noAsk: m.noAsk } });
}
// ---------------- guidance rendering ----------------
const GG = Guide.create();
const LS = s => s;
function simView(sim, gv, sg) { // debug only (?sim=enter|hold|exit|locked|tp) — simulated, labelled on screen
  const side = sim.endsWith('short') ? 'DOWN' : 'UP';
  const G = { entered: side, entryPrice: 0.62, log: [{ t: nowEx() - 240e3, state: 'ENTER ' + LS(side), reason: 'Suggested entry ' + LS(side) + ' at 62¢ (Kalshi ask)' }] };
  const base = sim.replace('short', '').replace('long', '');
  Object.assign(sg, { pUp: side === 'UP' ? 0.8 : 0.2, pUpShown: side === 'UP' ? 0.8 : 0.2, flipChance: 0.2, leadByPrice: side, reason: 'SIMULATED debug state — model/flip numbers here are placeholders.' });
  updateFlipBox(sg, K.market, 5);
  if (base === 'exit') G.log.push({ t: nowEx() - 60e3, state: 'EXIT ' + LS(side), reason: 'EXIT ' + LS(side) + ' NOW: flip chance rose to 44%' });
  if (base === 'locked') G.log.push({ t: nowEx() - 30e3, state: 'LOCKED', reason: 'LOCKED · ' + LS(side) + ': model 98.6% for ' + LS(side) + ', flip chance 1.4%, held 8s' });
  const st = { enter: 'ENTER', hold: 'HOLD', exit: 'EXIT', locked: 'LOCKED', tp: 'HOLD' }[base] || 'HOLD';
  return { state: st, side, G, tp: base === 'tp', simulated: true };
}
let lastAlertKey = null, muted = localStorage.getItem('muted') === '1';
function alertUser(kind) {
  if (muted) return;
  try { navigator.vibrate && navigator.vibrate(kind === 'LOCKED' ? [120, 60, 120] : 150); } catch (e) {}
  try {
    const ac = alertUser.ac || (alertUser.ac = new (window.AudioContext || window.webkitAudioContext)());
    const o = ac.createOscillator(), g = ac.createGain(); o.connect(g); g.connect(ac.destination);
    o.frequency.value = kind === 'EXIT' ? 420 : kind === 'LOCKED' ? 880 : kind === 'CP' ? 990 : 660; g.gain.value = 0.08;
    o.start(); o.stop(ac.currentTime + 0.18);
  } catch (e) {}
}
function renderConfluence(gv) {
  const cf = lastCf, cb = $('confBox'), fb = $('fxBox');
  if (!cf || !cf.factors) { cb.innerHTML = ''; fb.innerHTML = ''; return; }
  // which side to show confidence for: entered/locked side, else confluence call, else model lean
  let side = gv.side || cf.call || null;
  if (!side) side = (cf.confUp >= cf.confDn) ? 'UP' : 'DOWN';
  const c = side === 'UP' ? (cf.confUpCal != null ? cf.confUpCal : cf.confUp) : (cf.confDnCal != null ? cf.confDnCal : cf.confDn), lab = side === 'UP' ? cf.labelUp : cf.labelDn;
  const lk = gv.lockChk;
  if (lk && (gv.state === 'LOCKED' || gv.nearly)) {
    const c = gv.state === 'LOCKED' && gv.G.lockConf != null ? Math.max(gv.G.lockConf, lk.conf) : lk.conf;
    const isLk = gv.state === 'LOCKED';
    cb.innerHTML = `${isLk ? 'Lock confidence' : 'Confidence'}: ${Math.round(c * 100)}% <span class="lab ${c >= 0.85 ? 'HIGH' : c >= 0.7 ? 'MEDIUM' : 'LOW'}">${c >= 0.85 ? 'HIGH' : c >= 0.7 ? 'MEDIUM' : 'LOW'}</span> <small style="font-size:12px;color:var(--mut)">${isLk ? 'LOCKED' : 'NOT CONFIRMED'} · ${lk.leader}</small>`;
    fb.innerHTML = `<div class="col"><div class="hd">${isLk ? 'Lock checks' : 'Checks (needs 95%+ and everything agreeing)'}</div><div class="i">${lk.mathOk ? '✅' : '❌'} Model/time math: ${(lk.pLead * 100).toFixed(1)}% for ${lk.leader}, ${lk.z.toFixed(1)}σ from strike (needs ≥95%, ≥1.6σ)</div>` + lk.ok.map(x => `<div class="i">✅ ${x}</div>`).join('') + lk.missing.map(x => `<div class="i">❌ ${x}</div>`).join('') + `</div>`;
    return;
  }
  const show = !!lastCf;
  cb.innerHTML = show ? `Confidence: ${Math.round(c * 100)}% <span class="lab ${lab}">${lab}</span> <small style="font-size:12px;color:var(--mut)">${side}</small>` : '';
  const col = s => {
    const r = s === 'up' ? cf.up : cf.dn, rows = [];
    const line = (ok, txt) => `<div class="i">${ok ? '✅' : '❌'} ${txt}</div>`;
    rows.push(`<div class="hd ${s}">${s === 'up' ? 'UP' : 'DOWN'} factors</div>`);
    rows.push(line(r.chartOk, 'Chart trend/momentum'));
    rows.push(line(r.pressOk, 'Buy/sell pressure'));
    rows.push(line(r.zoneOk && !r.zoneBlocked, r.zoneBlocked ? 'Blocked by nearby zone' : 'Zones'));
    rows.push(line(r.edgeOk, 'Model vs Kalshi edge'));
    if (r.guard) rows.push(`<div class="i">⛔ ${r.guard}</div>`);
    for (const g of ['chart', 'zones', 'pressure']) for (const x of cf.factors[g][s]) if (x.ok && g !== 'pressure') rows.push(`<div class="i" style="color:var(--mut)">· ${x.text}</div>`);
    const pr = cf.factors.pressure[s].filter(x => x.ok).map(x => x.text);
    if (pr.length) rows.push(`<div class="i" style="color:var(--mut)">· ${pr.join(', ')}</div>`);
    return `<div class="col">${rows.join('')}</div>`;
  };
  fb.innerHTML = col('up') + col('down');
}
function renderGuidance(gv, sg, m) {
  const sc = $('signal'), main = $('sigMain'), sub = $('sigSub');
  const st = gv.state, side = gv.side, L = side ? LS(side) : '';
  let cls = '', title = '', subtxt = '';
  if (st === 'LOCKED') { cls = 'locked'; title = '🔒 LOCKED · ' + L; subtxt = 'hold till the timer runs out'; }
  else if (st === 'EXIT') { cls = 'exit'; title = 'EXIT ' + L + ' NOW'; const last = gv.G.log.filter(x => x.state.startsWith('EXIT')).pop(); subtxt = last ? last.reason.replace(/^EXIT \w+ NOW: /, '') : ''; }
  else if (st === 'ENTER' || st === 'HOLD') {
    cls = (st === 'HOLD' ? 'hold ' : '') + (side === 'UP' ? 'up' : 'down');
    title = st === 'ENTER' ? (side === 'UP' ? 'ENTER UP ▲' : 'ENTER DOWN ▼') : 'HOLD ' + L;
    const ep = gv.G.entryPrice != null ? Math.round(gv.G.entryPrice * 100) + '¢' : '—';
    subtxt = (st === 'HOLD' ? 'Entered ' + L + ' at ' + ep + ' · side still leads and edge holds' : 'Suggested entry ' + L + ' at ' + ep + ' (Kalshi ask)');
    if (gv.tp) subtxt += ' · 💰 Take profit available: Kalshi bid for ' + L + ' is 90¢+';
  } else {
    cls = { UP: 'up', DOWN: 'down', 'COIN FLIP': 'flip', 'NO EDGE': 'none' }[sg.call] || 'none';
    title = sg.call === 'COIN FLIP' ? "COIN FLIP — DON'T ENTER THIS ROUND" : 'NO EDGE — SKIP THIS ROUND';
    if (gv.lockBroken) subtxt = '⚠ Earlier confirmation broke — conditions no longer hold';
  }
  if (gv.lockPending && st !== 'LOCKED') subtxt += (subtxt ? ' · ' : '') + 'Confirming… (needs 6s)';
  if (gv.nearly && st !== 'LOCKED' && gv.lockChk) { cls += ' nearly'; title = 'STRONG LEAN · ' + gv.lockChk.leader + ' — NOT CONFIRMED'; subtxt = 'Model is 95%+ for ' + gv.lockChk.leader + ', but not confirmed yet: ' + gv.lockChk.missing.join('; ') + (subtxt ? ' · ' + subtxt : ''); }
  if (gv.simulated) subtxt += ' · SIMULATED (debug)';
  sc.className = 'card sig ' + cls;
  main.textContent = title; sub.textContent = subtxt;
  // alerts on transitions
  const key = m.ticker + '|' + st + '|' + (gv.G.exited ? 'x' : '');
  if (lastAlertKey !== null && key !== lastAlertKey && ['ENTER', 'EXIT', 'LOCKED'].includes(st) && !gv.simulated) alertUser(st);
  lastAlertKey = key;
  renderConfluence(gv);
  const log = gv.G.log || [];
  $('tlog').innerHTML = log.length ? '<b>This round:</b>' + log.filter(x => x.state !== 'LOCK LOST' || true).map(x => { const stt = x.state === 'LOCK LOST' ? 'CONFIRMATION LOST' : x.state; const rs = x.state === 'LOCK LOST' ? x.reason.replace(/^Lock lost:/, 'Earlier confirmation broke:') : x.reason.replace(/^(ENTER|EXIT|LOCKED)[^:]*: /, ''); return `<div>${hhmmss(x.t)} · <b>${stt}</b> — ${rs}</div>`; }).join('') : '';
}
$('muteBtn').addEventListener('click', e => { muted = !muted; localStorage.setItem('muted', muted ? '1' : '0'); e.currentTarget.textContent = muted ? '🔕 Muted' : '🔔 Sound'; try { if (!muted) alertUser('ENTER'); } catch (x) {} });
if (muted) $('muteBtn').textContent = '🔕 Muted';
// ---------------- flip chance box + sparkline ----------------
const flipHist = []; let flipRound = null;
function updateFlipBox(sg, m, left) {
  const o = $('fbOdds'), f = $('fbFlip'), sub = $('fbSub'), pred = $('fbPred'), box = $('flipBox');
  if (!m.strike || sg.pUp == null || sg.flipChance == null) { o.innerHTML = 'Up — / Down —'; f.textContent = 'Flip chance: —'; pred.textContent = 'PREDICTED FINAL —'; pred.className = 'fb-pred'; box.classList.remove('danger'); sub.innerHTML = '&nbsp;'; return; }
  const up = sg.pUpShown * 100, dn = 100 - up;
  o.innerHTML = `<span class="u">Up ${up.toFixed(0)}%</span> / <span class="d">Down ${dn.toFixed(0)}%</span>`;
  const fc = sg.flipChance * 100;
  const level = fc > 40 ? 'HIGH' : fc >= 15 ? 'MEDIUM' : 'LOW';
  pred.innerHTML = `PREDICTED FINAL: <span class="${sg.predFinal === 'UP' ? 'u' : 'd'}">${sg.predFinal} ${(sg.predConf * 100).toFixed(0)}%</span>`;
  pred.className = 'fb-pred ' + (sg.predFinal === 'UP' ? 'up' : 'down');
  f.textContent = 'Flip chance: ' + fc.toFixed(0) + '% · ' + level;
  f.className = 'fb-flip ' + (level === 'HIGH' ? 'hi' : level === 'LOW' ? 'lo' : 'med');
  const callActive = sg.call === 'UP' || sg.call === 'DOWN';
  const danger = callActive && fc > 40;
  box.classList.toggle('danger', danger);
  const adj = sg.flowAdj ? (sg.flowAdj > 0 ? ' · flow favors ' : ' · flow against ') + sg.leadByPrice : '';
  const locked = sg.settleLocked > 0 ? ` · settlement ${Math.round(sg.settleLocked * 100)}% locked` : '';
  sub.textContent = danger
    ? `⚠ CALL IN DANGER — ${sg.call} call but flip chance is ${fc.toFixed(0)}%${locked}`
    : `Now ${sg.dist >= 0 ? 'ABOVE' : 'BELOW'} strike by ${fmt0(sg.dist)} (${sg.leadByPrice} leads) · chance it flips to ${sg.leadByPrice === 'UP' ? 'DOWN' : 'UP'} by close${adj}${locked}`;
  if (flipRound !== m.ticker) { flipRound = m.ticker; flipHist.length = 0; }
  if (left > 0) { const t = nowEx(); if (!flipHist.length || t - flipHist[flipHist.length - 1][0] > 4000) flipHist.push([t, fc, Date.parse(m.open), Date.parse(m.close)]); }
  drawSpark();
}
function drawSpark() {
  const cv = $('flipSpark'); if (!cv) return; const dpr = Math.min(devicePixelRatio || 1, 2), w = cv.clientWidth, h = 34;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const x = cv.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, w, h);
  if (flipHist.length < 2) return;
  const t0 = flipHist[0][2], t1 = flipHist[0][3];
  x.fillStyle = 'rgba(148,163,184,.7)'; x.font = '9px -apple-system,sans-serif'; x.textBaseline = 'top';
  x.fillText('flip % · round ' + hhmm(t0) + '–' + hhmm(t1), 3, 1); x.textAlign = 'right'; x.fillText(flipHist[flipHist.length - 1][1].toFixed(0) + '%', w - 3, 1); x.textAlign = 'left';
  const X = t => (t - t0) / (t1 - t0) * (w - 4) + 2, Y = v => h - 3 - v / 100 * (h - 6);
  x.strokeStyle = 'rgba(148,163,184,.35)'; x.setLineDash([3, 3]); x.beginPath(); x.moveTo(2, Y(50)); x.lineTo(w - 2, Y(50)); x.stroke(); x.setLineDash([]);
  x.strokeStyle = '#fbbf24'; x.lineWidth = 1.6; x.beginPath();
  flipHist.forEach((p, i) => i ? x.lineTo(X(p[0]), Y(p[1])) : x.moveTo(X(p[0]), Y(p[1]))); x.stroke();
  const lp = flipHist[flipHist.length - 1]; x.fillStyle = '#fbbf24'; x.beginPath(); x.arc(X(lp[0]), Y(lp[1]), 2.6, 0, 7); x.fill();
  x.strokeStyle = 'rgba(56,189,248,.5)'; x.setLineDash([2, 3]); const nx = X(nowEx()); x.beginPath(); x.moveTo(nx, 10); x.lineTo(nx, h - 1); x.stroke(); x.setLineDash([]);
}
let histSig = '';
function history() {
  if (!K || !K.history) return;
  const sig = K.history.length + '|' + (K.history[0] ? K.history[0].ticker + K.history[0].result + K.history[0].locked : '') + '|' + (K.stats ? K.stats.settledCalls + '/' + K.stats.pendingCalls : '');
  if (sig === histSig) return; histSig = sig;
  const st = K.stats || {}, pct = x => x == null ? '—' : Math.round(x * 100) + '%';
  $('acc').innerHTML = `<div><b>${pct(st.accuracy)}</b><small>accuracy · ${st.correct || 0}/${st.settledCalls || 0} settled calls</small></div>${st.early ? `<div><b>${st.early.n ? Math.round(st.early.ok / st.early.n * 100) + '%' : '—'}</b><small>early call accuracy · ${st.early.ok}/${st.early.n} entered in first 3 min</small></div>` : ''}${st.final ? `<div><b>${st.final.n ? Math.round(st.final.ok / st.final.n * 100) + '%' : '—'}</b><small>final call accuracy (no lock) · ${st.final.ok}/${st.final.n} settled calls</small></div>` : ''}<div><b>${pct(st.kalshiFavAccuracy)}</b><small>Kalshi favorite, same rounds</small></div><div><b>${st.locks && st.locks.n ? Math.round(st.locks.ok / st.locks.n * 100) + '%' : '—'}</b><small>🔒 LOCKED reliability · ${st.locks ? st.locks.ok : 0}/${st.locks ? st.locks.n : 0}</small></div>${(() => { const h = K.history || []; const nl = h.filter(e => e.result && !e.locked).length; return `<div><b>${nl}</b><small>rounds settled with no lock</small></div>`; })()}<div><b>${(st.coinFlipMarkets || 0)}</b><small>coin‑flip skips</small></div>${st.confBuckets ? `<div><b>${['HIGH', 'MEDIUM'].map(k => st.confBuckets[k][1] ? Math.round(st.confBuckets[k][0] / st.confBuckets[k][1] * 100) + '%' : '—').join(' / ')}</b><small>accuracy by confidence HIGH / MEDIUM (${st.confBuckets.HIGH[1]} / ${st.confBuckets.MEDIUM[1]})</small></div>` : ''}<div><b>${(st.noEdgeMarkets || 0)}</b><small>no‑edge skips</small></div>`;
  $('accSmall').textContent = st.pendingCalls ? st.pendingCalls + ' pending' : '';
  const rows = K.history.map(e => {
    const call = e.call === 'UP' ? '<span class="c-up">ENTER UP</span>' : e.call === 'DOWN' ? '<span class="c-down">ENTER DOWN</span>' : e.call === 'COIN FLIP' ? '<span class="c-flip">COIN FLIP skip</span>' : 'No edge skip';
    const isCall = e.call === 'UP' || e.call === 'DOWN';
    const res = e.result ? 'BTC ' + e.result : '<span style="color:var(--mut)">' + (nowEx() > Date.parse(e.close) ? 'settling…' : 'open') + '</span>';
    const mark = !isCall ? '' : e.correct == null ? '…' : e.correct ? '<span class="ok">✓ right</span>' : '<span class="bad">✗ wrong</span>';
    const cf = e.entered ? `<small>${e.rule ? 'confluence entry' : 'guidance entry (old rule)'} ${e.entered}${e.entryConf != null ? ' · conf ' + Math.round((e.entryConfCal != null ? e.entryConfCal : e.entryConf) * 100) + '% ' + (e.entryConfLabel || '') : ''}${e.rule ? ' · new rule' : ''}</small>` : '';
    const lock = e.locked ? `<small class="${e.lockCorrect == null ? '' : e.lockCorrect ? 'ok' : 'bad'}">🔒 LOCKED · ${e.locked}${e.lockCorrect == null ? '' : e.lockCorrect ? ' ✓ held' : ' ✗ flipped'}${e.lockLost ? ' (confirmation broke earlier)' : ''}${e.lockConf != null ? ' · lock conf ' + Math.round(e.lockConf * 100) + '%' : ''}</small>` : `<small style="color:var(--mut)">${e.result ? 'No lock this round' : 'No lock yet'}</small>`;
    const gd = (e.guide || []).filter(x => !x.state.startsWith('ENTER')).map(x => `<small>${hhmmss(Date.parse(x.t))} ${x.state === 'LOCK LOST' ? 'CONFIRMATION LOST' : x.state}</small>`).join('');
    return `<tr class="${isCall ? '' : 'skip'}"><td>${hhmm(Date.parse(e.close) - 15 * 60e3)}–${hhmm(Date.parse(e.close))}<small>strike ${fmtP(e.strike)}</small></td><td>${call}${cf}${lock}${gd}${e.conf ? '<small>' + Math.round(e.conf * 100) + '% conf</small>' : ''}</td><td>${res}</td><td>${mark}</td></tr>`;
  });
  document.querySelector('#hist tbody').innerHTML = rows.join('') || '<tr><td colspan="4" style="color:var(--mut)">No rounds logged yet — the tracker logs one line per 15‑minute round.</td></tr>';
  try { cpHistory(); } catch (e) { console.error('E:cphist', e.message); }
}

// ---------------- boot ----------------
function tick() { if (dirty) { dirty = false; try { render(); } catch (e) { console.error(e && e.stack || e); } } ui(); }
async function boot() {
  initChart(); requestAnimationFrame(smoothLoop); connect(); kPoll();
  await loadCandles(); backfillTrades(14, 18 * 60e3);
  setInterval(loadCandles, 20000); setInterval(pruneFlow, 30000);
  setInterval(tick, 250); setInterval(history, 5000); setTimeout(history, 1500);
}
boot();
window.__dbg = () => ({ relayCbAt, relaySource: relayCb && relayCb.source, spotSource: relayCb && relayCb.spotSource, pressureLive: pressure(10e3), book: effectiveBook(), fh: flipHist.length,  zones: curZones.map(z => [z.type, Math.round(z.bot), Math.round(z.top), z.touches, z.tested, z.broken||false, +z.strength.toFixed(2), z.next||false]),  tf, spot, wsState, kMode, bars: lastBars.length, c1s: c1s.size, c5: c5.size, c1: c1.size, dispPx, follow, flow: flow.length, K: !!K, sig: lastSig });

// ---------------- demand / supply zones (overlay canvas) ----------------
let zonesOn = true, curZones = [], zTick = 0, nextDem = null, nextSup = null;
const ZN = { 1: { swing: 8, look: 360 }, 5: { swing: 5, look: 360 }, 60: { swing: 3, look: 180 } };
function atr(b, n = 14) { let s = 0, k = 0; for (let i = Math.max(1, b.length - n); i < b.length; i++) { s += Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)); k++; } return k ? s / k : 10; }
function computeZones() {
  const all = barsFor(tf), cfg = ZN[tf], b = all.slice(-cfg.look), n = b.length;
  curZones = []; nextDem = nextSup = null; if (n < 12 || spot == null) { drawZones(); zonePanel(); return; }
  const a = atr(b), hgt = Math.max(a * (tf === 1 ? 0.12 : tf === 5 ? 0.18 : 0.26), spot * 0.00006), K_ = cfg.swing;
  const cands = [];
  for (let i = K_; i < n; i++) {
    const lo = b[i].l, hi = b[i].h; let isLo = true, isHi = true;
    for (let j = Math.max(0, i - K_); j < Math.min(n, i + K_ + 1); j++) { if (j === i) continue; if (b[j].l < lo) isLo = false; if (b[j].h > hi) isHi = false; }
    if (isLo && i < n - 1) { // demand: base at swing low
      cands.push({ type: 'demand', bot: lo, top: lo + hgt, i, t: b[i].t, touches: 1 });
    }
    if (isHi && i < n - 1) {
      cands.push({ type: 'supply', top: hi, bot: hi - hgt, i, t: b[i].t, touches: 1 });
    }
  }
  const merged = cands.map(z => ({ ...z }));
  // collapse near-duplicate same-type zones (keep the most recent), never widening bands
  {
    const keep = [];
    for (const z of merged.sort((x, y) => y.i - x.i)) {
      const dup = keep.find(q => q.type === z.type && z.bot <= q.top + hgt * 0.6 && q.bot <= z.top + hgt * 0.6);
      if (dup) dup.touches++; else keep.push(z);
    }
    merged.length = 0; merged.push(...keep);
  }
  // buy/sell volume inside zone from per-trade price bins (taker side); touches & tested after formation
  const flowFrom = flowFrom1m();
  for (const z of merged) {
    let buy = 0, sell = 0, haveFlow = false, touches = 0, tested = false, lastTouch = z.i;
    for (let k = 0; k < n; k++) {
      const c = b[k];
      if (c.t >= flowFrom || tf < 60) haveFlow = haveFlow || !!c.pb;
      if (c.pb) for (const bk in c.pb) { const p = +bk * BIN; if (p >= z.bot - BIN / 2 && p <= z.top + BIN / 2) { const v = c.pb[bk]; if (v > 0) buy += v; else sell -= v; } }
    }
    let inZone = false;
    for (let k = z.i + 1; k < n; k++) {
      const c = b[k], hit = c.l <= z.top && c.h >= z.bot;
      if (hit && !inZone) { touches++; lastTouch = k; }
      inZone = hit;
      if (z.type === 'demand' && c.c < z.bot) z.broken = true;
      if (z.type === 'supply' && c.c > z.top) z.broken = true;
    }
    z.touches = Math.max(1, touches + 1); z.buy = buy; z.sell = sell; z.haveFlow = haveFlow && (buy + sell) > 0;
    z.tested = touches > 0; z.recency = n > 1 ? lastTouch / (n - 1) : 1; z.n = n;
  }
  let zones = merged.filter(z => !z.broken);
  const maxVol = Math.max(1e-9, ...zones.map(z => z.type === 'demand' ? z.buy : z.sell));
  for (const z of zones) {
    const vol = z.haveFlow ? (z.type === 'demand' ? z.buy : z.sell) / maxVol : 0.35;
    z.strength = 0.5 * vol + 0.25 * Math.min(1, z.touches / 3) + 0.25 * z.recency;
  }
  // keep the strongest few per side near price
  const near = (z) => Math.abs((z.bot + z.top) / 2 - spot) <= spot * 0.012;
  const overlaps = (x, y) => x.bot <= y.top + a * 0.15 && y.bot <= x.top + a * 0.15;
  const extra = (type, nx) => zones.filter(z => z.type === type && near(z) && z !== nx && !overlaps(z, nx || { bot: Infinity, top: -Infinity }))
    .filter(z => !(nextDem && overlaps(z, nextDem)) && !(nextSup && overlaps(z, nextSup)))
    .sort((x, y) => y.strength - x.strength)[0];
  // next predicted: nearest untested zone below (demand) / above (supply); rank by strength within reach
  const pickNext = type => {
    const pool = zones.filter(z => z.type === type && (type === 'demand' ? z.bot < spot : z.top > spot));
    const dist = z => type === 'demand' ? Math.max(0, spot - z.top) : Math.max(0, z.bot - spot);
    const R = Math.max(a * 10, spot * 0.004);
    const within = pool.filter(z => dist(z) <= R);
    const untested = within.filter(z => !z.tested);
    const use = within;
    const best = use.sort((x, y) => (y.strength - 0.9 * dist(y) / R + (y.tested ? 0 : 0.25)) - (x.strength - 0.9 * dist(x) / R + (x.tested ? 0 : 0.25)))[0] || null;
    if (best) best.fallback = !!best.tested;
    return best;
  };
  nextDem = pickNext('demand'); nextSup = pickNext('supply');
  curZones = [nextDem, nextSup, extra('demand', nextDem), extra('supply', nextSup)].filter(Boolean);
  curZones = curZones.filter((z, i) => curZones.indexOf(z) === i);
  for (const z of curZones) z.next = false; for (const z of [nextDem, nextSup]) if (z) { z.next = true; if (!curZones.includes(z)) curZones.push(z); }
  drawZones(); zonePanel();
}
function drawZones() {
  const cv = $('zoneCv'); if (!cv || !chart) return; const dpr = Math.min(devicePixelRatio || 1, 2), W = cv.clientWidth, H = cv.clientHeight;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
  const x = cv.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, W, H);
  if (!zonesOn) return;
  let pw = 60; try { pw = chart.priceScale('right').width(); } catch (e) {}
  const plotR = W - pw, ts = chart.timeScale();
  drawProfile(x, plotR);
  for (const z of curZones) {
    const y1 = candleS.priceToCoordinate(z.top), y2 = candleS.priceToCoordinate(z.bot);
    if (y1 == null || y2 == null) continue;
    let x0 = ts.timeToCoordinate(z.t); if (x0 == null || x0 < 0) x0 = 0; if (x0 > plotR) continue;
    const dem = z.type === 'demand', col = dem ? '34,197,94' : '239,68,68';
    const top = Math.min(y1, y2), hgt = Math.max(3, Math.abs(y2 - y1));
    const zEnd = Math.max(x0 + 10, plotR - profileW() - 14);
    x.fillStyle = `rgba(${col},${z.next ? 0.16 : 0.09})`; x.fillRect(x0, top, zEnd - x0, hgt);
    x.strokeStyle = `rgba(${col},${z.next ? 0.85 : 0.45})`; x.lineWidth = 1; x.setLineDash(z.next ? [] : [4, 3]);
    x.strokeRect(x0 + 0.5, top + 0.5, zEnd - x0 - 1, hgt - 1); x.setLineDash([]);
  }
  drawZoneLabels(x, plotR);
}
function drawZoneLabels(x, plotR) {
  const zEnd = Math.max(10, plotR - profileW() - 14), placed = [];
  for (const z of curZones) {
    const y1 = candleS.priceToCoordinate(z.top), y2 = candleS.priceToCoordinate(z.bot);
    if (y1 == null || y2 == null) continue;
    const dem = z.type === 'demand', col = dem ? '34,197,94' : '239,68,68';
    const mid = (Math.min(y1, y2) + Math.max(y1, y2)) / 2;
    const lbl = (z.next ? (dem ? 'NEXT DEMAND ' : 'NEXT SUPPLY ') : (dem ? 'Demand ' : 'Supply ')) + '$' + Math.round(z.bot).toLocaleString() + '–' + Math.round(z.top).toLocaleString();
    x.font = (z.next ? 'bold ' : '') + '10px -apple-system,sans-serif'; x.textBaseline = 'middle';
    const tw = x.measureText(lbl).width + 8, lx = Math.max(3, zEnd - tw - 2);
    let ly = dem ? mid + 9 : mid - 9;   // demand label just below band, supply just above
    for (let guard = 0; guard < 6 && placed.some(p => Math.abs(p.y - ly) < 14 && lx < p.r && p.l < lx + tw); guard++) ly += dem ? 14 : -14;
    placed.push({ y: ly, l: lx, r: lx + tw });
    x.fillStyle = 'rgba(11,15,23,.82)'; x.fillRect(lx, ly - 7, tw, 14);
    x.fillStyle = `rgb(${col})`; x.fillText(lbl, lx + 4, ly + 0.5);
  }
}
let lastProfileW = 0;
function profileW() { return lastProfileW; }
let profCache = { at: 0, bins: null, mx: 0 };
function drawProfile(x, plotR) {
  if (!zonesOn || !tape.length) return;
  if (Date.now() - profCache.at > 1000) {
    const cut = Date.now() - 30 * 60e3, bins = new Map(); let mx = 0;
    for (const [t, p, b, s] of tape) { if (t < cut) continue; const k = Math.round(p / BIN); const e = bins.get(k) || [0, 0]; e[0] += b; e[1] += s; bins.set(k, e); mx = Math.max(mx, e[0] + e[1]); }
    profCache = { at: Date.now(), bins, mx };
  }
  const bins = profCache.bins, mx = profCache.mx;
  if (!mx) { lastProfileW = 0; return; } const maxW = Math.min(48, plotR * 0.15); lastProfileW = maxW;
  for (const [k, [b, s]] of bins) {
    const ya = candleS.priceToCoordinate(k * BIN + BIN / 2), yb = candleS.priceToCoordinate(k * BIN - BIN / 2);
    if (ya == null || yb == null) continue; const top = Math.min(ya, yb), h = Math.max(1, Math.abs(yb - ya) - 1);
    const wb = b / mx * maxW, ws = s / mx * maxW;
    x.fillStyle = 'rgba(34,197,94,.55)'; x.fillRect(plotR - wb - ws, top, wb, h);
    x.fillStyle = 'rgba(239,68,68,.55)'; x.fillRect(plotR - ws, top, ws, h);
  }
  x.fillStyle = 'rgba(203,213,225,.75)'; x.font = '9px -apple-system,sans-serif'; x.textBaseline = 'top'; x.textAlign = 'right';
  x.fillText('vol·price', plotR - 3, 18); x.textAlign = 'left';
}
function zoneText(z, kind) {
  if (!z) return `<b>${kind === 'demand' ? 'Next demand' : 'Next supply'}</b><small>No untested ${kind} zone ${kind === 'demand' ? 'below' : 'above'} price within reach on this timeframe.</small>`;
  const mid = (z.bot + z.top) / 2, d = mid - spot, strike = K && K.market && K.market.strike;
  const vs = strike ? (z.bot > strike ? 'above strike' : z.top < strike ? 'below strike' : 'straddles strike') : '';
  const flow = z.haveFlow ? ` · ${kind === 'demand' ? 'buy' : 'sell'} vol ${(kind === 'demand' ? z.buy : z.sell).toFixed(2)} BTC` : '';
  return `<b>${kind === 'demand' ? 'Next demand' : 'Next supply'} $${Math.round(z.bot).toLocaleString()}–$${Math.round(z.top).toLocaleString()}</b> <span style="color:var(--mut)">(${d >= 0 ? '+' : '−'}$${Math.abs(d).toFixed(0)} from price)</span><small>${vs ? vs + ' · ' : ''}strength ${(z.strength * 100).toFixed(0)}/100 · ${z.touches} touch${z.touches > 1 ? 'es' : ''}${flow}${z.fallback ? ' · already tested (no untested zone in reach)' : ' · untested'} · estimate</small>`;
}
function zonePanel() {
  $('zpTf').textContent = tf === 1 ? '1s' : tf === 5 ? '5s' : '1m';
  $('zDem').innerHTML = zoneText(nextDem, 'demand'); $('zSup').innerHTML = zoneText(nextSup, 'supply');
}
$('znBtn').addEventListener('click', e => { zonesOn = !zonesOn; e.currentTarget.classList.toggle('zon', zonesOn); e.currentTarget.textContent = zonesOn ? 'Zones: ON' : 'Zones: OFF'; drawZones(); });
let zonesComputeLast = 0;
setInterval(() => { if (tf === 1 && Date.now() - zonesComputeLast < 4000) return; zonesComputeLast = Date.now(); try { computeZones(); } catch (e) { console.error('E:zones', e.message); } }, 2000);
// drawZones is driven by the rAF smooth loop so overlays track follow-scroll


// ---------------- projected UP / DOWN targets (chart price lines; indicator only) ----------------
let targetsOn = true, tgLines = { up: null, dn: null }, tgState = { up: null, dn: null, at: 0, key: '' };
let tgDir = { shown: null, cand: null, candAt: 0, key: '', faint: false, lastCall: '' };
function computeTargets(m, left) {
  const c1b = bars1m();
  if (spot == null || c1b.length < 25) return null;
  const sig = sigmaNow() ?? (K && K.sigma); if (!sig) return null;
  const T = Math.max(left - 1, 0) + 1 / 3;                 // same settlement-adjusted remaining time as the model
  const mv = spot * sig * Math.sqrt(Math.max(T, 0.05));    // ~1σ expected move until settlement
  const z = ConfInputs.zones1m(c1b, spot);
  // zone edge facing price: supply bottom (resistance above), demand top (support below)
  const supLvl = z.supply && z.supply.bot > spot ? z.supply.bot : null;
  const demLvl = z.demand && z.demand.top < spot ? z.demand.top : null;
  let up = mv, dn = mv, upSrc = 'volatility', dnSrc = 'volatility';
  if (supLvl != null && supLvl - spot <= mv * 1.25) { up = Math.max(supLvl - spot, mv * 0.35); upSrc = 'supply zone'; }
  if (demLvl != null && spot - demLvl <= mv * 1.25) { dn = Math.max(spot - demLvl, mv * 0.35); dnSrc = 'demand zone'; }
  return { up: spot + up, dn: spot - dn, upSrc, dnSrc, mv };
}
function smoothTargets(t, key) {
  const now = Date.now();
  if (tgState.key !== key || tgState.up == null) { tgState = { up: t.up, dn: t.dn, at: now, key, upSrc: t.upSrc, dnSrc: t.dnSrc }; return tgState; }
  if (now - tgState.at < 5000) return tgState;             // update at most every 5s
  const a = 0.35;                                          // EMA smoothing against jitter
  tgState.up += a * (t.up - tgState.up); tgState.dn += a * (t.dn - tgState.dn);
  tgState.at = now; tgState.upSrc = t.upSrc; tgState.dnSrc = t.dnSrc;
  return tgState;
}
function setTgLine(side, price, active, title) {
  const cur = tgLines[side];
  const color = side === "up" ? (active ? "rgba(34,197,94,.75)" : "rgba(34,197,94,.35)") : (active ? "rgba(239,68,68,.75)" : "rgba(239,68,68,.35)");
  const sig = `${Math.round(price)}|${active}|${targetsOn}`;
  if (cur && cur.sig === sig) return;
  if (cur) { try { candleS.removePriceLine(cur.l); } catch (e) {} tgLines[side] = null; }
  if (!targetsOn || price == null) return;
  const l = candleS.createPriceLine({ price, color, lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title });
  tgLines[side] = { l, sig };
}
function updateTargets(gv) {
  const m = K && K.market, el = $('sigTargets');
  if (!m || spot == null) { el.innerHTML = ''; return; }
  const left = (Date.parse(m.close) - nowEx()) / 60e3;
  if (left <= 0) { el.innerHTML = ''; setTgLine('up', null); setTgLine('dn', null); return; }
  const t = computeTargets(m, left); if (!t) return;
  const s = smoothTargets(t, m.ticker);
    // ---- predicted direction: clear call first, else combined lean (model + chart + pressure), with hysteresis ----
  const now = Date.now();
  let call = null;
  if (gv && ['ENTER', 'HOLD', 'LOCKED'].includes(gv.state) && gv.side) call = gv.side;
  else if (gv && gv.nearly && gv.lockChk && gv.lockChk.leader) call = gv.lockChk.leader;
  const pM = lastSig ? (lastSig.pUpShown ?? lastSig.pUp) : null;
  const modelV = pM == null || Math.abs(pM - 0.5) < 0.005 ? 0 : (pM > 0.5 ? 1 : -1);
  const okN = (g, sd) => lastCf && lastCf.factors && lastCf.factors[g] ? lastCf.factors[g][sd].filter(x => x.ok).length : 0;
  const sgn = (u, d) => u > d ? 1 : d > u ? -1 : 0;
  const chartV = sgn(okN('chart', 'up'), okN('chart', 'down'));
  const pressV = sgn(okN('pressure', 'up'), okN('pressure', 'down'));
  const sum = modelV + chartV + pressV;
  let raw, weak = false;
  if (call) raw = call;
  else if (sum > 0) raw = 'UP';
  else if (sum < 0) raw = 'DOWN';
  else { raw = modelV < 0 ? 'DOWN' : 'UP'; weak = true; }   // 50/50: follow the model's lean, shown faint
  const D = tgDir, callKey = call || '';
  if (D.shown == null || D.key !== m.ticker) { Object.assign(D, { shown: raw, cand: null, candAt: 0, key: m.ticker, faint: weak && !call }); }
  else if (raw === D.shown) { D.cand = null; D.faint = weak && !call; }
  else if (call && call !== D.lastCall) { D.shown = raw; D.cand = null; D.faint = false; }          // clear call change: switch now
  else {
    if (D.cand !== raw) { D.cand = raw; D.candAt = now; }
    if (now - D.candAt >= 10000) { D.shown = raw; D.cand = null; D.faint = weak && !call; }       // opposite lean must hold ~10s
  }
  D.lastCall = callKey;
  const side = D.shown === 'UP' ? 'up' : 'dn', other = side === 'up' ? 'dn' : 'up';
  const price = side === 'up' ? s.up : s.dn, src = side === 'up' ? s.upSrc : s.dnSrc;
  try { setTgLine(other, null); setTgLine(side, price, !D.faint, `${D.shown} target`); } catch (e) { console.error('E:targets', e.message); }
  const d = side === 'up' ? price - spot : spot - price;
  const f = x => '$' + Math.round(x).toLocaleString();
  const label = D.faint ? 'Lean (weak)' : 'Predicted';
  el.innerHTML = `<span class="${side === 'up' ? 'tu' : 'td'} ${D.faint ? 'dim' : ''}">${label}: ${D.shown} → target ${f(price)} (${side === 'up' ? '+' : '−'}${f(Math.abs(d))})</span>`;
  el.title = `Direction from ${call ? 'the current ' + (gv.nearly && !['ENTER', 'HOLD', 'LOCKED'].includes(gv.state) ? 'STRONG LEAN' : gv.state) + ' call' : `combined lean (model ${modelV > 0 ? 'UP' : modelV < 0 ? 'DOWN' : '–'}, chart ${chartV > 0 ? 'UP' : chartV < 0 ? 'DOWN' : '–'}, pressure ${pressV > 0 ? 'UP' : pressV < 0 ? 'DOWN' : '–'})`}. Target based on ${src}. Estimate only.`;
}
$('tgBtn').addEventListener('click', e => { targetsOn = !targetsOn; e.currentTarget.classList.toggle('tgo', targetsOn); e.currentTarget.textContent = targetsOn ? 'Targets: ON' : 'Targets: OFF'; for (const k of ['up', 'dn']) { if (tgLines[k]) { try { candleS.removePriceLine(tgLines[k].l); } catch (x) {} } } tgLines = { up: null, dn: null }; try { updateTargets(window.__gv); } catch (x) {} });

// ---------------- checkpoint calls: START (~45s in), 7m left, 2m left. Forced UP/DOWN, frozen once made. Indicator only ----------------
const CP_LS = 'btc15_cp_v1';
const CP_DEFS = [
  { k: 'start', name: 'Start', from: 30, to: 240, desc: '30s–4:00 into the round' },   // seconds since round open
  { k: 'm7', name: '7m', from: 480, to: 720, desc: '7:00–3:00 left' },               // from = 15:00-7:00
  { k: 'm2', name: '2m', from: 780, to: 895, desc: '2:00–0:05 left' },
];
let CP = {}; try { CP = JSON.parse(localStorage.getItem(CP_LS) || '{}') || {}; } catch (e) { CP = {}; }
const cpSave = () => { try { const ks = Object.keys(CP).sort((a, b) => (CP[b].close || 0) - (CP[a].close || 0)); for (const k of ks.slice(400)) delete CP[k]; localStorage.setItem(CP_LS, JSON.stringify(CP)); } catch (e) {} };
function cpLean() {
  const cf = lastCf, p = lastSig ? (lastSig.pUpShown ?? lastSig.pUp) : null;
  const okN = (g, sd) => cf && cf.factors && cf.factors[g] ? cf.factors[g][sd].filter(x => x.ok).length : 0;
  const sgn = (u, d) => u > d ? 1 : d > u ? -1 : 0;
  const v = { model: p == null || Math.abs(p - 0.5) < 0.005 ? 0 : (p > 0.5 ? 1 : -1), chart: sgn(okN('chart', 'up'), okN('chart', 'down')),
    pressure: sgn(okN('pressure', 'up'), okN('pressure', 'down')), zones: sgn(okN('zones', 'up'), okN('zones', 'down')) };
  const sum = v.model + v.chart + v.pressure + v.zones;
  let side;
  if (sum > 0) side = 'UP'; else if (sum < 0) side = 'DOWN';
  else side = p != null && p < 0.5 ? 'DOWN' : 'UP';
  const votes = Object.values(v).filter(x => x !== 0), agree = votes.filter(x => (x > 0 ? 'UP' : 'DOWN') === side).length;
  let conf = p == null ? 0.5 : (side === 'UP' ? p : 1 - p);
  if (votes.length && agree < votes.length / 2 + 0.01 && agree * 2 < votes.length) conf = 0.5 + (conf - 0.5) * 0.5;   // lean disagrees with most votes: shrink
  if (p != null && ((p > 0.5 ? 'UP' : 'DOWN') !== side) && Math.abs(p - 0.5) >= 0.005) conf = Math.min(conf, 0.55);
  conf = Math.max(0.5, Math.min(0.97, conf));
  const label = conf >= 0.75 ? 'HIGH' : conf >= 0.60 ? 'MEDIUM' : 'LOW';
  const why = Object.entries(v).map(([k, x]) => `${k} ${x > 0 ? 'UP' : x < 0 ? 'DOWN' : '–'}`).join(', ');
  return { side, conf, label, why };
}
function cpTick() {
  const m = K && K.market, el = $('cpRow'); if (!el) return;
  if (!m) { el.innerHTML = ''; return; }
  const open = Date.parse(m.open), close = Date.parse(m.close), now = nowEx(), el_s = (now - open) / 1000;
  let r = CP[m.ticker];
  if (!r) r = CP[m.ticker] = { close, open, strike: m.strike };
  let changed = false, made = null;
  if (m.strike && spot != null && el_s >= 0 && now < close) {
    for (const d of CP_DEFS) {
      if (r[d.k]) continue;
      if (el_s >= d.from && el_s < d.to) {
        if (d.k === 'start' && bars1m().length < 25) continue;       // need a few candles of data
        const L = cpLean();
        r[d.k] = { side: L.side, conf: +L.conf.toFixed(3), label: L.label, t: now, late: el_s - d.from > 45, why: L.why, spot };
        try { const left = (close - now) / 60e3, tg = computeTargets(m, left);
          if (tg) { const tp = L.side === 'UP' ? tg.up : tg.dn; r[d.k].target = tp; r[d.k].tSrc = L.side === 'UP' ? tg.upSrc : tg.dnSrc;
            r[d.k].sig = sigmaNow() ?? K.sigma; r[d.k].reach0 = cpReach(spot, tp, r[d.k].sig, left); } } catch (e) { console.error('E:cptarget', e.message); }
        changed = true; made = d.k;
      }
    }
  }
  // settle results from the tracker's history
  for (const e of (K.history || [])) if (e.result && CP[e.ticker] && CP[e.ticker].result !== e.result) { CP[e.ticker].result = e.result; changed = true; }
  // live-track target touches (spot + 1m highs/lows since the checkpoint was made)
  for (const rr of Object.values(CP)) for (const d of CP_DEFS) { const c = rr[d.k]; if (!c || c.target == null || c.reached != null) continue;
    if (cpTouched(c, rr.close)) { c.reached = true; c.reachedAt = now; changed = true; }
    else if (now >= rr.close) { c.reached = false; changed = true; } }
  if (changed) { cpSave(); if (made) { try { alertUser('CP'); } catch (e) {} } cpMarkerSig = ''; try { history(); } catch (e) {} }
  // panel row
  const f$ = x => '$' + Math.round(x).toLocaleString();
  const cell = d => { const c = r[d.k];
    if (c) { let tg = '';
      if (c.target != null) { const live = now < close && c.reached == null ? cpReach(spot ?? c.spot, c.target, sigmaNow() ?? c.sig, (close - now) / 60e3) : null;
        const st = c.reached === true ? '<span class="ok">reached ✓</span>' : (c.reached === false || now >= close) ? '<span class="na">missed</span>' : (live != null ? Math.round(live * 100) + '% to reach' : '');
        tg = `<span class="tg">${c.side} → ${f$(c.target)}${st ? ' · ' + st : ''}</span>`; }
      return `<span class="cp"><span class="l1">${d.name}: <b class="${c.side === 'UP' ? 'up' : 'dn'}">${c.side}</b> ${Math.round(c.conf * 100)}% <small>${c.label}</small></span>${tg ? `<span class="l2">${tg}</span>` : ''}</span>`; }
    const missed = el_s >= d.to || now >= close; return `<span class="cp"><span class="l1">${d.name}: <span class="na">${missed ? 'missed' : '—'}</span></span></span>`; };
  let nx = '';
  if (now < close) {
    const nd = CP_DEFS.find(d => !r[d.k] && el_s < d.to);
    if (nd) { const left = nd.from - el_s; nx = left > 0 ? `next: ${nd.name} call in ${mmss(left)}` : `${nd.name} call due now`; }
  }
  const lr = LK[m.ticker];
  const pc = v => Math.round(v * 100) + '%';
  const lkc = window.__gv && window.__gv.lockChk;
  const gNow = lkc && lkc.score != null ? `<span class="cp gr ${lkc.grade || 'N'}">${lkc.grade ? 'Grade ' + lkc.grade : 'No grade'} · ${Math.round(lkc.score * 100)}% ${lkc.leader}${lkc.parts ? `<small class="gb">chart ${pc(lkc.parts.chart)} · pressure ${pc(lkc.parts.pressure)} · zones ${pc(lkc.parts.zones)} · stability ${pc(lkc.parts.stability)} · model ${pc(lkc.parts.model)}</small>` : ''}</span>` : '';
  const lockTxt = lr && lr.locked ? `<span class="cp lk">🔒 LOCKED · ${lr.locked}</span>` : '';
  el.innerHTML = CP_DEFS.map(cell).join('') + gNow + lockTxt + (nx ? `<span class="nx">${nx}</span>` : '');
  el.title = 'Checkpoint calls: forced UP/DOWN picks from the combined lean (model, chart, pressure, zones). Start ≈ 45s into the round, then at 7:00 and 2:00 left. Frozen once made. Indicator only.';
}
const mmss = s => { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };


// short skinny dashed segments: from each checkpoint marker time to the round end, at that checkpoint's frozen target
let cpSegs = {};
function cpSegments() {
  const m = K && K.market; if (!chart || !m) return;
  const r = CP[m.ticker], close = Math.floor(Date.parse(m.close) / 1000);
  const want = {};
  if (r) for (const d of CP_DEFS) { const c = r[d.k]; if (!c || c.target == null) continue;
    let t0 = Math.floor(c.t / 1000 / tf) * tf;
    // align to a time that exists on the chart (bars or whitespace out to the close)
    const first = lastBars.length ? lastBars[0].t : t0; if (t0 < first) continue;
    if (t0 >= close) t0 = close - tf;
    want[d.k] = { t0, t1: close, price: c.target, side: c.side, reached: c.reached === true };
  }
  for (const k of Object.keys(cpSegs)) if (!want[k]) { try { chart.removeSeries(cpSegs[k].s); } catch (e) {} delete cpSegs[k]; }
  for (const [k, w] of Object.entries(want)) {
    const sig = `${w.t0}|${w.t1}|${Math.round(w.price * 100)}|${w.reached}|${tf}`;
    let o = cpSegs[k];
    if (o && o.sig === sig) continue;
    if (!o) { o = cpSegs[k] = { s: chart.addLineSeries({ lineWidth: 1, lineStyle: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, autoscaleInfoProvider: () => null }) }; }
    const col = w.side === 'UP' ? (w.reached ? 'rgba(34,197,94,.95)' : 'rgba(34,197,94,.45)') : (w.reached ? 'rgba(239,68,68,.95)' : 'rgba(239,68,68,.45)');
    o.s.applyOptions({ color: col, lineStyle: w.reached ? 0 : 2 });
    try { o.s.setData([{ time: w.t0, value: w.price }, { time: w.t1, value: w.price }]); o.err = null; } catch (e) { o.err = e.message; console.error('E:cpseg', e.message); }
    o.sig = sig;
  }
}

// reach chance: barrier-touch approximation P(touch) ≈ 2·(1 − Φ(|ln(target/price)| / (σ·√T))), capped 99%
function cpReach(px, target, sig, leftMin) {
  if (px == null || target == null || !sig) return null;
  const T = Math.max(leftMin, 0); if (T <= 0.02) return (target >= px ? px >= target : px <= target) ? 0.99 : 0.01;
  const dd = Math.abs(Math.log(target / px)) / (sig * Math.sqrt(T));
  return Math.max(0.01, Math.min(0.99, 2 * (1 - Model.Phi(dd))));
}
function cpTouched(c, close) {
  const up = c.side === 'UP', from = c.t, end = Math.min(Date.now(), close);
  if (spot != null && Date.now() < close && Date.now() >= from && (up ? spot >= c.target : spot <= c.target)) return true;
  for (const b of c1.values()) { const bEnd = (b.t + 60) * 1000; if (b.t * 1000 < from || b.t * 1000 >= end) continue;   // only full 1m candles that start after the checkpoint
    if (up ? b.h >= c.target : b.l <= c.target) return true; }
  return false;
}
// chart markers: arrow + plain UP/DOWN at the time each checkpoint call was made
let cpMarkerSig = '';
function cpMarkers() {
  if (!candleS || !lastBars.length) return;
  const out = [];
  for (const r of Object.values(CP)) for (const d of CP_DEFS) { const c = r[d.k]; if (!c) continue;
    let ts = Math.floor(c.t / 1000 / tf) * tf, best = null;
    for (const b of lastBars) { if (b.t <= ts) best = b.t; else break; }
    if (best == null) continue; ts = best;
    out.push({ time: ts, position: c.side === 'UP' ? 'belowBar' : 'aboveBar', shape: c.side === 'UP' ? 'arrowUp' : 'arrowDown',
      color: c.side === 'UP' ? 'rgba(34,197,94,.8)' : 'rgba(239,68,68,.8)', text: c.side, size: 0.7 });
  }
  for (const r of Object.values(LK)) { if (!r.locked || !r.t) continue;
    let ts = Math.floor(r.t / 1000 / tf) * tf, best = null;
    for (const b of lastBars) { if (b.t <= ts) best = b.t; else break; }
    if (best == null) continue;
    out.push({ time: best, position: r.locked === 'UP' ? 'belowBar' : 'aboveBar', shape: 'circle', color: '#f5c542', text: '🔒 ' + r.locked, size: 0.8 });
  }
  // FULLPORT marks (user 2026-12-30): orange, at fire time, from relay
  // fullport fire log in history — alongside existing marks, informational.
  for (const e of (K && K.history || [])) { const f = e && e.fullport; if (!f || !f.at) continue;
    let ts = Math.floor(Date.parse(f.at) / 1000 / tf) * tf, best = null;
    for (const b of lastBars) { if (b.t <= ts) best = b.t; else break; }
    if (best == null) continue;
    out.push({ time: best, position: f.side === 'UP' ? 'belowBar' : 'aboveBar', shape: 'circle', color: '#f7931a',
      text: 'FULLPORT ' + f.side + ' ' + Math.round(f.ask * 100) + '¢', size: 1 });
  }
  out.sort((a, b) => a.time - b.time);
  const sig = tf + '|' + out.map(x => x.time + x.text).join(',');
  if (sig === cpMarkerSig) return; cpMarkerSig = sig;
  try { candleS.setMarkers(out); } catch (e) { console.error('E:cpmarkers', e.message); }
}
function cpHistory() {
  const el = $('cpAcc'); if (!el) return;
  for (const e of (K && K.history || [])) if (e.result && CP[e.ticker] && CP[e.ticker].result !== e.result) { CP[e.ticker].result = e.result; cpSave(); }
  const parts = [];
  for (const d of CP_DEFS) {
    const all = Object.values(CP).filter(r => r[d.k] && r.result);
    const ok = all.filter(r => r[d.k].side === r.result).length;
    const bk = ['HIGH', 'MEDIUM', 'LOW'].map(l => { const a = all.filter(r => r[d.k].label === l); return a.length ? `${l[0] === 'M' ? 'MED' : l[0]} ${a.filter(r => r[d.k].side === r.result).length}/${a.length}` : null; }).filter(Boolean).join(' · ');
    const tg = Object.values(CP).filter(r => r[d.k] && r[d.k].target != null && r[d.k].reached != null), tr = tg.filter(r => r[d.k].reached).length;
    parts.push(`<div><b>${d.name}: ${all.length ? Math.round(ok / all.length * 100) + '%' : '—'}</b> ${ok}/${all.length}${bk ? '<br><small>' + bk + '</small>' : ''}<br><small>target reached ${tg.length ? tr + '/' + tg.length + ' (' + Math.round(tr / tg.length * 100) + '%)' : '—'}</small></div>`);
  }
  el.innerHTML = '<div style="width:100%;border:0;background:none;padding:0;color:var(--mut)">Checkpoint accuracy (this device)</div>' + parts.join('');
  // per-row line in the history table
  const tb = document.querySelectorAll('#hist tbody tr');
  const hs = (K && K.history) || [];
  tb.forEach((tr, i) => { const e = hs[i]; if (!e) return; const r = CP[e.ticker] || {}; const td = tr.children[1]; if (!td || td.querySelector('.cpk')) return;
    const s = CP_DEFS.map(d => { const c = r[d.k]; if (!c) return `${d.name} —`; const res = r.result ? (c.side === r.result ? ' ✓' : ' ✗') : ''; const tgs = c.target != null ? ` → $${Math.round(c.target).toLocaleString()}${c.reached === true ? ' reached ✓' : c.reached === false ? ' missed' : ''}` : ''; return `${d.name} ${c.side} ${Math.round(c.conf * 100)}%${res}${tgs}`; }).join(' · ');
    td.insertAdjacentHTML('beforeend', `<small class="cpk">Checkpoints: ${s}</small>`);
    const gk = LK[e.ticker]; if (gk && gk.best != null && !td.querySelector('.grk')) td.insertAdjacentHTML('beforeend', `<small class="cpk grk">Best grade: ${gk.bestGrade ? gk.bestGrade : '—'} · ${Math.round(gk.best * 100)}% confluence${gk.bestSide ? ' ' + gk.bestSide : ''}${e.result && gk.bestSide ? (gk.bestSide === e.result ? ' ✓' : ' ✗') : ''}</small>`);
    const lr = LK[e.ticker]; if (lr && lr.locked && !td.querySelector('.lkk')) td.insertAdjacentHTML('beforeend', `<small class="cpk lkk" style="color:#f5c542">🔒 LOCKED · ${lr.locked}${e.result ? (lr.locked === e.result ? ' ✓ held' : ' ✗ flipped') : ''}</small>`); });
}

// ---------------- lock tracking per round (lock v2, 95%+) ----------------
const LK_LS = 'btc15_locks_v2';
const GRADE_V = 3;
let LK = {}; try { LK = JSON.parse(localStorage.getItem(LK_LS) || '{}') || {}; } catch (e) { LK = {}; }
const lkSave = () => { try { const ks = Object.keys(LK).sort((a, b) => (LK[b].close || 0) - (LK[a].close || 0)); for (const k of ks.slice(400)) delete LK[k]; localStorage.setItem(LK_LS, JSON.stringify(LK)); } catch (e) {} };
function trackLock(gv, m) {
  if (!m || gv.simulated) return;
  const r = LK[m.ticker] || (LK[m.ticker] = { close: Date.parse(m.close) });
  let ch = false;
  // peak grade of the round (best combined score seen) + side at that moment
  const lk = gv.lockChk;
  if (r.gv !== GRADE_V) { delete r.best; delete r.bestSide; delete r.bestGrade; r.gv = GRADE_V; ch = true; }
  if (lk && lk.score != null && nowEx() < r.close && (r.best == null || lk.score > r.best)) { r.bestParts = lk.parts || null; r.best = +lk.score.toFixed(3); r.bestSide = lk.leader; r.bestGrade = lk.grade; ch = true; }
  if (gv.state === 'LOCKED' && gv.side && !r.locked) { r.locked = gv.side; r.t = nowEx(); r.conf = gv.G.lockConf ?? null; ch = true; }
  if (r.locked && gv.G && gv.G.lockBroken && !r.lost) { r.lost = true; ch = true; }
  // merge server-recorded locks (covers reloads / other devices)
  for (const e of (K && K.history) || []) if (e.gradeV === GRADE_V && e.gradeScore != null && (!LK[e.ticker] || LK[e.ticker].gv !== GRADE_V || LK[e.ticker].best == null || e.gradeScore > LK[e.ticker].best)) { LK[e.ticker] = { ...(LK[e.ticker] || {}), gv: GRADE_V, close: Date.parse(e.close), best: e.gradeScore, bestGrade: e.grade ?? null, bestSide: e.gradeSide ?? null }; ch = true; }
  for (const e of (K && K.history) || []) if (e.locked && (!LK[e.ticker] || !LK[e.ticker].locked)) { LK[e.ticker] = { ...(LK[e.ticker] || {}), close: Date.parse(e.close), locked: e.locked, t: e.lockedAt ? Date.parse(e.lockedAt) : Date.parse(e.close) - 60e3, conf: e.lockConf ?? null, lost: !!e.lockLost }; ch = true; }
  if (ch) { lkSave(); cpMarkerSig = ''; }
}

// ---------------- manual paper trading (user-controlled, PAPER only) ----------------
// Kalshi-style ticket + slide-to-confirm. Tapping Yes/No (or Cash out) opens a
// confirm sheet; nothing fills until the slide completes. If the live price
// changes while the sheet is open (including mid-slide), the sheet updates to
// the new price, flags the change, and resets the slider — execution only ever
// happens at the price displayed when the slide completes.
// One open position at a time; can add more of same side/round, opposite only
// after cash-out/settlement. Fills at live Kalshi ask, cash-out at live bid,
// Kalshi taker fee both ways, no settlement fee. State in localStorage.
const MP_LS = 'btc15_manual_paper_v1';
const mpFee = (c, p) => Math.ceil(0.07 * c * p * (1 - p) * 10000) / 10000;
const mpMoney = x => (x < 0 ? '-$' : '$') + Math.abs(x).toFixed(2);
const mpSigned = x => (x >= 0 ? '+' : '-') + '$' + Math.abs(x).toFixed(2);
const mpCent = x => x == null || !(x > 0) ? '—' : Math.round(x * 100) + '¢';
let MP = { balance: 200, stake: 20, pos: null, trades: [] };
try { const s = JSON.parse(localStorage.getItem(MP_LS) || 'null'); if (s && typeof s.balance === 'number') MP = { stake: 20, pos: null, trades: [], ...s }; } catch (e) {}
const mpSave = () => { try { localStorage.setItem(MP_LS, JSON.stringify(MP)); } catch (e) {} };
let mpSel = 'UP';            // side shown in the order-summary preview
let mpConfirm = null;        // {kind:'buy'|'cash', side, ticker, price, stake}
// Odds source (fixed Dec 29: panel was showing relay odds 8-17s old).
// Kalshi's API 403s browser Origin, so the direct read goes through the
// r.jina.ai reader (same route as directPoll) every 3s while visible.
// Relay odds are only a labeled fallback when the direct read fails.
let mpDirect = null;         // {market, at} freshest direct-from-Kalshi read
let mpDirectBusy = false, mpDirectNext = 0, mpDirectFails = 0;
async function mpDirectPoll() {
  if (mpDirectBusy || document.hidden || Date.now() < mpDirectNext) return;
  if (Date.now() - mpPushAt < 8000) return; // live push is fresher; jina is fallback only (rate-limited)
  mpDirectBusy = true;
  try {
    const now = nowEx();
    let ms = [];
    try { ms = (await jinaJson('https://api.elections.kalshi.com/trade-api/v2/markets?series_ticker=KXBTC15M&status=open&limit=100')).markets || []; } catch (e) { ms = []; }
    const covers = ms.some(x => Date.parse(x.open_time) <= now && now < Date.parse(x.close_time));
    if (!covers) {
      const c0 = Math.ceil((now + 500) / 900000) * 900000;
      for (const c of [c0, c0 + 900000]) {
        try { const r = (await jinaJson('https://api.elections.kalshi.com/trade-api/v2/markets/' + etTickerC(c))).market; if (r && r.ticker) ms.push(r); } catch (e) {}
        if (ms.some(x => Date.parse(x.open_time) <= now && now < Date.parse(x.close_time))) break;
      }
    }
    const live = ms.filter(x => x && x.close_time && Date.parse(x.close_time) > now)
      .sort((x, y) => Date.parse(x.close_time) - Date.parse(y.close_time));
    const m = live.find(x => Date.parse(x.open_time) <= now) || live[0];
    if (!m || !(+m.yes_ask_dollars > 0)) throw new Error('no market');
    mpDirect = { market: mkViewC(m), at: Date.now() };
    mpDirectFails = 0; mpDirectNext = Date.now() + 3000; // refresh every 3s
  } catch (e) {
    mpDirectFails++;
    mpDirectNext = Date.now() + Math.min(30000, 3000 * Math.pow(2, mpDirectFails)); // back off, relay fallback meanwhile
  }
  mpDirectBusy = false;
  try { mpRender(); } catch (e) {}
}
function mpMarket() {
  // Direct Kalshi read wins whenever it is fresher than the relay's odds.
  if (mpDirect && Date.parse(mpDirect.market.close) > nowEx() &&
      (!K || !K.market || mpDirect.at >= (K.kalshiAt || 0))) return mpDirect.market;
  return K && K.market ? K.market : (mpDirect ? mpDirect.market : null);
}
function mpOddsInfo() { // {ageSec, source} for the odds mpMarket() is showing
  const m = mpMarket(); if (!m) return { age: null, source: null };
  if (mpDirect && m === mpDirect.market) return { age: (nowEx() - mpDirect.at) / 1000, source: mpDirect.src || 'direct Kalshi' };
  return { age: K && K.kalshiAt ? (nowEx() - K.kalshiAt) / 1000 : null, source: 'Kalshi via relay' };
}
const mpAge = () => mpOddsInfo().age;
function mpAskBid(side) { const m = mpMarket(); if (!m) return [null, null]; return side === 'UP' ? [m.yesAsk, m.yesBid] : [m.noAsk, m.noBid]; }
function mpContractsFor(stake, ask) { let c = Math.floor(stake / ask); while (c > 0 && c * ask + mpFee(c, ask) > stake + 1e-9) c--; return c; }
function mpQuote(side, stake) {
  const [ask] = mpAskBid(side);
  if (!ask || ask <= 0 || ask >= 1 || !(stake > 0)) return null;
  const c = mpContractsFor(Math.min(stake, MP.balance), ask);
  if (c < 1) return { ask, contracts: 0, fee: 0, cost: 0, payout: 0 };
  const fee = mpFee(c, ask), cost = c * ask + fee;
  return { ask, contracts: c, fee, cost, payout: c };
}
function mpClosePos(exitPrice, reason, payout) {
  const p = MP.pos; if (!p) return;
  const proceeds = payout != null ? payout : Math.max(0, p.contracts * exitPrice - mpFee(p.contracts, exitPrice));
  const pnl = proceeds - p.cost;
  MP.balance = +(MP.balance + proceeds).toFixed(4);
  MP.trades.unshift({ t: Date.now(), ticker: p.ticker, side: p.side, contracts: p.contracts, entry: p.cost / p.contracts, exit: exitPrice, reason, pnl: +pnl.toFixed(2) });
  MP.trades = MP.trades.slice(0, 50); MP.pos = null; mpSave(); mpRender();
}
function mpSettleCheck() {
  const p = MP.pos; if (!p) return;
  const e = ((K && K.history) || []).find(x => x.ticker === p.ticker);
  if (e && e.result) { mpClosePos(e.result === p.side ? 1 : 0, 'settled ' + e.result, e.result === p.side ? p.contracts : 0); return; }
  if (Date.now() > p.close + 15 * 3600e3) mpClosePos(p.cost / p.contracts, 'void refund (result not found)', p.cost);
}
// Execute a buy ONLY at expectedPrice; returns false (no fill) if price moved.
function mpExecuteBuy(side, stake, expectedPrice) {
  mpSettleCheck();
  const m = mpMarket(); const msg = $('mpMsg');
  if (!m || Date.parse(m.close) <= nowEx()) { msg.textContent = 'Round closed — wait for next round.'; return false; }
  const age = mpAge(); if (age == null || age > 10) { msg.textContent = 'Odds stale — waiting for fresh price.'; return false; }
  if (MP.pos && (MP.pos.side !== side || MP.pos.ticker !== m.ticker)) { msg.textContent = 'Cash out / settle current position first.'; return false; }
  const [ask] = mpAskBid(side);
  if (!ask || Math.abs(ask - expectedPrice) > 1e-9) return false; // price moved: caller re-shows new price
  const c = mpContractsFor(Math.min(stake, MP.balance), ask);
  if (c < 1) { msg.textContent = 'Stake too small for 1 contract at ' + mpCent(ask) + ' + fee.'; return false; }
  const cost = c * ask + mpFee(c, ask);
  MP.balance = +(MP.balance - cost).toFixed(4);
  if (MP.pos) { MP.pos.contracts += c; MP.pos.cost = +(MP.pos.cost + cost).toFixed(4); }
  else MP.pos = { ticker: m.ticker, side, contracts: c, cost: +cost.toFixed(4), close: Date.parse(m.close), strike: m.strike, openedAt: Date.now() };
  mpSave(); msg.textContent = 'Bought ' + c + ' ' + side + ' @ ' + mpCent(ask) + ' for ' + mpMoney(cost) + ' (incl. fee). PAPER.';
  mpRender(); return true;
}
function mpExecuteCash(expectedBid) {
  const p = MP.pos; if (!p) return false;
  const m = mpMarket();
  if (!m || m.ticker !== p.ticker) { $('mpMsg').textContent = 'Round ended — position will settle from result.'; mpSettleCheck(); return false; }
  const [, bid] = mpAskBid(p.side);
  if (bid == null || bid <= 0 || Math.abs(bid - expectedBid) > 1e-9) return false;
  mpClosePos(bid, 'cash out');
  $('mpMsg').textContent = 'Cashed out @ ' + mpCent(bid) + '. PAPER.';
  return true;
}
// ---- slide-to-confirm sheet ----
function mpSheetRowsHTML() {
  const cf = mpConfirm; if (!cf) return '';
  const row = (k, v) => '<div><span>' + k + '</span><b>' + v + '</b></div>';
  if (cf.kind === 'buy') {
    const q = mpQuote(cf.side, cf.stake);
    if (!q) return row('Price', '—');
    const ret = q.payout - q.cost;
    return row('Side', (cf.side === 'UP' ? 'Up' : 'Down')) +
      row('Price', mpCent(cf.price)) +
      row('Contracts', q.contracts) +
      row('Fees', mpMoney(q.fee)) +
      row('Total cost', mpMoney(q.cost)) +
      row('Max payout', mpMoney(q.payout)) +
      '<div class="mp-sumtot"><span>Potential return</span><b>' + mpSigned(ret) + '</b></div>';
  }
  const p = MP.pos; if (!p) return '';
  const fee = mpFee(p.contracts, cf.price);
  const val = Math.max(0, p.contracts * cf.price - fee);
  return row('Side', (p.side === 'UP' ? 'Up' : 'Down')) +
    row('Contracts', p.contracts) +
    row('Sell price (bid)', mpCent(cf.price)) +
    row('Fees', mpMoney(fee)) +
    row('You receive', mpMoney(val)) +
    '<div class="mp-sumtot"><span>P&amp;L</span><b>' + mpSigned(val - p.cost) + '</b></div>';
}
function mpSliderReset() {
  const th = $('mpSlideThumb'), fl = $('mpSlideFill');
  if (th) th.style.left = '4px'; if (fl) fl.style.width = '0px';
}
function mpSheetPaint(oddsNote) {
  const cf = mpConfirm; if (!cf) return;
  const m = mpMarket();
  $('mpSheetTitle').textContent = cf.kind === 'buy' ? 'Buy ' + (cf.side === 'UP' ? 'Up' : 'Down') : 'Cash out';
  $('mpSheetMarket').textContent = 'BTC 15 min' + (m && m.strike ? '  ·  target $' + Math.round(m.strike).toLocaleString() : '');
  $('mpSheetRows').innerHTML = mpSheetRowsHTML();
  $('mpSlideText').textContent = cf.kind === 'buy' ? 'Slide to buy ' + (cf.side === 'UP' ? 'Up' : 'Down') + ' · ' + mpCent(cf.price) : 'Slide to cash out · ' + mpCent(cf.price);
  $('mpSlider').className = 'mp-slider' + (cf.kind === 'cash' ? ' cash' : cf.side === 'DOWN' ? ' dn' : '');
  const oc = $('mpOddsChange');
  if (oddsNote) { oc.textContent = oddsNote; oc.classList.remove('hide'); }
  else oc.classList.add('hide');
}
function mpOpenConfirm(kind, side) {
  mpSettleCheck();
  const m = mpMarket(); const msg = $('mpMsg');
  if (!m) { msg.textContent = 'No live market yet.'; return; }
  if (Date.parse(m.close) <= nowEx()) { msg.textContent = 'Round closed — wait for next round.'; return; }
  const age = mpAge(); if (age == null || age > 10) { msg.textContent = 'Odds stale — waiting for fresh price.'; return; }
  if (kind === 'buy') {
    if (MP.pos && (MP.pos.side !== side || MP.pos.ticker !== m.ticker)) { msg.textContent = 'Cash out / settle current position first.'; return; }
    const stake = Math.min(+MP.stake || 0, MP.balance);
    const [ask] = mpAskBid(side);
    if (!ask || ask <= 0 || ask >= 1) { msg.textContent = 'No ask price right now.'; return; }
    if (mpContractsFor(stake, ask) < 1) { msg.textContent = 'Stake too small for 1 contract at ' + mpCent(ask) + ' + fee.'; return; }
    mpSel = side;
    mpConfirm = { kind, side, ticker: m.ticker, price: ask, stake };
  } else {
    const p = MP.pos; if (!p) return;
    if (m.ticker !== p.ticker) { msg.textContent = 'Round ended — position will settle from result.'; mpSettleCheck(); return; }
    const [, bid] = mpAskBid(p.side);
    if (bid == null || bid <= 0) { msg.textContent = 'No bid right now.'; return; }
    mpConfirm = { kind, side: p.side, ticker: p.ticker, price: bid, stake: 0 };
  }
  mpSliderReset(); mpSheetPaint(null);
  $('mpSheetWrap').classList.remove('hide');
  mpDirectNext = 0; mpDirectPoll(); // freshest possible odds while he slides
  mpRender();
}
function mpCloseConfirm() { mpConfirm = null; $('mpSheetWrap').classList.add('hide'); mpSliderReset(); }
// While sheet is open: any live price change updates it, flags it, resets slide.
function mpConfirmTick() {
  const cf = mpConfirm; if (!cf) return;
  const m = mpMarket();
  if (!m || m.ticker !== cf.ticker || Date.parse(m.close) <= nowEx()) {
    mpCloseConfirm(); $('mpMsg').textContent = 'Round ended — order cancelled, nothing filled.'; return;
  }
  const age = mpAge();
  if (age == null || age > 4) { mpDirectNext = Math.min(mpDirectNext, Date.now()); mpDirectPoll(); }
  if (age == null || age > 10) { // dead price: freeze the slide until fresh odds land
    mpSliderReset(); $('mpSlider').classList.add('off');
    const oc = $('mpOddsChange'); oc.textContent = '⏳ Odds stale (' + (age == null ? '—' : Math.round(age) + 's') + ') — waiting for fresh price. Slide disabled.';
    oc.classList.remove('hide'); return;
  }
  $('mpSlider').classList.remove('off');
  const [ask, bid] = mpAskBid(cf.side);
  const live = cf.kind === 'buy' ? ask : bid;
  if (live == null || !(live > 0)) return;
  if (Math.abs(live - cf.price) > 1e-9) {
    const was = cf.price; cf.price = live;
    mpSliderReset();
    mpSheetPaint('⚠ Odds changed: ' + mpCent(was) + ' → ' + mpCent(live) + ' — slide again at the new price.');
  }
}
function mpSlideComplete() {
  const cf = mpConfirm; if (!cf) return;
  const age = mpAge();
  if (age == null || age > 10) { mpSliderReset(); mpConfirmTick(); return; }
  // Re-check price at the exact moment the slide completes.
  const [ask, bid] = mpAskBid(cf.side);
  const live = cf.kind === 'buy' ? ask : bid;
  if (live == null || Math.abs(live - cf.price) > 1e-9) {
    const was = cf.price; if (live != null && live > 0) cf.price = live;
    mpSliderReset();
    mpSheetPaint('⚠ Odds changed: ' + mpCent(was) + ' → ' + mpCent(cf.price) + ' — slide again at the new price.');
    return;
  }
  const ok = cf.kind === 'buy' ? mpExecuteBuy(cf.side, cf.stake, cf.price) : mpExecuteCash(cf.price);
  if (ok) mpCloseConfirm();
  else { mpSliderReset(); mpConfirmTick(); }
}
let mpSparkPts = [];
function mpSparkPush(px) {
  const now = Date.now();
  if (!mpSparkPts.length || now - mpSparkPts[mpSparkPts.length - 1][0] >= 100) mpSparkPts.push([now, px]);
  if (mpSparkPts.length > 2400) mpSparkPts.splice(0, mpSparkPts.length - 2400);
  mpSparkPts = mpSparkPts.filter(p => now - p[0] <= 15 * 60e3);
  const cv = $('mpSpark'); if (!cv || mpSparkPts.length < 2) return;
  const w = cv.clientWidth || 280, h = 92, dpr = window.devicePixelRatio || 1;
  if (cv.width !== w * dpr) { cv.width = w * dpr; cv.height = h * dpr; }
  const ctx = cv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
  const m = mpMarket(), strike = m && m.strike;
  let lo = Math.min(...mpSparkPts.map(p => p[1])), hi = Math.max(...mpSparkPts.map(p => p[1]));
  if (strike) { lo = Math.min(lo, strike); hi = Math.max(hi, strike); }
  const padY = Math.max(1, (hi - lo) * 0.15); lo -= padY; hi += padY;
  const X = t => (t - mpSparkPts[0][0]) / Math.max(1, now - mpSparkPts[0][0]) * (w - 8);
  const Y = v => h - 4 - (v - lo) / (hi - lo) * (h - 12);
  if (strike) { ctx.strokeStyle = 'rgba(255,255,255,.35)'; ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.moveTo(0, Y(strike)); ctx.lineTo(w, Y(strike)); ctx.stroke(); ctx.setLineDash([]); }
  ctx.beginPath();
  mpSparkPts.forEach((p, i) => i ? ctx.lineTo(X(p[0]), Y(p[1])) : ctx.moveTo(X(p[0]), Y(p[1])));
  ctx.strokeStyle = '#ff8a00'; ctx.lineWidth = 2; ctx.stroke();
  ctx.lineTo(X(now), h); ctx.lineTo(X(mpSparkPts[0][0]), h); ctx.closePath();
  const gr = ctx.createLinearGradient(0, 0, 0, h); gr.addColorStop(0, 'rgba(255,138,0,.45)'); gr.addColorStop(1, 'rgba(255,138,0,0)');
  ctx.fillStyle = gr; ctx.fill();
  const last = mpSparkPts[mpSparkPts.length - 1];
  ctx.beginPath(); ctx.arc(X(last[0]), Y(last[1]), 3.5, 0, 7); ctx.fillStyle = '#ff8a00'; ctx.fill();
}

// ---- fast odds push (Dec 29): relay polls Kalshi every 1s and pushes each
// signed read via public ntfy SSE; panel renders the instant it lands.
// GitHub slot CDN lagged 8-40s and Kalshi 403s browser Origin, so this is
// the fastest honest path. Signature verified before any odds are used.
const MP_PUSH_HOSTS = ['https://push.tchncs.de', 'https://ntfy.adminforge.de'];
const MP_PUSH_TOPIC = 'btc15-odds-8d69091cc2af57e3';
const MP_PUSH_JWK = {"kty": "EC", "crv": "P-256", "x": "lsoGknm0ZwjovQbJ0vWinDTv2pJBV35i6a-Gxisg3tk", "y": "LgwnQO4RxCT0NhAxTfjjCM5FWNhXkATrJryXF7s8GiU"};
let mpPushKey = null, mpPushAt = 0;
async function mpPushInit() {
  try {
    mpPushKey = await crypto.subtle.importKey('jwk', MP_PUSH_JWK, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  } catch (e) { return; }
  for (const host of MP_PUSH_HOSTS) {
    try {
      const es = new EventSource(host + '/' + MP_PUSH_TOPIC + '/sse');
      es.onmessage = async ev => {
        try {
          const outer = JSON.parse(ev.data);
          if (!outer || outer.event !== 'message' || !outer.message) return;
          const { body, sig } = JSON.parse(outer.message);
          if (!body || !sig) return;
          const sigBytes = Uint8Array.from(atob(sig.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
          const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, mpPushKey, sigBytes, new TextEncoder().encode(body));
          if (!ok) return; // unsigned/forged odds never reach the panel
          const p = JSON.parse(body);
          if (!p.market || !p.kalshiAt) return;
          if (mpDirect && p.kalshiAt <= mpDirect.at) return; // dedupe two hosts
          mpDirect = { market: p.market, at: p.kalshiAt, src: 'Kalshi live' };
          mpPushAt = Date.now();
          if (p.spot != null) mpAnchor(p.spot);
          mpRender(); // immediate: %/multiplier/sheet update on this tick
        } catch (e) {}
      };
    } catch (e) {}
  }
}
// ---- money line: Now price + delta + orange line move on every live tick.
// Coinbase WS ticks (~20/s) drive it, anchored to the relay BRTI-proxy spot
// by a smoothed offset so the level matches Kalshi's BRTI basis.
let mpLivePx = null, mpLiveAt = 0, mpOffset = 0, mpOffsetSet = false, mpTickQueued = false, mpLastTickRender = 0;
function mpAnchor(brtiSpot) {
  if (brtiSpot == null || mpLivePx == null || Date.now() - mpLiveAt > 5000) return;
  const off = brtiSpot - mpLivePx;
  mpOffset = mpOffsetSet ? mpOffset * 0.7 + off * 0.3 : off;
  mpOffsetSet = true;
}
function mpNowPx() {
  if (mpLivePx != null && Date.now() - mpLiveAt < 5000) return mpLivePx + (mpOffsetSet ? mpOffset : 0);
  return spot;
}
function mpTick(px) {
  mpLivePx = px; mpLiveAt = Date.now();
  const now = performance.now();
  if (mpTickQueued || now - mpLastTickRender < 100) return; // ~10fps render cap
  mpTickQueued = true;
  setTimeout(() => { mpTickQueued = false; mpLastTickRender = performance.now(); try { mpMoneyLine(); } catch (e) {} }, Math.max(0, 100 - (now - mpLastTickRender)));
}
function mpMoneyLine() {
  const m = mpMarket(); if (!m || !$('mpNow')) return;
  const px = mpNowPx(); if (px == null) return;
  $('mpNow').textContent = '$' + px.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (m.strike) {
    const d = px - m.strike, de = $('mpDelta');
    de.textContent = (d >= 0 ? '▲ $' : '▼ $') + Math.abs(d).toFixed(2);
    de.className = 'mp-delta ' + (d >= 0 ? 'up' : 'dn');
  }
  mpSparkPush(px);
}

function mpRender() {
  const bal = $('mpBal'); if (!bal) return;
  mpSettleCheck(); mpConfirmTick();
  const m = mpMarket();
  const [upAsk, upBid] = mpAskBid('UP'), [dnAsk, dnBid] = mpAskBid('DOWN');
  // Kalshi phone buttons: "Up · 51%" (ask cents as %) + payout multiple under
  // it, net of entry fee: 1 / (p + 0.07*p*(1-p))  (51c -> 1.90x, as in app).
  const mpPct = x => x == null || !(x > 0) ? '—' : Math.round(x * 100) + '%';
  const mpMult = x => x == null || !(x > 0) || x >= 1 ? '—' : (1 / (x + 0.07 * x * (1 - x))).toFixed(2) + 'x';
  $('mpUpPx').textContent = 'Up · ' + mpPct(upAsk); $('mpDnPx').textContent = 'Down · ' + mpPct(dnAsk);
  $('mpUpMult').textContent = mpMult(upAsk); $('mpDnMult').textContent = mpMult(dnAsk);
  $('mpBuyUp').classList.toggle('sel', mpSel === 'UP');
  $('mpBuyDn').classList.toggle('sel', mpSel === 'DOWN');
  if (m) {
    const left = Math.max(0, Math.round((Date.parse(m.close) - nowEx()) / 1000));
    $('mpCount').textContent = Math.floor(left / 60) + ':' + pad(left % 60);
    const ring = $('mpRing');
    if (ring) { const C = 2 * Math.PI * 15.5; ring.style.strokeDasharray = C; ring.style.strokeDashoffset = C * (1 - Math.min(1, left / 900)); }
    const et = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' }).format(new Date(Date.parse(m.close)));
    $('mpTargetLab').textContent = et + ' ET target';
    $('mpTarget').textContent = m.strike ? '$' + m.strike.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—';
    const nowPx = mpNowPx();
    if (nowPx != null) {
      $('mpNow').textContent = '$' + nowPx.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      if (m.strike) {
        const d = nowPx - m.strike, de = $('mpDelta');
        de.textContent = (d >= 0 ? '▲ $' : '▼ $') + Math.abs(d).toFixed(2);
        de.className = 'mp-delta ' + (d >= 0 ? 'up' : 'dn');
      }
      mpSparkPush(nowPx);
    }
    const hist = ((K && K.history) || []).filter(e => e.result).slice(-4);
    $('mpPast').innerHTML = 'Past ' + hist.map(e => e.result === 'UP'
      ? '<span class="mp-pastup">▲</span>' : '<span class="mp-pastdn">▼</span>').join(' ');
  }
  const oi = mpOddsInfo(), age = oi.age, oa = $('mpOddsAge');
  if (oa) {
    oa.textContent = age == null ? 'odds —' : age > 10 ? '⚠ odds stale · ' + Math.round(age) + 's ago (' + oi.source + ') — waiting for fresh price'
      : 'odds ' + Math.max(0, Math.round(age)) + 's ago · ' + oi.source + ' · updates every 1s';
    oa.classList.toggle('stale', age == null || age > 10);
  }
  // order-summary preview for selected side + amount
  const q = mpQuote(mpSel, +MP.stake || 0);
  $('mpSumSide').textContent = 'Est. contracts (' + (mpSel === 'UP' ? 'Up' : 'Down') + ')';
  $('mpSumContracts').textContent = q && q.contracts ? q.contracts : '—';
  $('mpSumAvg').textContent = q ? mpCent(q.ask) : '—';
  $('mpSumFee').textContent = q && q.contracts ? mpMoney(q.fee) : '—';
  $('mpSumPayout').textContent = q && q.contracts ? mpMoney(q.payout) : '—';
  $('mpSumReturn').textContent = q && q.contracts ? mpSigned(q.payout - q.cost) : '—';
  let equity = MP.balance, posTxt = 'No open position', pnlTxt = '';
  const p = MP.pos;
  if (p) {
    const live = m && m.ticker === p.ticker;
    const bid = live ? (p.side === 'UP' ? upBid : dnBid) : null;
    const val = bid != null && bid > 0 ? Math.max(0, p.contracts * bid - mpFee(p.contracts, bid)) : null;
    if (val != null) equity += val;
    const left = Math.max(0, Math.round((p.close - nowEx()) / 1000));
    posTxt = (p.side === 'UP' ? 'Up' : 'Down') + ' · ' + p.contracts + ' contracts · avg entry ' + mpCent(p.cost / p.contracts) + ' · cost ' + mpMoney(p.cost) + (live ? ' · bid ' + mpCent(bid) + ' · ' + Math.floor(left / 60) + ':' + pad(left % 60) + ' left' : ' · settling…');
    if (val != null) { const u = val - p.cost; pnlTxt = 'Cash-out value ' + mpMoney(val) + ' · unrealized ' + mpSigned(u); $('mpPnl').style.color = u >= 0 ? '#00d99a' : '#ff5a5a'; }
  }
  bal.textContent = mpMoney(MP.balance);
  $('mpEq').textContent = mpMoney(equity);
  $('mpPos').textContent = posTxt; $('mpPnl').textContent = pnlTxt;
  $('mpCash').textContent = p ? 'Cash out' + (m && m.ticker === p.ticker ? ' @ ' + mpCent(p.side === 'UP' ? upBid : dnBid) : '') : 'Cash out';
  const wins = MP.trades.filter(t => t.pnl > 0).length, losses = MP.trades.filter(t => t.pnl < 0).length;
  const tot = MP.trades.reduce((a, t) => a + t.pnl, 0);
  $('mpRecord').textContent = wins + 'W–' + losses + 'L · total P&L ' + mpSigned(tot) + ' · ' + MP.trades.length + ' trades';
  $('mpHist').innerHTML = MP.trades.slice(0, 20).map(t => '<div>' + hhmm(t.t) + ' ' + t.side + ' ' + t.contracts + ' @ ' + Math.round(t.entry * 100) + '¢ → ' + (t.reason.startsWith('settled') ? t.reason : Math.round(t.exit * 100) + '¢ ' + t.reason) + ' <b style="color:' + (t.pnl >= 0 ? '#00d99a' : '#ff5a5a') + '">' + mpSigned(t.pnl) + '</b></div>').join('') || '<div>No trades yet — pick an amount, tap Up or Down, then slide to confirm.</div>';
  const closed = !m || Date.parse(m.close) <= nowEx();
  const stale = age == null || age > 10;
  $('mpBuyUp').disabled = closed || stale || (p && p.side !== 'UP');
  $('mpBuyDn').disabled = closed || stale || (p && p.side !== 'DOWN');
  $('mpCash').disabled = !p || stale;
  document.querySelectorAll('.mp-stake').forEach(b => b.classList.toggle('on', +b.dataset.v === +MP.stake));
}
(function mpInit() {
  if (!$('mpBal')) return;
  document.querySelectorAll('.mp-stake').forEach(b => b.addEventListener('click', () => { MP.stake = +b.dataset.v; $('mpCustom').value = MP.stake; mpSave(); mpRender(); }));
  $('mpCustom').addEventListener('input', e => { const v = parseFloat(e.target.value); if (v > 0) { MP.stake = v; mpSave(); document.querySelectorAll('.mp-stake').forEach(b => b.classList.remove('on')); mpRender(); } });
  $('mpBuyUp').addEventListener('click', () => mpOpenConfirm('buy', 'UP'));
  $('mpBuyDn').addEventListener('click', () => mpOpenConfirm('buy', 'DOWN'));
  $('mpCash').addEventListener('click', () => mpOpenConfirm('cash'));
  $('mpSheetCancel').addEventListener('click', mpCloseConfirm);
  $('mpSheetClose').addEventListener('click', mpCloseConfirm);
  $('mpSheetWrap').addEventListener('click', e => { if (e.target === $('mpSheetWrap')) mpCloseConfirm(); });
  $('mpReset').addEventListener('click', () => { if (confirm('Reset manual PAPER account to $200? Balance, position and history on this device will be cleared.')) { MP = { balance: 200, stake: 20, pos: null, trades: [] }; mpCloseConfirm(); $('mpCustom').value = 20; $('mpMsg').textContent = 'Reset to $200 PAPER.'; mpSave(); mpRender(); } });
  // slider drag (touch + mouse via Pointer Events)
  const slider = $('mpSlider'), thumb = $('mpSlideThumb'), fill = $('mpSlideFill');
  let dragging = false, startX = 0, startLeft = 4;
  const maxLeft = () => Math.max(4, slider.clientWidth - thumb.offsetWidth - 4);
  const setLeft = px => { const l = Math.min(maxLeft(), Math.max(4, px)); thumb.style.left = l + 'px'; fill.style.width = (l + thumb.offsetWidth) + 'px'; return l; };
  slider.addEventListener('pointerdown', e => {
    if (!mpConfirm) return;
    dragging = true; startX = e.clientX; startLeft = parseFloat(thumb.style.left) || 4;
    try { slider.setPointerCapture(e.pointerId); } catch (err) {}
    e.preventDefault();
  });
  slider.addEventListener('pointermove', e => { if (dragging) setLeft(startLeft + (e.clientX - startX)); });
  const endDrag = () => {
    if (!dragging) return; dragging = false;
    const l = parseFloat(thumb.style.left) || 4;
    if (l >= maxLeft() * 0.92) mpSlideComplete();
    else mpSliderReset();
  };
  slider.addEventListener('pointerup', endDrag);
  slider.addEventListener('pointercancel', () => { dragging = false; mpSliderReset(); });
  $('mpCustom').value = MP.stake;
  mpRender(); setInterval(mpRender, 500); mpPushInit(); setInterval(mpMoneyLine, 250);
  mpDirectPoll(); setInterval(mpDirectPoll, 1000); // poll gate inside enforces 3s cadence, pauses hidden
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { mpDirectNext = 0; mpDirectPoll(); } });
})();

})();
