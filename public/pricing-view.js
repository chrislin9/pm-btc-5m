// Regime banner, market-vs-model comparison, the regime-1 (minutes 0-4)
// calculation and the market-maker replication card. Math: /lib/pricing.js.

import { SECONDS_PER_YEAR, SETTLE_AVG_SEC } from '/lib/bs.js';
import { TEXTBOOK, modelAt, metricsOf, settlementGap, priceFromGap, specSigma, AVG_TAU_OFFSET, LADDER_TEXT, describeSpec } from '/lib/pricing.js';
import { TimeChart, niceTicks } from '/chart.js';
import { XYChart } from '/xychart.js';

const A = SETTLE_AVG_SEC;
const $ = (id) => document.getElementById(id);
const pct = (v, d = 1) => (v == null || !Number.isFinite(v) ? '–' : `${(v * 100).toFixed(d)}%`);
const cents = (v, d = 1) => (v == null || !Number.isFinite(v) ? '–' : `${(v * 100).toFixed(d)}¢`);
const num = (v, d = 2) => v.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
const usd = (v, d = 2) => (v == null || !Number.isFinite(v) ? '–' : `${v < 0 ? '−' : ''}$${num(Math.abs(v), d)}`);
const sUsd = (v, d = 2) => (v == null || !Number.isFinite(v) ? '–' : `${v >= 0 ? '+' : '−'}$${num(Math.abs(v), d)}`);
const sCents = (v) => { if (v == null || !Number.isFinite(v)) return '–'; const t = Math.abs(v * 100).toFixed(1); return `${+t === 0 ? '±' : v > 0 ? '+' : '−'}${t}¢`; };
const sNum = (v, d = 2) => (v == null || !Number.isFinite(v) ? '–' : `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(d)}`);
const hms = (t) => new Date(t).toLocaleTimeString([], { hour12: false });
const hm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const mmss = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
const SRC = { brti: 'BRTI', adj: 'Coinbase + basis', cb: 'Coinbase' };

// "Our model": settlement-aware digital, sigma = 15-min EWMA realized vol of the BRTI, no fitting
const OURS = { ...TEXTBOOK, avg: true };
const COLORS = { market: 'var(--series-1)', ours: 'var(--series-3)', mm: 'var(--series-2)' };

export function initPricingView({ getState, viewRange }) {
  const tooltip = document.createElement('div');
  tooltip.className = 'tooltip';
  const common = { onHover, onLeave: () => { tooltip.style.display = 'none'; Object.values(charts).forEach((c) => c.hideCrosshair()); } };
  const charts = {
    mm: new TimeChart($('c-mm'), { ...common, height: 240, label: 'YES price over time: market mid and bid-ask vs models', yFormat: (v) => `${Math.round(v * 100)}¢` }),
    err: new TimeChart($('c-err'), { ...common, height: 170, label: 'Model minus market mid, in cents', yFormat: (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(Math.abs(v) < 2 && v % 1 ? 1 : 0)}¢` }),
  };
  const xy = {
    cal: new XYChart($('c-cal'), { height: 250, label: 'Mean market mid per model-price bucket', xFormat: (v) => `${Math.round(v * 100)}¢`, yFormat: (v) => `${Math.round(v * 100)}¢`, tooltip: (p, s) => [[`Model ${cents(p.meta.lo, 0)}–${cents(p.meta.hi, 0)}`], [cents(p.y), `Mean market mid (${s.label})`], [cents(p.x), 'Mean model price'], [String(p.meta.n), 'Seconds']] }),
    ttl: new XYChart($('c-ttl'), { height: 250, label: 'Tracking error by seconds left', xFormat: (v) => `${Math.round(-v)} s`, yFormat: (v) => `${v.toFixed(v < 2 ? 1 : 0)}¢`, tooltip: (p, s) => [[`${p.meta.a}–${p.meta.b} s left`], [`${p.y.toFixed(2)}¢`, `RMSE (${s.label})`], [String(p.meta.n), 'Seconds']] }),
  };
  $('mm-legend').replaceChildren(legend(COLORS.market, 'Market mid (band = bid–ask)'), legend(COLORS.ours, 'Our model (settlement-aware, realized σ)'), legend(COLORS.mm, 'Market-maker fit (latency-aligned)'));
  $('err-legend').replaceChildren(legend(COLORS.ours, 'Our model − mid'), legend(COLORS.mm, 'Market-maker fit − mid'), legend('var(--grid)', 'Bid–ask around the mid', null, true));
  $('cal-legend').replaceChildren(legend(COLORS.ours, 'Our model'), legend(COLORS.mm, 'Market-maker fit'), legend('var(--text-secondary)', 'Perfect tracking', '4 3'));
  $('ttl-legend').replaceChildren(legend('var(--text-secondary)', 'Textbook digital', '2 3'), legend(COLORS.ours, 'Our model'), legend(COLORS.mm, 'Market-maker fit'));

  // ---------------------------------------------------------- model cache
  const cache = new Map(); // specKey -> { fb, arr }
  const keyOf = (spec) => JSON.stringify(spec);
  function priceAt(fi, spec) {
    const { fb } = getState();
    const k = keyOf(spec);
    let c = cache.get(k);
    if (!c || c.fb !== fb) { c = { fb, arr: [] }; cache.set(k, c); }
    const hit = c.arr[fi];
    if (hit !== undefined) return hit;
    const m = modelAt(fb, fb.feats[fi], spec);
    const v = m ? m.p : null;
    if (m || !spec.lead) c.arr[fi] = v; // a missing lead target may still arrive
    return v;
  }
  const mmSpec = () => { const c = getState().calibration; return c?.ok ? c.best : null; };

  function featRange([a, b]) {
    const { fb } = getState();
    const F = fb.feats;
    const lb = (t) => { let lo = 0, hi = F.length; while (lo < hi) { const md = (lo + hi) >> 1; if (F[md].t < t) lo = md + 1; else hi = md; } return lo; };
    return [lb(a), lb(b + 1)];
  }

  // ---------------------------------------------------------- regime banner
  function currentFeat() {
    const { fb } = getState();
    return fb.feats.length ? fb.feats.length - 1 : -1;
  }
  function renderRegime() {
    const st = getState();
    const fi = currentFeat();
    if (fi < 0) { $('rg-text').textContent = 'Waiting for live data…'; return; }
    const f = st.fb.feats[fi];
    const now = Date.now() - (st.clockSkew || 0);
    const left = (f.we - now) / 1000;
    const frac = Math.min(1, Math.max(0, (now - f.ws) / (f.we - f.ws)));
    const regime = left > A ? 1 : left > 0 ? 2 : 0;
    $('rg-now').style.left = `${frac * 100}%`;
    $('rg-1').classList.toggle('active', regime === 1);
    $('rg-2').classList.toggle('active', regime === 2);
    $('rg-track').setAttribute('aria-label', `${mmss(Math.max(0, (now - f.ws) / 1000))} into the ${hm(f.ws)}–${hm(f.we)} window; regime ${regime || '–'} active`);
    const txt = regime === 1
      ? `Regime 1 active: ${mmss(Math.max(0, (now - f.ws) / 1000))} into the ${hm(f.ws)}–${hm(f.we)} window. The final minute starts in ${mmss(left - A)}.`
      : regime === 2 ? `Regime 2 active: final minute of the ${hm(f.ws)}–${hm(f.we)} window, ${mmss(left)} left. ${Math.min(A, Math.floor(A - left) + 1)} of 60 settlement prints fixed.`
        : 'Between windows: waiting for the next window’s first quote.';
    $('rg-text').textContent = txt;
    $('rg-formula').textContent = regime === 1
      ? 'In use: P(YES) = N((S − K) / (σ·S·√(τ − 40.5 s)/√year)). A digital option on spot with a shorter clock (regime 1 card).'
      : regime === 2 ? 'In use: P(YES) = N((F − K) / sd), F = (n·Ā + m·S)/60, sd = σ₁·√[(m+1)(2m+1)/(6m)]·m/60. Part of the average is fixed (regime 2 card).' : '';
    for (const [id, r] of [['r1', 1], ['r2', 2]]) {
      const card = $(`${id}-card`), pill = $(`${id}-pill`);
      card.classList.toggle('active', regime === r);
      card.classList.toggle('inactive', regime !== r && regime !== 0);
      pill.textContent = regime === r ? 'Active now' : r === 2 && regime === 1 ? `Starts in ${mmss(left - A)}` : r === 1 && regime === 2 ? `Next window in ${mmss(left)}` : '';
      pill.className = `regime-pill${regime === r ? ' on' : ''}`;
    }
  }

  // ---------------------------------------------------------- market vs model
  function renderMarket(range) {
    const st = getState();
    const { fb } = st;
    const fi = currentFeat();
    const spec = mmSpec();
    // quotes table
    const qt = $('mm-quotes');
    qt.replaceChildren();
    const head = qt.createTHead().insertRow();
    for (const h of ['Contract', 'Bid', 'Ask', 'Mid', 'Spread']) { const th = document.createElement('th'); th.textContent = h; head.appendChild(th); }
    const body = qt.createTBody();
    if (fi >= 0) {
      const f = fb.feats[fi];
      const s = st.samples[st.samples.length - 1];
      const rows = [
        ['Up (YES)', f.bid, f.ask],
        ['Down (NO)', f.ask != null ? 1 - f.ask : null, f.bid != null ? 1 - f.bid : null],
      ];
      for (const [name, b, a] of rows) {
        const tr = body.insertRow();
        for (const c of [name, cents(b, 0), cents(a, 0), b != null && a != null ? cents((a + b) / 2) : '–', b != null && a != null ? cents(a - b, 0) : '–']) tr.insertCell().textContent = c;
      }
      $('mm-quotes-note').textContent = `Best bid/ask on Polymarket US at ${hms(f.t)}${s?.last != null ? `; last trade ${cents(s.last, 0)}` : ''}. One book: buying Down at its ask = selling Up at the Up bid, so Down = 1 − Up. The mid is our read of the traders’ consensus.`;
    }
    // models table
    const mt = $('mm-models');
    mt.replaceChildren();
    const h2 = mt.createTHead().insertRow();
    for (const h of ['Model', 'YES price', 'vs mid', 'In spread?']) { const th = document.createElement('th'); th.textContent = h; h2.appendChild(th); }
    const b2 = mt.createTBody();
    if (fi >= 0) {
      const f = fb.feats[fi];
      const models = [
        ['Textbook digital (settles on spot at T)', TEXTBOOK],
        ['Our model (settlement-aware, realized σ)', OURS],
        ...(spec ? [[`Market-maker fit, from our feed now${spec.lead > 0 ? ` (the market is ~${spec.lead} s ahead)` : ''}`, { ...spec, lead: 0 }]] : []),
      ];
      for (const [name, sp] of models) {
        const m = modelAt(fb, f, sp);
        const tr = b2.insertRow();
        const inside = m && f.mid != null ? m.p >= f.bid - 1e-9 && m.p <= f.ask + 1e-9 : null;
        for (const c of [name, cents(m?.p), f.mid != null && m ? sCents(m.p - f.mid) : '–', inside == null ? '–' : inside ? 'Yes' : 'No']) tr.insertCell().textContent = c;
      }
      const tr = b2.insertRow();
      tr.className = 'fm-mkt-row';
      for (const c of ['Market mid', cents(f.mid), '', '']) tr.insertCell().textContent = c;
      $('mm-models-note').textContent = spec ? `Market-maker fit: ${describeSpec(spec)}.` : `Market-maker fit: ${st.calibration?.reason || 'waiting for the first calibration'}.`;
    }

    // charts
    const [xMin, xMax] = range;
    const [i0, i1] = featRange(range);
    const F = fb.feats;
    const segsOf = (getY) => {
      const segs = []; let cur = []; let prev = null;
      for (let i = i0; i < i1; i++) {
        const f = F[i]; const y = getY(i, f);
        if (!prev || prev.slug !== f.slug || f.t - prev.t > 3500 || y == null) { if (cur.length) segs.push(cur); cur = []; }
        if (y != null) cur.push(Array.isArray(y) ? [f.t, ...y] : [f.t, y]);
        prev = f;
      }
      if (cur.length) segs.push(cur);
      return segs;
    };
    const shades = [];
    for (let i = i0; i < i1; i++) { const f = F[i]; if (!shades.length || shades[shades.length - 1].we !== f.we) shades.push({ t0: f.we - A * 1000, t1: f.we, we: f.we, label: 'final minute' }); }
    const mids = segsOf((i, f) => f.mid);
    charts.mm.render({
      xMin, xMax, yDomain: [0, 1], yTicks: [0, 0.25, 0.5, 0.75, 1], shades,
      lines: mids, bands: segsOf((i, f) => (f.mid != null ? [f.bid, f.ask] : null)),
      series: [
        { segs: segsOf((i) => priceAt(i, OURS)), color: COLORS.ours, width: 1.5 },
        ...(spec ? [{ segs: segsOf((i) => priceAt(i, spec)), color: COLORS.mm, width: 1.5 }] : []),
      ],
      refs: [{ y: 0.5, label: '50¢' }],
      emptyText: i1 > i0 ? null : 'Waiting for live data…',
    });
    // error chart (cents)
    const errVals = [];
    const errOf = (sp) => (i, f) => { const p = priceAt(i, sp); if (p == null || f.mid == null) return null; const e = (p - f.mid) * 100; errVals.push(e); return e; };
    const errOurs = segsOf(errOf(OURS));
    const errMm = spec ? segsOf(errOf(spec)) : [];
    errVals.sort((a, b) => a - b);
    const q = (p) => errVals[Math.min(errVals.length - 1, Math.max(0, Math.round(p * (errVals.length - 1))))];
    const lim = errVals.length ? Math.max(3, Math.abs(q(0.02)), Math.abs(q(0.98))) * 1.15 : 10;
    charts.err.render({
      xMin, xMax, yDomain: [-lim, lim], yTicks: niceTicks(-lim, lim, 4), shades,
      colorBands: [{ segs: segsOf((i, f) => (f.mid != null ? [(f.bid - f.mid) * 100, (f.ask - f.mid) * 100] : null)), color: 'var(--grid)' }],
      series: [{ segs: errOurs, color: COLORS.ours, width: 1.5 }, { segs: errMm, color: COLORS.mm, width: 1.5 }],
      refs: [{ y: 0, label: 'mid' }],
      emptyText: errVals.length ? null : 'No model prices in this range yet',
    });
    // stats
    const tbl = $('mm-stats');
    tbl.replaceChildren();
    const hh = tbl.createTHead();
    const r1 = hh.insertRow();
    for (const [h, span] of [['', 1], ['Whole window', 4], ['Regime 1 (min 0–4)', 3], ['Regime 2 (final min)', 3]]) { const th = document.createElement('th'); th.textContent = h; th.colSpan = span; r1.appendChild(th); }
    const r2 = hh.insertRow();
    for (const h of ['Model', 'RMSE', 'Bias', 'In spread', 'Seconds', 'RMSE', 'Bias', 'In spread', 'RMSE', 'Bias', 'In spread']) { const th = document.createElement('th'); th.textContent = h; r2.appendChild(th); }
    const tb = tbl.createTBody();
    const models = [['Textbook digital', TEXTBOOK], ['Our model', OURS], ...(spec ? [['Market-maker fit', spec]] : [])];
    for (const [name, sp] of models) {
      const rows = [];
      for (let i = i0; i < i1; i++) {
        const f = F[i];
        if (f.mid == null) continue;
        const p = priceAt(i, sp);
        if (p == null) continue;
        rows.push({ p, mid: f.mid, bid: f.bid, ask: f.ask, regime: f.t >= f.we - A * 1000 ? 2 : 1 });
      }
      const m = metricsOf(rows);
      const tr = tb.insertRow();
      const c = (x) => (x?.n ? [cents(x.rmse, 2), sCents(x.bias), pct(x.inside, 0)] : ['–', '–', '–']);
      for (const v of [name, ...c(m.all), String(m.all.n || 0), ...c(m[1]), ...c(m[2])]) tr.insertCell().textContent = v;
    }
    $('mm-stats-note').textContent = 'RMSE: typical size of model − mid. Bias: average model − mid (positive = model above the market). In spread: share of seconds the model lies between the best bid and ask, i.e. we agree with the market to within its own price uncertainty. Uses the range selected above; final minutes are shaded in the charts.';
  }

  function onHover(t, chart) {
    const st = getState();
    const F = st.fb.feats;
    const range = viewRange();
    const [i0, i1] = featRange(range);
    if (i1 <= i0) return;
    let lo = i0, hi = i1 - 1;
    while (lo < hi) { const md = (lo + hi) >> 1; if (F[md].t < t) lo = md + 1; else hi = md; }
    if (lo > i0 && Math.abs(F[lo - 1].t - t) < Math.abs(F[lo].t - t)) lo--;
    const f = F[lo];
    const spec = mmSpec();
    const po = priceAt(lo, OURS), pm = spec ? priceAt(lo, spec) : null;
    const pos = { mm: charts.mm.showCrosshair(f.t, f.mid), err: charts.err.showCrosshair(f.t, po != null && f.mid != null ? (po - f.mid) * 100 : null) };
    const key = chart === charts.err ? 'err' : 'mm';
    tooltip.replaceChildren();
    const head = document.createElement('div');
    head.className = 't-head';
    const left = (f.we - f.t) / 1000;
    head.textContent = `${hms(f.t)} · ${mmss(left)} left · regime ${left > A ? 1 : 2}`;
    tooltip.appendChild(head);
    for (const [v, k, color] of [[cents(f.mid), 'Market mid', COLORS.market], [`${cents(f.bid, 0)} / ${cents(f.ask, 0)}`, 'Bid / ask'], [cents(po), 'Our model', COLORS.ours], [po != null && f.mid != null ? sCents(po - f.mid) : '–', 'Our model − mid'], ...(spec ? [[cents(pm), 'Market-maker fit', COLORS.mm], [pm != null && f.mid != null ? sCents(pm - f.mid) : '–', 'Fit − mid']] : [])]) {
      const r = document.createElement('div');
      r.className = 'row';
      const kk = document.createElement('span'); kk.className = color ? 'key' : 'key none'; if (color) kk.style.background = color;
      const vv = document.createElement('span'); vv.className = 'v'; vv.textContent = v;
      const ll = document.createElement('span'); ll.className = 'k'; ll.textContent = k;
      r.append(kk, vv, ll);
      tooltip.appendChild(r);
    }
    const card = chart.container.closest('.card');
    card.appendChild(tooltip);
    tooltip.style.display = 'block';
    const p = pos[key];
    const cardRect = card.getBoundingClientRect(), chartRect = chart.container.getBoundingClientRect();
    const tw = tooltip.offsetWidth, th = tooltip.offsetHeight;
    let l = chartRect.left - cardRect.left + p.px + 14;
    if (l + tw > cardRect.width - 8) l = chartRect.left - cardRect.left + p.px - tw - 14;
    tooltip.style.left = `${Math.max(4, l)}px`;
    tooltip.style.top = `${Math.max(4, chartRect.top - cardRect.top + p.py - th / 2)}px`;
  }

  // ---------------------------------------------------------- regime 1 card
  function trailingAvg(src) {
    const { fb } = getState();
    const F = fb.feats;
    if (!F.length) return null;
    const tEnd = F[F.length - 1].t;
    let sum = 0, n = 0;
    for (let i = F.length - 1; i >= 0 && F[i].t > tEnd - 60000; i--) { const v = F[i].S[src]; if (v != null) { sum += v; n++; } }
    return n >= 30 ? { avg: sum / n, n } : null;
  }
  function setTile(id, v, sub, cls) { const e = $(id); e.textContent = v; e.className = `value${cls ? ` ${cls}` : ''}`; $(`${id}-sub`).textContent = sub; }

  function renderRegime1() {
    const st = getState();
    const fi = currentFeat();
    if (fi < 0) return;
    const f = st.fb.feats[fi];
    const tau = (f.we - f.t) / 1000;
    if (tau <= A) {
      $('r1-subtitle').textContent = `Not in use: the final minute of the ${hm(f.ws)}–${hm(f.we)} window has started (regime 2 below). Values resume with the next window.`;
      return;
    }
    const fit = mmSpec();
    const spec = fit ? { ...fit, lead: 0 } : OURS;
    const src = spec.src;
    const S = f.S[src];
    const gp = settlementGap({ nowSec: f.t / 1000, endSec: f.we / 1000, S, K: f.K });
    const sigma = gp ? specSigma(spec, f, 1) : null;
    $('r1-subtitle').textContent = `${hm(f.ws)}–${hm(f.we)} window, ${mmss(tau)} left, as of ${hms(f.t)}. Inputs from ${fit ? 'the market-maker fit' : 'our model (no market-maker fit yet)'}: ${SRC[src]} prices, ${fit ? describeSpec(fit).split(', ').slice(2).join(', ') : '15-min EWMA realized σ, normal tails'}.`;
    setTile('r1-s', usd(S), `BRTI ${usd(f.S.brti)} · Coinbase ${usd(f.S.cb)}`);
    const ta = trailingAvg(src);
    setTile('r1-avg', usd(ta?.avg), ta ? `${sUsd(ta.avg - f.K)} vs K. Lags spot by ~30 s. Not an input in regime 1` : 'Needs 30+ recorded seconds');
    setTile('r1-k', usd(f.K), S != null && f.K ? `S − K = ${sUsd(S - f.K)}` : '', S != null && f.K ? (S >= f.K ? 'up' : 'down') : '');
    if (!gp || sigma == null) { setTile('r1-tau', '–', ''); setTile('r1-sig', '–', 'Volatility estimator still warming up'); setTile('r1-p', '–', ''); $('r1-steps').replaceChildren(); return; }
    setTile('r1-tau', `${gp.tauEff.toFixed(1)} s`, `τ = ${tau.toFixed(0)} s − 40.5 s (averaging)`);
    setTile('r1-sig', pct(sigma), fit ? (fit.vol === 'const' ? 'Constant σ fitted to the market' : `${fit.mult.toFixed(2)} × EWMA(${fit.vol / 60} min) realized vol of ${SRC[src]}`) : 'EWMA(15 min) realized vol of the BRTI');
    const c = spec.c || 0;
    const p = priceFromGap(gp, sigma, spec.nu, c);
    setTile('r1-p', cents(p), f.mid != null ? `Market mid ${cents(f.mid)} (bid ${cents(f.bid, 0)} / ask ${cents(f.ask, 0)}) · model − mid ${sCents(p - f.mid)}` : 'No two-sided quote');

    const sdDiff = gp.sdUnit * sigma;
    const sd = Math.sqrt(sdDiff ** 2 + c * c);
    const z = gp.gap / sd;
    const cdfName = spec.nu ? `T${spec.nu}` : 'N';
    const tb = settlementGap({ nowSec: f.t / 1000, endSec: f.we / 1000, S, K: f.K, avg: false });
    const pTb = priceFromGap(tb, sigma, spec.nu, c);
    const steps = [
      ['Forecast of the settlement average', `F = S = ${usd(S)}`, 'None of the 60 prints is fixed yet. Each is forecast at today’s price, so their average is too.'],
      ['Effective time', `τ_eff = τ − 40.5 s = ${tau.toFixed(0)} − 40.5 = ${gp.tauEff.toFixed(1)} s`, '(τ − 61 s) of motion until the averaging starts, plus 20.5 s for the 60-print average.'],
      ['Spread of the settlement', c > 0.05 ? `sd = √[(σ·S·√(τ_eff/31,536,000))² + c²] = √[${num(sdDiff)}² + ${num(c)}²] = ${usd(sd)}` : `sd = σ·S·√(τ_eff / 31,536,000) = ${pct(sigma)} × ${num(S)} × √(${gp.tauEff.toFixed(1)} / 31,536,000) = ${usd(sd)}`, c > 0.05 ? `σ = ${pct(sigma)} annualized; c = ${usd(c)} of index uncertainty from the market-maker fit.` : `σ = ${pct(sigma)} annualized.`],
      ['Standardize', `z = (S − K) / sd = (${num(S)} − ${num(f.K)}) / ${num(sd)} = ${sNum(z)}`, `Spot is ${Math.abs(z).toFixed(2)} sd ${z >= 0 ? 'above' : 'below'} the strike.`],
      ['YES price', `P(YES) = ${cdfName}(z) = ${cdfName}(${sNum(z)}) = ${pct(p, 2)} → ${cents(p)}`, spec.nu ? `${cdfName} = Student-t with ν = ${spec.nu}, scaled to unit variance (fat tails, from the market-maker fit).` : 'N = standard normal CDF. This is the digital-option formula with τ_eff in place of τ.'],
    ];
    const ol = $('r1-steps');
    ol.replaceChildren(...steps.map(([t, fo, ex]) => {
      const li = document.createElement('li');
      const a = document.createElement('div'); a.className = 'fm-step-title'; a.textContent = t;
      const c = document.createElement('code'); c.className = 'formula'; c.textContent = fo;
      const e = document.createElement('div'); e.className = 'fm-step-expl'; e.textContent = ex;
      li.append(a, c, e);
      return li;
    }));
    const ct = $('r1-compare');
    ct.replaceChildren();
    const hh = ct.createTHead().insertRow();
    for (const h of ['Same inputs, different clock', 'Time used', 'YES price', 'vs mid']) { const th = document.createElement('th'); th.textContent = h; hh.appendChild(th); }
    const body = ct.createTBody();
    for (const [name, tt, pp] of [['Textbook digital (settles on spot at T)', `τ = ${tau.toFixed(0)} s`, pTb], ['Settlement average (regime 1 formula)', `τ_eff = ${gp.tauEff.toFixed(1)} s`, p]]) {
      const tr = body.insertRow();
      for (const c of [name, tt, cents(pp), f.mid != null ? sCents(pp - f.mid) : '–']) tr.insertCell().textContent = c;
    }
    const tr = body.insertRow(); tr.className = 'fm-mkt-row';
    for (const c of ['Market mid', '', cents(f.mid), '']) tr.insertCell().textContent = c;
  }

  // ---------------------------------------------------------- replication card
  let lastFitRender = 0, lastCalKey = null;
  function renderFit(force = false) {
    const st = getState();
    const cal = st.calibration;
    const calKey = cal?.fittedAt ?? cal?.reason;
    if (!force && calKey === lastCalKey && Date.now() - lastFitRender < 15000) return;
    lastFitRender = Date.now();
    lastCalKey = calKey;
    const fw = $('fit-framework');
    const tbl = $('fit-ladder');
    tbl.replaceChildren();
    if (!cal?.ok) {
      $('fit-subtitle').textContent = `Not fitted yet: ${cal?.reason || 'waiting for the server'}. The server refits every 2 minutes from the 1 s record.`;
      fw.replaceChildren();
      renderCurves(null);
      return;
    }
    $('fit-subtitle').textContent = `Fitted at ${hms(cal.fittedAt)} on ${cal.n.toLocaleString()} seconds in ${cal.windows} windows. Holdout: the newest ${cal.testWindows} window${cal.testWindows === 1 ? '' : 's'}, scored with parameters fitted on the older ${cal.trainWindows}. Refits every 2 minutes.`;
    const last = cal.ladder[cal.ladder.length - 1], first = cal.ladder[0];
    const b = cal.best;
    const bullets = [];
    bullets.push(['What they price', `YES ≈ ${b.nu ? `T${b.nu}` : 'N'}((F − K)/sd): the probability that the 60-print settlement average ends at or above the price to beat. F and sd follow the two regimes above.`]);
    bullets.push(['Which price they watch', b.lead < 0 ? `${SRC[b.src]}, with their quotes about ${-b.lead} s behind our feed: they refresh more slowly than the price moves.` : b.lead > 0 ? `${SRC[b.src]}, about ${b.lead} s ahead of our feed. Their quotes react to moves ${b.lead} s before our data shows them. That fits market makers on direct exchange feeds and the real-time index, and our BRTI arriving 1–2 s late through the gateway.` : `${SRC[b.src]}, with no measurable lead over our feed.`]);
    bullets.push(['How much uncertainty', b.vol === 'const' ? `A constant σ ≈ ${pct(b.sigma, 0)}, not a live realized vol.` : `σ ≈ ${b.mult.toFixed(2)} × the ${b.vol / 60}-minute EWMA of 1 s realized vol. ${b.mult > 1.05 ? `That is ${Math.round((b.mult - 1) * 100)}% more uncertainty than recent moves imply: a cushion for jumps and for being picked off by faster traders, which pulls prices toward 50¢.` : b.mult < 0.95 ? 'That is less uncertainty than recent moves imply: prices more decisive than realized vol justifies.' : 'Close to realized vol itself.'}`]);
    if (b.c > 0.05) bullets.push(['Index uncertainty', `About ${usd(b.c)} of uncertainty that doesn’t shrink with time. They don’t treat the index level as known exactly, so the last seconds stay less certain than pure diffusion implies.`]);
    if (b.nu) bullets.push(['Tails', `Student-t with ν = ${b.nu}: contracts far from the strike are priced less extreme than a normal would give. The market keeps a few cents for sudden moves.`]);
    if (Math.abs((b.multFinal ?? 1) - 1) > 0.03) bullets.push(['Final minute', `σ × ${b.multFinal.toFixed(2)} inside the final minute: ${b.multFinal > 1 ? 'more cautious once prints start counting, likely because each print still moves the outcome and fast traders have an edge there' : 'more decisive than the averaging math implies'}.`]);
    bullets.push(['How close we get', `On held-out windows: RMSE ${cents(last.holdout?.all.rmse, 2)} vs ${cents(first.holdout?.all.rmse, 2)} for the textbook digital, bias ${sCents(last.holdout?.all.bias)}, inside the bid–ask ${pct(last.holdout?.all.inside, 0)} of the time. In sample: RMSE ${cents(last.all.all.rmse, 2)}.`]);
    fw.replaceChildren(...bullets.map(([k, v]) => { const d = document.createElement('div'); const s = document.createElement('strong'); s.textContent = `${k}. `; d.append(s, v); return d; }));
    const hh = tbl.createTHead();
    const r1 = hh.insertRow();
    for (const [h, span] of [['', 2], ['All seconds (in sample)', 4], ['Regime 1', 1], ['Regime 2', 1], ['Holdout windows', 2]]) { const th = document.createElement('th'); th.textContent = h; th.colSpan = span; r1.appendChild(th); }
    const r2 = hh.insertRow();
    for (const h of ['Step', 'Fitted model', 'RMSE', 'Bias', 'MAE', 'In spread', 'RMSE', 'RMSE', 'RMSE', 'In spread']) { const th = document.createElement('th'); th.textContent = h; r2.appendChild(th); }
    const tb = tbl.createTBody();
    for (const r of cal.ladder) {
      const tr = tb.insertRow();
      const c0 = tr.insertCell();
      const nm = document.createElement('div'); nm.className = 'fit-step'; nm.textContent = LADDER_TEXT[r.key].label;
      const wh = document.createElement('div'); wh.className = 'fit-what'; wh.textContent = LADDER_TEXT[r.key].what;
      c0.append(nm, wh);
      const c1 = tr.insertCell(); c1.className = 'fit-spec'; c1.textContent = describeSpec(r.spec);
      for (const v of [cents(r.all.all.rmse, 2), sCents(r.all.all.bias), cents(r.all.all.mae, 2), pct(r.all.all.inside, 0), cents(r.all[1].rmse, 2), cents(r.all[2].rmse, 2), cents(r.holdout?.all.rmse, 2), pct(r.holdout?.all.inside, 0)]) tr.insertCell().textContent = v;
    }
    $('fit-note').textContent = `Each step keeps the previous ones and fits only its new ingredient by least squares on the market mid (two-sided quotes with spread ≤ 5¢; ${cal.n.toLocaleString()} s). The lead is searched over ${cal.minLead ?? 0}…+${cal.maxLead} s. A good replica gets RMSE down toward the tick size: a 1¢ spread leaves about 0.3¢ of unavoidable noise around the mid.`;
    renderCurves(b);
  }

  function renderCurves(spec) {
    const { fb } = getState();
    const F = fb.feats;
    const models = [['Our model', OURS, COLORS.ours], ...(spec ? [['Market-maker fit', spec, COLORS.mm]] : [])];
    const B = 10;
    const calSeries = [{ label: 'Perfect', color: 'var(--text-secondary)', line: true, dash: '4 3', width: 1, noMarkers: true, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }];
    const ttlSeries = [];
    const ttlModels = [['Textbook digital', TEXTBOOK, 'var(--text-secondary)', '2 3'], ...models.map((m) => [...m, null])];
    const bucketTTL = 20;
    for (const [label, sp, color, dash] of ttlModels) {
      const bins = Array.from({ length: B }, () => ({ sx: 0, sy: 0, n: 0 }));
      const tb = Array.from({ length: 300 / bucketTTL }, () => ({ se: 0, n: 0 }));
      for (let i = 0; i < F.length; i++) {
        const f = F[i];
        if (f.mid == null || f.ask - f.bid > 0.05) continue;
        const p = priceAt(i, sp);
        if (p == null) continue;
        const k = Math.min(B - 1, Math.floor(p * B));
        bins[k].sx += p; bins[k].sy += f.mid; bins[k].n++;
        const left = (f.we - f.t) / 1000;
        const j = Math.min(tb.length - 1, Math.floor((300 - left) / bucketTTL));
        if (j >= 0) { tb[j].se += (p - f.mid) ** 2; tb[j].n++; }
      }
      if (label !== 'Textbook digital') calSeries.push({ label, color, line: true, points: bins.map((bn, k) => (bn.n >= 5 ? { x: bn.sx / bn.n, y: bn.sy / bn.n, r: 4, meta: { lo: k / B, hi: (k + 1) / B, n: bn.n } } : null)).filter(Boolean) });
      ttlSeries.push({ label, color, dash, line: true, points: tb.map((bn, j) => (bn.n >= 10 ? { x: -(300 - (j + 0.5) * bucketTTL), y: Math.sqrt(bn.se / bn.n) * 100, r: 3.5, meta: { a: 300 - j * bucketTTL, b: 300 - (j + 1) * bucketTTL, n: bn.n } } : null)).filter(Boolean) });
    }
    const hasCal = calSeries.some((s, k) => k > 0 && s.points.length);
    xy.cal.render({ xDomain: [0, 1], yDomain: [0, 1], xTicks: [0, 0.25, 0.5, 0.75, 1], yTicks: [0, 0.25, 0.5, 0.75, 1], xLabel: 'Model price (bucket mean)', yLabel: 'Market mid', series: calSeries, emptyText: hasCal ? null : 'Waiting for data…' });
    const ymax = Math.max(1, ...ttlSeries.flatMap((s) => s.points.map((p) => p.y))) * 1.1;
    xy.ttl.render({ xDomain: [-300, 0], yDomain: [0, ymax], xTicks: [-300, -240, -180, -120, -60, 0], xLabel: 'Seconds left in the window', yLabel: 'RMSE vs mid (¢)', refs: [{ x: -60, label: 'final minute' }], series: ttlSeries, emptyText: ttlSeries.some((s) => s.points.length) ? null : 'Waiting for data…' });
  }

  return {
    render(range) {
      renderRegime();
      renderMarket(range);
      renderRegime1();
      renderFit();
    },
    renderRegime,
    calibrationChanged() { cache.clear(); renderFit(true); },
  };
}

function legend(color, text, dash, block) {
  const span = document.createElement('span');
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 18 10');
  svg.setAttribute('aria-hidden', 'true');
  const el = document.createElementNS(ns, block ? 'rect' : 'line');
  const attrs = block ? { x: 1, y: 1, width: 16, height: 8, rx: 2, fill: color } : { x1: 1, y1: 5, x2: 17, y2: 5, stroke: color, 'stroke-width': 2, 'stroke-linecap': 'round' };
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (dash) el.setAttribute('stroke-dasharray', dash);
  svg.appendChild(el);
  span.append(svg, text);
  return span;
}
