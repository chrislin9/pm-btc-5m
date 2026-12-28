// Dependency-free 3D surface plot on <canvas>: orthographic camera with drag
// rotation, a masked mesh coloured by a one-hue sequential ramp, scatter points
// with "stalks" to the surface, polylines, a box with gridded floor and back
// walls, and a nearest-point hover tooltip. Primitives are depth-sorted
// (painter's algorithm), which is exact enough for a single-valued surface.

// one-hue sequential ramps, light -> dark on the light surface and reversed on dark
const RAMPS = {
  blue: { light: ['#cce3fd', '#9dc8f7', '#6aabf1', '#338ced', '#2370cd', '#1757ac', '#0e3d7e'], dark: ['#0e3d7e', '#1757ac', '#2370cd', '#338ced', '#6aabf1', '#9dc8f7', '#cce3fd'] },
  gray: { light: ['#efefef', '#dcdcdc', '#c6c6c6', '#adadad', '#939393', '#7a7a7a', '#626262'], dark: ['#2e2e2e', '#3c3c3c', '#4c4c4c', '#5e5e5e', '#727272', '#888888', '#a0a0a0'] },
};
export const VIEWS = {
  '3d': { az: -38, el: 24 },
  smile: { az: 0, el: 0 }, // look along the expiry axis: x = moneyness, up = IV
  term: { az: -90, el: 0 }, // look along the moneyness axis: x = expiry, up = IV
  top: { az: 0, el: 90 }, // from above: a heat map
};
const HZ = 0.75; // half-height of the box in normalized units
const hex2rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

export function rampColor(t, dark, name = 'blue') {
  const r = RAMPS[name][dark ? 'dark' : 'light'];
  const x = (Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : 0) * (r.length - 1);
  const i = Math.min(r.length - 2, Math.floor(x)), f = x - i;
  const a = hex2rgb(r[i]), b = hex2rgb(r[i + 1]);
  return `rgb(${a.map((v, k) => Math.round(v + (b[k] - v) * f)).join(',')})`;
}
export const rampStops = (dark, name = 'blue') => RAMPS[name][dark ? 'dark' : 'light'];

export class Surface3D {
  constructor(container, { height = 520, tooltip } = {}) {
    this.container = container;
    this.height = height;
    this.tooltipFn = tooltip;
    this.view = { ...VIEWS['3d'] };
    this.canvas = document.createElement('canvas');
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', '3D implied volatility surface; the table view lists every point');
    this.canvas.tabIndex = 0;
    container.style.position = 'relative';
    container.appendChild(this.canvas);
    this.tip = document.createElement('div');
    this.tip.className = 'tooltip';
    container.appendChild(this.tip);
    let drag = null;
    this.canvas.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, ...this.view }; this.canvas.setPointerCapture(e.pointerId); });
    this.canvas.addEventListener('pointerup', () => { drag = null; });
    this.canvas.addEventListener('pointermove', (e) => {
      if (drag) {
        this.view.az = drag.az + (e.clientX - drag.x) * 0.4;
        this.view.el = Math.max(-5, Math.min(90, drag.el + (e.clientY - drag.y) * 0.4));
        this.onViewChange?.();
        this.draw();
        this.#hideTip();
      } else this.#hover(e);
    });
    this.canvas.addEventListener('pointerleave', () => this.#hideTip());
    this.canvas.addEventListener('keydown', (e) => {
      const step = { ArrowLeft: [-5, 0], ArrowRight: [5, 0], ArrowUp: [0, 5], ArrowDown: [0, -5] }[e.key];
      if (!step) return;
      e.preventDefault();
      this.view.az += step[0];
      this.view.el = Math.max(-5, Math.min(90, this.view.el + step[1]));
      this.onViewChange?.();
      this.draw();
    });
    new ResizeObserver(() => this.data && this.draw()).observe(container);
  }

  setView(name) { this.view = { ...VIEWS[name] }; this.draw(); }

  /**
   * data: {
   *   axes: { x:{min,max,label,format,ticks}, y:{...}, z:{...} },
   *   mesh: { xs:[], ys:[], zs:[[z or null]] (zs[j][i] at xs[i], ys[j]), ramp:'blue'|'gray' } | null,
   *   points: [{ x,y,z, color, shape:'circle'|'diamond'|'up'|'down', r, ring, label, stalkTo, meta }],
   *   lines: [{ pts:[{x,y,z}], color, width }],
   * }
   */
  render(data) { this.data = data; this.draw(); }

  #norm(x, y, z) {
    const { axes } = this.data;
    const n = (v, a) => ((v - a.min) / (a.max - a.min)) * 2 - 1;
    return [n(x, axes.x), n(y, axes.y), n(z, axes.z) * HZ];
  }
  #proj([u, v, w]) {
    const a = (this.view.az * Math.PI) / 180, e = (this.view.el * Math.PI) / 180;
    const x1 = u * Math.cos(a) - v * Math.sin(a);
    const y1 = u * Math.sin(a) + v * Math.cos(a);
    const up = w * Math.cos(e) + y1 * Math.sin(e);
    const depth = y1 * Math.cos(e) - w * Math.sin(e);
    return [this.cx + x1 * this.sc, this.cy - up * this.sc, depth];
  }

  draw() {
    if (!this.data) return;
    const dpr = window.devicePixelRatio || 1;
    const W = Math.max(320, this.container.clientWidth), H = this.height;
    this.canvas.width = W * dpr;
    this.canvas.height = H * dpr;
    this.canvas.style.width = `${W}px`;
    this.canvas.style.height = `${H}px`;
    const ctx = this.canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const css = getComputedStyle(this.container);
    const col = (v) => css.getPropertyValue(v).trim() || v;
    const ink = col('--text-primary'), ink2 = col('--text-secondary'), gridC = col('--grid'), axisC = col('--axis'), surf = col('--surface-1');
    const dark = document.documentElement.dataset.theme === 'dark' || (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);
    const { axes } = this.data;

    // fit the projected box into the canvas
    const corners = [];
    for (const u of [-1, 1]) for (const v of [-1, 1]) for (const w of [-HZ, HZ]) corners.push([u, v, w]);
    this.cx = 0; this.cy = 0; this.sc = 1;
    const pc = corners.map((c) => this.#proj(c));
    const minX = Math.min(...pc.map((p) => p[0])), maxX = Math.max(...pc.map((p) => p[0]));
    const minY = Math.min(...pc.map((p) => p[1])), maxY = Math.max(...pc.map((p) => p[1]));
    const mL = 70, mR = 40, mT = 24, mB = 50;
    this.sc = Math.min((W - mL - mR) / (maxX - minX || 1), (H - mT - mB) / (maxY - minY || 1));
    this.cx = mL + (W - mL - mR) / 2 - ((minX + maxX) / 2) * this.sc;
    this.cy = mT + (H - mT - mB) / 2 - ((minY + maxY) / 2) * this.sc;
    const P = (x, y, z) => this.#proj(this.#norm(x, y, z));
    const flatFloor = Math.abs(this.view.el) < 4;
    const fromTop = this.view.el > 80;

    // back walls = the faces farther from the camera
    const depthOf = (u, v, w) => this.#proj([u, v, w])[2];
    const uBack = depthOf(-1, 0, 0) > depthOf(1, 0, 0) ? -1 : 1;
    const vBack = depthOf(0, -1, 0) > depthOf(0, 1, 0) ? -1 : 1;
    const line = (a, b, color, width = 1) => { ctx.strokeStyle = color; ctx.lineWidth = width; ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); };
    const N = (x, y, z) => this.#norm(x, y, z);
    const pr = (n) => this.#proj(n);
    const xt = axes.x.ticks, yt = axes.y.ticks, zt = axes.z.ticks;
    // floor grid
    if (!flatFloor) {
      for (const t of xt) { const u = N(t, axes.y.min, axes.z.min)[0]; line(pr([u, -1, -HZ]), pr([u, 1, -HZ]), gridC); }
      for (const t of yt) { const v = N(axes.x.min, t, axes.z.min)[1]; line(pr([-1, v, -HZ]), pr([1, v, -HZ]), gridC); }
    }
    // back walls with IV gridlines
    if (!fromTop) {
      for (const t of zt) {
        const w = N(axes.x.min, axes.y.min, t)[2];
        line(pr([uBack, -1, w]), pr([uBack, 1, w]), gridC);
        line(pr([-1, vBack, w]), pr([1, vBack, w]), gridC);
      }
      for (const t of xt) { const u = N(t, 0, 0)[0]; line(pr([u, vBack, -HZ]), pr([u, vBack, HZ]), gridC); }
      for (const t of yt) { const v = N(0, t, 0)[1]; line(pr([uBack, v, -HZ]), pr([uBack, v, HZ]), gridC); }
    }
    // box edges on the floor
    const fl = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([u, v]) => pr([u, v, -HZ]));
    for (let i = 0; i < 4; i++) line(fl[i], fl[(i + 1) % 4], axisC);

    // ---- primitives
    const prims = [];
    const mesh = this.data.mesh;
    if (mesh) {
      const zr = axes.z;
      for (let j = 0; j + 1 < mesh.ys.length; j++) {
        for (let i = 0; i + 1 < mesh.xs.length; i++) {
          const c = [[i, j], [i + 1, j], [i + 1, j + 1], [i, j + 1]].map(([a, b]) => (mesh.zs[b][a] == null ? null : [mesh.xs[a], mesh.ys[b], mesh.zs[b][a]]));
          if (c.some((q) => q == null)) continue;
          const pp = c.map(([x, y, z]) => P(x, y, Math.min(zr.max, Math.max(zr.min, z))));
          const zMean = c.reduce((s, q) => s + q[2], 0) / 4;
          prims.push({ kind: 'quad', depth: pp.reduce((s, p) => s + p[2], 0) / 4, pp, fill: rampColor((zMean - zr.min) / (zr.max - zr.min), dark, mesh.ramp || 'blue') });
        }
      }
    }
    for (const ln of this.data.lines || []) {
      for (let k = 0; k + 1 < ln.pts.length; k++) {
        const a = P(ln.pts[k].x, ln.pts[k].y, ln.pts[k].z), b = P(ln.pts[k + 1].x, ln.pts[k + 1].y, ln.pts[k + 1].z);
        prims.push({ kind: 'seg', depth: (a[2] + b[2]) / 2 - 0.01, a, b, color: col(ln.color), width: ln.width || 1.5 });
      }
    }
    this.screenPts = [];
    for (const p of this.data.points || []) {
      const zc = Math.min(axes.z.max, Math.max(axes.z.min, p.z));
      const s = P(p.x, p.y, zc);
      if (p.stalkTo != null) {
        const t = P(p.x, p.y, Math.min(axes.z.max, Math.max(axes.z.min, p.stalkTo)));
        prims.push({ kind: 'seg', depth: (s[2] + t[2]) / 2 - 0.02, a: s, b: t, color: p.flag ? col('--critical') : ink2, width: p.flag ? 2 : 1 });
      }
      prims.push({ kind: 'pt', depth: s[2] - 0.03, s, p });
      this.screenPts.push({ s, p });
    }
    prims.sort((a, b) => b.depth - a.depth);
    for (const pm of prims) {
      if (pm.kind === 'quad') {
        ctx.beginPath();
        pm.pp.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])));
        ctx.closePath();
        ctx.globalAlpha = 0.88;
        ctx.fillStyle = pm.fill;
        ctx.fill();
        ctx.globalAlpha = 0.55;
        ctx.strokeStyle = surf;
        ctx.lineWidth = 0.75;
        ctx.stroke();
        ctx.globalAlpha = 1;
      } else if (pm.kind === 'seg') {
        line(pm.a, pm.b, pm.color, pm.width);
      } else {
        const { s, p } = pm;
        const r = p.r || 4;
        ctx.beginPath();
        markerCanvas(ctx, p.shape, s[0], s[1], r);
        ctx.fillStyle = col(p.color || '--text-primary');
        ctx.fill();
        ctx.strokeStyle = surf;
        ctx.lineWidth = 2;
        ctx.stroke();
        if (p.ring) {
          ctx.beginPath();
          ctx.arc(s[0], s[1], r + 4, 0, Math.PI * 2);
          ctx.strokeStyle = col(p.color || '--text-primary');
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
        if (p.label) {
          ctx.font = '600 12px system-ui, -apple-system, Segoe UI, sans-serif';
          ctx.fillStyle = ink;
          ctx.fillText(p.label, s[0] + r + 7, s[1] - r - 3);
        }
      }
    }

    // ---- axis labels
    ctx.font = '11px system-ui, -apple-system, Segoe UI, sans-serif';
    ctx.fillStyle = ink2;
    const uFront = -uBack, vFront = -vBack;
    const label = (txt, p, align = 'center', dy = 0) => { ctx.textAlign = align; ctx.fillText(txt, p[0], p[1] + dy); };
    if (!flatFloor || Math.abs(Math.sin((this.view.az * Math.PI) / 180)) < 0.5) {
      for (const t of xt) { const u = N(t, 0, 0)[0]; label(axes.x.format(t), pr([u, vFront, -HZ]), 'center', 16); }
      label(axes.x.label, pr([0, vFront, -HZ]), 'center', 34);
    }
    if (!flatFloor || Math.abs(Math.cos((this.view.az * Math.PI) / 180)) < 0.5) {
      for (const t of yt) { const v = N(0, t, 0)[1]; label(axes.y.format(t), pr([uFront, v, -HZ]), 'center', 16); }
      label(axes.y.label, pr([uFront, 0, -HZ]), 'center', 34);
    }
    if (!fromTop) {
      // IV ticks on the left-most vertical edge
      const edges = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
      const [eu, ev] = edges.reduce((best, e) => (pr([e[0], e[1], 0])[0] < pr([best[0], best[1], 0])[0] ? e : best));
      for (const t of zt) { const w = N(0, 0, t)[2]; label(axes.z.format(t), pr([eu, ev, w]), 'right', 4); }
      const mid = pr([eu, ev, HZ]);
      ctx.textAlign = 'left';
      ctx.fillText(axes.z.label, Math.max(4, mid[0] - 40), mid[1] - 10);
    }
  }

  #hover(e) {
    if (!this.screenPts?.length) return;
    const r = this.canvas.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    let best = null, bd = 14 * 14;
    for (const sp of this.screenPts) { const d = (sp.s[0] - x) ** 2 + (sp.s[1] - y) ** 2; if (d < bd) { bd = d; best = sp; } }
    if (!best || !this.tooltipFn) return this.#hideTip();
    const rows = this.tooltipFn(best.p);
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
    const tw = this.tip.offsetWidth, th = this.tip.offsetHeight;
    let left = best.s[0] + 14;
    if (left + tw > this.container.clientWidth) left = best.s[0] - tw - 14;
    this.tip.style.left = `${Math.max(0, left)}px`;
    this.tip.style.top = `${Math.max(0, Math.min(best.s[1] - th / 2, this.height - th))}px`;
  }
  #hideTip() { this.tip.style.display = 'none'; }
}

function markerCanvas(ctx, shape, x, y, r) {
  switch (shape) {
    case 'diamond': ctx.moveTo(x, y - r * 1.25); ctx.lineTo(x + r * 1.25, y); ctx.lineTo(x, y + r * 1.25); ctx.lineTo(x - r * 1.25, y); ctx.closePath(); break;
    case 'up': ctx.moveTo(x, y - r * 1.3); ctx.lineTo(x + r * 1.2, y + r * 0.9); ctx.lineTo(x - r * 1.2, y + r * 0.9); ctx.closePath(); break;
    case 'down': ctx.moveTo(x, y + r * 1.3); ctx.lineTo(x + r * 1.2, y - r * 0.9); ctx.lineTo(x - r * 1.2, y - r * 0.9); ctx.closePath(); break;
    default: ctx.arc(x, y, r, 0, Math.PI * 2);
  }
}
