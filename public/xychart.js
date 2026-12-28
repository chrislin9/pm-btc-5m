// Numeric XY chart (SVG): series of markers with optional connecting lines and
// vertical error bars, a horizontal tolerance band, dashed reference lines,
// optional log-x axis, and a nearest-point hover layer. No dependencies.

import { niceTicks } from '/chart.js';

const NS = 'http://www.w3.org/2000/svg';
const el = (name, attrs = {}, parent) => {
  const n = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, v);
  if (parent) parent.appendChild(n);
  return n;
};

function logTicks(lo, hi) {
  const out = [];
  for (let e = Math.floor(lo); e <= Math.ceil(hi); e++) out.push(e);
  return out.filter((v) => v >= lo - 1e-9 && v <= hi + 1e-9);
}

// marker path centred on (x, y)
export function markerPath(shape, x, y, r) {
  switch (shape) {
    case 'diamond': return `M${x},${y - r * 1.25}L${x + r * 1.25},${y}L${x},${y + r * 1.25}L${x - r * 1.25},${y}Z`;
    case 'up': return `M${x},${y - r * 1.3}L${x + r * 1.2},${y + r * 0.9}L${x - r * 1.2},${y + r * 0.9}Z`;
    case 'down': return `M${x},${y + r * 1.3}L${x + r * 1.2},${y - r * 0.9}L${x - r * 1.2},${y - r * 0.9}Z`;
    default: return `M${x - r},${y}a${r},${r} 0 1,0 ${2 * r},0a${r},${r} 0 1,0 ${-2 * r},0`;
  }
}

export class XYChart {
  /**
   * opts: { height, xFormat, yFormat, xLog (x values are log10), label, tooltip(point, series) -> [[value, label], ...] }
   */
  constructor(container, opts = {}) {
    this.container = container;
    this.o = { height: 260, xFormat: String, yFormat: String, ...opts };
    this.m = { top: 12, right: 70, bottom: 34, left: 52 };
    this.svg = el('svg', { class: 'plot', role: 'img', 'aria-label': opts.label || 'chart', tabindex: '0' }, container);
    this.tip = document.createElement('div');
    this.tip.className = 'tooltip';
    container.style.position = 'relative';
    container.appendChild(this.tip);
    this.svg.addEventListener('pointermove', (e) => this.#hover(e));
    this.svg.addEventListener('pointerleave', () => this.#hide());
    this.svg.addEventListener('keydown', (e) => this.#key(e));
    this.svg.addEventListener('blur', () => this.#hide());
    new ResizeObserver(() => this.data && this.render(this.data)).observe(container);
  }

  get W() { return Math.max(300, this.container.clientWidth); }
  x(v) { const [a, b] = this.data.xDomain; return this.m.left + ((v - a) / (b - a)) * (this.W - this.m.left - this.m.right); }
  y(v) { const [a, b] = this.data.yDomain; const H = this.o.height; return this.m.top + (1 - (v - a) / (b - a)) * (H - this.m.top - this.m.bottom); }

  /**
   * data: { xDomain, yDomain, xLabel, yLabel, xTicks?, yTicks?,
   *   series: [{ label, color, line:boolean, dash, width, points:[{x,y,lo,hi,shape,r,ring,label,flag,meta}] }],
   *   band: { lo, hi, label }, refs: [{ y, label }] | [{ x, label }], emptyText }
   */
  render(data) {
    this.data = data;
    const svg = this.svg, W = this.W, H = this.o.height, m = this.m;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('height', H);
    svg.replaceChildren();
    const defs = el('defs', {}, svg);
    const clipId = `xyclip${Math.random().toString(36).slice(2)}`;
    el('rect', { x: m.left, y: m.top - 6, width: W - m.left - m.right, height: H - m.top - m.bottom + 12 }, el('clipPath', { id: clipId }, defs));
    const grid = el('g', { class: 'grid' }, svg), axis = el('g', { class: 'axis' }, svg);
    const [x0, x1] = data.xDomain, [y0, y1] = data.yDomain;
    const yt = data.yTicks || niceTicks(y0, y1, 4);
    for (const v of yt) {
      const yy = Math.round(this.y(v)) + 0.5;
      el('line', { x1: m.left, x2: W - m.right, y1: yy, y2: yy }, grid);
      el('text', { x: m.left - 8, y: yy + 4, 'text-anchor': 'end' }, axis).textContent = this.o.yFormat(v);
    }
    const xt = data.xTicks || (this.o.xLog ? logTicks(x0, x1) : niceTicks(x0, x1, Math.max(3, Math.floor((W - m.left - m.right) / 90))));
    for (const v of xt) {
      const xx = Math.round(this.x(v)) + 0.5;
      el('line', { x1: xx, x2: xx, y1: m.top, y2: H - m.bottom }, grid);
      el('text', { x: xx, y: H - m.bottom + 15, 'text-anchor': 'middle' }, axis).textContent = this.o.xFormat(v);
    }
    el('line', { class: 'baseline', x1: m.left, x2: W - m.right, y1: H - m.bottom + 0.5, y2: H - m.bottom + 0.5 }, svg);
    if (data.xLabel) el('text', { class: 'axis-title', x: m.left + (W - m.left - m.right) / 2, y: H - 3, 'text-anchor': 'middle' }, svg).textContent = data.xLabel;
    if (data.yLabel) el('text', { class: 'axis-title', x: 12, y: m.top + (H - m.top - m.bottom) / 2, 'text-anchor': 'middle', transform: `rotate(-90 12 ${m.top + (H - m.top - m.bottom) / 2})` }, svg).textContent = data.yLabel;

    const plot = el('g', { 'clip-path': `url(#${clipId})` }, svg);
    if (data.band) {
      const a = this.y(Math.min(data.band.hi, y1)), b = this.y(Math.max(data.band.lo, y0));
      el('rect', { class: 'tol-band', x: m.left, y: a, width: W - m.left - m.right, height: Math.max(0, b - a) }, plot);
      if (data.band.label) el('text', { class: 'ref-text', x: W - m.right + 6, y: (a + b) / 2 + 4 }, svg).textContent = data.band.label;
    }
    const refG = el('g', { class: 'ref' }, svg);
    for (const r of data.refs || []) {
      if (r.y != null && r.y >= y0 && r.y <= y1) {
        const yy = this.y(r.y);
        el('line', { x1: m.left, x2: W - m.right, y1: yy, y2: yy }, refG);
        el('text', { x: W - m.right + 6, y: yy + 4 }, refG).textContent = r.label;
      } else if (r.x != null && r.x >= x0 && r.x <= x1) {
        const xx = this.x(r.x);
        el('line', { x1: xx, x2: xx, y1: m.top, y2: H - m.bottom }, refG);
        el('text', { x: xx + 4, y: m.top + 10 }, refG).textContent = r.label;
      }
    }
    this.hits = [];
    for (const s of data.series) {
      const pts = s.points.filter((p) => p.y != null && Number.isFinite(p.y));
      // error bars first, then line, then markers
      for (const p of pts) {
        if (p.lo == null || p.hi == null) continue;
        const xx = this.x(p.x);
        el('line', { class: 'errbar', x1: xx, x2: xx, y1: this.y(p.hi), y2: this.y(p.lo), style: `stroke:${s.color}` }, plot);
      }
      if (s.line && pts.length > 1) {
        const segs = [];
        let cur = [];
        for (const p of pts) { if (p.gap && cur.length) { segs.push(cur); cur = []; } cur.push(p); }
        if (cur.length) segs.push(cur);
        for (const seg of segs) {
          if (seg.length < 2) continue;
          el('path', { class: 'xy-line', d: seg.map((p, i) => `${i ? 'L' : 'M'}${this.x(p.x).toFixed(1)},${this.y(p.y).toFixed(1)}`).join(''), style: `stroke:${s.color};stroke-width:${s.width || 2}${s.dash ? `;stroke-dasharray:${s.dash}` : ''}` }, plot);
        }
      }
      if (s.noMarkers) continue;
      for (const p of pts) {
        const xx = this.x(p.x), yy = this.y(p.y), r = p.r || 4;
        const fill = p.hollow ? 'var(--surface-1)' : p.fill || s.color;
        el('path', { class: 'xy-mark', d: markerPath(p.shape, xx, yy, r), style: `fill:${fill};stroke:${p.hollow ? s.color : 'var(--surface-1)'};stroke-width:${p.hollow ? 1.5 : 2}` }, plot);
        if (p.ring) el('circle', { cx: xx, cy: yy, r: r + 4, class: 'xy-ring', style: `stroke:${p.ringColor || s.color}` }, plot);
        if (p.label) el('text', { class: 'point-label', x: xx + r + 5, y: yy - r - 2 }, plot).textContent = p.label;
        this.hits.push({ px: xx, py: yy, p, s });
      }
    }
    if (data.emptyText) el('text', { class: 'empty-msg', x: m.left + (W - m.left - m.right) / 2, y: m.top + (H - m.top - m.bottom) / 2, 'text-anchor': 'middle' }, svg).textContent = data.emptyText;
    this.hl = el('circle', { class: 'xy-hl', r: 8, style: 'display:none' }, svg);
  }

  #show(h) {
    if (!h) return this.#hide();
    this.cur = h;
    this.hl.style.display = '';
    this.hl.setAttribute('cx', h.px);
    this.hl.setAttribute('cy', h.py);
    const rows = this.o.tooltip ? this.o.tooltip(h.p, h.s) : [[this.o.yFormat(h.p.y), h.s.label]];
    this.tip.replaceChildren();
    rows.forEach(([v, k], i) => {
      const r = document.createElement('div');
      if (i === 0 && k == null) { r.className = 't-head'; r.textContent = v; this.tip.appendChild(r); return; }
      r.className = 'row';
      const key = document.createElement('span');
      key.className = 'key none';
      const vv = document.createElement('span');
      vv.className = 'v';
      vv.textContent = v;
      const kk = document.createElement('span');
      kk.className = 'k';
      kk.textContent = k;
      r.append(key, vv, kk);
      this.tip.appendChild(r);
    });
    this.tip.style.display = 'block';
    const cw = this.container.clientWidth, tw = this.tip.offsetWidth, th = this.tip.offsetHeight;
    let left = h.px + 14;
    if (left + tw > cw) left = h.px - tw - 14;
    this.tip.style.left = `${Math.max(0, left)}px`;
    this.tip.style.top = `${Math.max(0, Math.min(h.py - th / 2, this.o.height - th))}px`;
  }
  #hide() { this.cur = null; this.tip.style.display = 'none'; if (this.hl) this.hl.style.display = 'none'; }
  #hover(e) {
    if (!this.hits?.length) return;
    const r = this.svg.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    let best = null, bd = 30 * 30;
    for (const h of this.hits) { const d = (h.px - x) ** 2 + (h.py - y) ** 2; if (d < bd) { bd = d; best = h; } }
    best ? this.#show(best) : this.#hide();
  }
  #key(e) {
    if (!this.hits?.length || !['ArrowLeft', 'ArrowRight', 'Escape'].includes(e.key)) return;
    e.preventDefault();
    if (e.key === 'Escape') return this.#hide();
    const order = [...this.hits].sort((a, b) => a.px - b.px);
    let i = this.cur ? order.indexOf(order.find((h) => h.p === this.cur.p)) : -1;
    i = e.key === 'ArrowRight' ? Math.min(order.length - 1, i + 1) : Math.max(0, i < 0 ? order.length - 1 : i - 1);
    this.#show(order[i]);
  }
}
