import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normCdf, normInv, digitalCall, solveTotalStdev, impliedVolFromPrice,
  settlementTerms, computeObservation, finalMinuteStats, modelFairValue, trailingVols, SECONDS_PER_YEAR,
} from '../lib/bs.js';

test('normCdf known values', () => {
  assert.ok(Math.abs(normCdf(0) - 0.5) < 1e-15);
  assert.ok(Math.abs(normCdf(1.959963984540054) - 0.975) < 1e-12);
  assert.ok(Math.abs(normCdf(-1) - 0.15865525393145707) < 1e-12);
});

test('normInv inverts normCdf', () => {
  for (const p of [1e-10, 0.001, 0.02, 0.3, 0.5, 0.77, 0.99, 1 - 1e-9]) {
    assert.ok(Math.abs(normCdf(normInv(p)) - p) < 1e-13 * Math.max(1, p / 1e-3), `p=${p}`);
  }
});

test('IV round-trips through the digital price on both sides of the strike', () => {
  for (const sigma of [0.1, 0.35, 0.8, 2.0]) {
    for (const tau of [290, 120, 15]) {
      for (const dollars of [-60, -12, -1, 1, 12, 60]) {
        const K = 50000;
        const F = K + dollars;
        const p = digitalCall(F, K, sigma, tau);
        if (p < 1e-9 || p > 1 - 1e-9) continue;
        const { iv, status } = impliedVolFromPrice(p, F, K, tau);
        assert.equal(status, 'ok', `sigma=${sigma} tau=${tau} d=${dollars}`);
        assert.ok(Math.abs(iv - sigma) / sigma < 1e-6, `sigma=${sigma} tau=${tau} d=${dollars} got ${iv}`);
      }
    }
  }
});

test('direction mismatches report no IV', () => {
  assert.equal(solveTotalStdev(0.45, Math.log(50010 / 50000)).status, 'mismatch'); // above strike, Up < 50%
  assert.equal(solveTotalStdev(0.55, Math.log(49990 / 50000)).status, 'mismatch'); // below strike, Up > 50%
  assert.equal(solveTotalStdev(0.5, 0).status, 'mismatch');
  assert.equal(solveTotalStdev(0, 0.001).status, 'boundary');
  assert.equal(solveTotalStdev(1, 0.001).status, 'boundary');
});

test('below the strike, a price above the peak is unattainable', () => {
  const m = Math.log(49000 / 50000);
  const peak = normCdf(-Math.sqrt(-2 * m)); // max of N(m/s - s/2) over s
  assert.equal(solveTotalStdev(peak * 0.99, m).status, 'ok');
  assert.equal(solveTotalStdev(Math.min(0.49, peak * 1.01), m).status, 'unattainable');
});

test('below the strike the low-volatility root is chosen', () => {
  const K = 50000, F = 49990, tau = 200, sigma = 0.4;
  const p = digitalCall(F, K, sigma, tau);
  const { iv } = impliedVolFromPrice(p, F, K, tau);
  assert.ok(Math.abs(iv - sigma) < 1e-8);
});

test('averaging model: effective time before and inside the final minute', () => {
  const a = settlementTerms({ S: 100, nowSec: 0, endSec: 300, model: 'avg' });
  assert.equal(a.F, 100);
  assert.equal(a.tauEffSec, 240 + 20);
  const b = settlementTerms({ S: 101, nowSec: 270, endSec: 300, model: 'avg', knownAvg: 99 });
  assert.equal(b.F, (99 * 30 + 101 * 30) / 60);
  const f = (101 * 30) / (60 * b.F);
  assert.ok(Math.abs(b.tauEffSec - (f * f * 30) / 3) < 1e-12);
  assert.equal(settlementTerms({ S: 101, nowSec: 270, endSec: 300, model: 'avg' }).error, 'no-known-avg');
  assert.equal(settlementTerms({ S: 101, nowSec: 0, endSec: 300, model: 'bs' }).tauEffSec, 300);
});

test('averaging variance formula matches Monte Carlo', () => {
  // Var of mean of a unit Brownian path over the last 60 of 300 seconds = 240 + 60/3.
  let seed = 42;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const n = 20000;
  let sum2 = 0;
  for (let k = 0; k < n; k++) {
    let w = gauss() * Math.sqrt(240);
    let acc = 0;
    for (let i = 0; i < 60; i++) { w += gauss(); acc += w; }
    const avg = acc / 60;
    sum2 += avg * avg;
  }
  const v = sum2 / n;
  // discrete 1s sampling gives 240 + (61*121)/(6*60) ~ 260.5; continuous is 260
  assert.ok(Math.abs(v - 260.5) / 260.5 < 0.03, `var=${v}`);
});

test('final-minute stats: required average and share determined', () => {
  // 40 prints known at 100, K = 101, 20 remain: need (60*101-40*100)/20 = 103
  const r = finalMinuteStats({ knownAvg: 100, elapsedSec: 40, K: 101, S: 102, sigmaAnn: 0.5 });
  assert.equal(r.remaining, 20);
  assert.ok(Math.abs(r.pctDetermined - 40 / 60) < 1e-12);
  assert.ok(Math.abs(r.requiredRemainingAvg - 103) < 1e-9);
  assert.ok(Math.abs(r.neededVsStrike - 2) < 1e-9);
  assert.ok(Math.abs(r.neededVsSpot - 1) < 1e-9);
  // projected settlement at flat spot: (4000 + 20*102)/60 = 100.666..., below K
  assert.ok(Math.abs(r.projected - (4000 + 2040) / 60) < 1e-9);
  assert.ok(r.cushion < 0 && r.prob < 0.5 && r.z < 0);
  // stdev identity: sdTotal = (L/60) * S*sigma*sqrt(L/3)/sqrt(year)
  const expect = ((20 / 60) * 102 * 0.5 * Math.sqrt(20 / 3)) / Math.sqrt(SECONDS_PER_YEAR);
  assert.ok(Math.abs(r.sdTotal - expect) / expect < 1e-12);
  assert.ok(Math.abs(r.prob - normCdf(r.z)) < 1e-15);
});

test('final-minute stats: cushion above the strike favours YES', () => {
  const r = finalMinuteStats({ knownAvg: 50010, elapsedSec: 45, K: 50000, S: 50005, sigmaAnn: 0.4 });
  assert.equal(r.remaining, 15);
  assert.ok(r.neededVsStrike < 0); // remaining can average below K and YES still wins
  assert.ok(r.projected > 50000 && r.prob > 0.5);
});

test('final-minute stats match the lognormal averaging model', () => {
  // the normal-on-average approximation and the moment-matched lognormal
  // price (settlementTerms + digitalCall) agree to well under a cent
  const K = 65000, S = 65010, knownAvg = 64995, sigma = 0.45, E = 37, L = 60 - E;
  const r = finalMinuteStats({ knownAvg, elapsedSec: E, K, S, sigmaAnn: sigma });
  const terms = settlementTerms({ S, nowSec: 1000 - L, endSec: 1000, model: 'avg', knownAvg });
  const q = digitalCall(terms.F, K, sigma, terms.tauEffSec);
  assert.ok(Math.abs(r.prob - q) < 0.005, `normal=${r.prob} lognormal=${q}`);
});

test('final-minute stats: settled and degenerate inputs', () => {
  assert.equal(finalMinuteStats({ knownAvg: 101, elapsedSec: 60, K: 100, S: 100, sigmaAnn: 0.5 }).prob, 1);
  assert.equal(finalMinuteStats({ knownAvg: 99, elapsedSec: 60, K: 100, S: 100, sigmaAnn: 0.5 }).prob, 0);
  // no volatility: deterministic on the projected settlement
  assert.equal(finalMinuteStats({ knownAvg: 100, elapsedSec: 30, K: 100, S: 100, sigmaAnn: 0 }).prob, 1);
  assert.equal(finalMinuteStats({ knownAvg: 99, elapsedSec: 30, K: 100, S: 99, sigmaAnn: 0 }).prob, 0);
  assert.equal(finalMinuteStats({ knownAvg: null, elapsedSec: 30, K: 100, S: 100, sigmaAnn: 0.5 }), null);
  assert.equal(finalMinuteStats({ knownAvg: 100, elapsedSec: 61, K: 100, S: 100, sigmaAnn: 0.5 }), null);
});

test('modelFairValue prices both regimes with one digital formula', () => {
  // first 4 minutes: forward is spot, only the clock shrinks (tau - 40 s)
  const a = modelFairValue({ S: 50010, K: 50000, sigmaAnn: 0.4, nowSec: 0, endSec: 300, knownAvg: null });
  assert.equal(a.error, null);
  assert.equal(a.regime, 'pre');
  assert.equal(a.F, 50010);
  assert.equal(a.tauEffSec, 260);
  assert.ok(Math.abs(a.price - digitalCall(50010, 50000, 0.4, 260)) < 1e-12);
  // the tau = 60 s boundary still belongs to the pre regime
  assert.equal(modelFairValue({ S: 100, K: 100, sigmaAnn: 0.5, nowSec: 940, endSec: 1000, knownAvg: null }).regime, 'pre');
  // final minute: forward blends the known average with spot
  const b = modelFairValue({ S: 101, K: 100, sigmaAnn: 0.5, nowSec: 970, endSec: 1000, knownAvg: 100 });
  assert.equal(b.error, null);
  assert.equal(b.regime, 'final');
  assert.ok(Math.abs(b.F - (100 * 30 + 101 * 30) / 60) < 1e-12);
  assert.ok(b.price > 0.5); // forward above the strike favours YES
  // degenerate inputs report no price instead of throwing
  assert.equal(modelFairValue({ S: 100, K: 100, sigmaAnn: 0.5, nowSec: 1000, endSec: 1000, knownAvg: null }).price, null);
  assert.equal(modelFairValue({ S: null, K: 100, sigmaAnn: 0.5, nowSec: 0, endSec: 300, knownAvg: null }).price, null);
});

test('trailingVols annualizes squared returns over a sliding window', () => {
  // flat series: null before the minimum span, zero vol after
  const times = Array.from({ length: 61 }, (_, i) => i * 1000);
  const flat = new Array(61).fill(100);
  const r = trailingVols(times, flat, { windowSec: 120, minSpanSec: 30, minPairs: 5 });
  assert.equal(r[0], null);
  assert.equal(r[5], null); // span 5 s < 30 s minimum
  assert.equal(r[60], 0);
  // one 1% jump over a 99 s span: sqrt(ln(1.01)^2 / (99 s in years))
  const vals = [...new Array(50).fill(100), ...new Array(50).fill(101)];
  const t2 = vals.map((_, i) => i * 1000);
  const r2 = trailingVols(t2, vals, { windowSec: 1000, minSpanSec: 10, minPairs: 1 });
  const expect = Math.sqrt(Math.log(101 / 100) ** 2 / (99 / SECONDS_PER_YEAR));
  assert.ok(Math.abs(r2[r2.length - 1] - expect) / expect < 1e-9);
  // the jump ages out of a 50 s window, leaving zero vol
  const r3 = trailingVols(t2, vals, { windowSec: 50, minSpanSec: 10, minPairs: 1 });
  assert.equal(r3[r3.length - 1], 0);
  // nulls are skipped, pairs span the gaps
  const r4 = trailingVols([0, 1000, 2000, 3000], [100, null, null, 101], { windowSec: 60, minSpanSec: 2, minPairs: 1 });
  assert.ok(Math.abs(r4[3] - Math.sqrt(Math.log(101 / 100) ** 2 / (3 / SECONDS_PER_YEAR))) < 1e-12);
});

test('computeObservation end to end', () => {
  const K = 48954.73, S = 48970, sigma = 0.45, nowSec = 1000, endSec = 1200;
  const p = digitalCall(S, K, sigma, endSec - nowSec);
  const o = computeObservation({ bid: p - 0.005, ask: p + 0.005, S, K, nowSec, endSec });
  assert.equal(o.status, 'ok');
  assert.ok(Math.abs(o.iv - sigma) < 1e-6);
  assert.ok(o.ivLo < o.iv && o.iv < o.ivHi);
  assert.equal(computeObservation({ bid: 0, ask: 0.5, S, K, nowSec, endSec }).status, 'no-quote');
  assert.equal(computeObservation({ bid: 0.4, ask: 0.5, S, K: null, nowSec, endSec }).status, 'no-strike');
  assert.equal(computeObservation({ bid: 0.4, ask: 0.5, S, K, nowSec: 1200, endSec }).status, 'expired');
  assert.ok(SECONDS_PER_YEAR === 31536000);
});
