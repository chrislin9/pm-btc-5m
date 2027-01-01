// Pricing the YES (Up) contract in both regimes, and fitting the model to the
// market so we can see how the market makers price it.
//
// Settlement Y = mean of the 60 one-second prints at T-60 .. T-1. At second t
// the forecast is Y ~ D(F, sd) with (see lib/settle.js for the derivation)
//
//   F  = (n*knownAvg + m*S) / 60
//   sd = sigma1 * sqrt(g + (m+1)(2m+1)/(6m)) * m/60,   sigma1 = S*sigma/sqrt(year)
//
// Regime 1 (minutes 0-4, t < T-60): n = 0, m = 60, g = T-61-t, so
//   F = S,  sd^2 = sigma1^2 * (tau - 40.5 s)
// i.e. exactly a digital option on spot whose clock is 40.5 s shorter.
// Regime 2 (final minute): part of the average is fixed (lib/settle.js).
//
// P(YES) = CDF((F - K) / sd) with CDF normal or a variance-matched Student-t.
//
// Isomorphic ES module (server, browser, tests, scripts).

import { normCdf, SECONDS_PER_YEAR, SETTLE_AVG_SEC } from './bs.js';
import { remainingAvgVarianceFactor } from './settle.js';

export const SOURCES = ['brti', 'adj', 'cb'];
export const HALF_LIVES = [60, 300, 900, 1800]; // EWMA half-lives (s) for 1 s realized vol
export const AVG_TAU_OFFSET = SETTLE_AVG_SEC - remainingAvgVarianceFactor(SETTLE_AVG_SEC) + 1; // 40.496 s
const SQRT_YEAR = Math.sqrt(SECONDS_PER_YEAR);
const A = SETTLE_AVG_SEC;

// ------------------------------------------------------------ Student-t CDF
function lgamma(x) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x, tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (const v of c) ser += v / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}
function betacf(a, b, x) {
  const FPMIN = 1e-300;
  let c = 1, d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 200; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a - 1 + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d; h *= d * c;
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + 1 + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 3e-14) break;
  }
  return h;
}
function betai(a, b, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b;
}
/** Student-t CDF with nu degrees of freedom. */
export function tCdf(t, nu) {
  const tail = 0.5 * betai(nu / 2, 0.5, nu / (nu + t * t));
  return t > 0 ? 1 - tail : tail;
}
/** CDF of a unit-variance distribution: normal (nu = 0) or Student-t scaled to variance 1. */
export function unitCdf(z, nu = 0) {
  if (!nu) return normCdf(z);
  return tCdf(z * Math.sqrt(nu / (nu - 2)), nu);
}

// ------------------------------------------------------------ core forecast
/**
 * Gap F-K and the settlement sd per unit of annualized sigma.
 * avg=false gives the textbook digital (settles on the spot at T).
 */
export function settlementGap({ nowSec, endSec, S, K, knownSum = 0, knownCount = 0, avg = true }) {
  const tau = endSec - nowSec;
  if (!(S > 0 && K > 0 && tau > 0)) return null;
  if (!avg) return { regime: tau > A ? 1 : 2, F: S, gap: S - K, sdUnit: (S * Math.sqrt(tau)) / SQRT_YEAR, n: 0, m: null, tauEff: tau };
  const start = endSec - A;
  const n = Math.max(0, Math.min(A, nowSec - start + 1));
  const m = A - n;
  const g = Math.max(0, start - 1 - nowSec);
  const knownTotal = n > 0 ? ((knownSum + S) / (knownCount + 1)) * n : 0;
  const F = (knownTotal + m * S) / A;
  const vf = remainingAvgVarianceFactor(m, g);
  // sd(settlement) = sigma1 * sqrt(vf) * m/60 ; tauEff = vf*(m/60)^2 seconds of spot variance
  const tauEff = vf * (m / A) ** 2;
  return { regime: n > 0 ? 2 : 1, F, gap: F - K, sdUnit: (S * Math.sqrt(tauEff)) / SQRT_YEAR, n, m, g, tauEff };
}

/**
 * P(YES) from the gap. c (dollars) is extra uncertainty about the settlement
 * that does not scale with time: not knowing the index level exactly.
 */
export function priceFromGap(gp, sigma, nu = 0, c = 0) {
  if (!gp) return null;
  if (!(sigma > 0) && gp.sdUnit > 0) return null;
  const sd = Math.sqrt((gp.sdUnit > 0 ? (gp.sdUnit * sigma) ** 2 : 0) + c * c);
  if (!(sd > 0)) return gp.gap >= 0 ? 1 : 0;
  return unitCdf(gp.gap / sd, nu);
}

// ------------------------------------------------------------ features
/**
 * Incremental per-sample features from the 1 Hz record: for each spot source,
 * the print, the sum/count of earlier prints in the window's final minute, and
 * bias-corrected EWMA realized vol (annualized) at several half-lives.
 * Only live samples get features; backfill (1-minute) samples return null.
 */
export class FeatureBuilder {
  constructor() {
    this.feats = [];
    this.byT = new Map();
    this.st = Object.fromEntries(SOURCES.map((s) => [s, { last: null, v: HALF_LIVES.map(() => 0), w: HALF_LIVES.map(() => 0), obs: 0 }]));
    this.slug = null;
    this.known = null;
  }
  push(s) {
    if (s.src !== 'live') return null;
    if (s.slug !== this.slug) {
      this.slug = s.slug;
      this.known = Object.fromEntries(SOURCES.map((k) => [k, { sum: 0, count: 0 }]));
    }
    const inFinal = s.t >= s.we - A * 1000;
    const f = {
      t: s.t, slug: s.slug, we: s.we, ws: s.ws, K: s.K,
      bid: s.bid, ask: s.ask,
      mid: s.bid > 0 && s.ask > 0 && s.ask >= s.bid ? (s.bid + s.ask) / 2 : null,
      S: {}, known: {}, vol: {},
    };
    for (const k of SOURCES) {
      const v = k === 'brti' ? s.brti : k === 'adj' ? s.adj : s.cb;
      const st = this.st[k];
      if (v > 0 && st.last && s.t > st.last.t) {
        const dt = (s.t - st.last.t) / 1000;
        if (dt <= 5) {
          const r = Math.log(v / st.last.v);
          HALF_LIVES.forEach((H, h) => {
            const decay = Math.pow(0.5, dt / H);
            st.v[h] = decay * st.v[h] + (1 - decay) * (r * r / dt);
            st.w[h] = decay * st.w[h] + (1 - decay);
          });
          st.obs += dt;
        }
      }
      if (v > 0) st.last = { t: s.t, v };
      f.S[k] = v > 0 ? v : null;
      f.known[k] = inFinal ? { sum: this.known[k].sum, count: this.known[k].count } : { sum: 0, count: 0 };
      f.vol[k] = HALF_LIVES.map((H, h) => (st.obs >= Math.min(H, 300) && st.w[h] > 0 ? Math.sqrt((st.v[h] / st.w[h]) * SECONDS_PER_YEAR) : null));
      if (inFinal && v > 0) { this.known[k].sum += v; this.known[k].count++; }
    }
    this.byT.set(s.t, this.feats.length);
    this.feats.push(f);
    return f;
  }
  at(t, slug) {
    const i = this.byT.get(t);
    if (i == null) return null;
    const f = this.feats[i];
    return f.slug === slug ? f : null;
  }
}

// ------------------------------------------------------------ model specs
// spec: { src, lead (s, may be fractional), vol: number (EWMA half-life s) | 'const', sigma (for const), mult, multFinal, nu, c ($), avg }
export const TEXTBOOK = { src: 'brti', lead: 0, vol: 900, mult: 1, multFinal: 1, nu: 0, c: 0, avg: false };

export function specSigma(spec, fe, regime) {
  let s;
  if (spec.vol === 'const') s = spec.sigma;
  else {
    const h = HALF_LIVES.indexOf(spec.vol);
    s = fe.vol[spec.src]?.[h];
    if (s == null) return null;
    s *= spec.mult;
  }
  return regime === 2 ? s * (spec.multFinal ?? 1) : s;
}

/**
 * Model price of the YES contract for the market quote at feature fNow, using
 * the inputs of our feed `spec.lead` seconds later (the market sees spot before
 * we do). Returns { p, gp, sigma, fe } or null.
 */
export function modelAt(fb, fNow, spec) {
  const inp = inputsAt(fb, fNow, spec.src, spec.lead);
  if (!inp) return null;
  const { fe, S, kn } = inp;
  const gp = settlementGap({ nowSec: fe.t / 1000, endSec: fe.we / 1000, S, K: fe.K, knownSum: kn.sum, knownCount: kn.count, avg: spec.avg });
  if (!gp) return null;
  const sigma = specSigma(spec, fe, gp.regime);
  const p = priceFromGap(gp, sigma, spec.nu, spec.c || 0);
  return p == null ? null : { p, gp, sigma, fe, S };
}

/**
 * Our inputs `lead` seconds after fNow (fractional leads interpolate the spot
 * between whole seconds; the window structure comes from the earlier second).
 */
export function inputsAt(fb, fNow, src, lead = 0) {
  const a = Math.floor(lead), w = lead - a;
  const fe = a ? fb.at(fNow.t + a * 1000, fNow.slug) : fNow;
  if (!fe || fe.S[src] == null) return null;
  let S = fe.S[src];
  if (w > 0) {
    const f1 = fb.at(fNow.t + (a + 1) * 1000, fNow.slug);
    if (!f1 || f1.S[src] == null) return null;
    S = (1 - w) * S + w * f1.S[src];
  }
  return { fe, S, kn: fe.known[src] };
}

// ------------------------------------------------------------ fit metrics
export function metricsOf(rows) {
  // rows: [{ p, mid, bid, ask, regime }]
  const out = {};
  for (const key of ['all', 1, 2]) {
    const rs = key === 'all' ? rows : rows.filter((r) => r.regime === key);
    if (!rs.length) { out[key] = { n: 0 }; continue; }
    let se = 0, e = 0, ae = 0, inside = 0;
    for (const r of rs) {
      const d = r.p - r.mid;
      se += d * d; e += d; ae += Math.abs(d);
      if (r.p >= r.bid - 1e-9 && r.p <= r.ask + 1e-9) inside++;
    }
    out[key] = { n: rs.length, rmse: Math.sqrt(se / rs.length), bias: e / rs.length, mae: ae / rs.length, inside: inside / rs.length };
  }
  return out;
}

// ------------------------------------------------------------ calibration
const MAX_SPREAD = 0.05;

/**
 * Fit the model ladder to the market mids.
 * Each sample's inputs are precomputed per (source, lead), so an objective
 * evaluation is one CDF per sample.
 */
export function calibrate(fb, { minLead = -3, maxLead = 6, leadStep = 0.5, maxRows = 10000, holdoutFrac = 0.3 } = {}) {
  const LEADS = [];
  for (let L = minLead; L <= maxLead + 1e-9; L += leadStep) LEADS.push(+L.toFixed(3));
  // eligible: two-sided, tight quote, inputs for every source at every whole-second lead
  const elig = [];
  for (const f of fb.feats) {
    if (f.mid == null || f.ask - f.bid > MAX_SPREAD + 1e-9 || !(f.K > 0) || f.t >= f.we) continue;
    let ok = true;
    for (let L = Math.floor(minLead); L <= Math.ceil(maxLead) && ok; L++) {
      const fe = L ? fb.at(f.t + L * 1000, f.slug) : f;
      if (!fe || !(fe.t < fe.we) || !(fe.K > 0)) { ok = false; break; }
      for (const src of SOURCES) if (fe.S[src] == null || fe.vol[src].some((v) => v == null)) { ok = false; break; }
    }
    if (ok) elig.push({ f, regime: f.t >= f.we - A * 1000 ? 2 : 1 });
  }
  const slugs = [...new Set(elig.map((r) => r.f.slug))];
  if (elig.length < 300 || slugs.length < 3) return { ok: false, reason: `need more live data (${elig.length} usable seconds in ${slugs.length} windows)`, n: elig.length, windows: slugs.length };

  const thin = (rows, n) => (rows.length <= n ? rows : rows.filter((_, i) => i % Math.ceil(rows.length / n) === 0));
  const nTrain = Math.max(1, Math.round(slugs.length * (1 - holdoutFrac)));
  const trainSlugs = new Set(slugs.slice(0, nTrain));
  const train = thin(elig.filter((r) => trainSlugs.has(r.f.slug)), maxRows);
  const test = thin(elig.filter((r) => !trainSlugs.has(r.f.slug)), maxRows);
  const all = thin(elig, maxRows);
  const evalSet = thin(elig, maxRows * 2);

  // precompute per (source, lead): gap and sd per unit sigma, with and without averaging
  const prep = (r) => {
    if (r.pre) return;
    r.pre = {};
    for (const src of SOURCES) for (const L of LEADS) {
      const inp = inputsAt(fb, r.f, src, L);
      const { fe, S, kn } = inp;
      const ga = settlementGap({ nowSec: fe.t / 1000, endSec: fe.we / 1000, S, K: fe.K, knownSum: kn.sum, knownCount: kn.count, avg: true });
      const gt = settlementGap({ nowSec: fe.t / 1000, endSec: fe.we / 1000, S, K: fe.K, avg: false });
      r.pre[`${src}|${L}`] = [ga.gap, ga.sdUnit, ga.regime, gt.gap, gt.sdUnit, fe.vol[src]];
    }
  };
  for (const set of [train, test, all, evalSet]) set.forEach(prep);

  const priceRow = (r, spec) => {
    const x = r.pre[`${spec.src}|${spec.lead}`];
    const gap = spec.avg ? x[0] : x[3], sdU = spec.avg ? x[1] : x[4], regime = spec.avg ? x[2] : r.regime;
    let sig = spec.vol === 'const' ? spec.sigma : x[5][HALF_LIVES.indexOf(spec.vol)] * spec.mult;
    if (regime === 2) sig *= spec.multFinal ?? 1;
    const c = spec.c || 0;
    const sd = Math.sqrt((sdU * sig) ** 2 + c * c);
    if (!(sd > 0)) return gap >= 0 ? 1 : 0;
    return unitCdf(gap / sd, spec.nu);
  };
  const mse = (rows, spec) => { let s = 0; for (const r of rows) { const d = priceRow(r, spec) - r.f.mid; s += d * d; } return s / rows.length; };
  const evalRows = (rows, spec) => metricsOf(rows.map((r) => ({ p: priceRow(r, spec), mid: r.f.mid, bid: r.f.bid, ask: r.f.ask, regime: r.regime })));

  // golden-section search in log space for one positive parameter
  const golden = (fn, lo, hi, iters = 22) => {
    let a = Math.log(lo), b = Math.log(hi);
    const gr = (Math.sqrt(5) - 1) / 2;
    let c = b - gr * (b - a), d = a + gr * (b - a);
    let fc = fn(Math.exp(c)), fd = fn(Math.exp(d));
    for (let i = 0; i < iters; i++) {
      if (fc < fd) { b = d; d = c; fd = fc; c = b - gr * (b - a); fc = fn(Math.exp(c)); }
      else { a = c; c = d; fc = fd; d = a + gr * (b - a); fd = fn(Math.exp(d)); }
    }
    return Math.exp((a + b) / 2);
  };
  const fitScale = (rows, spec) => {
    if (spec.vol === 'const') { const sigma = golden((x) => mse(rows, { ...spec, sigma: x }), 0.05, 5); return { ...spec, sigma }; }
    const mult = golden((x) => mse(rows, { ...spec, mult: x }), 0.1, 8);
    return { ...spec, mult };
  };
  const best = (rows, cands) => cands.map((s) => ({ s, e: mse(rows, s) })).sort((a, b) => a.e - b.e)[0].s;
  const fitC = (rows, spec) => { const c = golden((x) => mse(rows, fitScale(rows, { ...spec, c: x })), 0.05, 200, 18); return best(rows, [fitScale(rows, { ...spec, c: 0 }), fitScale(rows, { ...spec, c })]); };
  const leadCands = (rows, spec) => { const out = [spec]; for (const src of SOURCES) for (const L of LEADS) out.push(fitScale(rows, { ...spec, src, lead: L })); return out; };
  const volCands = (rows, spec) => [spec, ...[...HALF_LIVES, 'const'].map((vol) => fitScale(rows, { ...spec, vol }))];

  function fitLadder(rows) {
    const steps = [];
    const A0 = { ...TEXTBOOK, c: 0 };
    steps.push({ key: 'textbook', spec: A0 });
    const B = { ...A0, avg: true };
    steps.push({ key: 'averaging', spec: B });
    const C = best(rows, volCands(rows, B).slice(1));
    steps.push({ key: 'sigma', spec: C });
    const D = best(rows, leadCands(rows, C).slice(1));
    steps.push({ key: 'latency', spec: D });
    const E = best(rows, [0, 10, 6, 4, 3].map((nu) => fitScale(rows, { ...D, nu })));
    steps.push({ key: 'tails', spec: E });
    const N = fitC(rows, E);
    steps.push({ key: 'noise', spec: N });
    let F = fitScale(rows, { ...N, multFinal: golden((x) => mse(rows, { ...N, multFinal: x }), 0.2, 5) });
    // refinement: re-pick estimator, lead, tails and index noise with everything else fixed
    F = best(rows, volCands(rows, F));
    F = best(rows, leadCands(rows, F));
    F = best(rows, [F, ...[0, 10, 6, 4, 3].map((nu) => fitScale(rows, { ...F, nu }))]);
    F = fitC(rows, F);
    F = fitScale(rows, { ...F, multFinal: golden((x) => mse(rows, { ...F, multFinal: x }), 0.2, 5) });
    steps.push({ key: 'final', spec: F });
    return steps;
  }

  const trainSteps = fitLadder(train);
  const allSteps = fitLadder(all);
  const ladder = allSteps.map((st, k) => ({
    key: st.key,
    spec: st.spec,
    all: evalRows(evalSet, st.spec),
    holdout: test.length ? evalRows(test, trainSteps[k].spec) : null,
    trainSpec: trainSteps[k].spec,
  }));
  return {
    ok: true,
    fittedAt: Date.now(),
    n: elig.length, windows: slugs.length, trainWindows: nTrain, testWindows: slugs.length - nTrain,
    testN: test.length, minLead, maxLead, leadStep,
    ladder,
    best: ladder[ladder.length - 1].spec,
  };
}

export const LADDER_TEXT = {
  textbook: { label: '1. Textbook digital', what: 'P = N((S − K)/(σ·S·√τ)) on the BRTI, σ = 15-min EWMA realized vol, settling on the spot at T.' },
  averaging: { label: '2. + Settlement averaging', what: 'Settles on the 60-print average: τ → τ − 40.5 s before the final minute; known prints fixed inside it.' },
  sigma: { label: '3. + Calibrated σ', what: 'Choose the volatility estimator (EWMA half-life or a constant) and scale it to fit the market.' },
  latency: { label: '4. + Latency and spot source', what: 'Price the quote at t with our feed at t + L s (L > 0: the market sees prices before us; L < 0: its quotes lag); pick BRTI, Coinbase+basis or Coinbase.' },
  tails: { label: '5. + Fat tails', what: 'Replace the normal with a variance-matched Student-t; fewer ν = fatter tails = less extreme prices far from K.' },
  noise: { label: '6. + Index uncertainty', what: 'Add c dollars of uncertainty that does not shrink with time (sd² = σ²S²τ_eff/yr + c²): not knowing the index level exactly. Matters most in the last seconds.' },
  final: { label: '7. + Final-minute σ, refined', what: 'Separate σ multiplier for the final minute, then re-pick estimator, lead, tails and c with everything else fixed.' },
};

export function describeSpec(spec) {
  const vol = spec.vol === 'const' ? `constant σ = ${(spec.sigma * 100).toFixed(1)}%` : `${spec.mult.toFixed(2)} × EWMA(${spec.vol >= 60 ? `${spec.vol / 60} min` : `${spec.vol} s`}) realized vol`;
  const src = { brti: 'BRTI', adj: 'Coinbase + basis', cb: 'Coinbase' }[spec.src];
  return `${src}, lead ${spec.lead} s, ${vol}${spec.multFinal && Math.abs(spec.multFinal - 1) > 0.005 ? `, ×${spec.multFinal.toFixed(2)} in the final minute` : ''}${spec.c > 0.05 ? `, index uncertainty $${spec.c.toFixed(2)}` : ''}, ${spec.nu ? `Student-t ν = ${spec.nu}` : 'normal'}${spec.avg ? '' : ', no averaging'}`;
}
