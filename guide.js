// Per-round guidance state machine (ENTER / HOLD / EXIT / LOCKED). INFORMATIONAL ONLY, no trading.
(function (root) {
  const SIDE = s => s;
  const TH = {
    lockP: 0.97, lockFlip: 0.03, lockHoldMs: 6000, lockMinZ: 2.0,   // LOCKED: raw model P(leader) >= 97%, flip chance <= 3%, |z| >= 2.0, sustained 8s
    unlockP: 0.90, unlockFlip: 0.10,                                 // downgrade a lock only if clearly broken
    exitP: 0.52, exitFlip: 0.40, exitPressure: 0.65,                 // EXIT: entered-side P < 52%, flip chance > 40%, or opposite pressure >= 65% near strike
    tpPrice: 0.90
    // Early entries (first 3 min, left > 12) stay allowed per user 2026-12-21 ("still keep the early calls"),
    // reverting the same-day maxEntryLeft block. Early entries hit 40-55% historically: accuracy tradeoff.
  };
  function create() { return { ticker: null, entered: null, entryPrice: null, entryTime: null, exited: false, locked: null, lockedSide: null, candCall: null, candSince: null, lockSince: null, lockBroken: false, log: [], state: null }; }
  function push(G, state, reason, t) { G.log.push({ t, state, reason }); if (G.log.length > 40) G.log.shift(); }
  // o: { ticker, now, sg (model output), left (min), liveBuy (0..1 buy share last 10s), yesBid, yesAsk, noBid, noAsk, fresh }
  function step(G, o) {
    const { sg, now } = o;
    if (G.ticker !== o.ticker) { Object.assign(G, create(), { ticker: o.ticker }); }
    if (!sg || sg.pUp == null || !o.fresh || o.left <= 0) return view(G, o, null);
    const up = sg.spot >= sg.strike, leader = up ? 'UP' : 'DOWN';
    const pRawUp = sg.pUpRaw, pRawLead = up ? pRawUp : 1 - pRawUp;
    const flip = sg.flipChance;
    const zAbs = Math.abs(sg.z || 0);
    // ---- LOCKED evaluation ----
    // LOCKED (confluence): (a) model/time math strong: unshrunk P(leader) >= 94% and |z| >= 1.6
    // (b) chart/pressure confirm (o.lockChk from Confluence.lockCheck). Both must hold for 6s. (a) without (b) => NEARLY LOCKED.
    const lk = o.lockChk || null;
    const mathOk = lk ? lk.mathOk : (pRawLead >= TH.lockP && zAbs >= TH.lockMinZ);
    const confirmOk = lk ? lk.confirmOk : true;
    const flipLikelyNow = lk ? !!lk.flipLikely : false;
    const lockCond = mathOk && confirmOk && !flipLikelyNow && o.left > 0.05;
    const nearly = !G.locked && mathOk && !confirmOk && o.left > 0.05;   // internal only: 95% math met but not confirmed; UI never says "lock" for it
    if (!G.locked) {
      if (lockCond) { if (G.lockSince == null) G.lockSince = now; if (now - G.lockSince >= TH.lockHoldMs) { G.locked = leader; G.lockedSide = leader; G.lockBroken = false; G.lockConf = lk ? lk.conf : null;
          push(G, 'LOCKED', `LOCKED · ${SIDE(leader)}: model ${(pRawLead * 100).toFixed(1)}% for ${SIDE(leader)}, ${zAbs.toFixed(1)}σ from strike, low flip chance, chart/pressure/zones confirm, held ${Math.round((now - G.lockSince) / 1000)}s`, now); } }
      else G.lockSince = null;
    }
    if (G.locked) {
      const broken = (leader !== G.lockedSide) || pRawLead < TH.unlockP || flip > TH.unlockFlip || flipLikelyNow;
      if (broken && !G.lockBroken) { G.lockBroken = true; G.locked = null; G.lockSince = null;
        push(G, 'LOCK LOST', `Lock lost: ${leader !== G.lockedSide ? 'price crossed the strike' : 'model confidence dropped to ' + (pRawLead * 100).toFixed(0) + '% / flip ' + (flip * 100).toFixed(0) + '%'}`, now); }
    }
    // ---- ENTER ----
    // ENTER comes from the confluence score (chart + pressure + zones/edge), and must hold for 5s
    const cc = o.confluenceCall || null;
    if (cc !== G.candCall) { G.candCall = cc; G.candSince = now; }
    const held = cc && G.candSince != null && now - G.candSince >= 5000;
    if (!G.entered && !G.locked && held && o.left > 0.75) {
      G.entered = cc; G.entryTime = now; G.entryPrice = cc === 'UP' ? o.yesAsk : o.noAsk;
      push(G, 'ENTER ' + SIDE(cc), `Suggested entry ${SIDE(cc)} at ${G.entryPrice != null ? Math.round(G.entryPrice * 100) + '¢' : '—'} (Kalshi ask)${o.confluenceReason ? ' — ' + o.confluenceReason : ''}`, now);
    }
    // ---- EXIT ----
    let exitReason = null, tp = false;
    if (G.entered && !G.exited) {
      const e = G.entered, pSide = e === 'UP' ? sg.pUpShown : 1 - sg.pUpShown;
      const crossed = (e === 'UP' && sg.spot < sg.strike) || (e === 'DOWN' && sg.spot > sg.strike);
      const opp = o.liveBuy == null ? 0 : (e === 'UP' ? 1 - o.liveBuy : o.liveBuy);
      const nearStrike = zAbs < 0.6;
      if (G.locked && G.locked === e) { /* locked in our favour: never exit */ }
      else if (crossed) exitReason = `BTC crossed back ${e === 'UP' ? 'below' : 'above'} the strike`;
      else if (pSide < TH.exitP) exitReason = `model for ${SIDE(e)} fell to ${(pSide * 100).toFixed(0)}%`;
      else if (flip > TH.exitFlip && leader === e) exitReason = `flip chance rose to ${(flip * 100).toFixed(0)}%`;
      else if (o.pressureFlip && o.chartBreak) exitReason = `pressure bars flipped hard against ${SIDE(e)} and the chart trend broke`;
      else if (opp >= TH.exitPressure && nearStrike) exitReason = `${(opp * 100).toFixed(0)}% of LIVE trades are against ${SIDE(e)} and price is near the strike`;
      if (exitReason) { G.exited = true; push(G, 'EXIT ' + SIDE(e), 'EXIT ' + SIDE(e) + ' NOW: ' + exitReason, now); }
      else {
        const bid = e === 'UP' ? o.yesBid : o.noBid;
        if (!(G.locked && G.locked === e) && bid != null && bid >= TH.tpPrice) tp = true;
      }
    }
    return view(G, o, { exitReason, tp, leader, pRawLead, nearly });
  }
  function view(G, o, x) {
    let state, side = null;
    if (G.locked) { state = 'LOCKED'; side = G.locked; }
    else if (G.entered && G.exited) { state = 'EXIT'; side = G.entered; }
    else if (G.entered) { state = (o.now - G.entryTime < 8000) ? 'ENTER' : 'HOLD'; side = G.entered; }
    else state = 'NONE';
    return { nearly: !!(x && x.nearly), lockChk: o.lockChk || null, state, side, G, tp: !!(x && x.tp), lockPending: !G.locked && G.lockSince != null, lockBroken: G.lockBroken };
  }
  const api = { create, step, TH, SIDE };
  if (typeof module !== 'undefined') module.exports = api; else root.Guide = api;
})(typeof self !== 'undefined' ? self : this);
