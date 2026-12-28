import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normCdf, normInv, digitalCall, solveTotalStdev, impliedVolFromPrice,
  settlementTerms, computeObservation, SECONDS_PER_YEAR,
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
