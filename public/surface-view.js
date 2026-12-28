// "Volatility surface" tab: the live surface from every BTC digital on the
// exchange, and the empirical surface of the 5m contract from its history.

import { SECONDS_PER_YEAR } from '/lib/bs.js';
import {
  buildPoints, fitLiveSurface, looResiduals, monotonicity, binHistory, historyResiduals, fitHistory,
  HIST_TAU_EDGES, HIST_Z_EDGES, HIST_FLAG_LEVEL, HIST_MIN_TEST_WINDOWS,
} from '/lib/surface.js';
import { Surface3D, rampColor, rampStops } from '/surface3d.js';
import { XYChart, markerPath } from '/xychart.js';

const $ = (id) => document.getElementById(id);
const pct = (v, d = 1) => (v == null || !Number.isFinite(v) ? '–' : `${(v * 100).toFixed(d)}%`);
const cents = (v, d = 1) => (v == null ? '–' : `${(v * 100).toFixed(d)}¢`);
const usdK = (v) => usd(v, v % 1 ? 2 : 0);
const usd = (v, d = 2) => (v == null ? '–' : `$${v.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })}`);
const signed = (v, d = 2) => (v == null ? '–' : `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(d)}`);
const hm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const fmtTau = (sec) => (sec < 3600 ? `${Math.round(sec / 60)}m` : sec < 86400 * 1.5 ? `${(sec / 3600).toFixed(sec < 36000 ? 1 : 0)}h` : `${(sec / 86400).toFixed(1)}d`);
const tauTick = (L) => ({ 1: '10s', 2: '100s', 3: '17m', 4: '2.8h', 5: '1.2d', 6: '12d' }[L] ?? fmtTau(10 ** L));
const NICE_TAU = [[300, '5m'], [900, '15m'], [3600, '1h'], [4 * 3600, '4h'], [86400, '1d'], [7 * 86400, '1w']];

// expiry families -> colour (categorical slots 1-3 for the three ladders; Up/Down
// contracts at a ladder's expiry take the ladder's colour as diamonds)
const FAMILY_COLOR = { hourly: '--series-1', '1h': '--series-1', daily: '--series-2', '1d': '--series-2', weekly: '--series-3' };
const colorOf = (p) => FAMILY_COLOR[p.family] || '--text-primary';
const famLabel = { hourly: 'Hourly ladder', daily: 'Daily ladder', weekly: 'Weekly ladder', '5m': '5m Up/Down', '15m': '15m Up/Down', '1h': '1h Up/Down', '1d': '1d Up/Down' };

function icon(kind) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 14 14');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = kind === 'good'
    ? '<circle cx="7" cy="7" r="6" fill="var(--good)"/><path d="M4 7.2l2 2 4-4.2" stroke="#fff" stroke-width="1.6" fill="none"/>'
    : kind === 'bad'
      ? '<path d="M7 1l6 11H1z" fill="var(--critical)"/><line x1="7" y1="5" x2="7" y2="8.5" stroke="#fff" stroke-width="1.5"/><circle cx="7" cy="10.3" r=".9" fill="#fff"/>'
      : '<path d="M7 1l6 11H1z" fill="var(--warning)"/><line x1="7" y1="5" x2="7" y2="8.5" stroke="#0b0b0b" stroke-width="1.5"/><circle cx="7" cy="10.3" r=".9" fill="#0b0b0b"/>';
  return svg;
}
function setStatus(id, kind, text) {
  const el = $(id);
  el.replaceChildren();
  if (kind) el.appendChild(icon(kind));
  el.appendChild(document.createTextNode(text));
}

function legend(id, items) {
  const box = $(id);
  box.replaceChildren();
  for (const it of items) {
    const span = document.createElement('span');
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 18 10');
    svg.setAttribute('aria-hidden', 'true');
    if (it.kind === 'line') svg.innerHTML = `<line x1="1" y1="5" x2="17" y2="5" style="stroke:var(${it.color})" stroke-width="${it.width || 2}" ${it.dash ? `stroke-dasharray="${it.dash}"` : ''}/>`;
    else if (it.kind === 'band') svg.innerHTML = '<rect x="1" y="1" width="16" height="8" rx="2" class="tol-band"/>';
    else if (it.kind === 'ramp') svg.innerHTML = rampStops(isDark(), it.ramp || 'blue').map((c, i, a) => `<rect x="${1 + (i * 16) / a.length}" y="1" width="${16 / a.length + 0.3}" height="8" fill="${c}"/>`).join('');
    else svg.innerHTML = `<path d="${markerPath(it.shape || 'circle', 9, 5, 3.6)}" style="fill:${it.hollow ? 'var(--surface-1)' : `var(${it.color})`};stroke:var(${it.color})" stroke-width="${it.hollow ? 1.4 : 0}"/>`;
    span.append(svg, document.createTextNode(it.label));
    box.appendChild(span);
  }
}
const isDark = () => document.documentElement.dataset.theme === 'dark' || (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);

export function initSurfaceView({ getSettings, getHistory }) {
  const st = { snap: null, mode: localStorage.getItem('iv-surfmode') || 'live', view: '3d', lastRender: 0, rows: [] };
  const s3d = new Surface3D($('s3d'), { height: 520, tooltip: (p) => p.meta?.tip?.() || [] });
  s3d.onViewChange = () => syncView(null);
  const charts = {
    a: new XYChart($('c-sa'), { height: 270, label: 'Smile projection', tooltip: (p) => p.meta?.tip?.() || [] }),
    b: new XYChart($('c-sb'), { height: 270, label: 'Term-structure projection', tooltip: (p) => p.meta?.tip?.() || [] }),
    c: new XYChart($('c-sc'), { height: 270, label: 'Residuals', tooltip: (p) => p.meta?.tip?.() || [] }),
    d: new XYChart($('c-sd'), { height: 270, label: 'Implied probability', tooltip: (p) => p.meta?.tip?.() || [] }),
  };
  const heat = { c: new Heatmap($('c-sc')), d: new Heatmap($('c-sd')) };

  function syncView(v) {
    if (v) st.view = v;
    $('s3d-view').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(v != null && b.dataset.v === st.view)));
  }
  $('s3d-view').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    syncView(b.dataset.v);
    s3d.setView(b.dataset.v);
  });
  const seg = $('surfmode');
  const syncMode = () => seg.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === st.mode)));
  seg.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    st.mode = b.dataset.v;
    localStorage.setItem('iv-surfmode', st.mode);
    syncMode();
    render(true);
  });
  syncMode();
  syncView('3d');
  $('surf-csv').addEventListener('click', downloadCsv);
  $('surf-tables').addEventListener('toggle', () => render(true));

  // ------------------------------------------------------------ live surface
  function spotOf(c, source) {
    if (source === 'cb') return c.cb;
    if (source === 'adj') return c.adj ?? c.cb;
    return c.S;
  }
  function liveContracts() {
    const { source } = getSettings();
    const list = (st.snap?.contracts || []).map((c) => ({ ...c, S: spotOf(c, source) }));
    // the 1 Hz recorder has a fresher 5m quote than the sweep
    const { samples } = getHistory();
    const last = samples[samples.length - 1];
    if (last && last.src === 'live' && Date.now() - last.t < 5000 && last.K) {
      const i = list.findIndex((c) => c.slug === last.slug);
      const c5 = { slug: last.slug, type: 'updown', family: '5m', K: last.K, expiry: last.we, bid: last.bid, ask: last.ask, qt: last.t, S: source === 'cb' ? last.cb : source === 'adj' ? last.adj ?? last.cb : last.brti };
      if (i >= 0) list[i] = c5; else list.push(c5);
    }
    return list;
  }

  function computeLive() {
    const { model } = getSettings();
    const contracts = liveContracts();
    const points = looResiduals(buildPoints(contracts, { model }));
    const fit = fitLiveSurface(points);
    const mono = monotonicity(contracts);
    return { contracts, points, fit, mono };
  }

  function pointTip(p) {
    return () => {
      const rows = [[`${famLabel[p.family] || p.family} · expires ${hm(p.expiry)} (${fmtTau(p.tauSec)})`, null]];
      rows.push([usd(p.K, 0), 'Strike'], [`${cents(p.bid, 0)} / ${cents(p.ask, 0)}`, 'Bid / ask'], [usd(p.S), 'Spot used'], [p.z != null ? p.z.toFixed(2) : '–', 'z = ln(K/S)/√τ']);
      rows.push([pct(p.iv), 'Implied vol (mid)']);
      if (p.use) {
        rows.push([`±${pct(p.hwSpread)} / ±${pct(p.hwSpot)}`, 'Tolerance: spread / spot timing']);
        if (p.fitIv != null) rows.push([pct(p.fitIv), p.residKind === 'line between neighbouring strikes' ? 'Neighbours’ line' : 'Surface (without it)'], [signed(p.rn), 'Residual ÷ tolerance']);
        else rows.push(['–', p.residKind || 'not tested']);
        if (p.flag) rows.push([p.flag === 'bump' ? 'Bump' : 'Dent', 'Outside tolerance']);
      } else rows.push([p.why || 'excluded', 'Not used']);
      return rows;
    };
  }

  function renderLive(force) {
    const { contracts, points, fit, mono } = computeLive();
    const used = points.filter((p) => p.use);
    const tested = used.filter((p) => p.rn != null);
    const flagged = used.filter((p) => p.flag);
    points.forEach((p) => (p.tipRows = pointTip(p)));

    // tiles
    $('s-arb-label').textContent = 'No-arbitrage: price falls with strike';
    $('s-5m-label').textContent = '5m contract vs surface';
    $('s-pts-label').textContent = 'Points on the surface';
    if (!st.snap) {
      setStatus('s-bump', null, '–');
      $('s-bump-sub').textContent = 'Waiting for the first sweep of quotes (about 15 s)…';
    } else if (!tested.length) {
      setStatus('s-bump', 'warn', 'Not enough data');
      $('s-bump-sub').textContent = 'Fewer than 3 usable strikes at any expiry';
    } else if (!flagged.length) {
      setStatus('s-bump', 'good', 'None found');
      $('s-bump-sub').textContent = `${tested.length} points tested; all within their bid–ask tolerance`;
    } else {
      setStatus('s-bump', 'bad', `${flagged.length} of ${tested.length} flagged`);
      $('s-bump-sub').textContent = flagged.map((p) => `${p.flag} ${famLabel[p.family]?.split(' ')[0] || p.family} ${usdK(p.K)}`).join(' · ');
    }
    const arb = mono.violations.filter((v) => v.kind === 'arbitrage'), soft = mono.violations.filter((v) => v.kind !== 'arbitrage');
    if (!st.snap) setStatus('s-arb', null, '–');
    else setStatus('s-arb', arb.length ? 'bad' : 'good', arb.length ? `${arb.length} violation${arb.length > 1 ? 's' : ''}` : soft.length ? `OK (${soft.length} soft)` : 'OK');
    $('s-arb-sub').textContent = st.snap ? `${mono.pairs} adjacent strike pairs${soft.length ? ` · ${soft.length} inverted mid${soft.length > 1 ? 's' : ''} (${soft.map((v) => `${famLabel[v.lo.family]?.split(' ')[0] || v.lo.family} ${usdK(v.lo.K)}/${usdK(v.hi.K)}`).join(', ')})` : ''}${arb.length ? ` · ${arb.map((v) => `${usdK(v.lo.K)}/${usdK(v.hi.K)}`).join(', ')}` : ''}` : '';
    const p5 = points.find((p) => p.family === '5m');
    $('s-5m').textContent = p5?.use ? pct(p5.iv) : '–';
    $('s-5m-sub').textContent = !p5 ? 'No live 5m quote' : !p5.use ? `IV ${pct(p5.iv)} not used: ${p5.why}` : `${fit ? `surface ${pct(fit.predict(p5.z, p5.L))} · ` : ''}tolerance ±${pct(p5.hw)} · residual ${signed(p5.rn)}${p5.flag ? ` (${p5.flag})` : ''}`;
    $('s-pts').textContent = st.snap ? `${used.length} of ${points.length}` : '–';
    const why = {};
    points.filter((p) => !p.use).forEach((p) => { const k = p.why.replace(/ \(.*\)$/, ''); why[k] = (why[k] || 0) + 1; });
    $('s-pts-sub').textContent = st.snap ? `Quotes used. Excluded: ${Object.entries(why).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v} ${k}`).join(', ')}. Sweep ${Math.round((Date.now() - st.snap.t) / 1000)} s ago.` : '';

    // ---- 3D
    const zs = used.map((p) => p.z), Ls = used.map((p) => p.L), ivs = used.map((p) => p.iv);
    const xr = [Math.min(-1, ...zs) - 0.1, Math.max(1, ...zs) + 0.1];
    const yr = [Math.min(...Ls, 2.2) - 0.1, Math.max(...Ls, 5.8) + 0.1];
    const [ivMin, ivMax] = ivs.length ? padDomain(ivs.map((v) => Math.min(v, 2)), 0.05, [0, 3]) : [0, 1];
    const axes = {
      x: { min: xr[0], max: xr[1], label: 'Moneyness z = ln(K/S)/√τ', format: (v) => v.toFixed(1), ticks: niceRange(xr[0], xr[1], 1) },
      y: { min: yr[0], max: yr[1], label: 'Time to expiry (log scale)', format: (v) => NICE_TAU.find(([s]) => Math.abs(Math.log10(s) - v) < 1e-6)?.[1] ?? '', ticks: NICE_TAU.map(([s]) => Math.log10(s)).filter((v) => v >= yr[0] && v <= yr[1]) },
      z: { min: ivMin, max: ivMax, label: 'Implied vol', format: (v) => `${Math.round(v * 100)}%`, ticks: niceRange(ivMin, ivMax, 0.05, 6) },
    };
    let mesh = null;
    if (fit && used.length) {
      const xs = linspace(xr[0], xr[1], 29), ys = linspace(yr[0], yr[1], 25);
      const zsGrid = ys.map((L) => xs.map((z) => {
        // only where quotes support it: near a used point in (z, log tau)
        const near = used.some((p) => ((p.z - z) / 0.45) ** 2 + ((p.L - L) / 0.55) ** 2 < 1);
        return near ? fit.predict(z, L) : null;
      }));
      mesh = { xs, ys, zs: zsGrid, ramp: 'gray' };
    }
    const lines = [];
    const byExp = groupBy(used.filter((p) => p.type === 'ladder' || ['1h', '1d'].includes(p.family)), (p) => p.expiry);
    for (const list of byExp.values()) {
      list.sort((a, b) => a.z - b.z);
      if (list.length > 1) lines.push({ pts: list.map((p) => ({ x: p.z, y: p.L, z: p.iv })), color: colorOf(list.find((p) => p.type === 'ladder') || list[0]), width: 1.5 });
    }
    const pts3 = used.map((p) => ({
      x: p.z, y: p.L, z: p.iv, color: p.flag ? '--critical' : colorOf(p),
      shape: p.flag === 'bump' ? 'up' : p.flag === 'dent' ? 'down' : p.type === 'updown' ? 'diamond' : 'circle',
      r: p.family === '5m' ? 6 : p.type === 'updown' ? 5 : 3.5, ring: p.family === '5m', label: p.type === 'updown' ? p.family : null,
      stalkTo: fit ? fit.predict(p.z, p.L) : null, flag: p.flag, meta: { tip: p.tipRows },
    }));
    s3d.render({ axes, mesh, lines, points: pts3 });
    $('s3d-note').textContent = 'Drag to rotate. Hover a point for its quote. Stalks join each market point to the smooth reference surface.';
    $('s3d-subtitle').textContent = `Every BTC digital on Polymarket US at its standardized moneyness and expiry. The grey mesh is the smooth reference fit, drawn only where quotes exist. Snapshot ${st.snap ? hm(st.snap.t) : '–'}.`;
    legend('s3d-legend', [
      { color: '--series-1', label: 'Hourly ladder (1h Up/Down ◆)' },
      { color: '--series-2', label: 'Daily ladder (1d Up/Down ◆)' },
      { color: '--series-3', label: 'Weekly ladder' },
      { color: '--text-primary', shape: 'diamond', label: '5m and 15m Up/Down' },
      { color: '--critical', shape: 'up', label: 'Bump' },
      { color: '--critical', shape: 'down', label: 'Dent' },
      { kind: 'ramp', ramp: 'gray', label: `Reference surface, IV ${Math.round(ivMin * 100)}–${Math.round(ivMax * 100)}%` },
    ]);

    // ---- (a) smile projection
    const ivDom = padDomain(ivs, 0.04, [0, 3]);
    const series = [];
    for (const fam of ['hourly', 'daily', 'weekly']) {
      const lad = points.filter((p) => p.family === fam && p.iv != null);
      if (!lad.length) continue;
      const exp = lad[0].expiry;
      const ud = points.filter((p) => p.type === 'updown' && p.expiry === exp && p.iv != null);
      const all = [...lad, ...ud].filter((p) => p.use).sort((a, b) => a.z - b.z);
      series.push({ label: famLabel[fam], color: `var(${FAMILY_COLOR[fam]})`, line: true, width: 1.5, points: all.map((p) => xyPoint(p, p.z, p.iv)) });
    }
    const loners = points.filter((p) => p.use && (p.family === '5m' || p.family === '15m'));
    series.push({ label: 'Short Up/Down', color: 'var(--text-primary)', line: false, points: loners.map((p) => xyPoint(p, p.z, p.iv)) });
    const excludedWithIv = points.filter((p) => !p.use && p.iv != null && p.z != null && p.iv >= ivDom[0] && p.iv <= ivDom[1]);
    series.unshift({ label: 'Excluded', color: 'var(--text-secondary)', line: false, points: excludedWithIv.map((p) => ({ x: p.z, y: p.iv, hollow: true, r: 3, meta: { tip: p.tipRows } })) });
    charts.a.o.xFormat = (v) => v.toFixed(1);
    charts.a.o.yFormat = (v) => `${Math.round(v * 100)}%`;
    charts.a.render({ xDomain: xr, yDomain: ivDom, xLabel: 'Moneyness z = ln(K/S)/√τ', yLabel: 'Implied vol', series, emptyText: used.length ? null : 'Waiting for quotes…' });
    $('h-sa').textContent = 'Smile: looking along the expiry axis';
    $('sa-subtitle').textContent = 'IV against moneyness, one line per expiry. Bars = tolerance (bid–ask plus spot timing). Hollow = quote excluded.';
    legend('sa-legend', [
      { color: '--series-1', label: 'Hourly' }, { color: '--series-2', label: 'Daily' }, { color: '--series-3', label: 'Weekly' },
      { color: '--text-primary', shape: 'diamond', label: '5m / 15m' }, { color: '--text-secondary', hollow: true, label: 'Excluded' },
      { color: '--critical', shape: 'up', label: 'Bump / dent' },
    ]);

    // ---- (b) term structure
    const tSeries = [];
    if (fit) {
      for (const [z, w, lab] of [[-0.5, 1, 'z = −0.5'], [0, 2.5, 'z = 0 (at the money)'], [0.5, 1, 'z = +0.5']]) {
        const xsL = linspace(yr[0], yr[1], 60);
        const pts = xsL.map((L) => ({ x: L, y: fit.predict(z, L), gap: false }));
        tSeries.push({ label: lab, color: 'var(--text-secondary)', line: true, width: w, noMarkers: true, points: pts });
      }
    }
    const nearAtm = used.filter((p) => Math.abs(p.z) <= 0.3);
    tSeries.push({ label: 'Market, |z| ≤ 0.3', color: 'var(--text-primary)', line: false, points: nearAtm.map((p) => ({ ...xyPoint(p, p.L, p.iv), fill: `var(${colorOf(p)})` })) });
    const tVals = [...nearAtm.map((p) => p.iv), ...(fit ? [0, -0.5, 0.5].flatMap((z) => linspace(yr[0], yr[1], 20).map((L) => fit.predict(z, L))) : [])];
    charts.b.o.xFormat = (v) => NICE_TAU.find(([s]) => Math.abs(Math.log10(s) - v) < 1e-6)?.[1] ?? '';
    charts.b.o.yFormat = (v) => `${Math.round(v * 100)}%`;
    charts.b.render({
      xDomain: yr, yDomain: padDomain(tVals, 0.04, [0, 3]), xTicks: axes.y.ticks, xLabel: 'Time to expiry (log scale)', yLabel: 'Implied vol', series: tSeries,
      refs: [], emptyText: used.length ? null : 'Waiting for quotes…',
    });
    labelLineEnds(charts.b, tSeries.filter((s) => s.noMarkers));
    $('h-sb').textContent = 'Term structure: looking along the moneyness axis';
    $('sb-subtitle').textContent = 'Smooth reference surface at three moneyness levels, with the market points near the money. A dent in the term structure would show as points falling away from the curves.';
    legend('sb-legend', [
      { kind: 'line', color: '--text-secondary', width: 2.5, label: 'Reference, z = 0' },
      { kind: 'line', color: '--text-secondary', width: 1, label: 'Reference, z = ±0.5' },
      { color: '--series-1', label: 'Hourly' }, { color: '--series-2', label: 'Daily' }, { color: '--series-3', label: 'Weekly' },
      { color: '--text-primary', shape: 'diamond', label: '5m / 15m' },
    ]);

    // ---- (c) residuals
    heat.c.hide(); heat.d.hide();
    const rs = tested.map((p) => p.rn);
    const rMax = Math.max(2.5, ...rs.map((v) => Math.min(Math.abs(v), 12))) * 1.1;
    const rSeries = ['hourly', 'daily', 'weekly', 'short'].map((g) => {
      const list = tested.filter((p) => (g === 'short' ? ['5m', '15m'].includes(p.family) : p.expiry === points.find((q) => q.family === g)?.expiry));
      return { label: g, color: g === 'short' ? 'var(--text-primary)' : `var(${FAMILY_COLOR[g]})`, line: false, points: list.map((p) => ({ ...xyPoint(p, p.z, Math.max(-rMax, Math.min(rMax, p.rn))), lo: null, hi: null })) };
    });
    charts.c.o.xFormat = (v) => v.toFixed(1);
    charts.c.o.yFormat = (v) => (v === 0 ? '0' : signed(v, Math.abs(v) < 1 ? 1 : 0));
    charts.c.render({ xDomain: xr, yDomain: [-rMax, rMax], xLabel: 'Moneyness z = ln(K/S)/√τ', yLabel: 'Residual ÷ tolerance', series: rSeries, band: { lo: -1, hi: 1, label: 'Tolerance' }, refs: [{ y: 0, label: '' }], emptyText: tested.length ? null : 'Not enough strikes to test yet' });
    $('h-sc').textContent = 'Bump and dent check';
    $('sc-subtitle').textContent = 'Each strike against the straight line between its neighbouring strikes (5m and 15m: against the surface refitted without them), divided by the combined tolerance. Inside the shaded band = smooth within what the quotes can resolve.';
    legend('sc-legend', [{ kind: 'band', label: 'Within tolerance (|r| ≤ 1)' }, { color: '--series-1', label: 'Hourly' }, { color: '--series-2', label: 'Daily' }, { color: '--series-3', label: 'Weekly' }, { color: '--text-primary', shape: 'diamond', label: '5m / 15m' }, { color: '--critical', shape: 'up', label: 'Bump / dent' }]);

    // ---- (d) implied probability (no-arbitrage view)
    const viol = new Set(mono.violations.map((v) => v.hi.slug));
    const pSeries = [];
    for (const fam of ['hourly', 'daily', 'weekly']) {
      const lad = points.filter((p) => p.family === fam && p.z != null && p.mid != null);
      if (!lad.length) continue;
      const exp = lad[0].expiry;
      const all = [...lad, ...points.filter((p) => p.type === 'updown' && p.expiry === exp && p.z != null && p.mid != null)].sort((a, b) => a.z - b.z);
      pSeries.push({
        label: famLabel[fam], color: `var(${FAMILY_COLOR[fam]})`, line: true, width: 1.5,
        points: all.map((p) => ({ x: p.z, y: p.mid, lo: p.bid, hi: p.ask, shape: viol.has(p.slug) ? 'up' : p.type === 'updown' ? 'diamond' : 'circle', fill: viol.has(p.slug) ? 'var(--critical)' : null, r: viol.has(p.slug) ? 5 : 3, meta: { tip: () => [[`${famLabel[p.family]} · expires ${hm(p.expiry)}`, null], [usd(p.K, 0), 'Strike'], [cents(p.mid), 'Mid = implied P(settle ≥ K)'], [`${cents(p.bid, 0)} / ${cents(p.ask, 0)}`, 'Bid / ask'], ...(viol.has(p.slug) ? [['Priced above a lower strike', 'Violation']] : [])] } })),
      });
    }
    const pz = points.filter((p) => p.z != null && p.mid != null).map((p) => p.z);
    charts.d.o.xFormat = (v) => v.toFixed(1);
    charts.d.o.yFormat = (v) => `${Math.round(v * 100)}¢`;
    charts.d.render({ xDomain: pz.length ? [Math.min(...pz) - 0.1, Math.max(...pz) + 0.1] : [-2, 2], yDomain: [0, 1], yTicks: [0, 0.25, 0.5, 0.75, 1], xLabel: 'Moneyness z = ln(K/S)/√τ', yLabel: 'Price', series: pSeries, emptyText: pSeries.length ? null : 'Waiting for quotes…' });
    $('h-sd').textContent = 'Implied probability by strike';
    $('sd-subtitle').textContent = 'Each digital’s mid is the market’s probability that BTC settles at or above the strike. It must fall as the strike rises; a rise between neighbours is a static-arbitrage violation (marked ▲).';
    legend('sd-legend', [{ color: '--series-1', label: 'Hourly' }, { color: '--series-2', label: 'Daily' }, { color: '--series-3', label: 'Weekly' }, { color: '--critical', shape: 'up', label: 'Violation' }]);

    // ---- table
    st.rows = [['Expiry', 'Contract', 'Strike', 'Bid', 'Ask', 'Mid', 'Spot', 'τ', 'z', 'IV', 'Tol. spread', 'Tol. spot', 'Reference', 'Residual ÷ tol.', 'Result']]
      .concat(points.sort((a, b) => a.expiry - b.expiry || a.K - b.K).map((p) => [
        hm(p.expiry), famLabel[p.family] || p.family, usd(p.K, p.type === 'updown' ? 2 : 0), cents(p.bid, 0), cents(p.ask, 0), cents(p.mid), usd(p.S), fmtTau(p.tauSec),
        p.z != null ? p.z.toFixed(2) : '–', pct(p.iv), p.use ? `±${pct(p.hwSpread)}` : '–', p.use ? `±${pct(p.hwSpot)}` : '–', p.fitIv != null ? pct(p.fitIv) : '–', p.rn != null ? signed(p.rn) : '–',
        !p.use ? `excluded: ${p.why}` : p.flag ? p.flag : p.rn != null ? 'within tolerance' : p.residKind || 'not tested',
      ]));
    renderTable();
  }

  function xyPoint(p, x, y) {
    return {
      x, y, lo: p.use ? y - p.hw : null, hi: p.use ? y + p.hw : null,
      shape: p.flag === 'bump' ? 'up' : p.flag === 'dent' ? 'down' : p.type === 'updown' ? 'diamond' : 'circle',
      fill: p.flag ? 'var(--critical)' : null, r: p.family === '5m' ? 5.5 : p.type === 'updown' ? 4.5 : 3.5,
      ring: p.family === '5m', label: p.family === '5m' ? '5m' : p.family === '15m' ? '15m' : null, meta: { tip: p.tipRows },
    };
  }

  // ------------------------------------------------------------ 5m history surface
  function computeHistory() {
    const { samples } = getHistory();
    const { source, model } = getSettings();
    // live 1 Hz record only (the 1-minute backfill is not synchronized well
    // enough), through the same quote-quality and conditioning filters as the
    // live surface
    const contracts = [];
    for (const s of samples) {
      if (s.src !== 'live' || !s.K) continue;
      contracts.push({ slug: s.slug, K: s.K, expiry: s.we, qt: s.t, bid: s.bid, ask: s.ask, S: source === 'cb' ? s.cb : source === 'adj' ? s.adj ?? s.cb : s.brti });
    }
    const pts = buildPoints(contracts, { model, minTau: 1, conditioning: false });
    const obs = pts.filter((p) => p.use).map((p) => ({ tauSec: p.tauSec, z: p.z, iv: p.iv, win: p.slug }));
    const dropped = pts.length - obs.length;
    const cells = historyResiduals(binHistory(obs));
    const fit = fitHistory(cells);
    const wins = new Set(obs.map((o) => o.win)).size;
    // the latest live 5m observation, to mark "now" on the surface
    let now = null;
    const { derived } = getHistory();
    for (let i = samples.length - 1; i >= 0 && i > samples.length - 5; i--) {
      const s = samples[i], d = derived[i];
      if (s.src === 'live' && d.iv != null && d.S && Date.now() - s.t < 10000) { now = { z: Math.log(s.K / d.S) / Math.sqrt(d.tau / SECONDS_PER_YEAR), tau: d.tau, iv: d.iv }; break; }
    }
    return { obs, cells, fit, wins, now, dropped };
  }

  function cellTip(c) {
    return () => [
      [`Time left ${HIST_TAU_EDGES[c.ti]}–${HIST_TAU_EDGES[c.ti + 1]} s · z ${HIST_Z_EDGES[c.zi].toFixed(2)} to ${HIST_Z_EDGES[c.zi + 1].toFixed(2)}`, null],
      [pct(c.med), 'Median IV across windows'], [`±${pct(c.se)}`, 'Standard error'], [`${c.n} windows · ${c.nObs} seconds`, 'Data'],
      [c.fit != null ? pct(c.fit) : '–', 'Neighbouring cells imply'], [c.rn != null ? signed(c.rn) : '–', 'Residual ÷ s.e.'],
      ...(c.flag ? [[c.flag === 'bump' ? 'Bump' : 'Dent', `Beyond ${HIST_FLAG_LEVEL} s.e.`]] : []),
    ];
  }

  function renderHist() {
    const { obs, cells, fit, wins, now, dropped } = computeHistory();
    const tested = cells.filter((c) => c.rn != null), flagged = cells.filter((c) => c.flag);
    $('s-arb-label').textContent = 'Coverage';
    $('s-5m-label').textContent = 'Current 5m point';
    $('s-pts-label').textContent = 'Observations';
    if (!tested.length) {
      setStatus('s-bump', 'warn', 'Not enough data');
      $('s-bump-sub').textContent = `A cell is tested once it has ≥ ${HIST_MIN_TEST_WINDOWS} windows and ≥ 4 neighbouring cells. ${cells.length} cells so far, from ${wins} windows; this fills in as windows are recorded.`;
    } else if (!flagged.length) {
      setStatus('s-bump', 'good', 'None found');
      $('s-bump-sub').textContent = `${tested.length} cells tested; all within ${HIST_FLAG_LEVEL} standard errors of their neighbours`;
    } else {
      setStatus('s-bump', 'bad', `${flagged.length} of ${tested.length} cells flagged`);
      $('s-bump-sub').textContent = flagged.map((c) => `${c.flag} at ${c.tau} s, z ${c.z.toFixed(2)}`).join(' · ');
    }
    setStatus('s-arb', null, `${cells.length} cells`);
    $('s-arb-sub').textContent = `${wins} windows; 10 time bins × ${HIST_Z_EDGES.length - 1} moneyness bins`;
    $('s-5m').textContent = now ? pct(now.iv) : '–';
    const nowCell = now && cells.find((c) => now.tau >= HIST_TAU_EDGES[c.ti] && now.tau < HIST_TAU_EDGES[c.ti + 1] && now.z >= HIST_Z_EDGES[c.zi] && now.z < HIST_Z_EDGES[c.zi + 1]);
    $('s-5m-sub').textContent = now ? `${Math.round(now.tau)} s left, z ${now.z.toFixed(2)}${nowCell ? ` · history ${pct(nowCell.med)} ± ${pct(nowCell.se)}` : ' · no history in this cell yet'}` : 'No live quote';
    $('s-pts').textContent = obs.length.toLocaleString();
    $('s-pts-sub').textContent = `Live seconds that pass the quote filters; ${dropped.toLocaleString()} excluded (one-sided book, mid outside 3–97¢, spread over 10¢, or no Black-Scholes IV)`;

    // 3D: mesh straight from the binned medians (bumps would show as roughness)
    const nz = HIST_Z_EDGES.length - 1;
    const xs = Array.from({ length: nz }, (_, i) => HIST_Z_EDGES[i] + 0.125);
    const ys = HIST_TAU_EDGES.slice(0, -1).map((t) => t + 15);
    const at = new Map(cells.map((c) => [`${c.ti},${c.zi}`, c]));
    const zsGrid = ys.map((_, ti) => xs.map((__, zi) => at.get(`${ti},${zi}`)?.med ?? null));
    const meds = cells.map((c) => c.med);
    const [ivMin, ivMax] = meds.length ? padDomain(meds.map((v) => Math.min(v, 2)), 0.05, [0, 3]) : [0, 1];
    const axes = {
      x: { min: -2.2, max: 2.2, label: 'Moneyness z = ln(K/S)/√τ', format: (v) => v.toFixed(0), ticks: [-2, -1, 0, 1, 2] },
      y: { min: 0, max: 300, label: 'Time left (s)', format: (v) => String(v), ticks: [0, 60, 120, 180, 240, 300] },
      z: { min: ivMin, max: ivMax, label: 'Implied vol', format: (v) => `${Math.round(v * 100)}%`, ticks: niceRange(ivMin, ivMax, 0.05, 6) },
    };
    const pts = cells.filter((c) => c.flag).map((c) => ({ x: c.z, y: c.tau, z: c.med, color: '--critical', shape: c.flag === 'bump' ? 'up' : 'down', r: 5, label: c.flag, flag: c.flag, meta: { tip: cellTip(c) } }));
    pts.push(...cells.filter((c) => !c.flag).map((c) => ({ x: c.z, y: c.tau, z: c.med, color: '--text-secondary', r: 2, meta: { tip: cellTip(c) } })));
    if (now) pts.push({ x: Math.max(-2, Math.min(2, now.z)), y: now.tau, z: now.iv, color: '--text-primary', shape: 'diamond', r: 6, ring: true, label: 'now', meta: { tip: () => [['Current 5m quote', null], [pct(now.iv), 'IV'], [`${Math.round(now.tau)} s`, 'Time left'], [now.z.toFixed(2), 'z']] } });
    s3d.render({ axes, mesh: { xs, ys, zs: zsGrid }, lines: [], points: pts });
    $('s3d-subtitle').textContent = `Median IV of the 5m contract by time left and moneyness, one value per window per cell, from ${wins} windows of the live 1-second record. The mesh joins cells with data; small dots are cell medians.`;
    $('s3d-note').textContent = 'Drag to rotate. Hover a point for its cell. Flagged cells are marked ▲ (bump) or ▼ (dent).';
    legend('s3d-legend', [{ kind: 'ramp', label: `Median IV ${Math.round(ivMin * 100)}–${Math.round(ivMax * 100)}%` }, { color: '--text-primary', shape: 'diamond', label: 'Now' }, { color: '--critical', shape: 'up', label: 'Bump' }, { color: '--critical', shape: 'down', label: 'Dent' }]);

    // (a) smile slices at four times-left (ordinal blue ramp)
    const ORD = ['#84b9f3', '#519ced', '#2370cd', '#0f4a96'];
    const ordColor = (i) => (isDark() ? ['#cce3fd', '#84b9f3', '#338ced', '#1b64be'][i] : ORD[i]);
    const tis = [9, 6, 3, 1];
    const aSeries = tis.map((ti, k) => ({
      label: `${HIST_TAU_EDGES[ti]}–${HIST_TAU_EDGES[ti + 1]} s left`, color: ordColor(k), line: true, width: 2,
      points: cells.filter((c) => c.ti === ti).sort((a, b) => a.zi - b.zi).map((c, i, arr) => ({ x: c.z, y: c.med, lo: c.med - c.se, hi: c.med + c.se, gap: i > 0 && c.zi !== arr[i - 1].zi + 1, shape: c.flag === 'bump' ? 'up' : c.flag === 'dent' ? 'down' : 'circle', fill: c.flag ? 'var(--critical)' : null, r: c.flag ? 5 : 3.5, meta: { tip: cellTip(c) } })),
    }));
    const ivDom = padDomain(meds, 0.04, [0, 3]);
    charts.a.o.xFormat = (v) => v.toFixed(1);
    charts.a.o.yFormat = (v) => `${Math.round(v * 100)}%`;
    charts.a.render({ xDomain: [-2.1, 2.1], yDomain: ivDom, xLabel: 'Moneyness z = ln(K/S)/√τ', yLabel: 'Median IV', series: aSeries, emptyText: cells.length ? null : 'Not enough history yet' });
    $('h-sa').textContent = 'Smile slices at fixed time left';
    $('sa-subtitle').textContent = 'Median IV against moneyness at four times left. Bars = ±1 standard error across windows.';
    const lg = tis.map((ti, k) => ({ kind: 'line', color: '--x', label: `${HIST_TAU_EDGES[ti]}–${HIST_TAU_EDGES[ti + 1]} s` }));
    legend('sa-legend', lg);
    $('sa-legend').querySelectorAll('line').forEach((l, k) => (l.style.stroke = ordColor(k)));

    // (b) term slices at z = -1, 0, +1
    const zSel = [[-1, '--series-1'], [0, '--series-2'], [1, '--series-3']];
    const bSeries = zSel.map(([zc, color]) => {
      const zi = HIST_Z_EDGES.findIndex((e, i) => zc >= e && zc < HIST_Z_EDGES[i + 1]);
      return {
        label: `z ≈ ${zc}`, color: `var(${color})`, line: true, width: 2,
        points: cells.filter((c) => c.zi === zi).sort((a, b) => a.ti - b.ti).map((c, i, arr) => ({ x: c.tau, y: c.med, lo: c.med - c.se, hi: c.med + c.se, gap: i > 0 && c.ti !== arr[i - 1].ti + 1, shape: c.flag === 'bump' ? 'up' : c.flag === 'dent' ? 'down' : 'circle', fill: c.flag ? 'var(--critical)' : null, r: c.flag ? 5 : 3.5, meta: { tip: cellTip(c) } })),
      };
    });
    charts.b.o.xFormat = (v) => `${v}s`;
    charts.b.o.yFormat = (v) => `${Math.round(v * 100)}%`;
    charts.b.render({ xDomain: [0, 300], xTicks: [0, 60, 120, 180, 240, 300], yDomain: ivDom, xLabel: 'Time left (s)', yLabel: 'Median IV', series: bSeries, emptyText: cells.length ? null : 'Not enough history yet' });
    $('h-sb').textContent = 'Term slices at fixed moneyness';
    $('sb-subtitle').textContent = 'Median IV against time left at the money (z ≈ 0) and one standard unit either side. Bars = ±1 standard error.';
    legend('sb-legend', [{ kind: 'line', color: '--series-1', label: 'z ≈ −1' }, { kind: 'line', color: '--series-2', label: 'z ≈ 0' }, { kind: 'line', color: '--series-3', label: 'z ≈ +1' }]);

    // (c) residual map and (d) IV heat map
    heat.c.render({ cells, value: (c) => c.rn, kind: 'diverging', lim: Math.max(HIST_FLAG_LEVEL + 0.5, ...tested.map((c) => Math.min(8, Math.abs(c.rn)))), fmt: (v) => signed(v, 1), tip: cellTip, flags: true });
    heat.d.render({ cells, value: (c) => c.med, kind: 'sequential', lo: meds.length ? Math.min(...meds) : 0, hi: meds.length ? Math.max(...meds) : 1, fmt: (v) => pct(v, 0), tip: cellTip, flags: true });
    $('h-sc').textContent = 'Bump and dent map';
    $('sc-subtitle').textContent = `Each cell’s median against a local quadratic through its neighbouring cells, in standard errors. Grey = smooth; blue = below (dent), red = above (bump); outlined beyond ±${HIST_FLAG_LEVEL}.`;
    legend('sc-legend', []);
    $('h-sd').textContent = 'IV from above (heat map)';
    $('sd-subtitle').textContent = 'Median IV per cell: the top projection of the surface. Empty cells have fewer than 3 windows.';
    legend('sd-legend', []);
    charts.c.svg.style.display = 'none';
    charts.d.svg.style.display = 'none';

    st.rows = [['Time left (s)', 'z from', 'z to', 'Windows', 'Seconds', 'Median IV', 'Std error', 'Neighbours imply', 'Residual ÷ s.e.', 'Result']]
      .concat(cells.sort((a, b) => b.ti - a.ti || a.zi - b.zi).map((c) => [`${HIST_TAU_EDGES[c.ti]}–${HIST_TAU_EDGES[c.ti + 1]}`, HIST_Z_EDGES[c.zi].toFixed(2), HIST_Z_EDGES[c.zi + 1].toFixed(2), c.n, c.nObs, pct(c.med), pct(c.se), c.fit != null ? pct(c.fit) : '–', c.rn != null ? signed(c.rn) : '–', c.flag || (c.rn != null ? 'within tolerance' : 'not tested')]));
    renderTable();
  }

  // ------------------------------------------------------------ table / csv
  function renderTable() {
    if (!$('surf-tables').open) return;
    const t = $('tbl-surf');
    t.replaceChildren();
    const [head, ...rows] = st.rows;
    const hr = t.createTHead().insertRow();
    for (const h of head || []) { const th = document.createElement('th'); th.textContent = h; hr.appendChild(th); }
    const body = t.createTBody();
    for (const r of rows) { const tr = body.insertRow(); for (const c of r) tr.insertCell().textContent = c; }
  }
  function downloadCsv() {
    const esc = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([st.rows.map((r) => r.map(esc).join(',')).join('\n')], { type: 'text/csv' }));
    a.download = `btc-vol-surface-${st.mode}-${new Date().toISOString().slice(0, 19).replace(/:/g, '')}.csv`;
    a.click();
  }

  function render(force = false) {
    if ($('view-surf').hidden) return;
    if (!force && Date.now() - st.lastRender < 1500) return;
    st.lastRender = Date.now();
    charts.c.svg.style.display = '';
    charts.d.svg.style.display = '';
    if (st.mode === 'hist') renderHist(); else renderLive(force);
  }

  return {
    setSnapshot(s) { st.snap = s; render(true); },
    render,
  };
}

// ------------------------------------------------------------ small helpers
function linspace(a, b, n) { return Array.from({ length: n }, (_, i) => a + ((b - a) * i) / (n - 1)); }
function niceRange(a, b, step, maxTicks = 9) {
  let s = step;
  while ((b - a) / s > maxTicks) s *= 2;
  const out = [];
  for (let v = Math.ceil(a / s) * s; v <= b + 1e-9; v += s) out.push(+v.toFixed(10));
  return out;
}
function padDomain(vals, minPad, [lo0, hi0]) {
  const v = vals.filter((x) => Number.isFinite(x));
  if (!v.length) return [0, 1];
  const lo = Math.min(...v), hi = Math.max(...v), pad = Math.max((hi - lo) * 0.12, minPad);
  return [Math.max(lo0, lo - pad), Math.min(hi0, hi + pad)];
}
function groupBy(arr, key) {
  const m = new Map();
  for (const x of arr) { const k = key(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); }
  return m;
}
function labelLineEnds(chart, series) {
  const NS = 'http://www.w3.org/2000/svg';
  let lastY = -100;
  const ends = series.map((s) => { const p = s.points[s.points.length - 1]; return { s, y: chart.y(p.y), x: chart.x(p.x) }; }).sort((a, b) => a.y - b.y);
  for (const e of ends) {
    const y = Math.max(e.y + 4, lastY + 13);
    lastY = y;
    const t = document.createElementNS(NS, 'text');
    t.setAttribute('class', 'ref-text');
    t.setAttribute('x', e.x + 6);
    t.setAttribute('y', y);
    t.textContent = e.s.label.replace(' (at the money)', '');
    chart.svg.appendChild(t);
  }
}

// SVG heat map of history cells (time left down the side, moneyness across).
class Heatmap {
  constructor(container) {
    this.container = container;
    this.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.svg.setAttribute('class', 'plot heat');
    this.svg.style.display = 'none';
    container.appendChild(this.svg);
    this.tip = document.createElement('div');
    this.tip.className = 'tooltip';
    container.appendChild(this.tip);
  }
  hide() { this.svg.style.display = 'none'; this.tip.style.display = 'none'; }
  render({ cells, value, kind, lim, lo, hi, fmt, tip, flags }) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = this.svg;
    svg.style.display = '';
    const W = Math.max(300, this.container.clientWidth), H = 270, m = { l: 52, r: 70, t: 10, b: 34 };
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('height', H);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Heat map; the table view lists every cell');
    svg.replaceChildren();
    const nz = HIST_Z_EDGES.length - 1, nt = HIST_TAU_EDGES.length - 1;
    const cw = (W - m.l - m.r) / nz, ch = (H - m.t - m.b) / nt;
    const dark = isDark();
    const css = getComputedStyle(this.container);
    const neutral = dark ? '#383838' : '#efefef';
    const colorFor = (v) => {
      if (v == null) return null;
      if (kind === 'sequential') return rampColor((v - lo) / ((hi - lo) || 1), dark);
      // diverging blue (below) <-> grey <-> red (above)
      const t = Math.max(-1, Math.min(1, v / lim));
      const pole = t < 0 ? hex(css.getPropertyValue('--series-1').trim()) : hex(css.getPropertyValue('--critical').trim() || '#dc3c3d');
      const base = hex(neutral);
      const f = Math.abs(t);
      return `rgb(${base.map((b, i) => Math.round(b + (pole[i] - b) * f)).join(',')})`;
    };
    const add = (name, attrs, parent = svg) => { const n = document.createElementNS(NS, name); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); parent.appendChild(n); return n; };
    const axis = add('g', { class: 'axis' });
    for (let ti = 0; ti <= nt; ti += 2) add('text', { x: m.l - 8, y: m.t + (nt - ti) * ch + 4, 'text-anchor': 'end' }, axis).textContent = `${HIST_TAU_EDGES[ti]}s`;
    for (const z of [-2, -1, 0, 1, 2]) add('text', { x: m.l + ((z - HIST_Z_EDGES[0]) / 0.25) * cw, y: H - m.b + 15, 'text-anchor': 'middle' }, axis).textContent = String(z);
    add('text', { class: 'axis-title', x: m.l + (W - m.l - m.r) / 2, y: H - 3, 'text-anchor': 'middle' }).textContent = 'Moneyness z = ln(K/S)/√τ';
    add('text', { class: 'axis-title', x: 12, y: m.t + (H - m.t - m.b) / 2, 'text-anchor': 'middle', transform: `rotate(-90 12 ${m.t + (H - m.t - m.b) / 2})` }).textContent = 'Time left';
    this.hits = [];
    for (const c of cells) {
      const v = value(c);
      const fill = colorFor(v);
      if (!fill) continue;
      const x = m.l + c.zi * cw, y = m.t + (nt - 1 - c.ti) * ch;
      add('rect', { x: x + 1, y: y + 1, width: cw - 2, height: ch - 2, rx: 2, fill });
      if (flags && c.flag) {
        add('rect', { x: x + 1, y: y + 1, width: cw - 2, height: ch - 2, rx: 2, fill: 'none', stroke: 'var(--text-primary)', 'stroke-width': 2 });
        add('path', { d: markerPath(c.flag === 'bump' ? 'up' : 'down', x + cw / 2, y + ch / 2, 3.5), fill: 'var(--text-primary)' });
      }
      this.hits.push({ x, y, c, v });
    }
    // scale legend on the right
    const lx = W - m.r + 14, lh = H - m.t - m.b;
    for (let i = 0; i < 40; i++) {
      const f = 1 - i / 39;
      const v = kind === 'sequential' ? lo + (hi - lo) * f : -lim + 2 * lim * f;
      add('rect', { x: lx, y: m.t + (i * lh) / 40, width: 10, height: lh / 40 + 0.5, fill: colorFor(v) });
    }
    const top = kind === 'sequential' ? hi : lim, bot = kind === 'sequential' ? lo : -lim;
    add('text', { class: 'ref-text', x: lx + 14, y: m.t + 9 }).textContent = fmt(top);
    add('text', { class: 'ref-text', x: lx + 14, y: m.t + lh }).textContent = fmt(bot);
    if (kind !== 'sequential') add('text', { class: 'ref-text', x: lx + 14, y: m.t + lh / 2 + 4 }).textContent = '0';
    if (!cells.length) add('text', { class: 'empty-msg', x: m.l + (W - m.l - m.r) / 2, y: m.t + lh / 2, 'text-anchor': 'middle' }).textContent = 'Not enough history yet';
    svg.onpointermove = (e) => {
      const r = svg.getBoundingClientRect();
      const px = e.clientX - r.left, py = e.clientY - r.top;
      const h = this.hits.find((q) => px >= q.x && px < q.x + cw && py >= q.y && py < q.y + ch);
      if (!h) { this.tip.style.display = 'none'; return; }
      const rows = tip(h.c)();
      this.tip.replaceChildren();
      rows.forEach(([v, k], i) => {
        const row = document.createElement('div');
        if (i === 0 && k == null) { row.className = 't-head'; row.textContent = v; this.tip.appendChild(row); return; }
        row.className = 'row';
        const key = document.createElement('span'); key.className = 'key none';
        const vv = document.createElement('span'); vv.className = 'v'; vv.textContent = v;
        const kk = document.createElement('span'); kk.className = 'k'; kk.textContent = k;
        row.append(key, vv, kk);
        this.tip.appendChild(row);
      });
      this.tip.style.display = 'block';
      let left = h.x + cw + 8;
      if (left + this.tip.offsetWidth > W) left = h.x - this.tip.offsetWidth - 8;
      this.tip.style.left = `${Math.max(0, left)}px`;
      this.tip.style.top = `${Math.max(0, Math.min(h.y, H - this.tip.offsetHeight))}px`;
    };
    svg.onpointerleave = () => (this.tip.style.display = 'none');
  }
}
function hex(h) {
  if (!h || h[0] !== '#') return [128, 128, 128];
  return [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
}
