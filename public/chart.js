// Minimal SVG time-series chart: lines with gaps, dots, a band, dashed
// reference lines, a rug of excluded points, crosshair hooks. No dependencies.

const NS = 'http://www.w3.org/2000/svg';
const el = (name, attrs = {}, parent) => {
  const n = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, v);
  if (parent) parent.appendChild(n);
  return n;
};
let clipSeq = 0;

export function niceTicks(lo, hi, count = 5) {
  if (!(hi > lo)) return [lo];
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || 10 * mag;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(+v.toFixed(10));
  return out;
}

const TIME_STEPS = [60, 300, 900, 1800, 3600, 7200, 10800, 21600, 43200].map((s) => s * 1000);
function timeTicks(lo, hi, maxTicks) {
  const step = TIME_STEPS.find((s) => (hi - lo) / s <= maxTicks) || TIME_STEPS[TIME_STEPS.length - 1];
  const out = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi; t += step) out.push(t);
  return out;
}
const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

export class TimeChart {
  constructor(container, { height = 240, yFormat = (v) => String(v), label = 'chart', onHover, onLeave, onKey } = {}) {
    this.container = container;
    this.height = height;
    this.yFormat = yFormat;
    this.margin = { top: 10, right: 64, bottom: 26, left: 52 };
    this.onHover = onHover;
    this.onLeave = onLeave;
    this.svg = el('svg', { class: 'plot', role: 'img', 'aria-label': label, tabindex: '0' }, container);
    this.clipId = `clip${++clipSeq}`;
    this.data = null;
    this.svg.addEventListener('pointermove', (e) => {
      if (!this.data) return;
      const r = this.svg.getBoundingClientRect();
      const px = e.clientX - r.left;
      this.onHover?.(this.xInv(px), this, e);
    });
    this.svg.addEventListener('pointerleave', () => this.onLeave?.(this));
    this.svg.addEventListener('keydown', (e) => onKey?.(e, this));
    this.svg.addEventListener('blur', () => this.onLeave?.(this));
    new ResizeObserver(() => this.data && this.render(this.data)).observe(container);
  }

  get width() { return Math.max(320, this.container.clientWidth); }
  x(t) { const { left, right } = this.margin; return left + ((t - this.data.xMin) / (this.data.xMax - this.data.xMin)) * (this.width - left - right); }
  xInv(px) { const { left, right } = this.margin; return this.data.xMin + ((px - left) / (this.width - left - right)) * (this.data.xMax - this.data.xMin); }
  y(v) { const { top, bottom } = this.margin; const [a, b] = this.data.yDomain; return top + (1 - (v - a) / (b - a)) * (this.height - top - bottom); }

  // data: { xMin, xMax, yDomain:[a,b], yTicks?, lines:[[[t,v],...]], thinLines, dots:[[t,v]], bands:[[[t,lo,hi],...]],
  //         refs:[{y,label}], rug:[t], endLabel:{t,v,text}, emptyText,
  //         series:[{segs:[[[t,v],...]], color, dash, width}]  (extra coloured lines),
  //         colorBands:[{segs:[[[t,lo,hi],...]], color}], shades:[{t0,t1,label}] (regime spans) }
  render(data) {
    this.data = data;
    const svg = this.svg;
    const W = this.width, H = this.height, m = this.margin;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('height', H);
    svg.replaceChildren();
    const defs = el('defs', {}, svg);
    const cp = el('clipPath', { id: this.clipId }, defs);
    el('rect', { x: m.left, y: m.top - 1, width: W - m.left - m.right, height: H - m.top - m.bottom + 2 }, cp);

    // grid + axes
    const grid = el('g', { class: 'grid' }, svg);
    const axis = el('g', { class: 'axis' }, svg);
    const yTicks = data.yTicks || niceTicks(data.yDomain[0], data.yDomain[1], 4);
    for (const v of yTicks) {
      const yy = Math.round(this.y(v)) + 0.5;
      el('line', { x1: m.left, x2: W - m.right, y1: yy, y2: yy }, grid);
      el('text', { x: m.left - 8, y: yy + 4, 'text-anchor': 'end' }, axis).textContent = this.yFormat(v);
    }
    const xt = timeTicks(data.xMin, data.xMax, Math.max(2, Math.floor((W - m.left - m.right) / 80)));
    for (const t of xt) {
      const xx = Math.round(this.x(t)) + 0.5;
      el('line', { x1: xx, x2: xx, y1: m.top, y2: H - m.bottom }, grid);
      el('text', { x: xx, y: H - m.bottom + 16, 'text-anchor': 'middle' }, axis).textContent = fmtTime(t);
    }
    el('line', { class: 'baseline', x1: m.left, x2: W - m.right, y1: H - m.bottom + 0.5, y2: H - m.bottom + 0.5 }, svg);

    const plot = el('g', { 'clip-path': `url(#${this.clipId})` }, svg);
    const pxW = W - m.left - m.right;

    for (const sh of data.shades || []) {
      const x0 = Math.max(m.left, this.x(sh.t0)), x1 = Math.min(W - m.right, this.x(sh.t1));
      if (x1 <= x0) continue;
      el('rect', { class: 'regime-shade', x: x0, y: m.top, width: x1 - x0, height: H - m.top - m.bottom }, plot);
      if (sh.label && x1 - x0 > 60) el('text', { class: 'regime-shade-label', x: x0 + 4, y: m.top + 11 }, svg).textContent = sh.label;
    }
    for (const cb of data.colorBands || []) for (const band of cb.segs) {
      if (band.length < 2) continue;
      const top = band.map(([t, , hi]) => `${this.x(t).toFixed(1)},${this.y(hi).toFixed(1)}`);
      const bot = band.slice().reverse().map(([t, lo]) => `${this.x(t).toFixed(1)},${this.y(lo).toFixed(1)}`);
      el('path', { d: `M${top.join('L')}L${bot.join('L')}Z`, style: `fill:${cb.color};stroke:none` }, plot);
    }

    for (const band of data.bands || []) {
      if (band.length < 2) continue;
      const top = band.map(([t, , hi]) => `${this.x(t).toFixed(1)},${this.y(hi).toFixed(1)}`);
      const bot = band.slice().reverse().map(([t, lo]) => `${this.x(t).toFixed(1)},${this.y(lo).toFixed(1)}`);
      el('path', { class: 'series-band', d: `M${top.join('L')}L${bot.join('L')}Z` }, plot);
    }
    // reference lines sit over fills, under data lines
    const refG = el('g', { class: 'ref' }, svg);
    const end = data.endLabel;
    const endY = end && this.x(end.t) > W - m.right - 70 ? this.y(end.v) : null;
    for (const r of data.refs || []) {
      if (r.y < data.yDomain[0] || r.y > data.yDomain[1]) continue;
      const yy = this.y(r.y);
      el('line', { x1: m.left, x2: W - m.right, y1: yy, y2: yy }, refG);
      // keep the reference name clear of the live end label in the same margin
      let ly = yy + 4;
      if (endY != null && Math.abs(endY - yy) < 14) ly = endY > yy ? endY - 12 : endY + 18;
      el('text', { x: W - m.right + 6, y: ly }, refG).textContent = r.label;
    }
    for (const seg of data.thinLines || []) this.#line(plot, seg, pxW, 'series-line thin');
    for (const seg of data.lines || []) this.#line(plot, seg, pxW, 'series-line');
    for (const sr of data.series || []) for (const seg of sr.segs) {
      const path = this.#line(plot, seg, pxW, 'series-line');
      if (path) path.setAttribute('style', `stroke:${sr.color};stroke-width:${sr.width || 2}${sr.dash ? `;stroke-dasharray:${sr.dash}` : ''}`);
    }
    for (const [t, v] of data.dots || []) el('circle', { class: 'series-dot', cx: this.x(t), cy: this.y(v), r: 4 }, plot);
    if (data.rug?.length) {
      const g = el('g', {}, svg);
      const yb = H - m.bottom;
      let lastPx = -10;
      for (const t of data.rug) {
        const px = this.x(t);
        if (px - lastPx < 1.5) continue;
        lastPx = px;
        el('line', { class: 'rug', x1: px, x2: px, y1: yb - 6, y2: yb }, g);
      }
    }
    if (data.endLabel && data.endLabel.v >= data.yDomain[0] && data.endLabel.v <= data.yDomain[1]) {
      const { t, v, text } = data.endLabel;
      const px = Math.min(this.x(t), W - m.right);
      el('circle', { class: 'series-dot', cx: px, cy: this.y(v), r: 4 }, svg);
      el('text', { class: 'end-label', x: px + 8, y: this.y(v) + 4 }, svg).textContent = text;
    }
    if (data.emptyText) {
      el('text', { class: 'empty-msg', x: m.left + pxW / 2, y: m.top + (H - m.top - m.bottom) / 2, 'text-anchor': 'middle' }, svg).textContent = data.emptyText;
    }
    this.cross = el('g', { style: 'display:none' }, svg);
    this.crossLine = el('line', { class: 'crosshair', y1: m.top, y2: H - m.bottom }, this.cross);
    this.crossDot = el('circle', { class: 'cross-dot', r: 4.5 }, this.cross);
  }

  // per-pixel-column min/max decimation keeps long histories cheap to draw
  #line(parent, pts, pxW, cls) {
    if (pts.length < 2) {
      if (pts.length === 1) el('circle', { class: 'series-dot', cx: this.x(pts[0][0]), cy: this.y(pts[0][1]), r: 2.5 }, parent);
      return;
    }
    let d = '';
    if (pts.length > pxW * 2) {
      let col = null, mn, mx, first, last;
      const flush = () => {
        if (col == null) return;
        d += `${d ? 'L' : 'M'}${col},${this.y(first).toFixed(1)}L${col},${this.y(mn).toFixed(1)}L${col},${this.y(mx).toFixed(1)}L${col},${this.y(last).toFixed(1)}`;
      };
      for (const [t, v] of pts) {
        const c = Math.round(this.x(t));
        if (c !== col) { flush(); col = c; mn = mx = first = last = v; }
        else { mn = Math.min(mn, v); mx = Math.max(mx, v); last = v; }
      }
      flush();
    } else {
      d = pts.map(([t, v], i) => `${i ? 'L' : 'M'}${this.x(t).toFixed(1)},${this.y(v).toFixed(1)}`).join('');
    }
    return el('path', { class: cls, d }, parent);
  }

  showCrosshair(t, v) {
    if (!this.data || !this.cross) return;
    const px = this.x(t);
    this.cross.style.display = '';
    this.crossLine.setAttribute('x1', px);
    this.crossLine.setAttribute('x2', px);
    const inside = v != null && v >= this.data.yDomain[0] && v <= this.data.yDomain[1];
    this.crossDot.style.display = inside ? '' : 'none';
    if (inside) {
      this.crossDot.setAttribute('cx', px);
      this.crossDot.setAttribute('cy', this.y(v));
    }
    return { px, py: inside ? this.y(v) : this.margin.top + 20 };
  }

  hideCrosshair() { if (this.cross) this.cross.style.display = 'none'; }
}
