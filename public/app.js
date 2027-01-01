import { computeObservation, digitalCall, finalMinuteStats, modelFairValue, settlementTerms, trailingVols, SECONDS_PER_YEAR, SETTLE_AVG_SEC } from '/lib/bs.js';
import { TimeChart, niceTicks } from '/chart.js';
import { initSurfaceView } from '/surface-view.js';

// ------------------------------------------------------------ state
const S = {
  samples: [], // raw samples from the server, ascending t
  derived: [], // computed per sample for the current settings
  trail: [], // per-sample trailing 15-min vol of the selected spot
  windows: new Map(),
  rv: null,
  status: {},
  connected: false,
  settings: { range: 'window', source: 'brti', model: 'bs', yscale: 'robust', view: 'ts', finalSigma: 'tr15', ...JSON.parse(localStorage.getItem('iv-settings') || '{}') },
  hoverIdx: null,
};
const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------ formatting
const pct = (v, d = 1) => (v == null ? '–' : `${(v * 100).toFixed(d)}%`);
const cents = (v, d = 1) => (v == null ? '–' : `${(v * 100).toFixed(d)}¢`);
const signedCents = (v, d = 1) => (v == null ? '–' : `${v >= 0 ? '+' : '−'}${(Math.abs(v) * 100).toFixed(d)}¢`);
const usd = (v, d = 2) => (v == null ? '–' : `$${v.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })}`);
const signedUsd = (v) => (v == null ? '–' : `${v >= 0 ? '+' : '−'}$${Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const hms = (t) => new Date(t).toLocaleTimeString([], { hour12: false });
const hm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const mmss = (sec) => (sec == null ? '–' : `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`);
const SOURCE_LABEL = { adj: 'Coinbase + BRTI basis', cb: 'Coinbase mid', brti: 'BRTI' };
const STATUS_TEXT = {
  ok: 'ok',
  mismatch: 'No IV: the mid and spot disagree on direction (spot above K with Up below 50¢, or the reverse)',
  unattainable: 'No IV: spot is below K but Up is priced above the most Black-Scholes allows at this moneyness',
  boundary: 'No IV: the mid is at 0 or 1',
  'no-quote': 'No IV: one side of the book is empty',
  'no-strike': 'No IV: the price to beat is not published yet',
  'no-spot': 'No IV: no spot price from the selected source',
  expired: 'Window closed',
  'no-known-avg': 'No IV: not enough recorded final-minute prices for the averaging model',
};

// ------------------------------------------------------------ model
function spotFor(s, source) {
  if (source === 'brti') return { S: s.brti ?? null, used: 'brti' };
  if (source === 'adj' && s.adj != null) return { S: s.adj, used: 'adj' };
  return { S: s.cb ?? null, used: 'cb' };
}

// mean of the recorded spot over [T-60s, t) within this window, or null
// without enough coverage (backfill's 1-minute points never qualify)
const knownAvgCache = new Map();
function knownAvgFor(i, source) {
  const ck = `${i}|${source}`;
  if (knownAvgCache.has(ck)) return knownAvgCache.get(ck);
  const s = S.samples[i];
  const from = s.we - SETTLE_AVG_SEC * 1000;
  let sum = 0, n = 0;
  for (let j = i - 1; j >= 0 && S.samples[j].slug === s.slug && S.samples[j].t >= from; j--) {
    const v = spotFor(S.samples[j], source).S;
    if (v != null) { sum += v; n++; }
  }
  const need = (s.t - from) / 1000;
  const avg = n >= Math.max(1, need * 0.8) ? sum / n : null;
  knownAvgCache.set(ck, avg);
  return avg;
}

function derive(i) {
  const s = S.samples[i];
  const { source, model } = S.settings;
  const sp = spotFor(s, source);
  let knownAvg = null;
  const nowSec = s.t / 1000, endSec = s.we / 1000;
  if (model === 'avg' && endSec - nowSec < SETTLE_AVG_SEC) knownAvg = knownAvgFor(i, source);
  const o = computeObservation({ bid: s.bid, ask: s.ask, S: sp.S, K: s.K, nowSec, endSec, model, knownAvg });
  return { ...o, S: sp.S, used: sp.used, tau: endSec - nowSec };
}

function recomputeAll() {
  knownAvgCache.clear();
  S.derived = S.samples.map((_, i) => derive(i));
  S.trail = trailingVols(
    S.samples.map((s) => s.t),
    S.samples.map((s) => spotFor(s, S.settings.source).S),
  );
}

// trailing vol for one appended index (older indices never change under appends)
function extendTrail(i) {
  const t1 = S.samples[i].t;
  const times = [], vals = [];
  for (let j = i; j >= 0 && S.samples[j].t > t1 - 15 * 60 * 1000; j--) {
    const v = spotFor(S.samples[j], S.settings.source).S;
    if (v > 0) { times.push(S.samples[j].t); vals.push(v); }
  }
  times.reverse();
  vals.reverse();
  const r = trailingVols(times, vals);
  return r.length ? r[r.length - 1] : null;
}

// ------------------------------------------------------------ model fair value
// σ for the model pods and graphs. The server-RV options apply the current
// value across all of history (a what-if); 'tr15' and 'iv' use each point's
// own trailing vol / mid IV ('iv' reproduces the mid whenever the IV model
// itself averages).
function modelSigmaAt(i) {
  const which = S.settings.finalSigma || 'tr15';
  if (which === 'rv15') return S.rv?.rv15m ?? null;
  if (which === 'rv60') return S.rv?.rv60m ?? null;
  if (which === 'iv') return S.derived[i]?.iv ?? null;
  return S.trail?.[i] ?? null;
}
function sigmaLabel() {
  const which = S.settings.finalSigma || 'tr15';
  if (which === 'rv15') return '15-minute realized vol';
  if (which === 'rv60') return '1-hour realized vol';
  if (which === 'iv') return 'mid IV';
  return 'trailing 15-min vol';
}
function sigmaMissingHint() {
  if (S.settings.finalSigma === 'iv') return 'No implied vol at the current quote — try a realized-vol source.';
  if (S.settings.finalSigma === 'tr15') return 'Trailing vol is still warming up — needs a minute of prints.';
  return 'Realized vol is still loading.';
}

// averaging-aware digital in both regimes; null without σ/spot/strike or
// without 1-second prints inside the final minute
function modelValue(i) {
  const s = S.samples[i], d = S.derived[i];
  const sigma = modelSigmaAt(i);
  if (!(sigma > 0) || d.S == null || !(s.K > 0)) return null;
  const nowSec = s.t / 1000, endSec = s.we / 1000;
  if (!(endSec - nowSec > 0)) return null;
  let knownAvg = null;
  if (endSec - nowSec < SETTLE_AVG_SEC) {
    if (s.src !== 'live') return null;
    knownAvg = knownAvgFor(i, S.settings.source);
    if (knownAvg == null) return null;
  }
  return modelFairValue({ S: d.S, K: s.K, sigmaAnn: sigma, nowSec, endSec, knownAvg }).price;
}
const devValue = (i) => {
  const m = modelValue(i), mid = S.derived[i]?.mid;
  return m == null || mid == null ? null : m - mid;
};

// ------------------------------------------------------------ data loading
function mergeSamples(list) {
  if (!list.length) return;
  const seen = new Set(S.samples.map((s) => s.t));
  let appended = true;
  for (const s of list) {
    if (seen.has(s.t)) continue;
    if (S.samples.length && s.t < S.samples[S.samples.length - 1].t) appended = false;
    S.samples.push(s);
  }
  if (!appended) S.samples.sort((a, b) => a.t - b.t);
  recomputeAll();
}

async function loadState() {
  const r = await fetch('/api/state');
  const j = await r.json();
  S.samples = j.samples;
  S.windows = new Map(j.windows.map((w) => [w.slug, w]));
  S.rv = j.rv;
  S.status = j.status;
  S.clockSkew = Date.now() - j.now;
  recomputeAll();
  renderAll();
}

function connect() {
  const es = new EventSource('/api/stream');
  es.onopen = () => { S.connected = true; renderConn(); };
  es.onerror = () => { S.connected = false; renderConn(); };
  es.addEventListener('sample', (e) => {
    const s = JSON.parse(e.data);
    const last = S.samples[S.samples.length - 1];
    if (last && s.t <= last.t) return mergeSamples([s]), scheduleRender();
    S.samples.push(s);
    S.derived.push(derive(S.samples.length - 1));
    S.trail.push(extendTrail(S.samples.length - 1));
    scheduleRender();
  });
  es.addEventListener('window', (e) => { const w = JSON.parse(e.data); S.windows.set(w.slug, w); scheduleRender(); });
  es.addEventListener('rv', (e) => { S.rv = JSON.parse(e.data); scheduleRender(); });
  es.addEventListener('status', (e) => { S.status = JSON.parse(e.data); renderConn(); });
  es.addEventListener('reload', () => loadState());
  es.addEventListener('surface', (e) => surfaceView.setSnapshot(JSON.parse(e.data)));
}

let raf = 0;
function scheduleRender() {
  if (raf) return;
  raf = requestAnimationFrame(() => { raf = 0; renderAll(); });
}

// ------------------------------------------------------------ view range
function viewRange() {
  const now = Date.now() - (S.clockSkew || 0);
  const last = S.samples[S.samples.length - 1];
  switch (S.settings.range) {
    case 'window': {
      const live = [...S.samples].reverse().find((s) => s.src === 'live') || last;
      if (live) return [live.ws, live.we];
      const ws = Math.floor(now / 300000) * 300000;
      return [ws, ws + 300000];
    }
    case '15m': return [now - 15 * 60000, now];
    case '1h': return [now - 60 * 60000, now];
    default: return [S.samples.length ? Math.min(S.samples[0].t, now - 15 * 60000) : now - 3600000, now];
  }
}

function lowerBound(t) {
  let lo = 0, hi = S.samples.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (S.samples[mid].t < t) lo = mid + 1; else hi = mid; }
  return lo;
}

function visibleIdx([a, b]) {
  return [lowerBound(a), lowerBound(b + 1)];
}

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];

// split a series into contiguous segments: break at window changes and data gaps
function buildSeries(i0, i1, getY, { src = 'live', maxGapMs = 3500 } = {}) {
  const segs = [];
  let cur = [];
  let prev = null;
  for (let i = i0; i < i1; i++) {
    const s = S.samples[i];
    if (s.src !== src) continue;
    const y = getY(i);
    const brk = !prev || prev.slug !== s.slug || s.t - prev.t > maxGapMs || y == null;
    if (brk && cur.length) { segs.push(cur); cur = []; }
    if (y != null) cur.push(Array.isArray(y) ? [s.t, ...y] : [s.t, y]);
    prev = s;
  }
  if (cur.length) segs.push(cur);
  return segs;
}

// ------------------------------------------------------------ charts
const tooltip = $('tooltip');
const charts = {};
function makeCharts() {
  const common = { onHover, onLeave, onKey };
  charts.iv = new TimeChart($('c-iv'), { ...common, height: 280, label: 'Implied volatility over time', yFormat: (v) => `${Math.round(v * 100)}%` });
  charts.mid = new TimeChart($('c-mid'), { ...common, height: 180, label: 'Up contract mid price over time', yFormat: (v) => `${Math.round(v * 100)}¢` });
  charts.mny = new TimeChart($('c-mny'), {
    ...common, height: 180, label: 'Spot minus price to beat over time',
    yFormat: (v) => `${v < 0 ? '−' : v > 0 ? '+' : ''}$${Math.abs(v) >= 1000 ? `${(Math.abs(v) / 1000).toFixed(1)}K` : Math.abs(v).toFixed(Math.abs(v) < 10 && v % 1 ? 1 : 0)}`,
  });
  charts.model = new TimeChart($('c-model'), { ...common, height: 180, label: 'Model fair value versus market mid over time', yFormat: (v) => `${Math.round(v * 100)}¢` });
  charts.dev = new TimeChart($('c-dev'), {
    ...common, height: 140, label: 'Model minus market deviation over time',
    yFormat: (v) => `${v < 0 ? '−' : '+'}${Math.abs(v * 100).toFixed(Math.abs(v * 100) < 10 && v % 1 ? 1 : 0)}¢`,
  });
}

function renderCharts() {
  const range = viewRange();
  const [i0, i1] = visibleIdx(range);
  const D = S.derived;
  const xMin = range[0], xMax = range[1];

  // --- IV
  const ivVals = [];
  const rug = [];
  for (let i = i0; i < i1; i++) {
    const d = D[i];
    if (d.iv != null) ivVals.push(d.iv);
    else if (['mismatch', 'unattainable', 'boundary'].includes(d.status)) rug.push(S.samples[i].t);
  }
  ivVals.sort((a, b) => a - b);
  let yDomain = [0, 1];
  let clipped = 0;
  if (ivVals.length) {
    let lo, hi;
    if (S.settings.yscale === 'robust') { lo = quantile(ivVals, 0.02); hi = quantile(ivVals, 0.98); }
    else { lo = ivVals[0]; hi = ivVals[ivVals.length - 1]; }
    if (S.rv?.rv60m) { lo = Math.min(lo, S.rv.rv60m); hi = Math.max(hi, S.rv.rv60m); }
    const pad = Math.max((hi - lo) * 0.15, 0.02);
    yDomain = [Math.max(0, lo - pad), hi + pad];
    clipped = ivVals.filter((v) => v < yDomain[0] || v > yDomain[1]).length;
  }
  const liveIv = buildSeries(i0, i1, (i) => D[i].iv);
  const bands = buildSeries(i0, i1, (i) => (D[i].ivLo != null && D[i].iv != null ? [Math.max(D[i].ivLo, yDomain[0] - 1), Math.min(D[i].ivHi, yDomain[1] * 3)] : null));
  const bfIv = buildSeries(i0, i1, (i) => D[i].iv, { src: 'backfill', maxGapMs: 61000 });
  const lastOk = lastIndexWhere(i0, i1, (i) => D[i].iv != null && S.samples[i].src === 'live');
  charts.iv.render({
    xMin, xMax, yDomain,
    lines: liveIv,
    thinLines: bfIv,
    dots: bfIv.flat(),
    bands,
    refs: S.rv?.rv60m ? [{ y: S.rv.rv60m, label: `RV ${pct(S.rv.rv60m, 0)}` }] : [],
    rug,
    endLabel: lastOk >= 0 && S.settings.range !== 'all' ? { t: S.samples[lastOk].t, v: D[lastOk].iv, text: pct(D[lastOk].iv) } : null,
    emptyText: ivVals.length ? null : i1 > i0 ? 'No Black-Scholes-consistent IV in this range yet' : 'Waiting for data…',
  });
  $('iv-clip').textContent = clipped ? `${clipped} point${clipped > 1 ? 's' : ''} beyond the robust axis (switch IV axis to Full to see them)` : '';

  // --- mid
  const mids = buildSeries(i0, i1, (i) => D[i].mid);
  const midBand = buildSeries(i0, i1, (i) => (D[i].mid != null ? [S.samples[i].bid, S.samples[i].ask] : null));
  const bfMid = buildSeries(i0, i1, (i) => D[i].mid, { src: 'backfill', maxGapMs: 61000 });
  const lastMid = lastIndexWhere(i0, i1, (i) => D[i].mid != null && S.samples[i].src === 'live');
  charts.mid.render({
    xMin, xMax, yDomain: [0, 1], yTicks: [0, 0.25, 0.5, 0.75, 1],
    lines: mids, thinLines: bfMid, dots: bfMid.flat(), bands: midBand,
    refs: [{ y: 0.5, label: '50¢' }],
    endLabel: lastMid >= 0 && S.settings.range !== 'all' ? { t: S.samples[lastMid].t, v: D[lastMid].mid, text: cents(D[lastMid].mid) } : null,
    emptyText: i1 > i0 ? null : 'Waiting for data…',
  });

  // --- moneyness
  const mnyOf = (i) => (D[i].S != null && S.samples[i].K != null ? D[i].S - S.samples[i].K : null);
  const mVals = [];
  for (let i = i0; i < i1; i++) { const v = mnyOf(i); if (v != null) mVals.push(v); }
  let mDom = [-50, 50];
  if (mVals.length) {
    const lo = Math.min(0, ...mVals), hi = Math.max(0, ...mVals);
    const pad = Math.max((hi - lo) * 0.12, 5);
    mDom = [lo - pad, hi + pad];
  }
  const mny = buildSeries(i0, i1, mnyOf);
  const bfMny = buildSeries(i0, i1, mnyOf, { src: 'backfill', maxGapMs: 61000 });
  const lastM = lastIndexWhere(i0, i1, (i) => mnyOf(i) != null && S.samples[i].src === 'live');
  charts.mny.render({
    xMin, xMax, yDomain: mDom, yTicks: niceTicks(mDom[0], mDom[1], 5),
    lines: mny, thinLines: bfMny, dots: bfMny.flat(),
    refs: [{ y: 0, label: 'K' }],
    endLabel: lastM >= 0 && S.settings.range !== 'all' ? { t: S.samples[lastM].t, v: mnyOf(lastM), text: signedUsd(mnyOf(lastM)) } : null,
    emptyText: i1 > i0 ? null : 'Waiting for data…',
  });
  $('mny-subtitle').textContent = `S − K in dollars; S = ${SOURCE_LABEL[S.settings.source]}${S.settings.source === 'adj' ? ' (raw Coinbase until basis data exist)' : ''}`;

  // --- model vs market
  const mkMids = buildSeries(i0, i1, (i) => D[i].mid);
  const models = buildSeries(i0, i1, modelValue);
  const bfMkMids = buildSeries(i0, i1, (i) => D[i].mid, { src: 'backfill', maxGapMs: 61000 });
  const bfModels = buildSeries(i0, i1, modelValue, { src: 'backfill', maxGapMs: 61000 });
  const lastMo = lastIndexWhere(i0, i1, (i) => modelValue(i) != null && S.samples[i].src === 'live');
  charts.model.render({
    xMin, xMax, yDomain: [0, 1], yTicks: [0, 0.25, 0.5, 0.75, 1],
    lines: mkMids, lines2: models, thinLines: bfMkMids, thinLines2: bfModels,
    dots: bfMkMids.flat(), dots2: bfModels.flat(),
    refs: [{ y: 0.5, label: '50¢' }],
    endLabel: lastMo >= 0 && S.settings.range !== 'all' ? { t: S.samples[lastMo].t, v: modelValue(lastMo), text: cents(modelValue(lastMo)) } : null,
    emptyText: i1 > i0 ? null : 'Waiting for data…',
  });

  // --- deviation
  const devs = buildSeries(i0, i1, devValue);
  const bfDevs = buildSeries(i0, i1, devValue, { src: 'backfill', maxGapMs: 61000 });
  let dMax = 0, ae = 0, an = 0;
  for (let i = i0; i < i1; i++) {
    const v = devValue(i);
    if (v == null) continue;
    dMax = Math.max(dMax, Math.abs(v));
    if (S.samples[i].src === 'live') { ae += Math.abs(v); an++; }
  }
  const dDom = [-Math.max(0.005, dMax * 1.15), Math.max(0.005, dMax * 1.15)];
  charts.dev.render({
    xMin, xMax, yDomain: dDom, yTicks: niceTicks(dDom[0], dDom[1], 4),
    lines: devs, thinLines: bfDevs, dots: bfDevs.flat(),
    refs: [{ y: 0, label: 'even' }],
    emptyText: i1 > i0 ? null : 'Waiting for data…',
  });
  const li = latestLiveIdx();
  const sigNow = li >= 0 ? modelSigmaAt(li) : null;
  const perPt = S.settings.finalSigma === 'iv' ? 'per-point mid IV' : S.settings.finalSigma === 'tr15' ? 'per-point trailing vol' : 'current σ across history';
  $('model-subtitle').textContent = `Orange = averaging-aware digital at σ = ${pct(sigNow)} (${sigmaLabel()}; ${perPt})`;
  $('dev-subtitle').textContent = an ? `Mean |deviation| over ${an} live points in range: ${(ae / an * 100).toFixed(1)}¢` : 'No live model values in range';
  if (S.hoverIdx != null) showHover(S.hoverIdx, S.hoverChart);
}

function lastIndexWhere(i0, i1, pred) {
  for (let i = i1 - 1; i >= i0; i--) if (pred(i)) return i;
  return -1;
}

// ------------------------------------------------------------ hover
function nearestIdx(t) {
  const [i0, i1] = visibleIdx(viewRange());
  if (i1 <= i0) return null;
  let i = Math.min(Math.max(lowerBound(t), i0), i1 - 1);
  if (i > i0 && Math.abs(S.samples[i - 1].t - t) < Math.abs(S.samples[i].t - t)) i--;
  return i;
}

function onHover(t, chart) {
  const i = nearestIdx(t);
  if (i == null) return onLeave();
  S.hoverIdx = i;
  S.hoverChart = chart;
  showHover(i, chart);
}
function onLeave() {
  S.hoverIdx = null;
  tooltip.style.display = 'none';
  Object.values(charts).forEach((c) => c.hideCrosshair());
}
function onKey(e, chart) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape'].includes(e.key)) return;
  e.preventDefault();
  if (e.key === 'Escape') return onLeave();
  const [i0, i1] = visibleIdx(viewRange());
  if (i1 <= i0) return;
  let i = S.hoverIdx ?? i1 - 1;
  const step = e.shiftKey ? 60 : 1;
  if (e.key === 'ArrowLeft') i = Math.max(i0, i - step);
  if (e.key === 'ArrowRight') i = Math.min(i1 - 1, i + step);
  if (e.key === 'Home') i = i0;
  if (e.key === 'End') i = i1 - 1;
  S.hoverIdx = i;
  S.hoverChart = chart;
  showHover(i, chart);
}

function showHover(i, chart) {
  const s = S.samples[i], d = S.derived[i];
  if (!s || !d) return;
  const mny = d.S != null && s.K != null ? d.S - s.K : null;
  const mv = modelValue(i);
  const pos = {
    iv: charts.iv.showCrosshair(s.t, d.iv),
    mid: charts.mid.showCrosshair(s.t, d.mid),
    mny: charts.mny.showCrosshair(s.t, mny),
    model: charts.model.showCrosshair(s.t, mv),
    dev: charts.dev.showCrosshair(s.t, mv != null && d.mid != null ? mv - d.mid : null),
  };
  const key = Object.keys(charts).find((k) => charts[k] === chart) || 'iv';
  tooltip.replaceChildren();
  const head = document.createElement('div');
  head.className = 't-head';
  head.textContent = `${hms(s.t)} · window ${hm(s.ws)}–${hm(s.we)} · ${mmss(Math.max(0, d.tau))} left${s.src === 'backfill' ? ' · backfill (1 min)' : ''}`;
  tooltip.appendChild(head);
  const row = (v, k, keyed = false, keyCls = '') => {
    const r = document.createElement('div');
    r.className = 'row';
    const kk = document.createElement('span');
    kk.className = keyed ? `key ${keyCls}`.trim() : 'key none';
    const vv = document.createElement('span');
    vv.className = 'v';
    vv.textContent = v;
    const ll = document.createElement('span');
    ll.className = 'k';
    ll.textContent = k;
    r.append(kk, vv, ll);
    tooltip.appendChild(r);
  };
  row(pct(d.iv), 'Implied vol (mid)', true);
  row(d.ivLo != null ? `${pct(d.ivLo)} – ${pct(d.ivHi)}` : '–', 'IV at bid / ask');
  row(cents(d.mid), 'Up mid', true);
  row(`${cents(s.bid, 0)} / ${cents(s.ask, 0)}`, 'Bid / ask');
  row(cents(mv), 'Model fair value', true, 's2');
  row(mv != null && d.mid != null ? signedCents(mv - d.mid) : '–', 'Model − mid');
  row(usd(d.S), `Spot (${SOURCE_LABEL[d.used]})`);
  row(usd(s.K), 'Price to beat (K)');
  row(signedUsd(mny), 'S − K', true);
  if (S.settings.model === 'avg' && d.tauEffSec != null) row(`${d.tauEffSec.toFixed(1)} s`, 'Effective τ');
  if (d.status !== 'ok') {
    const w = document.createElement('div');
    w.className = 'warn';
    w.textContent = STATUS_TEXT[d.status] || d.status;
    tooltip.appendChild(w);
  }
  // position inside the hovered card
  const card = chart.container.closest('.card');
  const p = pos[key];
  const cardRect = card.getBoundingClientRect();
  const chartRect = chart.container.getBoundingClientRect();
  card.appendChild(tooltip);
  tooltip.style.display = 'block';
  const tw = tooltip.offsetWidth, th = tooltip.offsetHeight;
  let left = chartRect.left - cardRect.left + p.px + 14;
  if (left + tw > cardRect.width - 8) left = chartRect.left - cardRect.left + p.px - tw - 14;
  let top = chartRect.top - cardRect.top + p.py - th / 2;
  top = Math.max(4, Math.min(top, cardRect.height - th - 4));
  tooltip.style.left = `${Math.max(4, left)}px`;
  tooltip.style.top = `${top}px`;
}

// ------------------------------------------------------------ tiles
function renderTiles() {
  const n = S.samples.length;
  let i = n - 1;
  while (i >= 0 && S.samples[i].src !== 'live') i--;
  const now = Date.now() - (S.clockSkew || 0);
  if (i < 0) {
    $('t-iv').textContent = '–';
    $('t-iv-sub').textContent = 'Waiting for the first live quote…';
    return;
  }
  const s = S.samples[i], d = S.derived[i];
  const stale = now - s.t > 10000;
  $('t-iv').textContent = pct(d.iv);
  $('t-iv-sub').replaceChildren();
  if (d.ivLo != null) {
    const st = document.createElement('strong');
    st.textContent = `${pct(d.ivLo)} – ${pct(d.ivHi)}`;
    $('t-iv-sub').append('Bid–ask range ', st, ` · ${S.settings.model === 'avg' ? 'with settlement averaging' : 'textbook digital'}`);
  } else {
    $('t-iv-sub').textContent = S.settings.model === 'avg' ? 'With settlement averaging' : 'Textbook Black-Scholes digital';
  }
  if (stale) $('t-iv-sub').textContent = `Live data is stale: last quote at ${hms(s.t)}`;
  const note = $('t-iv-note');
  if (d.status !== 'ok') {
    note.hidden = false;
    note.replaceChildren(infoIcon(), document.createTextNode(STATUS_TEXT[d.status] || d.status));
  } else note.hidden = true;

  $('t-mid').textContent = cents(d.mid);
  $('t-mid-sub').textContent = `Bid ${cents(s.bid, 0)} · ask ${cents(s.ask, 0)}`;

  $('t-spot').textContent = usd(d.S);
  const mny = d.S != null && s.K != null ? d.S - s.K : null;
  $('t-spot-sub').replaceChildren();
  const sp = document.createElement('strong');
  sp.textContent = signedUsd(mny);
  $('t-spot-sub').append(sp, ` vs K ${usd(s.K)}`);
  $('t-spot-sub').title = `S from ${SOURCE_LABEL[d.used]}${s.basis != null ? `; BRTI − Coinbase basis ${signedUsd(s.basis)}` : ''}`;

  const left = Math.max(0, (s.we - now) / 1000);
  $('t-tau').textContent = mmss(left);
  const w = S.windows.get(s.slug);
  $('t-tau-sub').textContent = `Window ${hm(s.ws)}–${hm(s.we)}${w?.K == null ? ' · K pending' : ''}`;

  if (S.rv) {
    $('t-rv').textContent = pct(S.rv.rv60m);
    $('t-rv-sub').textContent = `Last hour · 15 min: ${pct(S.rv.rv15m)}`;
  }
}

// ------------------------------------------------------------ final-minute settlement math
function latestLiveIdx() {
  for (let i = S.samples.length - 1; i >= 0; i--) if (S.samples[i].src === 'live') return i;
  return -1;
}

const fmtZ = (z) => (!Number.isFinite(z) ? (z > 0 ? '+∞' : '−∞') : `${z >= 0 ? '+' : ''}${z.toFixed(2)}`);

// ------------------------------------------------------------ regime banner
function currentRegime() {
  const i = latestLiveIdx();
  if (i < 0) return { regime: null, i: -1 };
  const s = S.samples[i];
  const now = Date.now() - (S.clockSkew || 0);
  if (now - s.t > 10000) return { regime: null, i, stale: true };
  const tauWall = (s.we - now) / 1000;
  if (tauWall <= 0) return { regime: null, i, closed: true };
  return { regime: tauWall >= SETTLE_AVG_SEC ? 'pre' : 'final', i, tauWall };
}

function renderRegime() {
  const bar = $('regime');
  const { regime, tauWall } = currentRegime();
  const setPill = (id, on) => {
    const p = $(id);
    p.textContent = on ? 'ACTIVE' : 'STANDBY';
    p.className = `pill ${on ? 'on' : 'off'}`;
  };
  $('card-early').classList.toggle('dimmed', regime != null && regime !== 'pre');
  $('card-final').classList.toggle('dimmed', regime != null && regime !== 'final');
  bar.replaceChildren();
  if (regime == null) {
    bar.className = 'regime idle';
    const dot = document.createElement('span');
    dot.className = 'dot';
    bar.append(dot, document.createTextNode('No live window'));
    setPill('pill-early', false);
    setPill('pill-final', false);
    return;
  }
  bar.className = `regime ${regime}`;
  const dot = document.createElement('span');
  dot.className = 'dot';
  const name = regime === 'pre' ? `FIRST 4 MINUTES · τ = ${mmss(tauWall)}` : `FINAL MINUTE · ${Math.max(1, Math.ceil(tauWall))} s left`;
  const calc = document.createElement('span');
  calc.className = 'calc';
  calc.textContent = regime === 'pre'
    ? 'using: digital on spot, F = S, τ_eff = τ − 40 s'
    : 'using: digital on partial average, F = (known·E + S·L)/60, τ_eff = f²L/3';
  bar.append(dot, document.createTextNode(name), calc);
  setPill('pill-early', regime === 'pre');
  setPill('pill-final', regime === 'final');
}

// ------------------------------------------------------------ first-4-minutes math
function renderEarly() {
  const grid = $('early-grid'), how = $('early-how'), idle = $('early-idle'), steps = $('early-steps'), formula = $('early-formula');
  const showIdle = (msg) => { grid.hidden = true; how.hidden = true; formula.hidden = true; idle.textContent = msg; };
  const { regime, i, tauWall } = currentRegime();
  if (i < 0) return showIdle('Waiting for the first live quote…');
  const s = S.samples[i], d = S.derived[i];
  const now = Date.now() - (S.clockSkew || 0);
  if (now - s.t > 10000) return showIdle(`Live data is stale: last quote at ${hms(s.t)}.`);
  if (regime === 'final') return showIdle('In the final minute — the Final-minute YES price card below is active.');
  if (regime == null) return showIdle('Window closed.');
  if (s.K == null) return showIdle('The price to beat is not published yet.');
  if (d.S == null) return showIdle(`No spot price from ${SOURCE_LABEL[d.used]}.`);
  if (d.mid == null) return showIdle('One side of the book is empty.');
  const sigma = modelSigmaAt(i), label = sigmaLabel();
  if (!(sigma > 0)) return showIdle(sigmaMissingHint());
  const tau = (s.we - s.t) / 1000;
  const r = modelFairValue({ S: d.S, K: s.K, sigmaAnn: sigma, nowSec: s.t / 1000, endSec: s.we / 1000, knownAvg: null });
  if (r.price == null) return showIdle('Not enough data for the model calculation.');
  const plain = digitalCall(d.S, s.K, sigma, tau);
  // trailing 60 s mean of the selected spot within this window
  let sum = 0, n = 0;
  for (let j = i; j >= 0 && S.samples[j].t > s.t - 60000; j--) {
    if (S.samples[j].slug !== s.slug) continue;
    const v = spotFor(S.samples[j], S.settings.source).S;
    if (v != null) { sum += v; n++; }
  }
  const avg60 = n ? sum / n : null;
  const dev = r.price - d.mid;
  const spread = s.ask - s.bid;

  grid.hidden = false;
  how.hidden = false;
  formula.hidden = false;
  idle.textContent = '';
  $('early-subtitle').textContent = `Window ${hm(s.ws)}–${hm(s.we)} · τ = ${mmss(tauWall)} · K ${usd(s.K)} · S ${usd(d.S)} (${SOURCE_LABEL[d.used]})`;
  $('e-prob').textContent = cents(r.price);
  $('e-prob-sub').textContent = `σ = ${pct(sigma)} (${label}) · τ_eff = ${r.tauEffSec.toFixed(0)} s`;
  $('e-spot').textContent = usd(d.S);
  $('e-spot-sub').textContent = `${signedUsd(d.S - s.K)} vs K`;
  $('e-avg').textContent = usd(avg60);
  $('e-avg-sub').textContent = avg60 == null ? 'no prints in the last 60 s' : `${n} prints · ${signedUsd(avg60 - s.K)} vs K`;
  $('e-plain').textContent = cents(plain);
  $('e-plain-sub').textContent = `gap vs model ${signedCents(plain - r.price)}`;
  $('e-mkt').textContent = `${cents(s.bid, 0)} / ${cents(d.mid)} / ${cents(s.ask, 0)}`;
  $('e-mkt-sub').textContent = 'bid / mid / ask';
  $('e-dev').textContent = signedCents(dev);
  $('e-dev-sub').textContent = `model − mid · ${Math.abs(dev) <= spread / 2 ? 'inside the spread' : 'outside the spread'}`;
  const sTot = sigma * Math.sqrt(r.tauEffSec / SECONDS_PER_YEAR);
  formula.textContent = `P = N(d₂), d₂ = [ln(F/K) − s²/2]/s · F = S = ${usd(d.S)} · s = ${sTot.toFixed(5)} · P = ${cents(r.price)}`;

  steps.replaceChildren();
  const ol = document.createElement('ol');
  const li = (html) => { const el = document.createElement('li'); el.innerHTML = html; ol.appendChild(el); };
  const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  li(`Settlement is the mean of 60 prints starting <code>${esc(mmss(Math.max(0, tau - 60)))}</code> from now. None are observed, so there is no known part: the whole average is a bet on future spot.`);
  li(`With the rate at zero, every future print has expectation <code>S = ${esc(usd(d.S))}</code>, so the average does too (iterated expectations). The forward is therefore <code>F = S</code> — exactly the forward of a plain digital.`);
  li(`Averaging only trims variance: the mean of a 60 s path carries variance <code>60/3</code>, so <code>τ_eff = (T−60−t) + 20 = ${esc(r.tauEffSec.toFixed(0))} s</code> instead of <code>τ = ${esc(tau.toFixed(0))} s</code>. Same N(d₂) formula, slightly shrunk clock.`);
  li(`Plain digital at τ: <code>${esc(cents(plain))}</code>. Averaged at τ_eff: <code>${esc(cents(r.price))}</code>. Gap <code>${esc(signedCents(plain - r.price))}</code> — near the money the two agree to a fraction of a cent; the gap widens when spot sits away from K.`);
  li(`Makers quote <code>${esc(cents(s.bid, 0))}–${esc(cents(s.ask, 0))}</code> (mid <code>${esc(cents(d.mid))}</code>); the model deviates <code>${esc(signedCents(dev))}</code> at σ = <code>${esc(pct(sigma))}</code> (${esc(label)}). Makers' own IV at this quote is <code>${esc(pct(d.iv))}</code>.`);
  steps.appendChild(ol);
}

function renderFinalMinute() {
  const grid = $('final-grid'), how = $('final-how'), idle = $('final-idle'), steps = $('final-steps'), formula = $('final-formula');
  const showIdle = (msg) => { grid.hidden = true; how.hidden = true; formula.hidden = true; idle.textContent = msg; };
  const i = latestLiveIdx();
  if (i < 0) return showIdle('Waiting for the first live quote…');
  const s = S.samples[i], d = S.derived[i];
  const now = Date.now() - (S.clockSkew || 0);
  if (now - s.t > 10000) return showIdle(`Live data is stale: last quote at ${hms(s.t)}.`);
  const tauWall = (s.we - now) / 1000;
  if (tauWall > SETTLE_AVG_SEC) return showIdle(`The final minute starts in ${mmss(tauWall - SETTLE_AVG_SEC)} (window ${hm(s.ws)}–${hm(s.we)}). This section activates when τ ≤ 60 s.`);
  if (tauWall <= 0) {
    const w = S.windows.get(s.slug);
    const settleTxt = w?.settle != null ? ` Settlement ${usd(w.settle)} vs K ${usd(w.K ?? s.K)}: ${w.outcome ?? (w.settle >= (w.K ?? s.K) ? 'Up' : 'Down')}.` : '';
    return showIdle(`Window ${hm(s.ws)}–${hm(s.we)} is closed.${settleTxt}`);
  }
  if (s.K == null) return showIdle('The price to beat is not published yet.');
  if (d.S == null) return showIdle(`No spot price from ${SOURCE_LABEL[d.used]}.`);
  // mean of the recorded spot over [T-60s, now) within this window
  const from = s.we - SETTLE_AVG_SEC * 1000;
  let sum = 0, n = 0;
  for (let j = i; j >= 0 && S.samples[j].slug === s.slug && S.samples[j].t >= from; j--) {
    const v = spotFor(S.samples[j], S.settings.source).S;
    if (v != null) { sum += v; n++; }
  }
  const E = Math.min(SETTLE_AVG_SEC, Math.max(0, Math.round((now - from) / 1000)));
  const L = SETTLE_AVG_SEC - E;
  if (E > 0 && n === 0) return showIdle('Not enough recorded final-minute prints for the averaging math yet.');
  const knownAvg = n ? sum / n : null;
  const sigma = modelSigmaAt(i), label = sigmaLabel();
  if (!(sigma > 0)) return showIdle(sigmaMissingHint());
  const fm = finalMinuteStats({ knownAvg: E === 0 ? null : knownAvg, elapsedSec: E, K: s.K, S: d.S, sigmaAnn: sigma });
  if (!fm) return showIdle('Not enough data for the final-minute calculation.');
  // lognormal cross-check: the averaging model's price at the same σ
  let lnProb = null;
  if (E > 0 && L > 0) {
    const terms = settlementTerms({ S: d.S, nowSec: s.we / 1000 - L, endSec: s.we / 1000, model: 'avg', knownAvg });
    if (!terms.error) lnProb = digitalCall(terms.F, s.K, sigma, terms.tauEffSec);
  }

  grid.hidden = false;
  how.hidden = false;
  idle.textContent = '';
  $('final-subtitle').textContent = `Window ${hm(s.ws)}–${hm(s.we)} · ${L} s left · K ${usd(s.K)} · S ${usd(d.S)} (${SOURCE_LABEL[d.used]})`;

  $('f-prob').textContent = cents(fm.prob);
  $('f-prob-sub').textContent = `z = ${fmtZ(fm.z)}σ · σ = ${pct(sigma)} (${label}) · market ${cents(s.bid, 0)}–${cents(s.ask, 0)} (mid ${cents(d.mid)})`;
  $('f-pct').textContent = `${(fm.pctDetermined * 100).toFixed(1)}%`;
  const thin = E > 0 && n < Math.max(1, E * 0.8);
  $('f-pct-sub').textContent = `${E} of 60 prints in · mean ${usd(knownAvg)}${thin ? ` · only ${n} observed` : ''}`;
  if (L === 0) {
    $('f-need').textContent = 'Settled';
    $('f-need-sub').textContent = `average ${usd(knownAvg)} vs K ${usd(s.K)}`;
    $('f-vsK').textContent = '–';
    $('f-vsK-sub').textContent = 'no prints remain';
    $('f-vsS').textContent = '–';
    $('f-vsS-sub').textContent = 'no prints remain';
  } else {
    $('f-need').textContent = usd(fm.requiredRemainingAvg);
    $('f-need-sub').textContent = `each of the ${L} remaining must average ≥ this for YES`;
    const dirK = fm.neededVsStrike >= 0 ? 'above' : 'below';
    $('f-vsK').textContent = signedUsd(fm.neededVsStrike);
    $('f-vsK-sub').textContent = `per print ${dirK} K`;
    const dirS = fm.neededVsSpot >= 0 ? 'above' : 'below';
    $('f-vsS').textContent = signedUsd(fm.neededVsSpot);
    $('f-vsS-sub').textContent = `per print ${dirS} current spot`;
  }
  $('f-proj').textContent = usd(fm.projected);
  $('f-proj-sub').textContent = `cushion ${signedUsd(fm.cushion)} vs K`;
  formula.hidden = false;
  formula.textContent = L === 0
    ? `Settled: average ${usd(knownAvg)} vs K ${usd(s.K)} → YES = ${cents(fm.prob, 0)}`
    : `P = N(z), z = (proj − K)/sd = ${fmtZ(fm.z)} · P = ${cents(fm.prob)} · market mid ${cents(d.mid)}${lnProb != null ? ` · BS-avg check ${cents(lnProb)}` : ''}`;

  // worked calculation, with this second's numbers substituted
  steps.replaceChildren();
  const ol = document.createElement('ol');
  const li = (html) => { const el = document.createElement('li'); el.innerHTML = html; ol.appendChild(el); };
  const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  if (L === 0) {
    li(`All 60 prints are in. Settlement ≈ <code>${esc(usd(knownAvg))}</code> vs K <code>${esc(usd(s.K))}</code>, so YES is worth <code>${esc(cents(fm.prob, 0))}</code>.`);
  } else {
    li(`Settlement is the mean of 60 prints. <code>${E}</code> are known (mean <code>${esc(usd(knownAvg))}</code>, sum <code>${esc(usd(knownAvg * E, 0))}</code>), <code>${L}</code> remain, so <code>${(fm.pctDetermined * 100).toFixed(1)}%</code> of the average is fixed.`);
    li(`YES needs a 60-print mean ≥ K = <code>${esc(usd(s.K))}</code>, so the remaining prints must average ≥ <code>(60·K − known sum)/${L} = ${esc(usd(fm.requiredRemainingAvg))}</code>. That is <code>${esc(signedUsd(fm.neededVsStrike))}</code> per print vs the strike, or <code>${esc(signedUsd(fm.neededVsSpot))}</code> per print vs current spot <code>${esc(usd(d.S))}</code>.`);
    li(`If the remaining prints hold at spot, settlement projects to <code>(${esc(usd(knownAvg * E, 0))} + ${L}·${esc(usd(d.S))})/60 = ${esc(usd(fm.projected))}</code>, a cushion of <code>${esc(signedUsd(fm.cushion))}</code> vs K.`);
    const perSec = (d.S * sigma) / Math.sqrt(31536000);
    li(`Odds assume the remaining prints random-walk with σ = <code>${esc(pct(sigma))}</code> (${esc(label)}): per-second vol is <code>S·σ/√year = ${esc(usd(perSec, 4))}</code>. A Brownian mean over ${L} s has variance L/3, so the remaining mean's stdev is <code>${esc(usd(perSec, 4))}·√(${L}/3) = ${esc(usd(fm.sdRemainingAvg))}</code> and the settlement's stdev is <code>(${L}/60)·that = ${esc(usd(fm.sdTotal))}</code>.`);
    li(`z = (projected − K)/stdev = <code>${esc(usd(fm.cushion))}/${esc(usd(fm.sdTotal))} = ${esc(fmtZ(fm.z))}</code>, so P(settlement ≥ K) = N(z) = <code>${esc(cents(fm.prob))}</code>. Market mid is <code>${esc(cents(d.mid))}</code>${lnProb != null ? `; the Black-Scholes averaging model at the same σ gives <code>${esc(cents(lnProb))}</code>` : ''}.`);
    if (thin) li(`Coverage is thin: only <code>${n}</code> of the <code>${E}</code> elapsed prints were observed from ${esc(SOURCE_LABEL[S.settings.source])}, so the known mean is an estimate.`);
  }
  steps.appendChild(ol);
}

function infoIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = '<circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="1.5"/><line x1="8" y1="7" x2="8" y2="12" stroke="currentColor" stroke-width="1.5"/><circle cx="8" cy="4.6" r="1" fill="currentColor"/>';
  return svg;
}

function renderConn() {
  const c = $('conn');
  const st = S.status || {};
  const okAll = S.connected && st.gateway === 'ok' && st.brti === 'ok' && String(st.spot || '').startsWith('ok');
  const color = !S.connected ? 'var(--critical)' : okAll ? 'var(--good)' : 'var(--warning)';
  const label = !S.connected ? 'Disconnected from server' : okAll ? 'Live' : `Degraded · market: ${st.gateway} · BRTI: ${st.brti} · Coinbase: ${st.spot}`;
  const icon = okAll
    ? '<circle cx="7" cy="7" r="6" fill="COLOR"/><path d="M4 7.2l2 2 4-4.2" stroke="#fff" stroke-width="1.6" fill="none"/>'
    : '<path d="M7 1l6 11H1z" fill="COLOR"/><line x1="7" y1="5" x2="7" y2="8.5" stroke="#0b0b0b" stroke-width="1.5"/><circle cx="7" cy="10.3" r=".9" fill="#0b0b0b"/>';
  c.innerHTML = `<svg viewBox="0 0 14 14" aria-hidden="true">${icon.replaceAll('COLOR', color)}</svg>`;
  c.appendChild(document.createTextNode(label));
  c.title = `Backfill: ${st.backfill || '–'}${st.lastError ? `\nLast error: ${st.lastError}` : ''}`;
}

// ------------------------------------------------------------ tables
function renderTables() {
  if (!$('tables').open) return;
  // windows summary
  const bySlug = new Map();
  S.samples.forEach((s, i) => {
    let g = bySlug.get(s.slug);
    if (!g) bySlug.set(s.slug, (g = { s, ivs: [], first: null, live: 0, bf: 0 }));
    if (s.src === 'live') g.live++; else g.bf++;
    const iv = S.derived[i].iv;
    if (iv != null) { g.ivs.push(iv); if (g.first == null) g.first = iv; }
  });
  const rows = [...bySlug.values()].sort((a, b) => b.s.ws - a.s.ws);
  const tw = $('tbl-windows');
  tw.replaceChildren();
  const head = tw.createTHead().insertRow();
  for (const h of ['Window', 'Price to beat', 'Settlement', 'Outcome', 'Observations', 'First IV', 'Median IV', 'Min IV', 'Max IV']) {
    const th = document.createElement('th'); th.textContent = h; head.appendChild(th);
  }
  const body = tw.createTBody();
  for (const g of rows) {
    const w = S.windows.get(g.s.slug) || {};
    const ivs = g.ivs.slice().sort((a, b) => a - b);
    const tr = body.insertRow();
    const cells = [
      `${new Date(g.s.ws).toLocaleDateString([], { month: 'short', day: 'numeric' })} ${hm(g.s.ws)}–${hm(g.s.we)}`,
      usd(w.K ?? g.s.K), usd(w.settle), w.outcome || (Date.now() < g.s.we ? 'Live' : 'Pending'),
      [g.live ? `${g.live} live` : '', g.bf ? `${g.bf} at 1 min` : ''].filter(Boolean).join(' + '),
      pct(g.first), pct(ivs.length ? quantile(ivs, 0.5) : null), pct(ivs[0]), pct(ivs[ivs.length - 1]),
    ];
    for (const c of cells) tr.insertCell().textContent = c;
  }
  // latest observations
  const to = $('tbl-obs');
  to.replaceChildren();
  const h2 = to.createTHead().insertRow();
  for (const h of ['Time', 'Bid', 'Ask', 'Mid', 'Spot', 'K', 'S − K', 'τ (s)', 'IV', 'IV bid–ask', 'Status']) {
    const th = document.createElement('th'); th.textContent = h; h2.appendChild(th);
  }
  const b2 = to.createTBody();
  for (let i = S.samples.length - 1; i >= Math.max(0, S.samples.length - 60); i--) {
    const s = S.samples[i], d = S.derived[i];
    const tr = b2.insertRow();
    for (const c of [hms(s.t), cents(s.bid, 0), cents(s.ask, 0), cents(d.mid), usd(d.S), usd(s.K), signedUsd(d.S != null && s.K != null ? d.S - s.K : null), d.tau.toFixed(0), pct(d.iv), d.ivLo != null ? `${pct(d.ivLo)} – ${pct(d.ivHi)}` : '–', d.status]) tr.insertCell().textContent = c;
  }
}

// ------------------------------------------------------------ CSV
function downloadCsv() {
  const cols = ['time_utc', 'slug', 'source', 'window_start_utc', 'window_end_utc', 'tau_sec', 'bid', 'ask', 'mid', 'spot', 'spot_source', 'coinbase_mid', 'brti_basis', 'brti_60s_avg', 'price_to_beat', 'model', 'tau_eff_sec', 'iv_mid', 'iv_bid_ask_lo', 'iv_bid_ask_hi', 'model_sigma', 'model_fair', 'model_minus_mid', 'status'];
  const lines = [cols.join(',')];
  const [i0, i1] = visibleIdx(viewRange());
  for (let i = i0; i < i1; i++) {
    const s = S.samples[i], d = S.derived[i];
    lines.push([
      new Date(s.t).toISOString(), s.slug, s.src, new Date(s.ws).toISOString(), new Date(s.we).toISOString(), d.tau,
      s.bid, s.ask, d.mid, d.S, d.used, s.cb, s.basis, s.brti, s.K, S.settings.model, d.tauEffSec?.toFixed(3), d.iv?.toFixed(6), d.ivLo?.toFixed(6), d.ivHi?.toFixed(6), modelSigmaAt(i)?.toFixed(6), modelValue(i)?.toFixed(6), devValue(i)?.toFixed(6), d.status,
    ].map((v) => (v == null ? '' : v)).join(','));
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
  a.download = `btc-5m-iv-${new Date().toISOString().slice(0, 19).replace(/:/g, '')}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ------------------------------------------------------------ controls
function bindSeg(id, key) {
  const seg = $(id);
  const sync = () => seg.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === S.settings[key])));
  seg.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    S.settings[key] = b.dataset.v;
    sync();
    saveSettings();
    renderAll();
  });
  sync();
}
function bindSelect(id, key) {
  const sel = $(id);
  sel.value = S.settings[key];
  sel.addEventListener('change', () => {
    S.settings[key] = sel.value;
    saveSettings();
    recomputeAll();
    renderAll();
    surfaceView.render(true);
  });
}
const saveSettings = () => localStorage.setItem('iv-settings', JSON.stringify(S.settings));

function initTheme() {
  const saved = localStorage.getItem('iv-theme');
  if (saved) document.documentElement.dataset.theme = saved;
  $('theme').addEventListener('click', () => {
    const cur = document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('iv-theme', next);
    renderAll();
  });
}

let lastTableRender = 0;
function renderAll() {
  renderConn();
  surfaceView.render();
  if (S.settings.view !== 'ts') return;
  renderCharts();
  renderTiles();
  renderRegime();
  renderEarly();
  renderFinalMinute();
  if (Date.now() - lastTableRender > 2000) { lastTableRender = Date.now(); renderTables(); }
}

// ------------------------------------------------------------ boot
const surfaceView = initSurfaceView({ getSettings: () => S.settings, getHistory: () => ({ samples: S.samples, derived: S.derived }) });

function setView(v) {
  S.settings.view = v;
  saveSettings();
  document.querySelectorAll('.tabs [role=tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.view === v)));
  $('view-ts').hidden = v !== 'ts';
  $('view-surf').hidden = v !== 'surf';
  document.querySelectorAll('.filters [data-view]').forEach((el) => (el.hidden = el.dataset.view !== v));
  if (v === 'surf') surfaceView.render(true);
  else renderAll();
}
document.querySelector('.tabs').addEventListener('click', (e) => { const b = e.target.closest('[role=tab]'); if (b) setView(b.dataset.view); });
document.querySelector('.tabs').addEventListener('keydown', (e) => {
  if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
  const next = S.settings.view === 'ts' ? 'surf' : 'ts';
  setView(next);
  document.querySelector(`.tabs [data-view=${next}]`).focus();
});
fetch('/api/surface').then((r) => r.json()).then((s) => s.t && surfaceView.setSnapshot(s)).catch(() => {});

makeCharts();
bindSeg('range', 'range');
bindSeg('yscale', 'yscale');
bindSelect('source', 'source');
bindSelect('model', 'model');
{
  const sel = $('model-sigma');
  sel.value = S.settings.finalSigma || 'tr15';
  sel.addEventListener('change', () => {
    S.settings.finalSigma = sel.value;
    saveSettings();
    renderAll();
  });
}
initTheme();
$('csv').addEventListener('click', downloadCsv);
$('tables').addEventListener('toggle', () => { lastTableRender = 0; renderTables(); });
setInterval(() => { if (S.settings.view === 'ts') { renderTiles(); renderRegime(); renderEarly(); renderFinalMinute(); } }, 1000); // countdown keeps ticking between samples
setView(S.settings.view || 'ts');
loadState().then(connect).catch((e) => {
  $('t-iv-sub').textContent = `Could not reach the local server: ${e.message}`;
});
