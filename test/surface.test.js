import test from 'node:test';
import assert from 'node:assert/strict';
import { digitalCall, SECONDS_PER_YEAR } from '../lib/bs.js';
import { wls, buildPoints, fitLiveSurface, looResiduals, monotonicity, binHistory, fitHistory, historyResiduals } from '../lib/surface.js';

const S = 49000;
const now = 1_800_000_000_000;
const trueIv = (z, L) => 0.3 + 0.02 * (L - 3) + 0.03 * z + 0.04 * z * z;

// Build a ladder of contracts whose quotes are the digital price at trueIv, +/- half a cent.
function ladder(tauSec, strikes, family, bump = null) {
  return strikes.map((K) => {
    const z = Math.log(K / S) / Math.sqrt(tauSec / SECONDS_PER_YEAR);
    let iv = trueIv(z, Math.log10(tauSec));
    if (bump && K === bump.K) iv += bump.dIv;
    const p = digitalCall(S, K, iv, tauSec);
    return { slug: `${family}-${K}`, type: 'ladder', family, K, expiry: now + tauSec * 1000, qt: now, S, bid: p - 0.005, ask: p + 0.005 };
  });
}
const range = (a, b, step) => Array.from({ length: Math.floor((b - a) / step) + 1 }, (_, i) => a + i * step);

test('wls recovers a known linear model', () => {
  const rows = [], y = [], w = [];
  for (let i = 0; i < 20; i++) { const x = i / 3; rows.push([1, x, x * x]); y.push(2 - 0.5 * x + 0.1 * x * x); w.push(1); }
  const c = wls(rows, y, w);
  assert.ok(Math.abs(c[0] - 2) < 1e-6 && Math.abs(c[1] + 0.5) < 1e-6 && Math.abs(c[2] - 0.1) < 1e-6);
});

test('a smooth synthetic surface is fitted and nothing is flagged', () => {
  const cs = [
    ...ladder(3600, range(48600, 49400, 100), 'hourly'),
    ...ladder(14 * 3600, range(47500, 50500, 250), 'daily'),
    ...ladder(6.5 * 86400, range(42000, 56000, 1000), 'weekly'),
  ];
  const pts = buildPoints(cs);
  const used = pts.filter((p) => p.use);
  assert.ok(used.length > 20, `used ${used.length}`);
  for (const p of used) assert.ok(Math.abs(p.iv - trueIv(p.z, p.L)) < 1e-6);
  const fit = fitLiveSurface(pts);
  for (const p of used) assert.ok(Math.abs(fit.predict(p.z, p.L) - p.iv) < 1e-3);
  looResiduals(pts);
  assert.equal(used.filter((p) => p.flag).length, 0);
});

test('an injected bump and dent are flagged at the right strikes', () => {
  const cs = [
    ...ladder(14 * 3600, range(47500, 50500, 250), 'daily', { K: 49500, dIv: 0.05 }),
    ...ladder(6.5 * 86400, range(42000, 56000, 1000), 'weekly', { K: 47000, dIv: -0.04 }),
  ];
  const pts = looResiduals(buildPoints(cs));
  const flagged = pts.filter((p) => p.flag);
  assert.deepEqual(flagged.map((p) => `${p.family}:${p.K}:${p.flag}`).sort(), ['daily:49500:bump', 'weekly:47000:dent']);
});

test('quality filters exclude tick-dominated and one-sided quotes', () => {
  const pts = buildPoints([
    { K: 60000, expiry: now + 3600e3, qt: now, S, bid: 0.01, ask: 0.02 },
    { K: 49000, expiry: now + 3600e3, qt: now, S, bid: 0.5, ask: null },
    { K: 49100, expiry: now + 3600e3, qt: now, S, bid: 0.3, ask: 0.45 },
  ]);
  assert.deepEqual(pts.map((p) => p.use), [false, false, false]);
  assert.match(pts[0].why, /tick/);
  assert.match(pts[1].why, /one-sided/);
  assert.match(pts[2].why, /spread/);
});

test('monotonicity flags tradeable inversions across strikes', () => {
  const base = { expiry: now + 3600e3 };
  const r = monotonicity([
    { ...base, K: 49000, bid: 0.6, ask: 0.62 },
    { ...base, K: 49100, bid: 0.63, ask: 0.65 }, // bid above lower strike's ask: arbitrage
    { ...base, K: 49200, bid: 0.4, ask: 0.42 },
  ]);
  assert.equal(r.pairs, 2);
  assert.equal(r.violations.length, 1);
  assert.equal(r.violations[0].kind, 'arbitrage');
});

test('history binning, fit and local residuals', () => {
  const obs = [];
  let seed = 7;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  for (let i = 0; i < 20000; i++) {
    const tauSec = 1 + rnd() * 299, z = -2 + rnd() * 4;
    let iv = 0.3 + 0.05 * z * z + 0.03 * (tauSec / 300) + (rnd() - 0.5) * 0.02;
    if (tauSec >= 120 && tauSec < 150 && z >= 0.375 && z < 0.625) iv += 0.08; // a planted bump
    obs.push({ tauSec, z, iv, win: i % 400 });
  }
  const cells = binHistory(obs);
  assert.ok(cells.length >= 150);
  assert.ok(cells.every((c) => c.n <= 400 && c.nObs >= c.n));
  assert.ok(fitHistory(cells));
  historyResiduals(cells);
  const flagged = cells.filter((c) => c.flag);
  assert.ok(flagged.some((c) => c.ti === 4 && c.zi === 10 && c.flag === 'bump'), JSON.stringify(flagged.map((c) => [c.ti, c.zi, c.flag])));
  assert.ok(flagged.length <= 2, `too many flags: ${flagged.length}`); // no ghost dents around the bump
  assert.equal(flagged.filter((c) => c.ti === 4 && c.zi !== 10 && Math.abs(c.zi - 10) <= 1).length, 0);
});
