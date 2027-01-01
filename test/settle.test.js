import test from 'node:test';
import assert from 'node:assert/strict';
import { finalMinuteForecast, remainingAvgVarianceFactor, realizedVolFromSeries, sigmaPerRootSec } from '../lib/settle.js';
import { SECONDS_PER_YEAR, normCdf } from '../lib/bs.js';

let seed = 7;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());

test('variance factor equals the brute-force sum of min(d_i, d_j)', () => {
  for (const m of [1, 2, 7, 23, 60]) {
    for (const g of [0, 5, 240]) {
      let s = 0;
      for (let i = 1; i <= m; i++) for (let j = 1; j <= m; j++) s += Math.min(g + i, g + j);
      assert.ok(Math.abs(s / (m * m) - remainingAvgVarianceFactor(m, g)) < 1e-9, `m=${m} g=${g}`);
    }
  }
  assert.equal(remainingAvgVarianceFactor(0), 0);
});

test('counts fixed and remaining prints across the window', () => {
  const end = 1000;
  const pre = finalMinuteForecast({ nowSec: end - 100, endSec: end, S: 100, K: 100, sigma: 0.5 });
  assert.equal(pre.n, 0); assert.equal(pre.m, 60); assert.equal(pre.g, 39);
  const first = finalMinuteForecast({ nowSec: end - 60, endSec: end, S: 100, K: 100, sigma: 0.5 });
  assert.equal(first.n, 1); assert.equal(first.m, 59); assert.equal(first.g, 0);
  const last = finalMinuteForecast({ nowSec: end - 1, endSec: end, S: 101, K: 100, knownSum: 59 * 99.9, knownCount: 59, sigma: 0.5 });
  assert.equal(last.n, 60); assert.equal(last.m, 0);
  assert.equal(last.required, null);
  assert.equal(last.pYes, 0); // (59*99.9 + 101)/60 = 99.918 < 100
  assert.equal(finalMinuteForecast({ nowSec: end, endSec: end, S: 1, K: 1, sigma: 1 }).error, 'expired');
});

test('required average and probability are consistent', () => {
  const K = 50000, S = 50010, end = 1000, now = end - 25; // n = 36, m = 24
  const knownCount = 35, knownSum = 35 * 49990;
  const f = finalMinuteForecast({ nowSec: now, endSec: end, S, K, knownSum, knownCount, sigma: 0.6 });
  assert.equal(f.n, 36); assert.equal(f.m, 24);
  const knownAvg = (knownSum + S) / 36;
  assert.ok(Math.abs(f.knownAvg - knownAvg) < 1e-9);
  const req = (60 * K - 36 * knownAvg) / 24;
  assert.ok(Math.abs(f.required - req) < 1e-9);
  // settling exactly at K when the future prints average R*
  assert.ok(Math.abs((36 * knownAvg + 24 * f.required) / 60 - K) < 1e-9);
  // both formulations give the same probability
  const sdSettle = (f.sdRemaining * 24) / 60;
  assert.ok(Math.abs(normCdf((f.F - K) / sdSettle) - f.pYes) < 1e-12);
  assert.ok(Math.abs(f.pFlip - (f.leading === 'Up' ? 1 - f.pYes : f.pYes)) < 1e-15);
});

test('probability matches Monte Carlo of the 1 s path', () => {
  const K = 50000, S = 50004, sigma = 0.5, end = 1000, now = end - 30; // n = 31, m = 29
  const knownCount = 30, knownSum = 30 * 49995;
  const f = finalMinuteForecast({ nowSec: now, endSec: end, S, K, knownSum, knownCount, sigma });
  const s1 = sigmaPerRootSec(S, sigma);
  const N = 40000;
  let wins = 0;
  for (let k = 0; k < N; k++) {
    let x = S, acc = knownSum + S;
    for (let j = 0; j < f.m; j++) { x += s1 * gauss(); acc += x; }
    if (acc / 60 >= K) wins++;
  }
  const mc = wins / N;
  assert.ok(Math.abs(mc - f.pYes) < 0.01, `mc=${mc} model=${f.pYes}`);
});

test('market-implied sigma round-trips', () => {
  const base = { nowSec: 980, endSec: 1000, S: 50020, K: 50000, knownSum: 40 * 50005, knownCount: 40 };
  const f = finalMinuteForecast({ ...base, sigma: 0.42 });
  const g = finalMinuteForecast({ ...base, sigma: 0.1, mid: f.pYes });
  assert.equal(g.marketSigmaStatus, 'ok');
  assert.ok(Math.abs(g.marketSigma - 0.42) < 1e-9, `got ${g.marketSigma}`);
  assert.equal(finalMinuteForecast({ ...base, sigma: 0.1, mid: 0.3 }).marketSigmaStatus, 'mismatch');
});

test('realized vol from 1 s samples recovers the generating sigma', () => {
  const sigma = 0.55, pts = [];
  let x = 60000;
  for (let i = 0; i < 3600; i++) {
    x *= Math.exp((sigma / Math.sqrt(SECONDS_PER_YEAR)) * gauss());
    // a stale poll repeats the previous print; the estimator must stay unbiased
    pts.push({ t: i * 1000, v: i % 7 === 3 ? pts[i - 1].v : x });
  }
  const r = realizedVolFromSeries(pts);
  assert.ok(Math.abs(r.sigma - sigma) / sigma < 0.05, `got ${r.sigma}`);
  assert.equal(realizedVolFromSeries(pts.slice(0, 50)), null);
});
