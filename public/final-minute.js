// "Final minute" card: the expected price of the YES (Up) contract computed
// from the 60-second settlement average, with every step of the calculation
// shown using the live numbers. Math lives in /lib/settle.js.

import { computeObservation, SETTLE_AVG_SEC, SECONDS_PER_YEAR } from '/lib/bs.js';
import { finalMinuteForecast, realizedVolFromSeries } from '/lib/settle.js';
import { specSigma } from '/lib/pricing.js';
import { XYChart } from '/xychart.js';

const A = SETTLE_AVG_SEC;
const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------ formatting
const pct = (v, d = 1) => (v == null || !Number.isFinite(v) ? '–' : `${(v * 100).toFixed(d)}%`);
const cents = (v, d = 1) => (v == null ? '–' : `${(v * 100).toFixed(d)}¢`);
// probabilities: say "<0.1¢" / ">99.9¢" rather than rounding a live chance to a certainty
const pCents = (v) => (v == null ? '–' : v > 0 && v < 0.0005 ? '<0.1¢' : v < 1 && v > 0.9995 ? '>99.9¢' : cents(v));
const pPct = (v, d = 1) => (v == null ? '–' : v > 0 && v < 0.5 * 10 ** (-d - 2) ? `<${(10 ** -d).toFixed(d)}%` : v < 1 && v > 1 - 0.5 * 10 ** (-d - 2) ? `>${(100 - 10 ** -d).toFixed(d)}%` : pct(v, d));
const num = (v, d = 2) => v.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
const usd = (v, d = 2) => (v == null || !Number.isFinite(v) ? '–' : `${v < 0 ? '−' : ''}$${num(Math.abs(v), d)}`);
const sUsd = (v, d = 2) => (v == null || !Number.isFinite(v) ? '–' : `${v >= 0 ? '+' : '−'}$${num(Math.abs(v), d)}`);
const sCents = (v) => { if (v == null) return '–'; const t = Math.abs(v * 100).toFixed(1); return `${+t === 0 ? '±' : v > 0 ? '+' : '−'}${t}¢`; };
const sNum = (v, d = 2) => (v == null || !Number.isFinite(v) ? '–' : `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(d)}`);
const hms = (t) => new Date(t).toLocaleTimeString([], { hour12: false });
const hm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const mmss = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;

const VOL_LABEL = { mm: 'Market-maker fit (σ only; normal tails here)', brti: 'BRTI 1 s realized, last 10 min', rv15: 'Coinbase 1 min realized, last 15 min', rv60: 'Coinbase 1 min realized, last hour', implied: 'Market implied (averaging model) at T−60 s' };
const VOL_SHORT = { mm: 'Market-maker fit', brti: 'BRTI 1 s, 10 min', rv15: 'Coinbase 15 min', rv60: 'Coinbase 1 h', implied: 'Implied at T−60 s' };

export function initFinalMinute({ getState, spotFor, saveSettings }) {
  const charts = {
    p: new XYChart($('c-fm-p'), { height: 220, label: 'YES price through the final minute: model vs market', xFormat: (v) => (v === 0 ? 'T' : `T${v}s`), yFormat: (v) => `${Math.round(v * 100)}¢`, tooltip: tip }),
    d: new XYChart($('c-fm-d'), { height: 220, label: 'Known average, spot and required average relative to the price to beat', xFormat: (v) => (v === 0 ? 'T' : `T${v}s`), yFormat: (v) => sUsd(v, Math.abs(v) >= 100 ? 0 : v % 1 ? 1 : 0), tooltip: tip }),
  };
  function tip(p) {
    return [[`T−${-p.x} s · ${hms(p.meta.t)}`], ...p.meta.rows];
  }

  // volatility selector
  const seg = $('fm-vol');
  const sync = () => seg.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === volKey())));
  const volKey = () => getState().settings.fmVol || 'brti';
  seg.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    getState().settings.fmVol = b.dataset.v;
    saveSettings();
    sync();
    render();
  });
  sync();
  $('fm-c1-legend').replaceChildren(legendItem('var(--series-1)', 'Model (expected YES price)'), legendItem('var(--series-2)', 'Market mid'));
  $('fm-c2-legend').replaceChildren(legendItem('var(--series-1)', 'Known average − K'), legendItem('var(--series-2)', 'Spot − K'), legendItem('var(--series-3)', 'Required average of remaining − K', '4 3'));

  // ---------------------------------------------------------- inputs
  // Sum/count of recorded prints of the same window in [T-60, t).
  function knownFor(samples, i, source) {
    const s = samples[i];
    const from = s.we - A * 1000;
    let sum = 0, n = 0;
    for (let j = i - 1; j >= 0 && samples[j].slug === s.slug && samples[j].t >= from; j--) {
      if (samples[j].src !== 'live') continue;
      const v = spotFor(samples[j], source).S;
      if (v != null) { sum += v; n++; }
    }
    return { knownSum: sum, knownCount: n };
  }

  function brtiRealized(samples, i) {
    const cutoff = samples[i].t - 600000;
    const pts = [];
    for (let j = i; j >= 0 && samples[j].t > cutoff; j--) if (samples[j].src === 'live' && samples[j].brti != null) pts.push({ t: samples[j].t, v: samples[j].brti });
    return realizedVolFromSeries(pts.reverse());
  }

  // Median averaging-model IV of the window over the 30 s before min(t, T-60).
  const impliedCache = new Map();
  function impliedFor(samples, i, source) {
    const s = samples[i];
    const until = Math.min(s.t + 1, s.we - A * 1000);
    const key = `${s.slug}|${source}|${until >= s.we - A * 1000 ? 'final' : s.t}`;
    if (impliedCache.has(key)) return impliedCache.get(key);
    const ivs = [];
    for (let j = i; j >= 0 && samples[j].slug === s.slug; j--) {
      const q = samples[j];
      if (q.t >= until || q.src !== 'live') continue;
      if (q.t < until - 30000) break;
      const o = computeObservation({ bid: q.bid, ask: q.ask, S: spotFor(q, source).S, K: q.K, nowSec: q.t / 1000, endSec: q.we / 1000, model: 'avg' });
      if (o.iv != null) ivs.push(o.iv);
    }
    ivs.sort((a, b) => a - b);
    const r = ivs.length >= 3 ? { sigma: ivs[Math.floor(ivs.length / 2)], n: ivs.length, final: until === s.we - A * 1000 } : null;
    if (r?.final) impliedCache.set(key, r);
    if (impliedCache.size > 200) impliedCache.delete(impliedCache.keys().next().value);
    return r;
  }

  function sigmaFor(key, samples, i, source) {
    const { rv, fb, calibration } = getState();
    if (key === 'mm') {
      if (!calibration?.ok) return { sigma: null, note: calibration?.reason || 'not fitted yet' };
      const fe = fb.at(samples[i].t, samples[i].slug);
      const sg = fe ? specSigma(calibration.best, fe, 2) : null;
      return sg ? { sigma: sg, note: describeFit(calibration.best) } : { sigma: null, note: 'estimator warming up' };
    }
    if (key === 'brti') { const r = brtiRealized(samples, i); return r ? { sigma: r.sigma, note: `${Math.round(r.spanSec / 60)} min of 1 s BRTI returns` } : { sigma: null, note: 'needs 2+ min of recorded BRTI' }; }
    if (key === 'rv15') return rv?.rv15m ? { sigma: rv.rv15m, note: 'current value' } : { sigma: null, note: 'not loaded yet' };
    if (key === 'rv60') return rv?.rv60m ? { sigma: rv.rv60m, note: 'current value' } : { sigma: null, note: 'not loaded yet' };
    const r = impliedFor(samples, i, source);
    return r ? { sigma: r.sigma, note: r.final ? `median of ${r.n} s before T−60 s` : `median of the last ${r.n} s (T−60 s not reached yet)` } : { sigma: null, note: 'no averaging-model IV in the 30 s before T−60 s' };
  }

  function computeAt(i, key) {
    const { samples, settings } = getState();
    const s = samples[i];
    const sp = spotFor(s, settings.source);
    const sig = sigmaFor(key, samples, i, settings.source);
    const mid = s.bid > 0 && s.ask > 0 && s.ask >= s.bid ? (s.bid + s.ask) / 2 : null;
    const f = finalMinuteForecast({ nowSec: s.t / 1000, endSec: s.we / 1000, S: sp.S, K: s.K, ...knownFor(samples, i, settings.source), sigma: sig.sigma, mid });
    return { s, f, mid, S: sp.S, used: sp.used, sig };
  }

  // ---------------------------------------------------------- render
  function render() {
    const st = getState();
    const { samples } = st;
    let i = samples.length - 1;
    while (i >= 0 && samples[i].src !== 'live') i--;
    if (i < 0) return renderEmpty('Waiting for the first live quote…');
    const key = volKey();
    const cur = computeAt(i, key);
    const { s, f } = cur;
    if (f.error) return renderEmpty(f.error === 'no-strike' ? 'The price to beat is not published yet' : f.error === 'no-spot' ? 'No spot price from the selected source' : 'Window closed; waiting for the next one');

    const now = Date.now() - (st.clockSkew || 0);
    const left = Math.max(0, (s.we - now) / 1000);
    const srcLabel = { brti: 'BRTI', adj: 'Coinbase + BRTI basis', cb: 'Coinbase mid' }[cur.used];
    $('fm-subtitle').textContent = f.n === 0
      ? `Preview for the ${hm(s.ws)}–${hm(s.we)} window: the averaging starts in ${mmss(f.g + 1)}, so nothing is fixed yet. Prints = ${srcLabel}.`
      : f.m === 0
        ? `All 60 prints of the ${hm(s.ws)}–${hm(s.we)} window are fixed. Prints = ${srcLabel}.`
        : `Live: ${mmss(left)} left in the ${hm(s.ws)}–${hm(s.we)} window, as of ${hms(s.t)}. Prints = ${srcLabel}.`;

    // progress
    $('fm-pct').textContent = `${pct(f.fracDetermined, 0)} (${f.n} of ${A} prints)`;
    $('fm-bar').setAttribute('aria-valuenow', String(f.n));
    $('fm-bar-fill').style.width = `${f.fracDetermined * 100}%`;
    $('fm-pct-sub').textContent = f.n === 0
      ? `Each of the 60 prints will carry 1/60 = ${pct(1 / A, 2)} of the settlement.`
      : `${f.m} prints to come; each carries 1/60 = ${pct(1 / A, 2)}. A $1 move in spot now moves the settlement by $${f.spotSensitivity.toFixed(2)}. ` +
        `${f.recorded} of ${f.n} fixed seconds recorded${f.recorded < f.n ? ' (missing seconds are filled with the recorded mean)' : ''}.`;

    renderTiles(cur);
    renderSteps(cur, srcLabel);
    renderSensitivity(i, cur);
    renderCharts(i, key, s);
  }

  function setTile(id, value, sub, cls) {
    const v = $(id);
    v.textContent = value;
    v.className = `value${cls ? ` ${cls}` : ''}`;
    $(`${id}-sub`).textContent = sub;
  }
  const dirCls = (v) => (v == null ? '' : v >= 0 ? 'up' : 'down');

  function renderTiles({ s, f, mid, sig, S }) {
    const edge = f.pYes != null && mid != null ? f.pYes - mid : null;
    setTile('fm-p', pCents(f.pYes), mid != null ? `Market mid ${cents(mid)} (bid ${cents(s.bid, 0)} / ask ${cents(s.ask, 0)}) · model − mid ${sCents(edge)}` : 'No two-sided market quote');
    if (f.n === 0) setTile('fm-known', '–', 'No prints fixed until the final minute starts');
    else setTile('fm-known', sUsd(f.knownVsK), `Mean of the ${f.n} fixed prints: ${usd(f.knownAvg)}`, dirCls(f.knownVsK));
    if (f.m === 0) {
      setTile('fm-req', '–', 'Nothing left to come');
      setTile('fm-move', '–', '');
      setTile('fm-flip', f.pYes ? 'Up' : 'Down', `Settlement ${usd(f.F)} (${sUsd(f.FvsK)} vs K) is decided`, f.pYes ? 'up' : 'down');
    } else {
      setTile('fm-req', `K ${sUsd(f.requiredVsK)}`, `Each of the ${f.m} remaining prints must average at least ${usd(f.required)} for YES, ${Math.abs(f.requiredVsK) < 0.005 ? 'exactly at' : `${usd(Math.abs(f.requiredVsK))} ${f.requiredVsK > 0 ? 'above' : 'below'}`} the strike`, dirCls(-f.requiredVsK));
      setTile('fm-move', sUsd(f.requiredVsS), f.z != null ? `From spot ${usd(S)}: ${Math.abs(f.z).toFixed(2)} sd of the remaining average (sd ${usd(f.sdRemaining)})` : `Needs a volatility (${sig.note})`);
      setTile('fm-flip', pPct(f.pFlip), `Leader if spot holds: ${f.leading} (settlement ${usd(f.F)}, ${sUsd(f.FvsK)} vs K)`, f.leading === 'Up' ? 'up' : 'down');
    }
    const ms = f.marketSigmaStatus;
    setTile('fm-mkt', ms === 'ok' ? pct(f.marketSigma) : '–',
      ms === 'ok' ? `σ that makes this model equal the mid; forecast uses ${pct(f.sigma)}${f.z != null && Math.abs(f.z) < 0.15 ? '. Spot is near the strike, so a 1¢ change in the mid moves this a lot' : ''}`
        : ms === 'mismatch' ? 'Mid and spot disagree on the leader, so no σ fits'
          : ms === 'boundary' ? 'Mid is at 0 or 1' : f.m === 0 ? 'Nothing left to price' : 'No two-sided market quote');
  }

  // Each step: [title, formula-with-numbers, explanation]
  function renderSteps({ s, f, S, sig }, srcLabel) {
    const K = s.K;
    const steps = [];
    const start = s.we - A * 1000;
    if (f.n > 0) {
      steps.push(['Prints already fixed', `n = ${f.n} of 60  (seconds ${hms(start)} – ${hms(s.t)})`, `${f.recorded} recorded${f.recorded < f.n ? `, ${f.n - f.recorded} missing and filled with the recorded mean` : ''}. Share determined = n/60 = ${pct(f.fracDetermined)}.`]);
      steps.push(['Known average', `Ā = ${usd(f.knownAvg)}      Ā − K = ${usd(f.knownAvg)} − ${usd(K)} = ${sUsd(f.knownVsK)}`, `Mean of the fixed ${srcLabel} prints, including the current one (S = ${usd(S)}).`]);
    } else {
      steps.push(['Prints already fixed', `n = 0 of 60`, `The averaging window ${hms(start)} – ${hms(s.we - 1000)} has not started; the first print is ${f.g + 1} s away.`]);
    }
    if (f.m === 0) {
      steps.push(['Settlement', `settlement = Ā = ${usd(f.F)}  ${f.F >= K ? '≥' : '<'}  K = ${usd(K)}`, `All prints are fixed: YES is worth ${f.pYes ? '$1' : '$0'}.`]);
    } else {
      steps.push([`Required average of the m = ${f.m} remaining prints`,
        f.n > 0 ? `R* = (60·K − n·Ā) / m = (60 × ${num(K)} − ${f.n} × ${num(f.knownAvg)}) / ${f.m} = ${usd(f.required)}` : `R* = (60·K − 0) / 60 = K = ${usd(f.required)}`,
        `YES wins exactly when the remaining prints average ≥ R*. R* − K = ${sUsd(f.requiredVsK)} (each remaining print must on average sit this far from the strike); R* − S = ${sUsd(f.requiredVsS)} (the average move from spot needed).`]);
      if (f.sigma1 == null) {
        steps.push(['Volatility', 'σ unavailable', `${VOL_LABEL[volKey()]}: ${sig.note}. Pick another source above.`]);
      } else {
        steps.push(['Volatility per second', `σ₁ = S·σ / √(seconds per year) = ${num(S)} × ${pct(f.sigma)} / √${num(SECONDS_PER_YEAR, 0)} = ${usd(f.sigma1, 3)} per √s`, `σ = ${VOL_LABEL[volKey()]} (${sig.note}).`]);
        const gTxt = f.g > 0 ? `${f.g} + ` : '';
        steps.push(['Spread of the remaining average', `sd(R) = σ₁·√[${f.g > 0 ? 'g + ' : ''}(m+1)(2m+1)/(6m)] = ${usd(f.sigma1, 3)} × √(${gTxt}${((f.m + 1) * (2 * f.m + 1) / (6 * f.m)).toFixed(3)}) = ${usd(f.sdRemaining)}`,
          `The remaining prints are points on one random-walk path starting at S, so they are correlated: their average varies like ${f.varFactor.toFixed(1)} s of motion, not ${f.g + f.m} s.${f.g > 0 ? ` g = ${f.g} s of motion before the averaging starts.` : ''}`]);
        steps.push(['Standardize the gap', `z = (R* − S) / sd(R) = (${num(f.required)} − ${num(S)}) / ${num(f.sdRemaining)} = ${sNum(f.z)}`, `The needed move is ${Math.abs(f.z).toFixed(2)} standard deviations ${f.z > 0 ? 'up' : 'down'}.`]);
        steps.push(['Probability = expected YES price', `P(YES) = P(R ≥ R*) = N(−z) = N(${sNum(-f.z)}) = ${pPct(f.pYes, 2)}  →  ${pCents(f.pYes)}`, `N is the standard normal CDF. Equivalently N((F − K)/sd(settlement)), with F = ${usd(f.F)} the settlement if spot holds and sd(settlement) = sd(R)·m/60 = ${usd(f.sdSettle)}.`]);
      }
    }
    const ol = $('fm-steps');
    ol.replaceChildren();
    for (const [title, formula, expl] of steps) {
      const li = document.createElement('li');
      const t = document.createElement('div'); t.className = 'fm-step-title'; t.textContent = title;
      const c = document.createElement('code'); c.className = 'formula'; c.textContent = formula;
      const p = document.createElement('div'); p.className = 'fm-step-expl'; p.textContent = expl;
      li.append(t, c, p);
      ol.appendChild(li);
    }
  }

  function renderSensitivity(i, cur) {
    const tbl = $('fm-sens');
    tbl.replaceChildren();
    const head = tbl.createTHead().insertRow();
    for (const h of ['Volatility source', 'σ (annual)', 'sd(R)', 'z', 'P(YES)', 'vs mid']) { const th = document.createElement('th'); th.textContent = h; head.appendChild(th); }
    const body = tbl.createTBody();
    const sel = volKey();
    for (const key of ['brti', 'rv15', 'rv60', 'implied', 'mm']) {
      const { f } = key === sel ? cur : computeAt(i, key);
      const tr = body.insertRow();
      if (key === sel) tr.className = 'fm-sel';
      const edge = f.pYes != null && cur.mid != null && f.m > 0 ? f.pYes - cur.mid : null;
      for (const c of [VOL_SHORT[key] + (key === sel ? ' (selected)' : ''), pct(f.sigma), usd(f.sdRemaining), f.z != null ? sNum(f.z) : '–', pCents(f.pYes), sCents(edge)]) tr.insertCell().textContent = c;
    }
    const f = cur.f;
    const tr = body.insertRow();
    tr.className = 'fm-mkt-row';
    const sdMkt = f.marketSigma != null ? f.sdRemaining * (f.marketSigma / f.sigma) : null;
    for (const c of ['Market mid (backed out)', pct(f.marketSigma), Number.isFinite(sdMkt) ? usd(sdMkt) : '–', Number.isFinite(sdMkt) ? sNum(f.requiredVsS / sdMkt) : '–', cents(cur.mid), cur.mid != null ? '±0.0¢' : '–']) tr.insertCell().textContent = c;
    $('fm-sens-note').textContent = 'How the likelihood is set: under a driftless random walk the remaining prints average to a normal variable centred on today’s spot, with sd(R) set by σ and the number and timing of the remaining prints. P(YES) is the chance it lands at or above R*. The only judgment call is σ, so every source is shown. The last row reverses the calculation and asks which σ makes it match the market.';
  }

  // ---------------------------------------------------------- charts
  function renderCharts(iLive, key, sLive) {
    const { samples, windows } = getState();
    // focus: the live window if its final minute has begun, else the latest window with a recorded final minute
    let slug = null;
    for (let j = iLive; j >= 0; j--) {
      const q = samples[j];
      if (q.src === 'live' && q.t >= q.we - A * 1000) { slug = q.slug; break; }
    }
    const idx = [];
    if (slug) for (let j = iLive; j >= 0 && (samples[j].slug === slug || idx.length === 0); j--) {
      const q = samples[j];
      if (q.slug !== slug) continue;
      if (q.src === 'live' && q.t >= q.we - A * 1000) idx.push(j);
      else if (q.t < q.we - A * 1000) break;
    }
    idx.reverse();
    if (!idx.length) {
      const empty = { xDomain: [-60, 0], yDomain: [0, 1], series: [], emptyText: 'No final minute recorded yet' };
      charts.p.render(empty);
      charts.d.render({ ...empty, yDomain: [-10, 10] });
      $('fm-chart-note').textContent = '';
      return;
    }
    const first = samples[idx[0]];
    const replay = slug !== sLive.slug || sLive.t < sLive.we - A * 1000;
    const w = windows.get(slug) || {};
    const pts = idx.map((j) => ({ j, ...computeAt(j, key) }));
    const x = (q) => (q.t - q.we) / 1000;
    const rowsFor = (r) => [
      [pCents(r.f.pYes), 'Model YES price'], [cents(r.mid), 'Market mid'],
      [sUsd(r.f.knownVsK), 'Known avg − K'], [sUsd(r.S - r.s.K), 'Spot − K'], [r.f.requiredVsK != null ? sUsd(r.f.requiredVsK) : '–', 'Required avg − K'],
      [`${r.f.n}/60`, 'Prints fixed'], [r.f.z != null ? sNum(r.f.z) : '–', 'z'],
    ];
    const mk = (r, y) => ({ x: x(r.s), y, r: 2.5, meta: { t: r.s.t, rows: rowsFor(r) } });
    charts.p.render({
      xDomain: [-60, 0], yDomain: [0, 1], yTicks: [0, 0.25, 0.5, 0.75, 1], xTicks: [-60, -45, -30, -15, 0],
      refs: [{ y: 0.5, label: '50¢' }],
      series: [
        { label: 'Market mid', color: 'var(--series-2)', line: true, points: pts.filter((r) => r.mid != null).map((r) => mk(r, r.mid)) },
        { label: 'Model', color: 'var(--series-1)', line: true, points: pts.filter((r) => r.f.pYes != null).map((r) => mk(r, r.f.pYes)) },
      ],
      emptyText: pts.some((r) => r.f.pYes != null) ? null : 'No volatility available for the model',
    });
    // dollars vs K; keep the axis on spot and the known average, clip the required average
    const base = [];
    for (const r of pts) { if (r.f.knownVsK != null) base.push(r.f.knownVsK); if (r.S != null) base.push(r.S - r.s.K); }
    let lo = Math.min(0, ...base), hi = Math.max(0, ...base);
    const span = Math.max(hi - lo, 10);
    lo -= span * 0.6; hi += span * 0.6;
    let clipped = 0;
    const reqPts = [];
    for (const r of pts) {
      const v = r.f.requiredVsK;
      if (v == null) continue;
      if (v < lo || v > hi) { clipped++; reqPts.push({ ...mk(r, v), gap: true, y: null }); continue; }
      reqPts.push(mk(r, v));
    }
    // mark the first in-range point after a clipped run as a gap start
    for (let k = 1; k < reqPts.length; k++) if (reqPts[k - 1].y == null && reqPts[k].y != null) reqPts[k].gap = true;
    charts.d.render({
      xDomain: [-60, 0], yDomain: [lo, hi], xTicks: [-60, -45, -30, -15, 0],
      refs: [{ y: 0, label: 'K' }],
      series: [
        { label: 'Required', color: 'var(--series-3)', line: true, dash: '4 3', points: reqPts.filter((p) => p.y != null) },
        { label: 'Spot − K', color: 'var(--series-2)', line: true, points: pts.filter((r) => r.S != null).map((r) => mk(r, r.S - r.s.K)) },
        { label: 'Known − K', color: 'var(--series-1)', line: true, points: pts.filter((r) => r.f.knownVsK != null).map((r) => mk(r, r.f.knownVsK)) },
      ],
    });
    const head = replay ? `Replay: final minute of the ${hm(first.ws)}–${hm(first.we)} window` : `This window (${hm(first.ws)}–${hm(first.we)})`;
    $('fm-c1-title').textContent = `YES price through the final minute · ${head}`;
    $('fm-c2-title').textContent = 'Averages vs the price to beat';
    const notes = [];
    if (replay) {
      const last = pts[pts.length - 1];
      const allFixed = last.f.n === A && last.f.recorded >= A * 0.9;
      if (w.settle != null && allFixed) notes.push(`Check: recorded 60-print average ${usd(last.f.knownAvg)} vs official settlement ${usd(w.settle)} (${sUsd(last.f.knownAvg - w.settle)}); outcome ${w.outcome}.`);
      else if (w.settle != null) notes.push(`Official settlement ${usd(w.settle)}, outcome ${w.outcome}.`);
      else notes.push('Official settlement not published yet.');
      if (key === 'rv15' || key === 'rv60') notes.push('Coinbase realized vol is only known now, so the replay uses today’s value.');
    }
    if (clipped) notes.push(`${clipped} second${clipped > 1 ? 's' : ''} where the required average is off the axis (few prints left, so a small gap needs a large average).`);
    $('fm-chart-note').textContent = notes.join(' ');
  }

  function renderEmpty(msg) {
    $('fm-subtitle').textContent = msg;
    for (const id of ['fm-p', 'fm-known', 'fm-req', 'fm-move', 'fm-flip', 'fm-mkt']) setTile(id, '–', '');
    $('fm-pct').textContent = '–';
    $('fm-bar-fill').style.width = '0%';
    $('fm-pct-sub').textContent = '';
    $('fm-steps').replaceChildren();
    $('fm-sens').replaceChildren();
  }

  return { render };
}

function describeFit(b) {
  return b.vol === 'const' ? `fitted constant σ, final-minute ×${(b.multFinal ?? 1).toFixed(2)}` : `${b.mult.toFixed(2)} × EWMA(${b.vol / 60} min) of ${b.src}, final-minute ×${(b.multFinal ?? 1).toFixed(2)}`;
}

function legendItem(color, text, dash) {
  const span = document.createElement('span');
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 18 10');
  svg.setAttribute('aria-hidden', 'true');
  const l = document.createElementNS(ns, 'line');
  for (const [k, v] of Object.entries({ x1: 1, y1: 5, x2: 17, y2: 5, stroke: color, 'stroke-width': 2, 'stroke-linecap': 'round' })) l.setAttribute(k, v);
  if (dash) l.setAttribute('stroke-dasharray', dash);
  svg.appendChild(l);
  span.append(svg, text);
  return span;
}
