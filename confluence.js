// Combined ENTER score: chart + zones + buy/sell pressure + model/Kalshi edge. INFORMATIONAL ONLY, no trading.
(function (root) {
  const TH = {
    pressLive: 0.55, press1m: 0.55, press3m: 0.52, book: 0.55,   // pressure leaning thresholds (buy share for UP; sell share for DOWN)
    maxAsk: 0.85,            // don't ENTER a side whose Kalshi ask is >= 85c
    minAsk: 0.50,            // don't ENTER a side Kalshi prices as underdog (<50c): pooled backtest
                             // 2026-12-21 conf>=0.78 + ask>=0.50 hit 15/18=83% EV +16.7c vs 74% without;
                             // early entries still allowed when market doesn't price side as underdog
    modelDisagree: 0.50,     // don't ENTER a side the model itself favors against (P(side) < 50%);
                             // was 0.35, which let confluence enter against the model lean and
                             // guide EXIT it the same tick (crossed strike / P(side) < 52%)
    minConf: 0.78,           // ENTER only on strong confluence. Pooled backtest 2026-12-21
                             // (51 entered rounds): conf 0.70-0.75 hit 46% EV -9.6c,
                             // >=0.78 hit 74% EV +12.2c. Raw conf is an agreement score,
                             // not a probability (mean 0.76 vs 59% hit); display uses
                             // calibrated confCal = 0.5 + 0.45*(conf-0.5).
    ofVetoShare: 0.38, ofDownShare: 0.42,   // order flow $ veto/downgrade (2026-12-24)
    ofMinUsd1m: 25000, ofMinUsd3m: 50000,
    holdMs: 5000,            // confluence must hold 5s
    zoneNearAtr: 1.0,        // "nearby" zone = within 1x 1m ATR
    // Trade-setup checklist (2026-12-24, user screenshot): zone touch ->
    // wick rejection -> close beyond zone -> next candle holds -> time.
    // 1m candles. Confirmation only, NOT a hard gate (early calls stay);
    // full setup boosts zone share, fresh FULL opposite setup vetoes,
    // 3/4 opposite downgrades (cap 0.74). "Sufficient time" = >=45s
    // left, never a first-minutes block.
    ckLookback: 5, ckWickRatio: 0.35, ckWickAtr: 0.15,
    ckHoldTolAtr: 0.10, ckMinMinsLeft: 0.75,
    // YouTube-research filters (2026-12-24): RSI divergence exhaustion
    // (first RSI peak outside 70/30, second inside) + rolling-60m VWAP
    // location (relay passes o.vwap; session VWAP goes stale in 24/7
    // crypto). Downgrade-only (cap 0.74), never hard veto/timing ban.
    rsiPeriod: 14, rsiLookback: 25, rsiFreshBars: 6, vwapDownAtr: 0.5,
    // STRICT final calls v3 (2026-12-29, mirror of confluence.py):
    // model pSide >=75% AND edge (pSide-ask) >=14pts on top of
    // conf>=0.78, ask 50-85c. Backtest 6/7=86% EV +26c ~11/day vs
    // 12/22=54.5% EV -8.5c ~36/day. No timing ban. n=7 in-sample,
    // honest live ~70-80%, judge after ~30 strict settled.
    strictPSide: 0.75, strictEdge: 0.14
  };
  const ema = (arr, n) => { if (arr.length < n) return null; const k = 2 / (n + 1); let e = arr.slice(0, n).reduce((a, b) => a + b, 0) / n; const out = [e]; for (let i = n; i < arr.length; i++) { e = arr[i] * k + e * (1 - k); out.push(e); } return out; };
  const rsiSeries = (closes, n = 14) => { const out = new Array(closes.length).fill(null); if (closes.length <= n) return out;
    let gain = 0, loss = 0;
    for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; gain += Math.max(d, 0); loss += Math.max(-d, 0); }
    gain /= n; loss /= n; out[n] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
    for (let i = n + 1; i < closes.length; i++) { const d = closes[i] - closes[i - 1];
      gain = (gain * (n - 1) + Math.max(d, 0)) / n; loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
      out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss); }
    return out; };
  // inputs:
  //  c1: 1m bars [{t,o,h,l,c}] oldest->newest (closed + current), c5: 5s bars
  //  strike, spot, atr1m
  //  p: {live, m1, m3, book} buy shares 0..1 (null if unknown)
  //  zones: {demand:{bot,top}|null, supply:{bot,top}|null} nearest zones (from chart)
  //  model: {pUp, yesAsk, noAsk}
  function evaluate(o) {
    const { c1, c5, strike, spot, atr1m } = o;
    const f = { chart: { up: [], down: [] }, zones: { up: [], down: [] }, pressure: { up: [], down: [] }, edge: { up: [], down: [] } };
    const add = (grp, side, ok, text) => f[grp][side].push({ ok, text });
    // ---- 1. chart ----
    const closes = c1.map(b => b.c);
    const e9 = ema(closes, 9), e21 = ema(closes, 21);
    let chartUp = 0, chartDn = 0;
    if (e9 && e21) {
      const a = e9[e9.length - 1], b = e21[e21.length - 1], aPrev = e9[e9.length - 4] ?? e9[0];
      const slope = a - aPrev;
      if (a > b && slope > 0) { chartUp++; add('chart', 'up', true, 'Uptrend on 1m (EMA 9 > 21, rising)'); }
      else if (a < b && slope < 0) { chartDn++; add('chart', 'down', true, 'Downtrend on 1m (EMA 9 < 21, falling)'); }
      else { add('chart', 'up', false, '1m EMA trend mixed'); add('chart', 'down', false, '1m EMA trend mixed'); }
    }
    if (c5.length >= 7) {
      const m = c5[c5.length - 1].c - c5[c5.length - 7].c; // ~30s
      if (m > 0) { chartUp++; add('chart', 'up', true, 'Short-term momentum up (5s candles)'); }
      else if (m < 0) { chartDn++; add('chart', 'down', true, 'Short-term momentum down (5s candles)'); }
    }
    if (c1.length >= 6) {
      const r = c1.slice(-3), p = c1.slice(-6, -3);
      const hh = Math.max(...r.map(x => x.h)) > Math.max(...p.map(x => x.h)), hl = Math.min(...r.map(x => x.l)) > Math.min(...p.map(x => x.l));
      const lh = Math.max(...r.map(x => x.h)) < Math.max(...p.map(x => x.h)), ll = Math.min(...r.map(x => x.l)) < Math.min(...p.map(x => x.l));
      if (hh && hl) { chartUp++; add('chart', 'up', true, 'Higher highs & higher lows'); }
      else if (lh && ll) { chartDn++; add('chart', 'down', true, 'Lower highs & lower lows'); }
      else { add('chart', 'up', false, 'No clear swing structure'); add('chart', 'down', false, 'No clear swing structure'); }
    }
    if (strike && spot) {
      const above = spot >= strike;
      // direction toward/away from strike over last ~1m
      const prev = c5.length >= 13 ? c5[c5.length - 13].c : (c1.length >= 2 ? c1[c1.length - 2].c : spot);
      const rising = spot > prev;
      if (above && rising) { chartUp++; add('chart', 'up', true, 'Above strike and moving up'); }
      else if (!above && !rising) { chartDn++; add('chart', 'down', true, 'Below strike and moving down'); }
      else if (above) add('chart', 'up', false, 'Above strike but slipping');
      else add('chart', 'down', false, 'Below strike but bouncing');
    }
    // ---- 2. zones ----
    const A = atr1m || spot * 0.0005;
    const zd = o.zones && o.zones.demand, zs = o.zones && o.zones.supply;
    let zoneBlockUp = false, zoneBlockDn = false;
    if (zs && spot) {
      const gap = zs.bot - spot; // supply above
      if (gap >= 0 && gap <= A * TH.zoneNearAtr) { zoneBlockUp = true; add('zones', 'up', false, `Right under supply $${Math.round(zs.bot).toLocaleString()}–${Math.round(zs.top).toLocaleString()}`); }
      // rejection from supply: recent high touched supply and price fell back
      const hi = Math.max(...c1.slice(-3).map(x => x.h), ...c5.slice(-12).map(x => x.h));
      if (hi >= zs.bot && spot < zs.bot && spot < hi - A * 0.3) add('zones', 'down', true, 'Rejected from supply');
    }
    if (zd && spot) {
      const gap = spot - zd.top;
      if (gap >= 0 && gap <= A * TH.zoneNearAtr) { zoneBlockDn = true; add('zones', 'down', false, `Right above demand $${Math.round(zd.bot).toLocaleString()}–${Math.round(zd.top).toLocaleString()}`); }
      const lo = Math.min(...c1.slice(-3).map(x => x.l), ...c5.slice(-12).map(x => x.l));
      if (lo <= zd.top && spot > zd.top && spot > lo + A * 0.3) add('zones', 'up', true, 'Bounced off demand');
    }

    // ---- 2b. trade-setup checklist (zone -> wick -> close -> hold -> time) ----
    const nowSec = o.nowMs ? o.nowMs / 1000 : null;
    const closed = c1.filter(b => nowSec == null || b.t + 60 <= nowSec + 1);
    const forming = c1.length && (!closed.length || closed[closed.length - 1] !== c1[c1.length - 1]) ? c1[c1.length - 1] : null;
    const timeOk = o.minsLeft == null || o.minsLeft >= TH.ckMinMinsLeft;
    const checklist = s => {
      const z = s === 'down' ? zs : zd;
      const items = { atZone: false, wick: false, closeBeyond: false, hold: false, timeOk };
      if (!z || !spot || !closed.length) return { ...items, score: Object.values(items).filter(Boolean).length, setup: 0, strong: false, zone: z || null };
      const edge = s === 'down' ? z.bot : z.top;
      let idx = null;
      for (let i = closed.length - 1; i > Math.max(-1, closed.length - 1 - TH.ckLookback); i--) {
        const b = closed[i];
        if (s === 'down' ? b.h >= edge : b.l <= edge) { idx = i; break; }
      }
      if (idx == null) return { ...items, score: Object.values(items).filter(Boolean).length, setup: 0, strong: false, zone: z };
      items.atZone = true;
      const b = closed[idx], rng = b.h - b.l;
      const wick = s === 'down' ? b.h - Math.max(b.o, b.c) : Math.min(b.o, b.c) - b.l;
      items.wick = !!(rng > 0 && wick >= TH.ckWickRatio * rng && wick >= TH.ckWickAtr * A);
      let closeIdx = null;
      for (let i = idx; i < closed.length; i++) { if (s === 'down' ? closed[i].c < edge : closed[i].c > edge) { closeIdx = i; break; } }
      items.closeBeyond = closeIdx != null;
      if (closeIdx != null) {
        const nxt = closeIdx + 1 < closed.length ? closed[closeIdx + 1] : forming;
        const tol = TH.ckHoldTolAtr * A;
        if (nxt) items.hold = !!(s === 'down' ? (nxt.h <= edge + tol && spot < edge) : (nxt.l >= edge - tol && spot > edge));
      }
      const setup = ['atZone', 'wick', 'closeBeyond', 'hold'].filter(k => items[k]).length;
      return { ...items, score: setup + (timeOk ? 1 : 0), setup, strong: setup === 4 && timeOk, zone: z };
    };
    const ck = { up: checklist('up'), down: checklist('down') };
    for (const s of ['up', 'down']) {
      const c = ck[s];
      if (c.setup >= 2) {
        const mark = ok => ok ? '✓' : '✗';
        add('zones', s, c.strong, `Setup checklist ${s.toUpperCase()} ${c.score}/5: ${s === 'down' ? 'supply' : 'demand'} ${mark(c.atZone)} ${s === 'down' ? 'upper' : 'lower'} wick ${mark(c.wick)} close ${mark(c.closeBeyond)} hold ${mark(c.hold)} time ${mark(c.timeOk)}`);
      }
    }
    const ckGuard = s => {
      const opp = ck[s === 'up' ? 'down' : 'up'];
      return opp.strong && ck[s].setup <= 1 ? `checklist against ${s.toUpperCase()}: fresh ${s === 'up' ? 'supply rejection' : 'demand bounce'} setup confirmed (wick+close+hold)` : null;
    };
    const ckDowngrade = s => { const opp = ck[s === 'up' ? 'down' : 'up']; return !!(opp.setup >= 3 && opp.timeOk && ck[s].setup <= 1); };
    // ---- 2c. RSI divergence (momentum exhaustion) + VWAP location ----
    const rsi = rsiSeries(closes, TH.rsiPeriod);
    const rsiNow = closed.length && closed.length <= rsi.length ? rsi[closed.length - 1] : null;
    const div = { bear: false, bull: false };
    const pivots = (key, wantMax) => { const n = closed.length, lo = Math.max(2, n - TH.rsiLookback), out = [];
      for (let i = lo; i < n - 2; i++) { const v = closed[i][key];
        const nb = [closed[i - 2][key], closed[i - 1][key], closed[i + 1][key], closed[i + 2][key]];
        if ((wantMax ? nb.every(x => v >= x) : nb.every(x => v <= x)) && rsi[i] != null) out.push(i); }
      return out; };
    if (closed.length >= TH.rsiPeriod + 8) {
      const ph = pivots('h', true);
      if (ph.length >= 2) { const i1 = ph[ph.length - 2], i2 = ph[ph.length - 1];
        if (i2 - i1 >= 3 && closed.length - 1 - i2 <= TH.rsiFreshBars && closed[i2].h > closed[i1].h && rsi[i1] > 70 && rsi[i2] < rsi[i1] && rsi[i2] < 70) div.bear = true; }
      const pl = pivots('l', false);
      if (pl.length >= 2) { const i1 = pl[pl.length - 2], i2 = pl[pl.length - 1];
        if (i2 - i1 >= 3 && closed.length - 1 - i2 <= TH.rsiFreshBars && closed[i2].l < closed[i1].l && rsi[i1] < 30 && rsi[i2] > rsi[i1] && rsi[i2] > 30) div.bull = true; }
    }
    if (div.bear) { add('chart', 'up', false, 'Bearish RSI divergence (momentum exhaustion)'); add('chart', 'down', true, 'Bearish RSI divergence (momentum exhaustion)'); }
    if (div.bull) { add('chart', 'down', false, 'Bullish RSI divergence (momentum exhaustion)'); add('chart', 'up', true, 'Bullish RSI divergence (momentum exhaustion)'); }
    const vwap = o.vwap || null;
    const vwapDistAtr = vwap && spot && A ? (spot - vwap) / A : null;
    if (vwapDistAtr != null) { const sideTxt = vwapDistAtr >= 0 ? 'above' : 'below';
      const txt = `Spot ${sideTxt} 60m VWAP (${vwapDistAtr >= 0 ? '+' : ''}${vwapDistAtr.toFixed(1)} ATR)`;
      add('chart', 'up', vwapDistAtr >= 0, txt); add('chart', 'down', vwapDistAtr <= 0, txt); }
    const ytDowngrade = s => {
      if (s === 'up' && div.bear) return true;
      if (s === 'down' && div.bull) return true;
      if (vwapDistAtr != null) {
        if (s === 'up' && vwapDistAtr < -TH.vwapDownAtr) return true;
        if (s === 'down' && vwapDistAtr > TH.vwapDownAtr) return true;
      }
      return false;
    };
    // ---- 3. pressure ----
    const P = o.p || {};
    const chk = (v, thr, side) => v == null ? null : (side === 'up' ? v >= thr : (1 - v) >= thr);
    let pUpN = 0, pDnN = 0, pCnt = 0;
    for (const [k, thr, label] of [['live', TH.pressLive, 'LIVE 10s'], ['m1', TH.press1m, '1 MIN'], ['m3', TH.press3m, '3 MIN'], ['book', TH.book, 'Order book']]) {
      const v = P[k]; if (v == null) continue; pCnt++;
      const u = chk(v, thr, 'up'), d = chk(v, thr, 'down');
      if (u) pUpN++; if (d) pDnN++;
      add('pressure', 'up', !!u, `${label} ${Math.round(v * 100)}% buy`);
      add('pressure', 'down', !!d, `${label} ${Math.round((1 - v) * 100)}% sell`);
    }
    // ---- 3b. order flow: aggressive taker $ buy vs $ sell (1m + 3m) ----
    const OF = o.of || {}, of1 = OF.m1 || {}, of3 = OF.m3 || {};
    const ofShare = w => { const t = (w.buyUsd || 0) + (w.sellUsd || 0); return [t > 0 ? w.buyUsd / t : null, t]; };
    const [of1Share, of1Tot] = ofShare(of1), [of3Share, of3Tot] = ofShare(of3);
    for (const [w, share, label] of [[of1, of1Share, 'Order flow 1 MIN'], [of3, of3Share, 'Order flow 3 MIN']]) {
      if (share == null) continue;
      add('pressure', 'up', share >= 0.55, `${label} $${Math.round((w.buyUsd || 0) / 1000)}k buy vs $${Math.round((w.sellUsd || 0) / 1000)}k sell`);
      add('pressure', 'down', (1 - share) >= 0.55, `${label} $${Math.round((w.sellUsd || 0) / 1000)}k sell vs $${Math.round((w.buyUsd || 0) / 1000)}k buy`);
    }
    const ofSideShare = s => { const v = []; if (of1Share != null) v.push(s === 'up' ? of1Share : 1 - of1Share); if (of3Share != null) v.push(s === 'up' ? of3Share : 1 - of3Share); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
    const ofGuard = s => {
      const s1 = of1Share == null ? null : (s === 'up' ? of1Share : 1 - of1Share);
      const s3 = of3Share == null ? null : (s === 'up' ? of3Share : 1 - of3Share);
      if (s1 != null && s3 != null && s1 <= TH.ofVetoShare && s3 <= TH.ofVetoShare && of1Tot >= TH.ofMinUsd1m && of3Tot >= TH.ofMinUsd3m) {
        const opp = s === 'up' ? 'sell' : 'buy';
        return `order flow against ${s.toUpperCase()}: ${opp} $ dominating (1m ${Math.round((1 - s1) * 100)}% / 3m ${Math.round((1 - s3) * 100)}% ${opp})`;
      }
      return null;
    };
    const ofDowngrade = s => { const s1 = of1Share == null ? null : (s === 'up' ? of1Share : 1 - of1Share); return !!(s1 != null && s1 <= TH.ofDownShare && of1Tot >= TH.ofMinUsd1m); };
    // ---- 4. edge ----
    const M = o.model || {};
    let edgeUp = false, edgeDn = false, guardUp = null, guardDn = null;
    if (M.pUp != null && M.yesAsk != null) {
      const eu = M.pUp - M.yesAsk, ed = (1 - M.pUp) - M.noAsk;
      edgeUp = eu >= 0.04; edgeDn = ed >= 0.04;
      add('edge', 'up', edgeUp, `Model ${(M.pUp * 100).toFixed(0)}% vs Kalshi ${Math.round(M.yesAsk * 100)}¢`);
      add('edge', 'down', edgeDn, `Model ${((1 - M.pUp) * 100).toFixed(0)}% vs Kalshi ${Math.round(M.noAsk * 100)}¢`);
      if (M.yesAsk >= TH.maxAsk) guardUp = `Kalshi UP already ${Math.round(M.yesAsk * 100)}¢ (too expensive)`;
      if (M.noAsk >= TH.maxAsk) guardDn = `Kalshi DOWN already ${Math.round(M.noAsk * 100)}¢ (too expensive)`;
      if (M.yesAsk < TH.minAsk) guardUp = `Kalshi prices UP as underdog (${Math.round(M.yesAsk * 100)}¢)`;
      if (M.noAsk < TH.minAsk) guardDn = `Kalshi prices DOWN as underdog (${Math.round(M.noAsk * 100)}¢)`;
      if (M.pUp < TH.modelDisagree) guardUp = `model disagrees (${(M.pUp * 100).toFixed(0)}% up)`;
      if (1 - M.pUp < TH.modelDisagree) guardDn = `model disagrees (${((1 - M.pUp) * 100).toFixed(0)}% down)`;
      if (M.pUp < TH.strictPSide || eu < TH.strictEdge) guardUp = guardUp || `strict gate: model ${(M.pUp * 100).toFixed(0)}% up, edge ${(eu * 100).toFixed(0)}pts (need 75% + 14pts)`;
      if (1 - M.pUp < TH.strictPSide || ed < TH.strictEdge) guardDn = guardDn || `strict gate: model ${((1 - M.pUp) * 100).toFixed(0)}% down, edge ${(ed * 100).toFixed(0)}pts (need 75% + 14pts)`;
    }
    // ---- combine ----
    const side = s => {
      const chartOk = (s === 'up' ? chartUp : chartDn) >= 2;
      const pressOk = (s === 'up' ? pUpN : pDnN) >= 3 && pCnt >= 3;
      const zoneOk = f.zones[s].some(x => x.ok);
      const zoneBlocked = s === 'up' ? zoneBlockUp : zoneBlockDn;
      const eOk = s === 'up' ? edgeUp : edgeDn;
      const guard = (s === 'up' ? guardUp : guardDn) || ofGuard(s) || ckGuard(s);
      const pass = chartOk && pressOk && (zoneOk || eOk) && !zoneBlocked && !guard;
      return { chartOk, pressOk, zoneOk, zoneBlocked, edgeOk: eOk, guard, ofShare: ofSideShare(s), ofDowngrade: ofDowngrade(s), ckScore: ck[s].score, ckStrong: ck[s].strong, ckDowngrade: ckDowngrade(s), ytDowngrade: ytDowngrade(s), pass };
    };
    const up = side('up'), dn = side('down');
    let call = null;
    if (up.pass && !dn.pass) call = 'UP'; else if (dn.pass && !up.pass) call = 'DOWN';
    // ---- confidence per side: weighted share of factors agreeing, scaled by strength ----
    const conf = s => {
      const r = s === 'up' ? up : dn;
      const chartShare = (s === 'up' ? chartUp : chartDn) / 4;            // 4 chart checks
      const pShare = pCnt ? (s === 'up' ? pUpN : pDnN) / pCnt : 0;
      const zItems = f.zones[s]; const ckShare = ck[s].strong ? 1 : ck[s].setup >= 3 ? 0.85 : ck[s].setup >= 2 ? 0.6 : null; const zoneShare = r.zoneBlocked ? 0 : Math.max(zItems.some(x => x.ok && !x.text.startsWith('Setup checklist')) ? 1 : 0.35, ckShare ?? 0);
      let edgeShare = 0.35;
      if (M.pUp != null && M.yesAsk != null) { const e = s === 'up' ? M.pUp - M.yesAsk : (1 - M.pUp) - M.noAsk; edgeShare = Math.max(0, Math.min(1, 0.5 + e * 4)); }
      const ofs = ofSideShare(s);
      const flowShare = ofs == null ? 0.5 : Math.max(0, Math.min(1, 0.5 + (ofs - 0.5) * 2));
      let c = 0.35 * chartShare + 0.20 * pShare + 0.10 * flowShare + 0.15 * zoneShare + 0.20 * edgeShare;
      if (r.guard) c = Math.min(c, 0.45);
      else if (ofDowngrade(s) || ckDowngrade(s) || ytDowngrade(s)) c = Math.min(c, 0.74);
      return Math.max(0.02, Math.min(0.97, c));
    };
    const cUp = conf('up'), cDn = conf('down');
    const cal = c => Math.max(0.02, Math.min(0.97, 0.5 + 0.45 * (c - 0.5)));
    const label = c => c >= TH.minConf ? 'HIGH' : c >= 0.50 ? 'MEDIUM' : 'LOW';
    if (call === 'UP' && cUp < TH.minConf) call = null;
    if (call === 'DOWN' && cDn < TH.minConf) call = null;
    // reason from agreeing factors
    const reasonFor = s => {
      const parts = [];
      for (const g of ['chart', 'zones', 'pressure']) for (const x of f[g][s]) if (x.ok) parts.push(x.text);
      if ((s === 'up' ? edgeUp : edgeDn)) parts.push('model beats Kalshi price');
      return parts.slice(0, 4).join(', ');
    };
    return { call, up, dn, factors: f, confUp: cUp, confDn: cDn, checklist: ck, rsi: rsiNow, divergence: div, vwap, vwapDistAtr, orderFlow: { m1Share: of1Share, m3Share: of3Share, m1Usd: of1Tot, m3Usd: of3Tot }, confUpCal: cal(cUp), confDnCal: cal(cDn), labelUp: label(cUp), labelDn: label(cDn), reasonUp: reasonFor('up'), reasonDn: reasonFor('down') };
  }

  // ---- LOCKED confluence check (lock v2: 95%+) ----
  // A lock needs ALL of:
  //  (a) model/time math: unshrunk P(leader) >= 95%, |z| >= 1.6 sigma of the remaining move
  //  (b) low flip risk: flip chance <= 5% and no flip-likely warning
  //  (c) chart: 1m EMA trend not against the leader
  //  (d) pressure: no strong (>=65%) opposite pressure on LIVE 10s, 1 MIN or 3 MIN
  //  (e) zones: no opposing zone between price and the strike
  // The conditions must hold for 6s (guide.js). Anything less is NOT a lock and is never labelled with the word "lock".
  const LT = { lockP: 0.95, lockZ: 1.6, oppPress: 0.65, maxFlip: 0.05, holdMs: 6000 };
  function lockCheck(o) {
    const { c1, strike, spot } = o, P = o.p || {};
    const leader = spot >= strike ? 'UP' : 'DOWN';
    const pLead = leader === 'UP' ? o.pUpRaw : 1 - o.pUpRaw;
    const z = Math.abs(o.z || 0);
    const mathOk = pLead >= LT.lockP && z >= LT.lockZ;
    const flip = o.flipChance != null ? o.flipChance : 1 - pLead;
    const flipLikely = !!o.flipWarn || flip > LT.maxFlip;
    const missing = [], ok = [];
    (flipLikely ? missing : ok).push(flipLikely ? `flip risk not low (flip chance ${(flip * 100).toFixed(0)}%${o.flipWarn ? ', flip likely' : ''})` : `low flip chance (${(flip * 100).toFixed(0)}%)`);
    const closes = c1.map(b => b.c), e9 = ema(closes, 9), e21 = ema(closes, 21);
    let trendAgainst = false;
    if (e9 && e21) { const a = e9[e9.length - 1], b = e21[e21.length - 1], ap = e9[e9.length - 4] ?? e9[0];
      const up = a > b && a > ap, dn = a < b && a < ap; trendAgainst = leader === 'UP' ? dn : up; }
    (trendAgainst ? missing : ok).push(trendAgainst ? '1m trend is against ' + leader : '1m trend not against ' + leader);
    const opp = v => v == null ? null : (leader === 'UP' ? 1 - v : v);
    const oL = opp(P.live), o1 = opp(P.m1), o3 = opp(P.m3);
    const pressAgainst = (oL != null && oL >= LT.oppPress) || (o1 != null && o1 >= LT.oppPress) || (o3 != null && o3 >= LT.oppPress);
    (pressAgainst ? missing : ok).push(pressAgainst ? `strong opposite pressure (LIVE ${Math.round((oL ?? 0) * 100)}% / 1 MIN ${Math.round((o1 ?? 0) * 100)}% / 3 MIN ${Math.round((o3 ?? 0) * 100)}% against)` : 'pressure bars not strongly against');
    const zd = o.zones && o.zones.demand, zs = o.zones && o.zones.supply;
    let zoneBetween = false;
    if (leader === 'UP') zoneBetween = !!(zd && zd.top < spot && zd.bot > strike);
    else zoneBetween = !!(zs && zs.bot > spot && zs.top < strike);
    (zoneBetween ? missing : ok).push(zoneBetween ? 'opposing zone between price and strike' : 'no opposing zone between price and strike');
    const confShare = ok.length / 4;
    let conf = 0.6 * Math.max(0, Math.min(1, pLead)) + 0.4 * confShare;
    if (!mathOk) conf = Math.min(conf, 0.6);
    conf = Math.max(0.02, Math.min(0.99, conf));
    const confirmOk = missing.length === 0;
    // ---- A/B/C grade: multi-factor confluence score for the leading side (NOT anchored on model/Kalshi probability) ----
    // weights: chart/structure 25%, pressure 25%, zones 15%, stability/flip risk 20%, model 15%
    const cl = v => Math.max(0, Math.min(1, v));
    const dir = leader === 'UP' ? 1 : -1;
    // 1) chart / price structure
    let ch = 0.5; const chParts = [];
    {
      let pts = 0, n = 0;
      if (e9 && e21) { const a = e9[e9.length - 1], b = e21[e21.length - 1], ap = e9[e9.length - 4] ?? e9[0];
        const aligned = dir * (a - b) > 0, slopeOk = dir * (a - ap) > 0;
        pts += aligned && slopeOk ? 1 : aligned || slopeOk ? 0.5 : 0; n++; }
      if (c1.length >= 4) { const m3 = dir * (c1[c1.length - 1].c - c1[c1.length - 4].c); pts += m3 > 0 ? 1 : m3 < 0 ? 0 : 0.5; n++; }   // ~3 min momentum
      if (c1.length >= 6) { const r = c1.slice(-3), q = c1.slice(-6, -3);
        const hh = Math.max(...r.map(x => x.h)) > Math.max(...q.map(x => x.h)), hl = Math.min(...r.map(x => x.l)) > Math.min(...q.map(x => x.l));
        const lh = Math.max(...r.map(x => x.h)) < Math.max(...q.map(x => x.h)), ll = Math.min(...r.map(x => x.l)) < Math.min(...q.map(x => x.l));
        const good = leader === 'UP' ? (hh && hl) : (lh && ll), bad = leader === 'UP' ? (lh && ll) : (hh && hl);
        pts += good ? 1 : bad ? 0 : 0.5; n++; }
      // distance from strike in ATR units, in the leader's favour
      let A = 0, k = 0; for (let i = Math.max(1, c1.length - 14); i < c1.length; i++) { A += Math.max(c1[i].h - c1[i].l, Math.abs(c1[i].h - c1[i - 1].c), Math.abs(c1[i].l - c1[i - 1].c)); k++; }
      A = (o.zones && o.zones.atr) || (k ? A / k : spot * 0.0005);
      const dAtr = dir * (spot - strike) / (A || 1);
      pts += cl(0.5 + dAtr / 4); n++;
      ch = n ? pts / n : 0.5;
    }
    // 2) pressure: directional agreement and strength of LIVE 10s / 1 MIN / 3 MIN (continuous)
    let pr = 0.5;
    { const vals = [P.live, P.m1, P.m3].filter(v => v != null).map(v => leader === 'UP' ? v : 1 - v);
      if (vals.length) pr = cl(0.5 + (vals.reduce((a, b) => a + b, 0) / vals.length - 0.5) * 2.5); }
    // 3) zones: support behind price, room ahead, no opposing zone between price and strike
    let zn = 0.5;
    {
      const zd = o.zones && o.zones.demand, zs = o.zones && o.zones.supply;
      let A = 0, k = 0; for (let i = Math.max(1, c1.length - 14); i < c1.length; i++) { A += Math.max(c1[i].h - c1[i].l, Math.abs(c1[i].h - c1[i - 1].c), Math.abs(c1[i].l - c1[i - 1].c)); k++; }
      A = (o.zones && o.zones.atr) || (k ? A / k : spot * 0.0005);
      const support = leader === 'UP' ? zd : zs, block = leader === 'UP' ? zs : zd;   // zone behind / zone ahead
      let sup = 0.5, room = 0.6;
      if (support) { const gap = leader === 'UP' ? spot - support.top : support.bot - spot; sup = gap <= A * 1.5 ? 1 : gap <= A * 3 ? 0.7 : 0.55; }
      if (block) { const gap = leader === 'UP' ? block.bot - spot : spot - block.top; room = gap >= A * 2 ? 1 : gap >= A ? 0.7 : 0.35; } else room = 0.9;
      zn = 0.4 * sup + 0.35 * room + 0.25 * (zoneBetween ? 0 : 1);
    }
    // 4) stability / flip risk
    let st = cl(1 - flip / 0.5);           // flip 0% -> 1, 25% -> 0.5, >=50% -> 0
    if (o.flipWarn) st *= 0.6;
    // 5) model (modest)
    const md = cl(pLead);
    const parts = { chart: ch, pressure: pr, zones: zn, stability: st, model: md };
    const score = Math.max(0, Math.min(0.99, 0.25 * ch + 0.25 * pr + 0.15 * zn + 0.20 * st + 0.15 * md));
    const grade = score >= 0.90 ? 'A' : score >= 0.80 ? 'B' : score >= 0.70 ? 'C' : null;
    return { score, grade, parts, leader, pLead, z, flip, flipLikely, mathOk, confirmOk, missing, ok, conf, lockReady: mathOk && confirmOk, label: conf >= 0.85 ? 'HIGH' : conf >= 0.7 ? 'MEDIUM' : 'LOW' };
  }
  // exit helpers: pressure flipped hard against side (>=65% opposite on LIVE and 1 MIN), chart trend break (EMA9/21 against side)
  function exitSignals(o, side) {
    const P = o.p || {}, opp = v => v == null ? null : (side === 'UP' ? 1 - v : v);
    const pressureFlip = opp(P.live) != null && opp(P.m1) != null && opp(P.live) >= 0.65 && opp(P.m1) >= 0.60;
    const closes = o.c1.map(b => b.c), e9 = ema(closes, 9), e21 = ema(closes, 21);
    let chartBreak = false;
    if (e9 && e21) { const a = e9[e9.length - 1], b = e21[e21.length - 1]; chartBreak = side === 'UP' ? a < b : a > b; }
    return { pressureFlip, chartBreak };
  }
  const api = { evaluate, exitSignals, lockCheck, TH, LT, ema };
  if (typeof module !== 'undefined') module.exports = api; else root.Confluence = api;
})(typeof self !== 'undefined' ? self : this);
