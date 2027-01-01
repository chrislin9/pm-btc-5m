// Final-minute settlement math for the BTC 5m Up/Down contracts.
//
// The settlement value is the mean of the 60 one-second BRTI prints at seconds
// T-60, T-59, ..., T-1 (T = window end). At a given second `now` some of those
// prints are already fixed and the rest lie in the future:
//
//   n  = prints fixed (seconds T-60 .. now, including the current print S)
//   m  = 60 - n prints still to come, at offsets d_j = g + j (j = 1..m) seconds
//        from now, where g = seconds until the averaging starts (0 inside the
//        final minute)
//
//   settlement = (n * knownAvg + sum of the m future prints) / 60
//
// YES (Up) pays if settlement >= K, i.e. if the future prints average at least
//
//   R* = (60*K - n*knownAvg) / m          (the "required average")
//
// Over a minute BTC is modelled as driftless Brownian motion in dollars with
// sigma1 = S * sigma / sqrt(seconds per year) dollars per sqrt(second). The mean
// R of the future prints is then normal with mean S and
//
//   Var(R) = sigma1^2 * (1/m^2) * sum_i sum_j min(d_i, d_j)
//          = sigma1^2 * [ g + (m+1)(2m+1)/(6m) ]
//
// so P(YES) = P(R >= R*) = N((S - R*) / sd(R)). This is the same number as
// N((F - K) / sd(settlement)) with F = (n*knownAvg + m*S)/60 and
// sd(settlement) = sd(R) * m/60.
//
// Isomorphic ES module (server, tests and browser).

import { normCdf, normInv, SECONDS_PER_YEAR, SETTLE_AVG_SEC } from './bs.js';

/** Var(mean of m future prints) / sigma1^2, for prints at offsets g+1 .. g+m seconds. */
export function remainingAvgVarianceFactor(m, g = 0) {
  if (!(m > 0)) return 0;
  return g + ((m + 1) * (2 * m + 1)) / (6 * m);
}

/** Dollars per sqrt(second) for spot S and annualized volatility sigma. */
export const sigmaPerRootSec = (S, sigma) => (S * sigma) / Math.sqrt(SECONDS_PER_YEAR);

/**
 * Forecast of the settlement average at second nowSec.
 *   S          - current print (the selected spot source at nowSec)
 *   K          - price to beat
 *   knownSum, knownCount - sum and count of recorded prints at seconds
 *                [T-60, nowSec) (S itself is added here). Missing seconds are
 *                filled with the mean of the recorded ones.
 *   sigma      - annualized volatility used for the remaining path
 *   mid        - optional market mid of the YES contract (to back out the
 *                volatility the market is pricing)
 */
export function finalMinuteForecast({ nowSec, endSec, S, K, knownSum = 0, knownCount = 0, sigma, mid = null, avgSec = SETTLE_AVG_SEC }) {
  if (!(S > 0)) return { error: 'no-spot' };
  if (!(K > 0)) return { error: 'no-strike' };
  if (!(nowSec < endSec)) return { error: 'expired' };
  const A = avgSec;
  const start = endSec - A;
  const n = Math.max(0, Math.min(A, nowSec - start + 1));
  const m = A - n;
  const g = Math.max(0, start - 1 - nowSec); // seconds of diffusion before the first future print's own second
  const recorded = n > 0 ? knownCount + 1 : 0;
  const knownAvg = n > 0 ? (knownSum + S) / recorded : null;
  const knownTotal = n > 0 ? knownAvg * n : 0;
  const F = (knownTotal + m * S) / A;

  const varFactor = remainingAvgVarianceFactor(m, g);
  const sigma1 = sigma > 0 ? sigmaPerRootSec(S, sigma) : null;
  const sdRemaining = sigma1 != null ? sigma1 * Math.sqrt(varFactor) : null;
  const sdSettle = sdRemaining != null ? (sdRemaining * m) / A : null;

  const required = m > 0 ? (A * K - knownTotal) / m : null;
  let z = null, pYes = null;
  if (m === 0) pYes = F >= K ? 1 : 0;
  else if (sdRemaining > 0) {
    z = (required - S) / sdRemaining;
    pYes = normCdf(-z);
  }
  const leading = F >= K ? 'Up' : 'Down';
  const pFlip = pYes == null ? null : leading === 'Up' ? 1 - pYes : pYes;

  // Volatility the market mid implies under this same model: N((F-K)/sdSettle) = mid.
  let marketSigma = null, marketSigmaStatus = null;
  if (mid != null && m > 0) {
    const x = normInv(mid);
    const gap = F - K;
    if (!(mid > 0 && mid < 1)) marketSigmaStatus = 'boundary';
    else if (gap === 0 || Math.sign(x) !== Math.sign(gap)) marketSigmaStatus = 'mismatch';
    else {
      const sdS = gap / x;
      marketSigma = ((sdS * A) / m / Math.sqrt(varFactor) / S) * Math.sqrt(SECONDS_PER_YEAR);
      marketSigmaStatus = 'ok';
    }
  }

  return {
    n, m, g, A,
    fracDetermined: n / A,
    coverage: n > 0 ? recorded / n : null,
    recorded,
    knownAvg,
    knownVsK: knownAvg != null ? knownAvg - K : null,
    F,
    FvsK: F - K,
    required,
    requiredVsK: required != null ? required - K : null,
    requiredVsS: required != null ? required - S : null,
    sigma, sigma1, varFactor, sdRemaining, sdSettle,
    z, pYes, leading, pFlip,
    marketSigma, marketSigmaStatus,
    spotSensitivity: m / A, // dollars of settlement per dollar of spot move
  };
}

/**
 * Annualized realized volatility from 1-second samples [{t (ms), v}], ascending.
 * Sums squared log returns between consecutive samples (any spacing up to
 * maxGapSec, which keeps it unbiased when a print repeats) and divides by the
 * time they span. Returns { sigma, spanSec } or null when spanSec < minSpanSec.
 */
export function realizedVolFromSeries(points, { maxGapSec = 5, minSpanSec = 120 } = {}) {
  let ss = 0, span = 0, prev = null;
  for (const p of points) {
    if (!(p.v > 0)) continue;
    if (prev) {
      const dt = (p.t - prev.t) / 1000;
      if (dt > 0 && dt <= maxGapSec) {
        const r = Math.log(p.v / prev.v);
        ss += r * r;
        span += dt;
      }
    }
    prev = p;
  }
  if (span < minSpanSec) return null;
  return { sigma: Math.sqrt((ss / span) * SECONDS_PER_YEAR), spanSec: span };
}
