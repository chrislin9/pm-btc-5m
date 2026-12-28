// Volatility-surface construction and smoothness diagnostics.
// Isomorphic ES module (server, tests, browser).
//
// Coordinates used throughout:
//   k  = ln(K / S)                 log-moneyness (positive = strike above spot)
//   z  = k / sqrt(tau_years)       standardized moneyness, comparable across expiries
//   L  = log10(tau_seconds)        expiry axis for the live surface (5 min ... 1 week)
//
// "Bumps and dents" are judged against what the quotes can resolve: every
// market IV comes with the IVs at its bid and ask, and a residual is measured
// in units of that half-spread. |residual| <= 1 means the smooth surface passes
// inside the bid-ask range: no evidence of a bump or dent.

import { computeObservation, SECONDS_PER_YEAR } from './bs.js';

export const QUALITY = { minMid: 0.03, maxMid: 0.97, maxSpread: 0.1, maxTolAbs: 0.04, maxTolRel: 0.12, maxGapFactor: 2.5 };
export const FLAG_LEVEL = 1; // |residual| in tolerance units beyond which a point is flagged
// Spot timing: each quote is priced against the BRTI seen when it was fetched,
// which can be ~1-2 s off. Its IV effect is folded into the tolerance by
// repricing at S +/- one 2-second move at a reference 50% vol.
export const SPOT_TIMING_SEC = 2;
export const REF_VOL = 0.5;
export const spotEps = (S) => S * REF_VOL * Math.sqrt(SPOT_TIMING_SEC / SECONDS_PER_YEAR);

// ---------------------------------------------------------------- linear algebra
// Weighted least squares with a tiny ridge; returns coefficients or null.
export function wls(rows, y, w, ridge = 1e-12) {
  const p = rows[0]?.length || 0;
  if (!p || rows.length < p) return null;
  const A = Array.from({ length: p }, () => new Array(p).fill(0));
  const b = new Array(p).fill(0);
  rows.forEach((r, i) => {
    const wi = w[i];
    for (let a = 0; a < p; a++) {
      b[a] += wi * r[a] * y[i];
      for (let c = a; c < p; c++) A[a][c] += wi * r[a] * r[c];
    }
  });
  const tr = A.reduce((s, r, i) => s + r[i], 0) / p || 1;
  for (let a = 0; a < p; a++) {
    for (let c = 0; c < a; c++) A[a][c] = A[c][a];
    A[a][a] += ridge * tr;
  }
  return solve(A, b);
}

function solve(A, b) {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-14) return null;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}

export function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// ---------------------------------------------------------------- live surface points
/**
 * contracts: [{ slug, type:'updown'|'ladder', family, K, expiry(ms), bid, ask, qt(ms), S }]
 *   S is the spot recorded when the quote was fetched (selected source).
 * Returns points with iv, ivLo, ivHi, hw (IV half-spread), k, z, L and a
 * `use` flag + `why` for quality exclusions.
 */
// conditioning=false skips the per-quote spot-timing/ill-conditioning screen; the
// history surface uses that because it aggregates many windows (noise shows up
// in each cell's standard error instead).
export function buildPoints(contracts, { model = 'bs', minTau = 60, conditioning = true } = {}) {
  const out = [];
  for (const c of contracts) {
    const tauSec = (c.expiry - c.qt) / 1000;
    const p = { ...c, tauSec, mid: null, iv: null, ivLo: null, ivHi: null, hw: null, use: false, why: '' };
    out.push(p);
    if (!(c.bid > 0 && c.ask > 0 && c.ask >= c.bid)) { p.why = 'one-sided book'; continue; }
    p.mid = (c.bid + c.ask) / 2;
    if (!(c.S > 0) || !(c.K > 0)) { p.why = 'no spot or strike'; continue; }
    if (!(tauSec > minTau)) { p.why = `expiring (< ${minTau} s)`; continue; }
    p.k = Math.log(c.K / c.S);
    p.z = p.k / Math.sqrt(tauSec / SECONDS_PER_YEAR);
    p.L = Math.log10(tauSec);
    const o = computeObservation({ bid: c.bid, ask: c.ask, S: c.S, K: c.K, nowSec: c.qt / 1000, endSec: c.expiry / 1000, model });
    p.iv = o.iv;
    p.ivLo = o.ivLo;
    p.ivHi = o.ivHi;
    p.status = o.status;
    if (o.iv == null) { p.why = o.status === 'mismatch' ? 'mid and spot disagree on direction' : o.status; continue; }
    if (p.mid < QUALITY.minMid || p.mid > QUALITY.maxMid) { p.why = `mid outside ${QUALITY.minMid * 100}–${QUALITY.maxMid * 100}¢ (tick-dominated)`; continue; }
    if (c.ask - c.bid > QUALITY.maxSpread) { p.why = 'spread wider than 10¢'; continue; }
    if (o.ivLo == null) { p.why = 'bid or ask has no IV'; continue; }
    const eps = spotEps(c.S);
    const up = computeObservation({ bid: c.bid, ask: c.ask, S: c.S + eps, K: c.K, nowSec: c.qt / 1000, endSec: c.expiry / 1000, model }).iv;
    const dn = computeObservation({ bid: c.bid, ask: c.ask, S: c.S - eps, K: c.K, nowSec: c.qt / 1000, endSec: c.expiry / 1000, model }).iv;
    if (conditioning && (up == null || dn == null)) { p.why = 'too close to the money to resolve (spot timing)'; continue; }
    p.hwSpread = (o.ivHi - o.ivLo) / 2;
    p.hwSpot = up == null || dn == null ? Infinity : Math.abs(up - dn) / 2;
    p.hw = Math.max(Math.hypot(p.hwSpread, p.hwSpot), 0.002);
    // Close to the money a digital's vega vanishes and its IV is ill-conditioned:
    // the quote cannot pin sigma down, so it can neither be tested nor anchor a test.
    if (conditioning && p.hw > QUALITY.maxTolAbs && p.hw > QUALITY.maxTolRel * p.iv) { p.why = `IV ill-conditioned near the money (±${(p.hw * 100).toFixed(1)} pts)`; continue; }
    p.use = true;
  }
  return out;
}

// ---------------------------------------------------------------- global smooth surface
// iv(z, L) = a0 + a1 L + a2 L^2 + (b0 + b1 L) z + (c0 + c1 L) z^2
// i.e. a quadratic smile in standardized moneyness whose level, skew and
// curvature drift smoothly with log-expiry. Weighted by 1/half-spread^2.
const liveBasis = (z, L) => [1, L, L * L, z, z * L, z * z, z * z * L];

export function fitLiveSurface(points) {
  const pts = points.filter((p) => p.use);
  if (pts.length < 8) return null;
  const coef = wls(pts.map((p) => liveBasis(p.z, p.L)), pts.map((p) => p.iv), pts.map((p) => 1 / (p.hw * p.hw)), 1e-11);
  if (!coef) return null;
  return { coef, predict: (z, L) => liveBasis(z, L).reduce((s, v, i) => s + v * coef[i], 0) };
}

/**
 * Leave-one-out residuals in tolerance units (rn = resid / tol).
 *  - A point inside a strike ladder (same expiry; Up/Down contracts that share
 *    the expiry join the ladder) is compared with the straight line between
 *    its nearest neighbours on each side: a discrete second difference. No
 *    extrapolation, so the two end strikes of each ladder are not tested, nor is
 *    a strike whose neighbours are more than 2.5 typical spacings apart.
 *    tol = hw + wL*hwL + wR*hwR (wL, wR = interpolation weights), so |rn| > 1
 *    means no straight line through the neighbours' bid-ask IV ranges (widened
 *    for spot timing) reaches this strike's range.
 *  - A contract alone at its expiry (the 5m and 15m Up/Down) is compared with
 *    the global surface refitted without it. That test leans on the model's
 *    term structure and is labelled as such; tol = 2*hw.
 * Sets p.fitIv, p.resid, p.tol, p.rn, p.flag ('bump'|'dent'|null), p.residKind.
 */
export function looResiduals(points) {
  const used = points.filter((p) => p.use);
  const byExp = new Map();
  for (const p of used) {
    if (!byExp.has(p.expiry)) byExp.set(p.expiry, []);
    byExp.get(p.expiry).push(p);
  }
  for (const list of byExp.values()) list.sort((a, b) => a.z - b.z);
  const spacing = new Map([...byExp].map(([k, l]) => [k, median(l.slice(1).map((q, i) => q.z - l[i].z)) || Infinity]));
  // Points judged to be bumps/dents are excluded from every other point's
  // reference, so one real bump does not create "ghost" dents beside it.
  const excluded = new Set();
  const compute = (p) => {
    p.fitIv = p.resid = p.tol = p.rn = null;
    const full = byExp.get(p.expiry);
    const smile = full.filter((q) => q === p || !excluded.has(q));
    if (full.length >= 3) {
      const i = smile.indexOf(p);
      const l = smile[i - 1], r = smile[i + 1];
      if (!l || !r || r.z === l.z) { p.residKind = 'end of ladder: not tested'; return; }
      // a straight line is only a fair reference over a normal strike spacing
      if (r.z - l.z > QUALITY.maxGapFactor * 2 * spacing.get(p.expiry)) { p.residKind = 'gap in the ladder: not tested'; return; }
      const wR = (p.z - l.z) / (r.z - l.z), wL = 1 - wR;
      p.fitIv = wL * l.iv + wR * r.iv;
      // worst-case (linear) sum: |rn| > 1 means no straight line through the
      // neighbours' bid-ask IV ranges can reach this strike's range
      p.tol = p.hw + wL * l.hw + wR * r.hw;
      p.residKind = 'line between neighbouring strikes';
    } else {
      const g = fitLiveSurface(used.filter((q) => q !== p && !excluded.has(q)));
      if (!g) { p.residKind = 'not tested'; return; }
      p.fitIv = g.predict(p.z, p.L);
      p.tol = 2 * p.hw; // weaker, model-based test: must miss by twice its own range
      p.residKind = 'fitted surface without this point (model-based)';
    }
    p.resid = p.iv - p.fitIv;
    p.rn = p.resid / p.tol;
  };
  flagIteratively(used, compute, excluded, FLAG_LEVEL);
  return points;
}

// Sequential outlier exclusion shared by the live and history diagnostics.
function flagIteratively(items, compute, excluded, level) {
  for (let iter = 0; iter <= items.length / 3; iter++) {
    items.forEach(compute);
    let worst = null;
    for (const it of items) if (!excluded.has(it) && it.rn != null && Math.abs(it.rn) > level && (!worst || Math.abs(it.rn) > Math.abs(worst.rn))) worst = it;
    if (!worst) break;
    excluded.add(worst);
  }
  items.forEach(compute);
  for (const it of items) it.flag = it.rn == null ? null : it.rn > level ? 'bump' : it.rn < -level ? 'dent' : null;
}

/**
 * Static no-arbitrage check for digital calls at one expiry: the price must be
 * non-increasing in strike. Returns violations where a higher strike's bid
 * exceeds a lower strike's ask (tradeable) or mids are inverted (soft).
 */
export function monotonicity(contracts) {
  const byExp = new Map();
  for (const c of contracts) {
    if (c.bid == null && c.ask == null) continue;
    if (!byExp.has(c.expiry)) byExp.set(c.expiry, []);
    byExp.get(c.expiry).push(c);
  }
  const out = [];
  let pairs = 0;
  for (const list of byExp.values()) {
    list.sort((a, b) => a.K - b.K);
    for (let i = 0; i + 1 < list.length; i++) {
      const lo = list[i], hi = list[i + 1];
      if (hi.K === lo.K) continue;
      pairs++;
      if (hi.bid != null && lo.ask != null && hi.bid > lo.ask + 1e-9) out.push({ kind: 'arbitrage', lo, hi });
      else if (hi.bid != null && hi.ask != null && lo.bid != null && lo.ask != null && (hi.bid + hi.ask) / 2 > (lo.bid + lo.ask) / 2 + 1e-9) out.push({ kind: 'inverted mid', lo, hi });
    }
  }
  return { pairs, violations: out };
}

// ---------------------------------------------------------------- 5m history surface
export const HIST_TAU_EDGES = Array.from({ length: 11 }, (_, i) => i * 30); // 0..300 s
export const HIST_Z_EDGES = Array.from({ length: 18 }, (_, i) => -2.125 + i * 0.25); // 17 bins centred on -2, -1.75, ..., 2

/**
 * obs: [{ tauSec, z, iv, win }] - every recorded 5m second with a valid IV;
 * `win` identifies its window. Seconds within one window are strongly
 * autocorrelated, so each window contributes ONE value per cell (its median)
 * and statistics are across windows.
 * Returns cells [{ ti, zi, tau, z, n (windows), nObs, med, mad, se }] with
 * n >= minWindows; se = standard error of the median across windows.
 */
export function binHistory(obs, minWindows = 3) {
  const nt = HIST_TAU_EDGES.length - 1, nz = HIST_Z_EDGES.length - 1;
  const buckets = Array.from({ length: nt * nz }, () => new Map());
  for (const o of obs) {
    if (o.iv == null || !(o.tauSec > 0 && o.tauSec <= 300) || !Number.isFinite(o.z)) continue;
    const ti = Math.min(nt - 1, Math.floor(o.tauSec / 30));
    const zi = Math.floor((o.z - HIST_Z_EDGES[0]) / 0.25);
    if (zi < 0 || zi >= nz) continue;
    const m = buckets[ti * nz + zi];
    const key = o.win ?? 'all';
    if (!m.has(key)) m.set(key, []);
    m.get(key).push(o.iv);
  }
  const cells = [];
  buckets.forEach((m, idx) => {
    if (m.size < minWindows) return;
    const perWin = [...m.values()].map(median);
    const ti = Math.floor(idx / nz), zi = idx % nz;
    const med = median(perWin);
    const mad = median(perWin.map((v) => Math.abs(v - med)));
    const nObs = [...m.values()].reduce((s, a) => s + a.length, 0);
    cells.push({ ti, zi, tau: ti * 30 + 15, z: HIST_Z_EDGES[zi] + 0.125, n: perWin.length, nObs, med, mad, se: Math.max((1.2533 * 1.4826 * mad) / Math.sqrt(perWin.length), 0.002) });
  });
  return cells;
}

// iv(z, u) with u = tau/300: a quadratic smile whose coefficients drift with u.
const histBasis = (z, u) => [1, u, u * u, z, z * u, z * z, z * z * u];

export function fitHistory(cells) {
  if (cells.length < 8) return null;
  const coef = wls(cells.map((c) => histBasis(c.z, c.tau / 300)), cells.map((c) => c.med), cells.map((c) => 1 / (c.se * c.se)), 1e-11);
  if (!coef) return null;
  return { coef, predict: (z, tau) => histBasis(z, tau / 300).reduce((s, v, i) => s + v * coef[i], 0) };
}

export const HIST_FLAG_LEVEL = 3.5;
export const HIST_MIN_TEST_WINDOWS = 8; // fewer windows give an unreliable standard error

/** Leave-one-out residual of each cell vs a local quadratic through its neighbours, in standard errors. */
export function historyResiduals(cells, level = HIST_FLAG_LEVEL) {
  const at = new Map(cells.map((c) => [`${c.ti},${c.zi}`, c]));
  const excluded = new Set();
  const compute = (c) => {
    const nb = [];
    for (let dt = -1; dt <= 1; dt++) for (let dz = -1; dz <= 1; dz++) {
      if (!dt && !dz) continue;
      const n = at.get(`${c.ti + dt},${c.zi + dz}`);
      if (n && !excluded.has(n) && n.n >= HIST_MIN_TEST_WINDOWS) nb.push(n); // thin cells are not reliable references
    }
    c.fit = c.resid = c.rn = null;
    if (nb.length < 4 || c.n < HIST_MIN_TEST_WINDOWS) return;
    // local quadratic: curvature terms only where the neighbours span 3 values
    const quadZ = new Set(nb.map((n) => n.zi)).size >= 3;
    const quadT = new Set(nb.map((n) => n.ti)).size >= 3;
    const basis = (z, u) => [1, z, u, ...(quadZ ? [z * z] : []), ...(quadT ? [u * u] : [])];
    if (nb.length < basis(0, 0).length + 1) return;
    const coef = wls(nb.map((n) => basis(n.z, n.tau / 300)), nb.map((n) => n.med), nb.map((n) => 1 / (n.se * n.se)), 1e-9);
    if (!coef) return;
    c.fit = basis(c.z, c.tau / 300).reduce((s, v, i) => s + v * coef[i], 0);
    c.resid = c.med - c.fit;
    // the neighbour fit is uncertain too: add its (approximate) error in quadrature
    const nbVar = nb.reduce((s, n) => s + n.se * n.se, 0) / nb.length / nb.length;
    c.rn = c.resid / Math.sqrt(c.se * c.se + nbVar);
  };
  flagIteratively(cells, compute, excluded, level);
  return cells;
}
