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
const c5 = new Map(), c1 = new Map();            // bucketStartSec -> candle
const flow = [];                                  // [tMs, buyVol, sellVol] last 5 min
const seen = new Set(); let earliestFlowT = Infinity, lastTradeT = 0, spot = null, lastPx = null;
let dirty = true, wsLast = 0, wsState = 'connecting';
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
}
let live1 = false;
function ingest(id, tMs, px, sz, makerSide, isLive) {
  live1 = !!isLive;
  if (id != null) { if (seen.has(id)) return; seen.add(id); if (seen.size > 40000) { let n = 0; for (const x of seen) { seen.delete(x); if (++n > 10000) break; } } }
  const takerBuy = makerSide === 'sell';           // maker 'sell' => aggressive buyer
  applyTrade(c5, 5, tMs, px, sz, takerBuy); applyTrade(c1, 60, tMs, px, sz, takerBuy);
  flow.push([tMs, takerBuy ? sz : 0, takerBuy ? 0 : sz]);
  if (tMs < earliestFlowT) earliestFlowT = tMs;
  if (tMs >= lastTradeT) { lastTradeT = tMs; spot = px; if (Math.abs(Date.now() - tMs) < 3600e3 && live1) exOff = tMs - Date.now(); }
  dirty = true;
}
function pruneFlow() { const cut = Date.now() - 6 * 60e3; flow.sort((a, b) => a[0] - b[0]); while (flow.length && flow[0][0] < cut) flow.shift(); for (const [k] of c5) if (k < Date.now() / 1000 - 4000) c5.delete(k); }

async function jget(u, hdr) { const r = await fetch(u, { cache: 'no-store' }); if (!r.ok) throw new Error(r.status); return hdr ? [await r.json(), r.headers] : r.json(); }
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
    let url = CB + '/products/BTC-USD/trades?limit=1000';
    for (let i = 0; i < maxPages; i++) {
      const [arr, h] = await jget(url, true); if (!arr.length) break;
      let oldest = Infinity;
      for (const t of arr) { const ms = Date.parse(t.time); oldest = Math.min(oldest, ms); ingest(+t.trade_id, ms, +t.price, +t.size, t.side); }
      if (Date.now() - oldest > minAgeMs) break;
      const after = h.get('cb-after'); if (!after) break; url = CB + '/products/BTC-USD/trades?limit=1000&after=' + after;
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
  ws.onopen = () => { backoff = 500; ws.send(JSON.stringify({ type: 'subscribe', product_ids: ['BTC-USD'], channels: ['matches', 'level2_50'] })); };
  ws.onmessage = ev => {
    wsLast = Date.now(); if (wsState !== 'live') { wsState = 'live'; setStatus(); if (everLive) backfillTrades(3, 0); everLive = true; }
    const m = JSON.parse(ev.data);
    if (m.type === 'match' || m.type === 'last_match') ingest(+m.trade_id, Date.parse(m.time), +m.price, +m.size, m.side, m.type === 'match');
    else if (m.type === 'snapshot') { book.bids = new Map(m.bids.map(x => [x[0], +x[1]])); book.asks = new Map(m.asks.map(x => [x[0], +x[1]])); calcBook(); }
    else if (m.type === 'l2update') { for (const [s, p, q] of m.changes) { const mp = s === 'buy' ? book.bids : book.asks; if (+q === 0) mp.delete(p); else mp.set(p, +q); } calcBook(); }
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
async function kPoll() { // newest immutable 4s-slot files (each URL is fetched fresh; slots not yet published are skipped)
  if (kBusy) return; kBusy = true;
  try {
    const top = Math.floor((nowEx() - 5000) / 4000), tries = [top, top - 1, top - 2, top - 3].filter(s => s > kSlot);
    const res = await Promise.all(tries.map(s => fetch(RAW + s + '.json', { cache: 'no-store' }).then(r => r.ok ? r.json().then(j => [s, j]) : null).catch(() => null)));
    const best = res.filter(Boolean).sort((x, y) => y[0] - x[0])[0];
    if (best) { kSlot = best[0]; K = best[1]; kMode = 'ok'; dirty = true; }
    else if (!K) { const r = await fetch(RAW + (top - 5) + '.json', { cache: 'no-store' }); if (r.ok) { K = await r.json(); kSlot = top - 5; kMode = 'ok'; dirty = true; } }
    if (!best && K && kSlot < top - 40) kMode = 'stale';
  } catch (e) { kMode = 'offline'; }
  kBusy = false; setStatus();
}
setInterval(kPoll, 3000);

function setStatus() {
  const w = $('stWs'), k = $('stK');
  const live = wsState === 'live' && Date.now() - wsLast < 6000;
  w.className = 'pill ' + (live ? 'on' : wsState === 'connecting' ? 'warn' : 'off'); w.lastChild.textContent = live ? 'LIVE · BTC tick feed' : wsState === 'connecting' ? 'Connecting…' : 'Reconnecting…';
  const age = kAge();
  if (kMode === 'offline' && !K) { k.className = 'pill off'; k.lastChild.textContent = 'Kalshi OFFLINE'; }
  else if (age == null) { k.className = 'pill warn'; k.lastChild.textContent = 'Kalshi…'; }
  else if (age < 40) { k.className = 'pill on'; k.lastChild.textContent = 'Kalshi odds · ' + Math.max(0, Math.round(age)) + 's old'; }
  else if (age < 120) { k.className = 'pill warn'; k.lastChild.textContent = 'Kalshi odds slow · ' + Math.round(age) + 's old'; }
  else { k.className = 'pill off'; k.lastChild.textContent = 'Kalshi feed STALE · ' + Math.round(age / 60) + 'm old'; }
}
setInterval(setStatus, 1000);

// ---------------- chart ----------------
let tf = 60, chart, candleS, deltaS, strikeLine = null, curWinClose = null, fitDone = {};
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
}
let lastBars = [];
function barsFor(frame) {
  let src;
  if (frame === 5) src = [...c5.values()];
  else if (frame === 60) src = [...c1.values()];
  else { // aggregate 1m -> 3m (aligned to 180s)
    const m = new Map();
    for (const c of [...c1.values()].sort((a, b) => a.t - b.t)) {
      if (c.o == null) continue; const k = Math.floor(c.t / 180) * 180; let a = m.get(k);
      if (!a) m.set(k, a = { t: k, o: c.o, h: c.h, l: c.l, c: c.c, buy: 0, sell: 0, flowOk: true });
      a.h = Math.max(a.h, c.h); a.l = Math.min(a.l, c.l); a.c = c.c; a.buy += c.buy; a.sell += c.sell;
      if (c.t < flowFrom1m()) a.flowOk = false;
    }
    src = [...m.values()];
  }
  src = src.filter(c => c.o != null && c.c != null && isFinite(c.h) && isFinite(c.l) && isFinite(c.o) && isFinite(c.c)).sort((a, b) => a.t - b.t);
  const cut = frame === 5 ? 700 : frame === 60 ? 300 : 120; return src.slice(-cut);
}
const flowFrom1m = () => isFinite(earliestFlowT) ? Math.ceil(earliestFlowT / 60000) * 60 : Infinity;
function hasFlow(c) { return c.flowOk === false ? false : (tf === 60 ? c.t >= flowFrom1m() : tf === 5 ? true : true) && (c.buy + c.sell) > 0; }
function render() {
  if (!chart) return;
  const bars = barsFor(tf); lastBars = bars; if (!bars.length) return;
  const data = bars.map(c => ({ time: c.t, open: c.o, high: c.h, low: c.l, close: c.c }));
  const delta = bars.filter(hasFlow).map(c => ({ time: c.t, value: c.buy - c.sell, color: c.buy >= c.sell ? 'rgba(34,197,94,.75)' : 'rgba(239,68,68,.75)' }));
  // whitespace out to window close so the 15-min end is visible
  const close = K && K.market ? Math.floor(Date.parse(K.market.close) / 1000) : null, last = bars[bars.length - 1].t;
  if (close && close > last) for (let t = last + tf; t <= close + tf; t += tf) { data.push({ time: t }); if (data.length > 2000) break; }
  try { candleS.setData(data); } catch (e) { console.error('E:candles', e.message, JSON.stringify(data.slice(-3)), JSON.stringify(data.filter(d => d.time == null || (d.open != null && (d.high == null || d.low == null || d.close == null))).slice(0, 3))); }
  try { deltaS.setData(delta); } catch (e) { console.error('E:delta', e.message, JSON.stringify(delta.filter(d => d.value == null || isNaN(d.value)).slice(0, 3))); }
  try { if (K && K.market && K.market.strike) {
    if (!strikeLine || strikeLine._v !== K.market.strike) { if (strikeLine) candleS.removePriceLine(strikeLine.l); strikeLine = { _v: K.market.strike, l: candleS.createPriceLine({ price: K.market.strike, color: '#f59e0b', lineWidth: 2, lineStyle: 2, axisLabelVisible: true, title: 'STRIKE' }) }; }
  } else if (strikeLine) { candleS.removePriceLine(strikeLine.l); strikeLine = null; } } catch (e) { console.error('E:strike', e.message); }
  const key = tf + ':' + (close || 0);
  if (!fitDone[key]) { fitDone = {}; fitDone[key] = 1; try { fitRange(close); } catch (e) { console.error('E:fit', e.message); } }
  try { placeLines(); } catch (e) { console.error('E:lines', e.message); } try { legendFor(null); } catch (e) { console.error('E:legend', e.message); }
}
function fitRange(close) {
  const back = tf === 5 ? 6 * 60 : tf === 60 ? 40 * 60 : 150 * 60, now = Math.floor(Date.now() / 1000);
  const from = Math.max(close ? close - 15 * 60 - back / 3 : now - back, lastBars[0] ? lastBars[0].t : now - back);
  const to = close ? close + tf * 2 : now + tf * 3;
  try { chart.timeScale().setVisibleRange({ from: Math.min(from, now - 60), to }); } catch (e) {}
}
function placeLines() {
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
$('tfs').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; tf = +b.dataset.tf; [...$('tfs').children].forEach(x => x.classList.toggle('on', x === b)); fitDone = {}; dirty = true; render(); });

// ---------------- pressure bars ----------------
function pressure(ms) { const cut = Date.now() - ms; let b = 0, s = 0; for (const f of flow) if (f[0] >= cut) { b += f[1]; s += f[2]; } return b + s > 0 ? { buy: b / (b + s), vol: b + s } : null; }
function setBar(pre, p) {
  const b = p == null ? 50 : p * 100; $(pre + 'b').style.width = b + '%'; $(pre + 's').style.width = (100 - b) + '%';
  $(pre + 'bt').textContent = p == null ? '' : 'BUY ' + b.toFixed(0) + '%'; $(pre + 'st').textContent = p == null ? '' : 'SELL ' + (100 - b).toFixed(0) + '%';
}
function sigmaNow() { const cs = [...c1.values()].filter(c => c.c != null).sort((a, b) => a.t - b.t); const now = Math.floor(Date.now() / 60000) * 60; return Model.vol1m(cs.filter(c => c.t < now).map(c => c.c)); }

// ---------------- UI update ----------------
let lastSig = null;
function ui() {
  const nowS = nowEx;
  $('kSpot').textContent = fmtP(spot);
  setBar('p1', pressure(60e3)?.buy ?? null); setBar('p5', pressure(300e3)?.buy ?? null);
  setBar('po', bookImb); if (bookImb != null) { $('pobt').textContent = 'BIDS ' + (bookImb * 100).toFixed(0) + '%'; $('post').textContent = 'ASKS ' + ((1 - bookImb) * 100).toFixed(0) + '%'; }
  const m = K && K.market, sc = $('signal'), main = $('sigMain');
  const fresh = K && kAge() < 60;
  if (!m) { sc.className = 'card sig wait'; main.textContent = 'WAITING FOR MARKET'; $('sigReason').textContent = 'No open 15‑minute market found yet.'; return; }
  const closeMs = Date.parse(m.close), left = (closeMs - nowS()) / 60e3, total = (closeMs - Date.parse(m.open)) / 60e3;
  $('kStrike').textContent = m.strike ? fmtP(m.strike) : 'TBD';
  $('kWin').textContent = hhmm(Date.parse(m.open)) + ' → ' + hhmm(closeMs);
  $('kLeft').textContent = left > 0 ? Math.floor(left) + ':' + pad(Math.floor((left % 1) * 60)) : '0:00';
  $('kProg').style.width = Math.min(100, Math.max(0, (1 - left / total) * 100)) + '%';
  $('kYes').textContent = m.yesAsk ? Math.round(m.yesAsk * 100) + '¢' : '—'; $('kNo').textContent = m.noAsk ? Math.round(m.noAsk * 100) + '¢' : '—';
  if (spot && m.strike) { const d = spot - m.strike; $('kDist').textContent = (d >= 0 ? '▲ ' : '▼ ') + fmt0(d) + (d >= 0 ? ' above' : ' below') + ' strike'; $('kDist').style.color = d >= 0 ? '#22c55e' : '#ef4444'; }
  const sg = Model.signal({ spot, strike: m.strike, minsLeft: left, sigma: sigmaNow() ?? K.sigma, yesAsk: m.yesAsk, noAsk: m.noAsk, pressure: pressure(60e3)?.buy ?? null });
  lastSig = sg;
  if (sg.pUp != null) $('kModel').textContent = `Model: ${(sg.pUp * 100).toFixed(0)}% up · Kalshi YES ${Math.round(m.yesAsk * 100)}% (ask)`;
  const flip = $('sigFlip'), conf = $('sigConf');
  if (!m.strike) { sc.className = 'card sig wait'; main.textContent = 'WAITING FOR STRIKE'; $('sigReason').textContent = 'Kalshi hasn\'t published this round\'s target price yet.'; flip.classList.add('hide'); conf.classList.add('hide'); return; }
  if (!fresh) { sc.className = 'card sig wait'; main.textContent = 'PAUSED — ODDS OFFLINE'; $('sigReason').textContent = 'Kalshi odds are stale or unavailable, so no signal. BTC price & chart below are still live.'; flip.classList.add('hide'); conf.classList.add('hide'); return; }
  if (left <= 0) { sc.className = 'card sig wait'; main.textContent = 'ROUND SETTLING…'; $('sigReason').textContent = 'Waiting for the next 15‑minute round.'; flip.classList.add('hide'); conf.classList.add('hide'); return; }
  const cls = { UP: 'up', DOWN: 'down', 'COIN FLIP': 'flip', 'NO EDGE': 'none' }[sg.call];
  sc.className = 'card sig ' + cls;
  main.textContent = sg.call === 'UP' ? 'ENTER UP ▲' : sg.call === 'DOWN' ? 'ENTER DOWN ▼' : sg.call === 'COIN FLIP' ? "COIN FLIP — DON'T ENTER THIS ROUND" : 'NO EDGE — SKIP THIS ROUND';
  if (sg.conf != null) { conf.textContent = (sg.call === 'UP' || sg.call === 'DOWN' ? 'Confidence ' : 'Leans ' + sg.lead + ' · ') + (sg.conf * 100).toFixed(0) + '%'; conf.classList.remove('hide'); } else conf.classList.add('hide');
  if (sg.flipWarn && sg.call !== 'COIN FLIP') flip.classList.remove('hide'); else flip.classList.add('hide');
  $('sigReason').textContent = sg.reason + (sg.flipWarn && sg.call !== 'COIN FLIP' ? ' · Flip risk: ' + sg.flipWarn + '.' : '');
  const e = (K.history || []).find(x => x.ticker === m.ticker);
  $('sigLogged').textContent = e ? `Tracker logged this round at ${hhmmss(Date.parse(e.time))}: ${e.call === 'UP' || e.call === 'DOWN' ? 'ENTER ' + e.call : e.call + ' (skip)'}` : 'Tracker has not logged a call for this round yet.';
}
function history() {
  if (!K || !K.history) return;
  const st = K.stats || {}, pct = x => x == null ? '—' : Math.round(x * 100) + '%';
  $('acc').innerHTML = `<div><b>${pct(st.accuracy)}</b><small>accuracy · ${st.correct || 0}/${st.settledCalls || 0} settled calls</small></div><div><b>${pct(st.kalshiFavAccuracy)}</b><small>Kalshi favorite, same rounds</small></div><div><b>${(st.coinFlipMarkets || 0)}</b><small>coin‑flip skips</small></div><div><b>${(st.noEdgeMarkets || 0)}</b><small>no‑edge skips</small></div>`;
  $('accSmall').textContent = st.pendingCalls ? st.pendingCalls + ' pending' : '';
  const rows = K.history.map(e => {
    const call = e.call === 'UP' ? '<span class="c-up">ENTER UP</span>' : e.call === 'DOWN' ? '<span class="c-down">ENTER DOWN</span>' : e.call === 'COIN FLIP' ? '<span class="c-flip">COIN FLIP skip</span>' : 'No edge skip';
    const isCall = e.call === 'UP' || e.call === 'DOWN';
    const res = e.result ? 'BTC ' + e.result : '<span style="color:var(--mut)">' + (nowEx() > Date.parse(e.close) ? 'settling…' : 'open') + '</span>';
    const mark = !isCall ? '' : e.correct == null ? '…' : e.correct ? '<span class="ok">✓ right</span>' : '<span class="bad">✗ wrong</span>';
    return `<tr class="${isCall ? '' : 'skip'}"><td>${hhmm(Date.parse(e.close) - 15 * 60e3)}–${hhmm(Date.parse(e.close))}<small>strike ${fmtP(e.strike)}</small></td><td>${call}${e.conf ? '<small>' + Math.round(e.conf * 100) + '% conf</small>' : ''}</td><td>${res}</td><td>${mark}</td></tr>`;
  });
  document.querySelector('#hist tbody').innerHTML = rows.join('') || '<tr><td colspan="4" style="color:var(--mut)">No rounds logged yet — the tracker logs one line per 15‑minute round.</td></tr>';
}

// ---------------- boot ----------------
function tick() { if (dirty) { dirty = false; try { render(); } catch (e) { console.error(e && e.stack || e); } } ui(); }
async function boot() {
  initChart(); connect(); kPoll();
  await loadCandles(); backfillTrades(14, 18 * 60e3);
  setInterval(loadCandles, 20000); setInterval(pruneFlow, 30000);
  setInterval(tick, 250); setInterval(history, 2500); setTimeout(history, 1500);
}
boot();
window.__dbg = () => ({ tf, spot, wsState, kMode, bars: lastBars.length, c5: c5.size, c1: c1.size, flow: flow.length, K: !!K, sig: lastSig });
})();
