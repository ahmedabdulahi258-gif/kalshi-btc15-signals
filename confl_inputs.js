// Builds confluence inputs. Browser and box both use this shape.
(function (root) {
  function atr(b, n = 14) { let s = 0, k = 0; for (let i = Math.max(1, b.length - n); i < b.length; i++) { s += Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)); k++; } return k ? s / k : null; }
  // simple swing zones on 1m bars: swing low => demand [low, low+0.26*atr], swing high => supply
  function zones1m(c1, spot) {
    const b = c1.slice(-180), n = b.length, a = atr(b) || spot * 0.0005, h = Math.max(a * 0.26, spot * 0.00006), K = 3;
    const dem = [], sup = [];
    for (let i = K; i < n - 1; i++) {
      let lo = true, hi = true;
      for (let j = i - K; j <= i + K; j++) { if (j === i || j < 0 || j >= n) continue; if (b[j].l < b[i].l) lo = false; if (b[j].h > b[i].h) hi = false; }
      if (lo) { let broken = false; for (let k = i + 1; k < n; k++) if (b[k].c < b[i].l) broken = true; if (!broken) dem.push({ bot: b[i].l, top: b[i].l + h }); }
      if (hi) { let broken = false; for (let k = i + 1; k < n; k++) if (b[k].c > b[i].h) broken = true; if (!broken) sup.push({ bot: b[i].h - h, top: b[i].h }); }
    }
    const demand = dem.filter(z => z.bot < spot).sort((x, y) => y.top - x.top)[0] || null;
    const supply = sup.filter(z => z.top > spot).sort((x, y) => x.bot - y.bot)[0] || null;
    return { demand, supply, atr: a };
  }
  const api = { atr, zones1m };
  if (typeof module !== 'undefined') module.exports = api; else root.ConfInputs = api;
})(typeof self !== 'undefined' ? self : this);
