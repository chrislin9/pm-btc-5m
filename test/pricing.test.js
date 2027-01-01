import test from 'node:test';
import assert from 'node:assert/strict';
import { tCdf, unitCdf, settlementGap, priceFromGap, FeatureBuilder, calibrate, modelAt, AVG_TAU_OFFSET } from '../lib/pricing.js';
import { finalMinuteForecast } from '../lib/settle.js';
import { normCdf, SECONDS_PER_YEAR } from '../lib/bs.js';

let seed = 11;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());

test('Student-t CDF known values', () => {
  assert.ok(Math.abs(tCdf(1, 1) - 0.75) < 1e-10); // Cauchy
  assert.ok(Math.abs(tCdf(2.3533634, 3) - 0.95) < 1e-6);
  assert.ok(Math.abs(tCdf(-1.8124611, 10) - 0.05) < 1e-6);
  assert.ok(Math.abs(unitCdf(0.7, 400) - normCdf(0.7)) < 2e-3);
  assert.equal(unitCdf(0.3, 0), normCdf(0.3));
});

test('minutes 0-4 are a digital option with tau shortened by 40.5 s', () => {
  assert.ok(Math.abs(AVG_TAU_OFFSET - 40.4972) < 1e-3);
  for (const tau of [300, 200, 61]) {
    const g = settlementGap({ nowSec: 1000 - tau, endSec: 1000, S: 50010, K: 50000 });
    assert.equal(g.regime, 1);
    assert.equal(g.F, 50010);
    assert.ok(Math.abs(g.tauEff - (tau - AVG_TAU_OFFSET)) < 1e-9, `tau=${tau}`);
    const t = settlementGap({ nowSec: 1000 - (tau - AVG_TAU_OFFSET), endSec: 1000, S: 50010, K: 50000, avg: false });
    assert.ok(Math.abs(priceFromGap(g, 0.5) - priceFromGap(t, 0.5)) < 1e-12);
  }
});

test('final-minute gap matches lib/settle.js', () => {
  const args = { nowSec: 975, endSec: 1000, S: 50020, K: 50000, knownSum: 34 * 49990, knownCount: 34 };
  const g = settlementGap(args);
  const f = finalMinuteForecast({ ...args, sigma: 0.7 });
  assert.equal(g.regime, 2);
  assert.ok(Math.abs(priceFromGap(g, 0.7) - f.pYes) < 1e-12);
});

// synthetic market: a market maker who prices with a known spec off a spot path
function synthMarket({ windows = 14, sigma = 0.6, mmLead = 1.5, mmMult = 1.3, nu = 0 }) {
  const samples = [];
  const s1 = sigma / Math.sqrt(SECONDS_PER_YEAR);
  let x = 50000;
  const path = [];
  const total = windows * 300 + 1800 + 10;
  for (let i = 0; i < total; i++) { x *= Math.exp(s1 * gauss()); path.push(x); }
  // first 30 min warm the vol estimators (no market), then 5-min windows
  const fb = new FeatureBuilder();
  const recs = [];
  for (let i = 0; i < total - 10; i++) {
    const t = i * 1000;
    const w0 = 1800 + Math.floor((i - 1800) / 300) * 300;
    const inMkt = i >= 1800;
    const ws = inMkt ? w0 * 1000 : 0, we = inMkt ? (w0 + 300) * 1000 : 1800000;
    // our BRTI lags the true index by 1 s; Coinbase is real time with a basis
    const s = { t, slug: inMkt ? `w${w0}` : 'warm', ws, we, K: null, bid: null, ask: null, brti: path[i - 1] ?? path[0], cb: path[i] + 5, adj: path[i], src: 'live' };
    recs.push(s);
  }
  // K = the window's opening settlement-style average (use the true path)
  for (const s of recs) if (s.slug !== 'warm') {
    const w0 = s.ws / 1000;
    let a = 0; for (let k = w0 - 60; k < w0; k++) a += path[k]; s.K = a / 60;
  }
  for (const s of recs) fb.push(s);
  // the market maker's quote at t uses OUR adj feed at t + mmLead, mult x 300 s EWMA, normal
  const spec = { src: 'adj', lead: mmLead, vol: 300, mult: mmMult, multFinal: 1, nu, avg: true };
  for (const s of recs) {
    if (s.slug === 'warm') continue;
    const f = fb.at(s.t, s.slug);
    const m = modelAt(fb, f, spec);
    if (!m) continue;
    const p = Math.min(0.99, Math.max(0.01, m.p));
    const bid = Math.floor(p * 100) / 100, ask = Math.min(0.99, bid + 0.01);
    s.bid = bid; s.ask = ask; f.bid = bid; f.ask = ask; f.mid = (bid + ask) / 2;
  }
  return { fb, spec };
}

test('calibration recovers a planted market-maker model', () => {
  const { fb, spec } = synthMarket({});
  const cal = calibrate(fb, { maxLead: 4 });
  assert.ok(cal.ok, cal.reason);
  const b = cal.best;
  assert.equal(b.src, 'adj');
  assert.equal(b.lead, spec.lead);
  assert.equal(b.vol, 300);
  assert.ok(Math.abs(b.mult - spec.mult) / spec.mult < 0.08, `mult ${b.mult}`);
  const last = cal.ladder[cal.ladder.length - 1], first = cal.ladder[0];
  assert.ok(last.all.all.rmse < first.all.all.rmse, 'ladder improves on the textbook');
  assert.ok(last.all.all.rmse < 0.008, `rmse ${last.all.all.rmse}`); // only the 1¢ tick and the 1¢/99¢ clamps remain
});

test('feature EWMA vol recovers the generating sigma', () => {
  const fb = new FeatureBuilder();
  const s1 = 0.8 / Math.sqrt(SECONDS_PER_YEAR);
  let x = 40000;
  for (let i = 0; i < 4000; i++) { x *= Math.exp(s1 * gauss()); fb.push({ t: i * 1000, slug: 'a', we: 1e9, brti: x, cb: x, adj: x, src: 'live' }); }
  const v = fb.feats[fb.feats.length - 1].vol.brti[3]; // 30-min half-life
  assert.ok(Math.abs(v - 0.8) / 0.8 < 0.12, `got ${v}`);
});

test('index uncertainty adds a time-independent term to the settlement sd', () => {
  const g = settlementGap({ nowSec: 990, endSec: 1000, S: 50010, K: 50000, knownSum: 50 * 50000, knownCount: 50 });
  const sd0 = g.sdUnit * 0.5;
  assert.ok(Math.abs(priceFromGap(g, 0.5, 0, 3) - normCdf(g.gap / Math.hypot(sd0, 3))) < 1e-12);
  // all prints fixed: only the index uncertainty is left
  const done = settlementGap({ nowSec: 999, endSec: 1000, S: 50001, K: 50000, knownSum: 59 * 50000, knownCount: 59 });
  assert.equal(priceFromGap(done, 0.5), 1);
  assert.ok(Math.abs(priceFromGap(done, 0.5, 0, 2) - normCdf(done.gap / 2)) < 1e-12);
});
