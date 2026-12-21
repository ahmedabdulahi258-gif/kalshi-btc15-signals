// Shared signal model (browser + box). INFORMATIONAL ONLY. No trading, no keys.
(function (root) {
  const Phi = x => { // standard normal CDF (Abramowitz-Stegun)
    const t = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989423 * Math.exp(-x * x / 2);
    const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return x > 0 ? 1 - p : p;
  };
  // closes: 1-minute closes oldest->newest. Returns per-minute stdev of log returns.
  function vol1m(closes) {
    const c = closes.slice(-61), r = [];
    for (let i = 1; i < c.length; i++) r.push(Math.log(c[i] / c[i - 1]));
    if (r.length < 10) return null;
    const ms = a => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / a.length);
    const long = ms(r), short = ms(r.slice(-15));
    return Math.max(0.6 * short + 0.4 * long, 0.00008); // floor ~0.008%/min
  }
  const fmt$ = x => '$' + Math.abs(x).toLocaleString('en-US', { maximumFractionDigits: 0 });
  // inputs: spot, strike, minsLeft, sigma(per-min), yesAsk, noAsk (0..1), pressure(0..1 buy share, optional),
  // settleAvg (optional): avg price so far inside the final-60s settlement window (locked part)
  function signal(o) {
    const { spot, strike, minsLeft, sigma, yesAsk, noAsk, pressure, settleAvg } = o;
    if (!(spot > 0) || !(strike > 0) || sigma == null) return { call: 'NO EDGE', conf: null, reason: 'Waiting for data…', pUp: null };
    // Settlement = avg of last 60s of BRTI vs strike.
    // minsLeft>=1: Var(avg) = sigma^2*(minsLeft-2/3). Inside final minute (t=minsLeft):
    // fraction (1-t) of the average is already locked at settleAvg; the rest is the
    // integral of price over t minutes -> Var = sigma^2*t^3/3, mean = (1-t)*settleAvg + t*spot.
    let T, settleExp = spot, settleLocked = 0;
    if (minsLeft >= 1) { T = minsLeft - 2 / 3; }
    else {
      const t = Math.max(minsLeft, 0);
      settleLocked = 1 - t;
      settleExp = settleLocked * (settleAvg > 0 ? settleAvg : spot) + t * spot;
      T = Math.max(t * t * t / 3, 1e-6);
    }
    const z = Math.log(settleExp / strike) / (sigma * Math.sqrt(T));
    const pUpRaw = Phi(z); // unshrunk; used for LOCKED confirmation (shrunk value tops out at 96%)
    let pUp = 0.5 + 0.92 * (pUpRaw - 0.5); // 8% shrink toward 50/50 for model risk
    pUp = Math.min(0.985, Math.max(0.015, pUp));
    const dist = spot - strike, tl = minsLeft >= 1 ? Math.floor(minsLeft) + ' min' : Math.max(0, Math.round(minsLeft * 60)) + 's';
    const base = `BTC ${fmt$(dist)} ${dist >= 0 ? 'above' : 'below'} strike with ${tl} left`;
    const kUp = yesAsk != null ? yesAsk : null, kDn = noAsk != null ? noAsk : null;
    const eUp = kUp != null ? pUp - kUp : null, eDn = kDn != null ? (1 - pUp) - kDn : null;
    const MINP = 0.60; // only call a side the model itself favors
    const EDGE = 0.06; // 6 pts: covers ~1-2c fee + model error
    const flow = side => { // pressure comment
      if (pressure == null) return '';
      const b = pressure * 100;
      if (side === 'UP') return b >= 55 ? '; buyers dominating (' + b.toFixed(0) + '% buys)' : b <= 45 ? '; caution: sellers dominating (' + (100 - b).toFixed(0) + '% sells)' : '';
      return b <= 45 ? '; sellers dominating (' + (100 - b).toFixed(0) + '% sells)' : b >= 55 ? '; caution: buyers dominating (' + b.toFixed(0) + '% buys)' : '';
    };
    const lead = pUp >= 0.5 ? 'UP' : 'DOWN', pLead = Math.max(pUp, 1 - pUp);
    // Flip risk: chance the leader is on the wrong side at settlement (model) or flow is pushing against it.
    let flipWarn = null;
    if (pressure != null) { const against = lead === 'UP' ? 1 - pressure : pressure; if (against >= 0.58 && pLead < 0.88) flipWarn = `${(against * 100).toFixed(0)}% of recent trades are going against the ${lead} side`; }
    if (!flipWarn && pLead < 0.70) flipWarn = `${lead} is only ${(pLead * 100).toFixed(0)}% likely — price is close to the strike for ${tl} of volatility`;
    // Leading side = where BTC is now vs strike (by price). Flip chance = prob. it ends on the other side at settlement.
    const leadByPrice = spot >= strike ? 'UP' : 'DOWN';
    let pHold = leadByPrice === 'UP' ? pUp : 1 - pUp;        // model prob. leader holds
    let flowAdj = 0;
    if (pressure != null) { // small tilt: flow supporting the leader up to +6 pts, against it up to -6 pts
      const support = leadByPrice === 'UP' ? pressure : 1 - pressure; flowAdj = (support - 0.5) * 0.12;
      pHold = Math.min(0.985, Math.max(0.015, pHold + flowAdj));
    }
    const flipChance = 1 - pHold;
    // Predicted final outcome: current side holds unless flip is more likely than not.
    const predFinal = flipChance > 0.5 ? (leadByPrice === 'UP' ? 'DOWN' : 'UP') : leadByPrice;
    const predConf = Math.max(pHold, flipChance);
    const out = { pUpRaw, z, spot, strike, pUp, eUp, eDn, dist, sigma, minsLeft, lead, pLead, flipWarn, flipRisk: 1 - pLead, leadByPrice, flipChance, pHold, flowAdj, predFinal, predConf, settleExp, settleLocked, pUpShown: leadByPrice === 'UP' ? pHold : 1 - pHold };
    const kv = v => (v * 100).toFixed(0) + '¢';
    if (kUp == null) return { ...out, call: 'NO EDGE', conf: null, reason: base + '; no Kalshi odds yet. Model says ' + (pUp * 100).toFixed(0) + '% up.' };
    if (minsLeft < 0.75) return { ...out, call: 'NO EDGE', conf: null, reason: `${base}; too close to settlement to call. Model ${(pUp * 100).toFixed(0)}% up vs Kalshi ${kv(kUp)}.` };
    // COIN FLIP: model can't separate the sides (45-55%)
    if (pUp > 0.45 && pUp < 0.55) return { ...out, call: 'COIN FLIP', conf: null, reason: `${base}; model is ${(pUp * 100).toFixed(0)}% up / ${((1 - pUp) * 100).toFixed(0)}% down — price is sitting on the strike, a coin flip. Don't enter this round.` };
    const big = Math.max(eUp, eDn);
    if (big >= 0.25 && pLead >= 0.5 && Math.abs(pUp - kUp) >= 0.25) return { ...out, call: 'COIN FLIP', conf: null, reason: `${base}; model ${(pUp * 100).toFixed(0)}% up but Kalshi prices it ${kv(kUp)} — a ${(big * 100).toFixed(0)}-pt disagreement usually means the model is missing something (momentum / price-source gap). Don't enter this round.` };
    if (eUp >= EDGE && pUp >= MINP && eUp >= eDn) return { ...out, call: 'UP', conf: pUp, reason: `${base}; model says ${(pUp * 100).toFixed(0)}% up vs Kalshi ${kv(kUp)} (edge +${(eUp * 100).toFixed(0)} pts)${flow('UP')}` };
    if (eDn >= EDGE && 1 - pUp >= MINP) return { ...out, call: 'DOWN', conf: 1 - pUp, reason: `${base}; model says ${((1 - pUp) * 100).toFixed(0)}% down vs Kalshi ${kv(kDn)} (edge +${(eDn * 100).toFixed(0)} pts)${flow('DOWN')}` };
    // Flip-prone and priced fairly: also treat as don't-enter
    if (pLead < 0.60) return { ...out, call: 'COIN FLIP', conf: null, reason: `${base}; model only ${(pLead * 100).toFixed(0)}% for ${lead} and no edge vs Kalshi ${kv(kUp)} — too flip-prone. Don't enter this round.` };
    return { ...out, call: 'NO EDGE', conf: pLead, reason: `${base}; model ${(pUp * 100).toFixed(0)}% up vs Kalshi ${kv(kUp)} — gap too small (needs ${(EDGE * 100).toFixed(0)}+ pts). Leans ${lead}.` };
  }
  const api = { Phi, vol1m, signal };
  if (typeof module !== 'undefined') module.exports = api; else root.Model = api;
})(typeof self !== 'undefined' ? self : this);
