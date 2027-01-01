// Black-Scholes math for Polymarket "Up or Down" binary contracts.
//
// An Up/Down contract pays $1 if the settlement value at the window end is
// >= the window's open value ("price to beat", K). Under Black-Scholes with a
// zero rate (r ~ 0 over five minutes) the fair price of that contract is the
// cash-or-nothing digital call:
//
//     P = N(d2),   d2 = [ln(F/K) - s^2/2] / s,   s = sigma * sqrt(tau)
//
// Given the market mid P we invert for sigma. Writing x = N^-1(P) and
// m = ln(F/K), the relation is the quadratic s^2/2 + x*s - m = 0, so the
// inversion is closed-form - no root finder.
//
// This file is an isomorphic ES module: the Node server, the tests and the
// browser all import it.

export const SECONDS_PER_YEAR = 365 * 24 * 3600; // crypto trades 24/7
export const SETTLE_AVG_SEC = 60; // settlement = mean of 60 BRTI prints in [T-60s, T)

// Standard normal CDF, W. J. Cody / G. West double-precision algorithm (~1e-15).
export function normCdf(x) {
  const z = Math.abs(x);
  let c;
  if (z > 37) {
    c = 0;
  } else {
    const e = Math.exp((-z * z) / 2);
    if (z < 7.07106781186547) {
      let n = 3.52624965998911e-2 * z + 0.700383064443688;
      n = n * z + 6.37396220353165;
      n = n * z + 33.912866078383;
      n = n * z + 112.079291497871;
      n = n * z + 221.213596169931;
      n = n * z + 220.206867912376;
      let d = 8.83883476483184e-2 * z + 1.75566716318264;
      d = d * z + 16.064177579207;
      d = d * z + 86.7807322029461;
      d = d * z + 296.564248779674;
      d = d * z + 637.333633378831;
      d = d * z + 793.826512519948;
      d = d * z + 440.413735824752;
      c = (e * n) / d;
    } else {
      let b = z + 0.65;
      b = z + 4 / b;
      b = z + 3 / b;
      b = z + 2 / b;
      b = z + 1 / b;
      c = e / b / 2.506628274631;
    }
  }
  return x > 0 ? 1 - c : c;
}

export function normPdf(x) {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

// Inverse standard normal CDF: Acklam's rational approximation plus one
// Halley refinement step against normCdf (result accurate to ~1e-15).
export function normInv(p) {
  if (!(p > 0 && p < 1)) return p === 0 ? -Infinity : p === 1 ? Infinity : NaN;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  let x;
  if (p < pl) {
    const q = Math.sqrt(-2 * Math.log(p));
    x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  } else if (p <= 1 - pl) {
    const q = p - 0.5;
    const r = q * q;
    x = ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  const e = normCdf(x) - p;
  const u = e * Math.sqrt(2 * Math.PI) * Math.exp((x * x) / 2);
  return x - u / (1 + (x * u) / 2);
}

// Black-Scholes digital (cash-or-nothing) call, r = 0, priced on forward F.
export function digitalCall(F, K, sigma, tauSec) {
  const s = sigma * Math.sqrt(tauSec / SECONDS_PER_YEAR);
  if (!(s > 0)) return F >= K ? 1 : 0;
  return normCdf((Math.log(F / K) - (s * s) / 2) / s);
}

/**
 * Solve N((m - s^2/2)/s) = p for the total standard deviation s = sigma*sqrt(tau).
 *
 * Returns { s, status }. status is one of
 *   'ok'          - a unique economically meaningful root
 *   'mismatch'    - the mid and spot disagree on direction (e.g. spot above the
 *                   strike but Up priced below 50%). Black-Scholes only "fits"
 *                   such quotes through the -s^2/2 drift term with absurd
 *                   volatility, or not at all, so no IV is reported.
 *   'unattainable'- spot below the strike and Up priced above the most any
 *                   sigma can produce at this moneyness.
 *   'boundary'    - p is not strictly inside (0, 1).
 *
 * Root selection: with m > 0 the price falls monotonically in s and the root is
 * s = -x + sqrt(x^2 + 2m). With m < 0 the price rises to a peak at
 * s* = sqrt(-2m) then falls again; we take the low-volatility branch
 * s = -x - sqrt(x^2 + 2m) <= s*, the one continuous with ordinary behaviour.
 */
export function solveTotalStdev(p, m) {
  if (!(p > 0 && p < 1) || !Number.isFinite(m)) return { s: null, status: 'boundary' };
  const x = normInv(p);
  if (m > 0) {
    if (!(x > 0)) return { s: null, status: 'mismatch' };
    return { s: -x + Math.sqrt(x * x + 2 * m), status: 'ok' };
  }
  if (m < 0) {
    if (!(x < 0)) return { s: null, status: 'mismatch' };
    const disc = x * x + 2 * m;
    if (disc < 0) return { s: null, status: 'unattainable' };
    return { s: -x - Math.sqrt(disc), status: 'ok' };
  }
  return { s: null, status: 'mismatch' }; // exactly at the money: IV undefined (digital vega = 0)
}

/**
 * The forward F and effective variance time tau_eff (seconds) that the model
 * should use at time nowSec for a window ending at endSec.
 *
 * model 'bs'  - textbook Black-Scholes: F = S, tau = T - t.
 * model 'avg' - Black-Scholes with the exchange's settlement averaging
 *               (mean of the 60 one-second BRTI prints in [T-60s, T)), using
 *               the moment-matched lognormal (Turnbull-Wakeman style)
 *               approximation for the average:
 *     t <= T-60:  F = S,  tau_eff = (T-60-t) + 60/3
 *                 (the mean of a Brownian path over 60s has variance 60/3)
 *     t >  T-60:  L = T-t seconds remain, the elapsed part of the average is
 *                 known (knownAvg over 60-L seconds).
 *                 F = (knownAvg*(60-L) + S*L)/60,  f = S*L/(60F),
 *                 tau_eff = f^2 * L / 3
 */
export function settlementTerms({ S, nowSec, endSec, model = 'bs', knownAvg = null }) {
  const tau = endSec - nowSec;
  if (!(S > 0)) return { error: 'no-spot' };
  if (!(tau > 0)) return { error: 'expired' };
  if (model !== 'avg') return { F: S, tauEffSec: tau };
  const A = SETTLE_AVG_SEC;
  if (tau >= A) return { F: S, tauEffSec: tau - A + A / 3 };
  if (!(knownAvg > 0)) return { error: 'no-known-avg' };
  const L = tau;
  const F = (knownAvg * (A - L) + S * L) / A;
  const f = (S * L) / (A * F);
  return { F, tauEffSec: (f * f * L) / 3 };
}

/**
 * Final-minute settlement arithmetic.
 *
 * Settlement is the mean of the 60 one-second BRTI prints in [T-60s, T).
 * Inside the final minute, E = 60-L prints are known (mean knownAvg) and
 * L = T-t prints remain. YES (Up) pays $1 iff the 60-print mean >= K.
 *
 * This helper returns every number the "final-minute" UI section needs:
 *   elapsedSec / remaining       - E and L in seconds (E + L = 60)
 *   pctDetermined                 - E/60, the fraction of the average already fixed
 *   requiredRemainingAvg          - the mean the L remaining prints must reach for
 *                                  YES to win: (60*K - knownAvg*E)/L
 *   neededVsStrike                - requiredRemainingAvg - K (signed $ per print)
 *   neededVsSpot                  - requiredRemainingAvg - S (signed $ per print)
 *   projected                     - settlement if the remaining prints hold at S:
 *                                  (knownAvg*E + S*L)/60
 *   cushion                       - projected - K (signed $)
 *   sdRemainingAvg / sdTotal      - stdev of the remaining mean / of the settlement,
 *                                  in dollars, under a random walk with per-second
 *                                  price vol S*sigmaAnn/sqrt(year):
 *                                  sdRemainingAvg = perSecVol*sqrt(L/3),
 *                                  sdTotal = (L/60)*sdRemainingAvg
 *                                  (Var of a Brownian mean over L seconds is L/3)
 *   z                             - (projected-K)/sdTotal, in stdev units
 *   prob                          - N(z) = model P(settlement >= K) = fair YES price
 *
 * Edge cases: L <= 0 settles to knownAvg >= K ? 1 : 0; sigmaAnn <= 0 (or
 * sdTotal == 0) settles to projected >= K ? 1 : 0. Returns null when the
 * inputs are unusable (no K/S/knownAvg or E outside [0, 60]).
 */
export function finalMinuteStats({ knownAvg, elapsedSec, K, S, sigmaAnn }) {
  const A = SETTLE_AVG_SEC;
  if (!(K > 0 && S > 0)) return null;
  if (!Number.isFinite(elapsedSec)) return null;
  const E = Math.round(elapsedSec);
  if (E < 0 || E > A) return null;
  const L = A - E;
  const pctDetermined = E / A;
  if (E > 0 && !(knownAvg > 0)) return null;
  if (L <= 0) {
    const win = knownAvg >= K;
    return {
      elapsedSec: E, remaining: 0, pctDetermined: 1,
      requiredRemainingAvg: null, neededVsStrike: null, neededVsSpot: null,
      projected: knownAvg, cushion: knownAvg - K,
      sdRemainingAvg: 0, sdTotal: 0, z: win ? Infinity : -Infinity,
      prob: win ? 1 : 0,
    };
  }
  const knownSum = (E === 0 ? 0 : knownAvg * E);
  const requiredRemainingAvg = (A * K - knownSum) / L;
  const projected = (knownSum + S * L) / A;
  const cushion = projected - K;
  const perSecVol = (S * sigmaAnn) / Math.sqrt(SECONDS_PER_YEAR);
  let sdRemainingAvg = 0, sdTotal = 0, z, prob;
  if (perSecVol > 0 && Number.isFinite(perSecVol)) {
    sdRemainingAvg = perSecVol * Math.sqrt(L / 3);
    sdTotal = (L / A) * sdRemainingAvg;
  }
  if (!(sdTotal > 0)) {
    const win = projected >= K;
    z = win ? Infinity : -Infinity;
    prob = win ? 1 : 0;
  } else {
    z = (projected - K) / sdTotal;
    prob = normCdf(z);
  }
  return {
    elapsedSec: E, remaining: L, pctDetermined,
    requiredRemainingAvg,
    neededVsStrike: requiredRemainingAvg - K,
    neededVsSpot: requiredRemainingAvg - S,
    projected, cushion,
    sdRemainingAvg, sdTotal, z, prob,
  };
}

/**
 * Model (fair) price of the YES contract under the averaging-aware digital.
 *
 * Both regimes are the same formula - a cash-or-nothing digital on the
 * forward F of the settlement average with effective variance time tau_eff:
 *   tau >= 60 s ('pre')  - nothing of the average is observed yet, so F = S
 *                          and tau_eff = tau - 40 s. This is a textbook digital
 *                          with a slightly shrunk clock.
 *   tau < 60 s ('final') - the elapsed part of the average is known, so
 *                          F = (knownAvg*(60-L) + S*L)/60 and
 *                          tau_eff = f^2*L/3 (see settlementTerms).
 *
 * Returns { price, F, tauEffSec, regime, error }. price is null (with error
 * set) when the inputs are unusable: 'no-spot', 'no-strike', 'expired' or
 * 'no-known-avg'.
 */
export function modelFairValue({ S, K, sigmaAnn, nowSec, endSec, knownAvg = null }) {
  const out = { price: null, F: null, tauEffSec: null, regime: null, error: null };
  if (!(K > 0)) return { ...out, error: 'no-strike' };
  if (!(sigmaAnn > 0)) return { ...out, error: 'no-sigma' };
  const terms = settlementTerms({ S, nowSec, endSec, model: 'avg', knownAvg });
  if (terms.error) return { ...out, error: terms.error };
  out.F = terms.F;
  out.tauEffSec = terms.tauEffSec;
  out.regime = endSec - nowSec >= SETTLE_AVG_SEC ? 'pre' : 'final';
  out.price = digitalCall(terms.F, K, sigmaAnn, terms.tauEffSec);
  return out;
}

/**
 * Trailing realized volatility (annualized) at each point of a price series.
 *
 * times/values are ascending; null or non-positive values are skipped (pairs
 * span the gaps). At each index the estimate covers the trailing windowSec
 * seconds, time-weighted over the actual span, and is null below minSpanSec
 * span or minPairs pairs. Runs in O(n) with a sliding window.
 */
export function trailingVols(times, values, { windowSec = 900, minSpanSec = 60, minPairs = 20 } = {}) {
  const n = times.length;
  const out = new Array(n).fill(null);
  const W = windowSec * 1000;
  const q = []; // valid [t, v] inside the window, ascending
  let head = 0, ss = 0, pairs = 0;
  for (let i = 0; i < n; i++) {
    const t = times[i];
    while (head < q.length && q[head][0] <= t - W) {
      const dropped = q[head++];
      if (head < q.length) {
        const r = Math.log(q[head][1] / dropped[1]);
        ss -= r * r;
        pairs -= 1;
      }
    }
    const v = values[i];
    if (v > 0) {
      if (head < q.length) {
        const r = Math.log(v / q[q.length - 1][1]);
        ss += r * r;
        pairs += 1;
      }
      q.push([t, v]);
    }
    if (pairs >= minPairs && head < q.length) {
      const spanSec = (q[q.length - 1][0] - q[head][0]) / 1000;
      if (spanSec >= minSpanSec) out[i] = Math.sqrt(Math.max(0, ss) / (spanSec / SECONDS_PER_YEAR));
    }
    if (head > 4096) { q.splice(0, head); head = 0; }
  }
  return out;
}

/**
 * Annualized implied volatility from a contract price.
 * Returns { iv, status } where iv is a decimal (0.5 = 50%) or null.
 */
export function impliedVolFromPrice(price, F, K, tauEffSec) {
  if (!(F > 0 && K > 0)) return { iv: null, status: 'no-strike' };
  if (!(tauEffSec > 0)) return { iv: null, status: 'expired' };
  const { s, status } = solveTotalStdev(price, Math.log(F / K));
  if (s == null) return { iv: null, status };
  return { iv: s / Math.sqrt(tauEffSec / SECONDS_PER_YEAR), status };
}

/**
 * Full computation for one observation.
 *   bid, ask  - best bid / ask of the Up (Yes) contract, in dollars (0..1)
 *   S, K      - spot and strike (price to beat)
 *   nowSec, endSec, model, knownAvg - see settlementTerms
 * Returns { mid, iv, ivLo, ivHi, status, F, tauEffSec }. ivLo/ivHi are the IVs
 * implied by bid and ask (sorted), a measure of how much the spread alone
 * leaves the volatility undetermined.
 */
export function computeObservation({ bid, ask, S, K, nowSec, endSec, model = 'bs', knownAvg = null }) {
  const out = { mid: null, iv: null, ivLo: null, ivHi: null, status: 'no-quote', F: null, tauEffSec: null };
  if (bid > 0 && ask > 0 && ask >= bid) out.mid = (bid + ask) / 2;
  else return out;
  if (!(K > 0)) return { ...out, status: 'no-strike' };
  const terms = settlementTerms({ S, nowSec, endSec, model, knownAvg });
  if (terms.error) return { ...out, status: terms.error };
  out.F = terms.F;
  out.tauEffSec = terms.tauEffSec;
  const r = impliedVolFromPrice(out.mid, terms.F, K, terms.tauEffSec);
  out.iv = r.iv;
  out.status = r.status;
  const a = impliedVolFromPrice(bid, terms.F, K, terms.tauEffSec).iv;
  const b = impliedVolFromPrice(ask, terms.F, K, terms.tauEffSec).iv;
  if (a != null && b != null) {
    out.ivLo = Math.min(a, b);
    out.ivHi = Math.max(a, b);
  }
  return out;
}
