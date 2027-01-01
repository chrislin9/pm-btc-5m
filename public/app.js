import { computeObservation, SETTLE_AVG_SEC } from '/lib/bs.js';
import { TimeChart, niceTicks } from '/chart.js';
import { initSurfaceView } from '/surface-view.js';
import { initFinalMinute } from '/final-minute.js';
import { initPricingView } from '/pricing-view.js';
import { FeatureBuilder } from '/lib/pricing.js';

// ------------------------------------------------------------ state
const S = {
  samples: [], // raw samples from the server, ascending t
  derived: [], // computed per sample for the current settings
  windows: new Map(),
  rv: null,
  status: {},
  connected: false,
  settings: { range: 'window', source: 'brti', model: 'bs', yscale: 'robust', view: 'ts', ...JSON.parse(localStorage.getItem('iv-settings') || '{}') },
  hoverIdx: null,
  fb: new FeatureBuilder(), // per-second pricing features (lib/pricing.js)
  calibration: null, // market-maker fit from the server
};
const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------ formatting
const pct = (v, d = 1) => (v == null ? '–' : `${(v * 100).toFixed(d)}%`);
const cents = (v, d = 1) => (v == null ? '–' : `${(v * 100).toFixed(d)}¢`);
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

function derive(i) {
  const s = S.samples[i];
  const { source, model } = S.settings;
  const sp = spotFor(s, source);
  let knownAvg = null;
  const nowSec = s.t / 1000, endSec = s.we / 1000;
  if (model === 'avg' && endSec - nowSec < SETTLE_AVG_SEC) {
    // mean of the recorded spot over [T-60s, t) within this window
    const from = s.we - SETTLE_AVG_SEC * 1000;
    let sum = 0, n = 0;
    for (let j = i - 1; j >= 0 && S.samples[j].slug === s.slug && S.samples[j].t >= from; j--) {
      const v = spotFor(S.samples[j], source).S;
      if (v != null) { sum += v; n++; }
    }
    const need = (s.t - from) / 1000;
    if (n >= Math.max(1, need * 0.8)) knownAvg = sum / n;
  }
  const o = computeObservation({ bid: s.bid, ask: s.ask, S: sp.S, K: s.K, nowSec, endSec, model, knownAvg });
  return { ...o, S: sp.S, used: sp.used, tau: endSec - nowSec };
}

function recomputeAll() {
  S.derived = S.samples.map((_, i) => derive(i));
  S.fb = new FeatureBuilder();
  for (const s of S.samples) S.fb.push(s);
}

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
  S.calibration = j.calibration || null;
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
    S.fb.push(s);
    scheduleRender();
  });
  es.addEventListener('window', (e) => { const w = JSON.parse(e.data); S.windows.set(w.slug, w); scheduleRender(); });
  es.addEventListener('rv', (e) => { S.rv = JSON.parse(e.data); scheduleRender(); });
  es.addEventListener('status', (e) => { S.status = JSON.parse(e.data); renderConn(); });
  es.addEventListener('reload', () => loadState());
  es.addEventListener('calibration', (e) => { S.calibration = JSON.parse(e.data); pricingView.calibrationChanged(); scheduleRender(); });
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
  const pos = {
    iv: charts.iv.showCrosshair(s.t, d.iv),
    mid: charts.mid.showCrosshair(s.t, d.mid),
    mny: charts.mny.showCrosshair(s.t, mny),
  };
  const key = Object.keys(charts).find((k) => charts[k] === chart) || 'iv';
  tooltip.replaceChildren();
  const head = document.createElement('div');
  head.className = 't-head';
  head.textContent = `${hms(s.t)} · window ${hm(s.ws)}–${hm(s.we)} · ${mmss(Math.max(0, d.tau))} left${s.src === 'backfill' ? ' · backfill (1 min)' : ''}`;
  tooltip.appendChild(head);
  const row = (v, k, keyed = false) => {
    const r = document.createElement('div');
    r.className = 'row';
    const kk = document.createElement('span');
    kk.className = keyed ? 'key' : 'key none';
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
  const cols = ['time_utc', 'slug', 'source', 'window_start_utc', 'window_end_utc', 'tau_sec', 'bid', 'ask', 'mid', 'spot', 'spot_source', 'coinbase_mid', 'brti_basis', 'brti_60s_avg', 'price_to_beat', 'model', 'tau_eff_sec', 'iv_mid', 'iv_bid_ask_lo', 'iv_bid_ask_hi', 'status'];
  const lines = [cols.join(',')];
  const [i0, i1] = visibleIdx(viewRange());
  for (let i = i0; i < i1; i++) {
    const s = S.samples[i], d = S.derived[i];
    lines.push([
      new Date(s.t).toISOString(), s.slug, s.src, new Date(s.ws).toISOString(), new Date(s.we).toISOString(), d.tau,
      s.bid, s.ask, d.mid, d.S, d.used, s.cb, s.basis, s.brti, s.K, S.settings.model, d.tauEffSec?.toFixed(3), d.iv?.toFixed(6), d.ivLo?.toFixed(6), d.ivHi?.toFixed(6), d.status,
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
  pricingView.render(viewRange());
  renderCharts();
  renderTiles();
  finalMinute.render();
  if (Date.now() - lastTableRender > 2000) { lastTableRender = Date.now(); renderTables(); }
}

// ------------------------------------------------------------ boot
const surfaceView = initSurfaceView({ getSettings: () => S.settings, getHistory: () => ({ samples: S.samples, derived: S.derived }) });

const pricingView = initPricingView({ getState: () => S, viewRange });
const finalMinute = initFinalMinute({ getState: () => S, spotFor, saveSettings: () => saveSettings() });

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
initTheme();
$('csv').addEventListener('click', downloadCsv);
$('tables').addEventListener('toggle', () => { lastTableRender = 0; renderTables(); });
setInterval(() => { if (S.settings.view === 'ts') { renderTiles(); pricingView.renderRegime(); } }, 1000); // countdown keeps ticking between samples
setView(S.settings.view || 'ts');
loadState().then(connect).catch((e) => {
  $('t-iv-sub').textContent = `Could not reach the local server: ${e.message}`;
});
