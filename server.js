// Recorder + web server for the BTC 5m implied-volatility app.
//
// Every second it records, for the live Polymarket US "BTC Up or Down 5m"
// window: the Up contract's best bid/ask, the price to beat, the live BRTI
// (the settlement index, from the exchange gateway) and Coinbase BTC-USD
// spot. Samples are kept in
// memory, appended to data/samples.jsonl, and streamed to browsers over SSE.
// Implied volatility itself is computed in the browser (lib/bs.js) so model
// and spot-source choices apply instantly to the whole history.
//
// Zero dependencies: Node >= 22 (global fetch and WebSocket).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8000);
const HOST = process.env.HOST || '127.0.0.1';
const GATEWAY = 'https://gateway.polymarket.us';
const CB_REST = 'https://api.exchange.coinbase.com';
const CB_WS = 'wss://ws-feed.exchange.coinbase.com';
const WINDOW_MS = 5 * 60 * 1000;
const RETAIN_MS = Number(process.env.RETAIN_HOURS || 24) * 3600 * 1000;
const BACKFILL_HOURS = Math.min(6, Math.max(0, Number(process.env.BACKFILL_HOURS ?? 2)));
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const SAMPLES_FILE = path.join(DATA_DIR, 'samples.jsonl');
const WINDOWS_FILE = path.join(DATA_DIR, 'windows.json');

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (q) => (q == null ? null : Number(typeof q === 'object' ? q.value : q));

// ---------------------------------------------------------------- state
const samples = []; // ascending by t
const windows = new Map(); // slug -> { slug, ws, we, K, settle, outcome }
const status = { gateway: 'starting', spot: 'starting', brti: 'starting', lastError: null, backfill: 'pending' };
const spot = { bid: null, ask: null, last: null, ts: 0 }; // Coinbase BTC-USD
const cbBySec = new Map(); // second -> Coinbase mid recorded by the sampler
const brtiBySec = new Map(); // second -> latest raw BRTI print seen in that second
let rv = null; // realized vol from Coinbase 1m candles
const clients = new Set();

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------- helpers
function slugFor(wsMs) {
  const d = new Date(wsMs);
  const p = (n) => String(n).padStart(2, '0');
  return `cpc-btc-updown-5m-${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}z`;
}

async function getJSON(url, timeoutMs = 4000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json', 'user-agent': 'btc-5m-iv-viewer/1.0' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url.split('?')[0]}`);
  return res.json();
}

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}

function windowFromMarket(m) {
  const t = m?.assetPriceTerms;
  if (!t) return null;
  const w = {
    slug: m.slug,
    ws: Date.parse(t.windowStart),
    we: Date.parse(t.windowEnd),
    K: num(t.priceToBeat),
    settle: num(t.settlementPrice),
    status: m.status,
  };
  if (w.K != null && w.settle != null) w.outcome = w.settle >= w.K ? 'Up' : 'Down';
  return w;
}

function upsertWindow(w) {
  const prev = windows.get(w.slug);
  const merged = { ...prev, ...Object.fromEntries(Object.entries(w).filter(([, v]) => v != null)) };
  const changed = JSON.stringify(prev) !== JSON.stringify(merged);
  windows.set(w.slug, merged);
  if (changed) {
    broadcast('window', merged);
    saveWindowsSoon();
  }
  return merged;
}

let saveTimer = null;
function saveWindowsSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const cutoff = Date.now() - RETAIN_MS;
    const list = [...windows.values()].filter((w) => w.we >= cutoff);
    fs.writeFile(WINDOWS_FILE, JSON.stringify(list), () => {});
  }, 1000);
}

function insertSample(s) {
  // samples are almost always appended in order; backfill may insert earlier
  if (!samples.length || samples[samples.length - 1].t < s.t) samples.push(s);
  else {
    let i = samples.length;
    while (i > 0 && samples[i - 1].t > s.t) i--;
    if (samples[i - 1]?.t === s.t) return false;
    samples.splice(i, 0, s);
  }
  return true;
}

function prune() {
  const cutoff = Date.now() - RETAIN_MS;
  let n = 0;
  while (n < samples.length && samples[n].t < cutoff) n++;
  if (n) samples.splice(0, n);
  const secCut = Math.floor(Date.now() / 1000) - 900;
  for (const k of cbBySec.keys()) if (k < secCut) cbBySec.delete(k);
  for (const k of brtiBySec.keys()) if (k < secCut) brtiBySec.delete(k);
}

// ---------------------------------------------------------------- persistence
function loadPersisted() {
  const cutoff = Date.now() - RETAIN_MS;
  try {
    for (const w of JSON.parse(fs.readFileSync(WINDOWS_FILE, 'utf8'))) if (w.we >= cutoff) windows.set(w.slug, w);
  } catch {}
  try {
    const lines = fs.readFileSync(SAMPLES_FILE, 'utf8').split('\n');
    for (const line of lines) {
      if (!line) continue;
      try {
        const s = JSON.parse(line);
        if (s.t >= cutoff) insertSample(s);
      } catch {}
    }
    // compact the file to the retention window
    fs.writeFileSync(SAMPLES_FILE, samples.map((s) => JSON.stringify(s)).join('\n') + (samples.length ? '\n' : ''));
  } catch {}
  log(`loaded ${samples.length} samples, ${windows.size} windows from disk`);
}
const out = () => fs.createWriteStream(SAMPLES_FILE, { flags: 'a' });
let sampleStream = null;

// ---------------------------------------------------------------- Coinbase spot (websocket + REST fallback)
function connectSpot() {
  let ws;
  let lastMsg = Date.now();
  const open = () => {
    try {
      ws = new WebSocket(CB_WS);
    } catch (e) {
      status.spot = `ws error: ${e.message}`;
      return setTimeout(open, 3000);
    }
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'subscribe', product_ids: ['BTC-USD'], channels: ['ticker'] }));
      status.spot = 'ok (websocket)';
    };
    ws.onmessage = (ev) => {
      lastMsg = Date.now();
      try {
        const m = JSON.parse(ev.data);
        if (m.type === 'ticker' && m.product_id === 'BTC-USD') {
          spot.bid = Number(m.best_bid);
          spot.ask = Number(m.best_ask);
          spot.last = Number(m.price);
          spot.ts = Date.now();
        }
      } catch {}
    };
    ws.onclose = () => {
      status.spot = 'reconnecting';
      setTimeout(open, 2000);
    };
    ws.onerror = () => {};
  };
  open();
  // watchdog + REST fallback when the socket goes quiet
  setInterval(async () => {
    if (Date.now() - lastMsg > 15000 && ws && ws.readyState === WebSocket.OPEN) {
      try { ws.close(); } catch {}
    }
    if (Date.now() - spot.ts > 3000) {
      try {
        const t = await getJSON(`${CB_REST}/products/BTC-USD/ticker`, 2500);
        spot.bid = Number(t.bid);
        spot.ask = Number(t.ask);
        spot.last = Number(t.price);
        spot.ts = Date.now();
        status.spot = 'ok (REST fallback)';
      } catch (e) {
        status.spot = `stale: ${e.message}`;
      }
    }
  }, 1000);
}

// ---------------------------------------------------------------- live BRTI (settlement index)
// The gateway's 1-second asset-price series is the trailing 60s average
// (smoothed, ~30s behind). Its 1-minute series is raw BRTI OHLC, and the
// in-progress minute's close is the latest BRTI print (tickCount = prints so
// far this minute), so polling it gives the settlement index itself.
const brti = { value: null, at: null }; // at = second of the latest print
async function pollBrti() {
  for (;;) {
    const started = Date.now();
    try {
      const now = Math.floor(Date.now() / 1000);
      const j = await getJSON(`${GATEWAY}/v1/asset-prices/history?assets=crypto:btc&bucket=ASSET_PRICE_BUCKET_1M&from=${now - 120}&to=${now}&_=${started}`, 2500);
      const series = j?.series?.find((s) => s.asset?.symbol === 'btc');
      const c = (series?.candles || []).filter((x) => x.tickCount > 0).pop();
      if (c) {
        const at = c.timestamp + c.tickCount - 1;
        if (brti.at == null || at >= brti.at) {
          brti.value = Number(c.close);
          brti.at = at;
          brtiBySec.set(at, brti.value);
        }
      }
      status.brti = 'ok';
    } catch (e) {
      status.brti = `error: ${e.message}`;
    }
    await sleep(Math.max(200, 1000 - (Date.now() - started)));
  }
}

// BRTI - Coinbase basis, averaged over the last 30 seconds where both exist.
// Coinbase + basis is a lower-latency BRTI estimate (the gateway BRTI lags ~1-2 s).
function currentBasis() {
  const now = Math.floor(Date.now() / 1000);
  let sum = 0, n = 0;
  for (let u = now - 30; u <= now; u++) {
    const b = brtiBySec.get(u), c = cbBySec.get(u);
    if (b != null && c != null) { sum += b - c; n++; }
  }
  return n >= 5 ? { basis: sum / n } : null;
}

// ---------------------------------------------------------------- realized vol (Coinbase 1m candles)
async function pollRealized() {
  for (;;) {
    try {
      const c = await getJSON(`${CB_REST}/products/BTC-USD/candles?granularity=60`, 5000);
      // [time, low, high, open, close, volume], newest first; drop the in-progress candle
      const closes = c.slice(1, 62).reverse().map((r) => r[4]);
      const rets = closes.slice(1).map((v, i) => Math.log(v / closes[i]));
      const ann = (r) => Math.sqrt((r.reduce((a, x) => a + x * x, 0) / r.length) * 525600);
      rv = { t: Date.now(), rv60m: ann(rets), rv15m: ann(rets.slice(-15)), n: rets.length };
      broadcast('rv', rv);
    } catch (e) {
      status.lastError = `realized vol: ${e.message}`;
    }
    await sleep(60000);
  }
}

// ---------------------------------------------------------------- market metadata
const marketFetchAt = new Map();
async function ensureWindow(slug, force = false) {
  const w = windows.get(slug);
  const have = w && w.K != null;
  const last = marketFetchAt.get(slug) || 0;
  if (have && !force) return w;
  if (Date.now() - last < (have ? 10000 : 1500)) return w || null;
  marketFetchAt.set(slug, Date.now());
  const j = await getJSON(`${GATEWAY}/v1/market/slug/${slug}`);
  if (!j?.market) return w || null;
  const nw = windowFromMarket(j.market);
  return nw ? upsertWindow(nw) : w || null;
}

// fetch settlement prices for windows that have ended
async function settleLoop() {
  for (;;) {
    const now = Date.now();
    for (const w of windows.values()) {
      if (w.outcome || now < w.we + 20000 || now - w.we > 3 * 3600 * 1000) continue;
      if (now - (marketFetchAt.get(w.slug) || 0) < 15000) continue;
      try { await ensureWindow(w.slug, true); } catch {}
      await sleep(150);
    }
    await sleep(5000);
  }
}

// ---------------------------------------------------------------- 1 Hz sampler
async function sampleOnce() {
  const tMs = Math.floor(Date.now() / 1000) * 1000;
  const sec = tMs / 1000;
  const cbMid = spot.ts && Date.now() - spot.ts < 5000 && spot.bid && spot.ask ? (spot.bid + spot.ask) / 2 : null;
  if (cbMid != null) cbBySec.set(sec, cbMid);

  const wsMs = Math.floor(tMs / WINDOW_MS) * WINDOW_MS;
  const slug = slugFor(wsMs);
  let w;
  try {
    w = await ensureWindow(slug);
  } catch (e) {
    status.gateway = `error: ${e.message}`;
  }
  if (!w) {
    if (!String(status.gateway).startsWith('error')) status.gateway = 'no live 5m window (exchange maintenance?)';
    return;
  }
  let bbo = null;
  try {
    const j = await getJSON(`${GATEWAY}/v1/markets/${slug}/bbo?_=${tMs}`, 2500);
    bbo = j?.marketData || null;
    status.gateway = 'ok';
  } catch (e) {
    status.gateway = `error: ${e.message}`;
    status.lastError = e.message;
  }
  if (!bbo) return;

  const b = currentBasis();
  const brtiFresh = brti.at != null && sec - brti.at <= 5;
  const s = {
    t: tMs,
    slug,
    ws: w.ws,
    we: w.we,
    K: w.K ?? null,
    bid: num(bbo.bestBid),
    ask: num(bbo.bestAsk),
    last: num(bbo.lastTradePx),
    cb: cbMid != null ? +cbMid.toFixed(2) : null,
    adj: cbMid != null && b ? +(cbMid + b.basis).toFixed(2) : null,
    basis: b ? +b.basis.toFixed(2) : null,
    brti: brtiFresh ? brti.value : null,
    brtiAge: brti.at != null ? sec - brti.at : null,
    state: bbo.state,
    src: 'live',
  };
  if (insertSample(s)) {
    sampleStream ||= out();
    sampleStream.write(JSON.stringify(s) + '\n');
    broadcast('sample', s);
  }
}

async function samplerLoop() {
  for (;;) {
    const wait = 1000 - (Date.now() % 1000) + 50; // just after each whole second
    await sleep(wait);
    sampleOnce().catch((e) => (status.lastError = e.message));
    if (Math.random() < 0.01) prune();
  }
}

// ---------------------------------------------------------------- backfill (1-minute resolution)
// Price history only keeps ~1-minute points, and Coinbase's finest public
// candles are 1 minute, so past windows are reconstructed at 1/min. They are
// tagged src:'backfill' and drawn differently from the 1 Hz live record.
async function backfill() {
  if (!BACKFILL_HOURS) return (status.backfill = 'disabled');
  status.backfill = 'running';
  const now = Date.now();
  const curWs = Math.floor(now / WINDOW_MS) * WINDOW_MS;
  const from = curWs - BACKFILL_HOURS * 3600 * 1000;
  // skip minute points already covered by the 1 Hz live record
  const liveSecs = new Set(samples.filter((s) => s.src === 'live').map((s) => s.t / 1000));
  const coveredByLive = (sec) => liveSecs.has(sec) || liveSecs.has(sec - 1) || liveSecs.has(sec + 1);
  // Coinbase 1m candles; close of the candle starting at t-60 ~ price at t.
  const cbClose = new Map();
  try {
    for (let end = now; end > from - 60000; end -= 300 * 60000) {
      const start = Math.max(from - 120000, end - 300 * 60000);
      const c = await getJSON(`${CB_REST}/products/BTC-USD/candles?granularity=60&start=${new Date(start).toISOString()}&end=${new Date(end).toISOString()}`, 8000);
      for (const [ts, , , , cl] of c || []) cbClose.set(ts + 60, cl);
      await sleep(250);
    }
  } catch (e) {
    status.backfill = `failed: ${e.message}`;
    return;
  }
  // The exchange's 1-minute BRTI candle closes on the last BRTI print of that
  // minute: the settlement index at (almost exactly) the next minute mark.
  const brtiMin = new Map();
  try {
    const j = await getJSON(`${GATEWAY}/v1/asset-prices/history?assets=crypto:btc&bucket=ASSET_PRICE_BUCKET_1M&from=${Math.floor(from / 1000) - 120}&to=${Math.floor(now / 1000)}`, 8000);
    const series = j?.series?.find((s) => s.asset?.symbol === 'btc');
    for (const c of series?.candles || []) if (c.tickCount > 0) brtiMin.set(c.timestamp + 60, Number(c.close));
  } catch (e) {
    status.lastError = `backfill BRTI: ${e.message}`;
  }
  let added = 0, wins = 0;
  for (let ws = from; ws <= curWs; ws += WINDOW_MS) {
    const slug = slugFor(ws);
    try {
      const w = await ensureWindow(slug, !windows.get(slug)?.outcome);
      if (!w || w.K == null) continue;
      const q = `${GATEWAY}/v1/price-history?symbol=${slug}&timestamp.startTimestamp=${w.ws / 1000}&timestamp.endTimestamp=${w.we / 1000}&fidelity=1`;
      const j = await getJSON(q, 6000);
      for (const h of j?.history || []) {
        const tMs = h.timestamp * 1000;
        if (tMs < w.ws || tMs >= w.we || tMs > now || coveredByLive(h.timestamp)) continue;
        const ask = h.longPrice, bid = 1 - h.shortPrice;
        const cb = cbClose.get(h.timestamp) ?? null;
        const bv = brtiMin.get(h.timestamp) ?? null;
        const basis = bv != null && cb != null ? +(bv - cb).toFixed(2) : null;
        const s = { t: tMs, slug, ws: w.ws, we: w.we, K: w.K, bid: +bid.toFixed(4), ask: +ask.toFixed(4), cb, adj: bv, basis, brti: bv, src: 'backfill' };
        if (insertSample(s)) added++;
      }
      wins++;
    } catch (e) {
      status.lastError = `backfill ${slug}: ${e.message}`;
    }
    await sleep(120); // stay far below the 20 req/s public limit
  }
  status.backfill = `done: ${added} one-minute points across ${wins} windows`;
  log(status.backfill);
  broadcast('reload', {});
}

// ---------------------------------------------------------------- surface collector
// Every BTC digital on the exchange is a point on the same volatility surface:
// Up/Down windows (5m, 15m, 1h, 1d; one strike = the price to beat) and the
// Above/Below strike ladders (hourly, daily, weekly). The market list is used
// to discover contracts (its quotes are cached for up to ~30 s); live quotes
// come from each contract's BBO, stamped with the BRTI and Coinbase spot at
// the moment of the fetch so every point is priced against its own spot.
const surface = { contracts: new Map(), discoveredAt: 0, sweepAt: 0, sweepMs: 0, status: 'starting' };
const SURFACE_TYPES = { ASSET_PRICE_MARKET_TYPE_UP_DOWN: 'updown', ASSET_PRICE_MARKET_TYPE_ABOVE_BELOW: 'ladder' };

async function discoverSurface() {
  const found = new Map();
  for (let off = 0; off < 5000; off += 500) {
    const j = await getJSON(`${GATEWAY}/v1/markets?categories=crypto&closed=false&limit=500&offset=${off}`, 15000);
    const ms = j?.markets || [];
    for (const m of ms) {
      const t = m.assetPriceTerms;
      const type = SURFACE_TYPES[t?.marketType];
      if (!type || t.asset?.symbol !== 'btc') continue;
      const K = type === 'updown' ? num(t.priceToBeat) : num(t.strike);
      const expiry = Date.parse(t.windowEnd);
      if (!(K > 0) || !(expiry > Date.now() + 60000)) continue; // unstarted Up/Down windows have no K yet
      const prev = surface.contracts.get(m.slug);
      found.set(m.slug, {
        slug: m.slug, type, family: t.horizon, K, expiry,
        bid: prev?.bid ?? num(m.bestBidQuote), ask: prev?.ask ?? num(m.bestAskQuote),
        qt: prev?.qt ?? null, S: prev?.S ?? null, cb: prev?.cb ?? null, fresh: prev?.fresh ?? false,
      });
    }
    if (ms.length < 500) break;
  }
  surface.contracts = found;
  surface.discoveredAt = Date.now();
}

// quote only contracts whose price is not pinned at the 1¢/99¢ extremes
const worthQuoting = (c) => c.type === 'updown' || (c.bid != null && c.bid >= 0.015 && c.bid <= 0.985) || (c.ask != null && c.ask >= 0.015 && c.ask <= 0.985);

async function sweepSurface() {
  const t0 = Date.now();
  const list = [...surface.contracts.values()].filter(worthQuoting);
  let i = 0;
  const worker = async () => {
    while (i < list.length) {
      const c = list[i++];
      const started = Date.now();
      try {
        const j = await getJSON(`${GATEWAY}/v1/markets/${c.slug}/bbo?_=${started}`, 3000);
        const md = j?.marketData;
        if (md) {
          const sec = Math.floor(Date.now() / 1000);
          c.bid = num(md.bestBid);
          c.ask = num(md.bestAsk);
          c.qt = Date.now();
          c.S = brti.at != null && sec - brti.at <= 5 ? brti.value : null;
          c.cb = spot.ts && Date.now() - spot.ts < 5000 && spot.bid ? (spot.bid + spot.ask) / 2 : null;
          c.basis = currentBasis()?.basis ?? null;
          c.fresh = true;
        }
      } catch (e) {
        status.lastError = `surface ${c.slug}: ${e.message}`;
      }
      await sleep(Math.max(0, 260 - (Date.now() - started))); // ~4 req/s per worker
    }
  };
  await Promise.all([worker(), worker()]); // ~8 req/s total, well under the 20 req/s public limit
  surface.sweepAt = Date.now();
  surface.sweepMs = Date.now() - t0;
  surface.status = `ok: ${list.length} contracts quoted in ${(surface.sweepMs / 1000).toFixed(1)} s`;
  broadcast('surface', surfaceSnapshot());
}

function surfaceSnapshot() {
  const now = Date.now();
  return {
    t: surface.sweepAt,
    sweepMs: surface.sweepMs,
    status: surface.status,
    contracts: [...surface.contracts.values()].filter((c) => c.expiry > now && c.qt).map((c) => ({ ...c, adj: c.cb != null && c.basis != null ? c.cb + c.basis : null })),
  };
}

async function surfaceLoop() {
  for (;;) {
    try {
      if (Date.now() - surface.discoveredAt > 60000) await discoverSurface();
      await sweepSurface();
    } catch (e) {
      surface.status = `error: ${e.message}`;
    }
    await sleep(2000);
  }
}

// ---------------------------------------------------------------- model calibration (worker thread)
// Fits the pricing-model ladder (lib/pricing.js) to the recorded market mids
// every couple of minutes. It runs in a worker so the 1 Hz sampler never stalls.
let calibration = { ok: false, reason: 'not run yet' };
let calWorker = null, calBusy = false;
function runCalibration() {
  if (calBusy) return;
  calBusy = true;
  calWorker ||= new Worker(new URL('./lib/calibrate-worker.js', import.meta.url));
  calWorker.removeAllListeners('message');
  calWorker.once('message', (res) => {
    calBusy = false;
    calibration = res;
    broadcast('calibration', calibration);
    log(res.ok ? `calibration: ${res.n} s in ${res.windows} windows, ${res.computeMs} ms` : `calibration: ${res.reason}`);
  });
  calWorker.once('error', (e) => { calBusy = false; calWorker = null; calibration = { ok: false, reason: `worker error: ${e.message}` }; });
  calWorker.postMessage({ samples: samples.filter((s) => s.src === 'live'), opts: { maxLead: 6 } });
}

// ---------------------------------------------------------------- HTTP
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function serveStatic(req, res, pathname) {
  let file;
  if (pathname === '/') file = path.join(ROOT, 'public', 'index.html');
  else if (/^\/lib\/(bs|surface|settle|pricing)\.js$/.test(pathname)) file = path.join(ROOT, pathname);
  else file = path.join(ROOT, 'public', path.normalize(pathname).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(path.join(ROOT, 'public')) && !file.startsWith(path.join(ROOT, 'lib'))) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) return res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (u.pathname === '/api/state') {
    const since = Number(u.searchParams.get('since') || 0);
    const body = JSON.stringify({
      now: Date.now(),
      samples: since ? samples.filter((s) => s.t > since) : samples,
      windows: [...windows.values()],
      rv,
      status,
      calibration,
    });
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(body);
  }
  if (u.pathname === '/api/surface') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(surfaceSnapshot()));
  }
  if (u.pathname === '/api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (u.pathname === '/api/calibration') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(calibration));
  }
  if (u.pathname === '/api/status') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ status, samples: samples.length, spot, rv }));
  }
  serveStatic(req, res, u.pathname);
});

setInterval(() => broadcast('status', status), 5000);

loadPersisted();
connectSpot();
pollBrti();
pollRealized();
settleLoop();
samplerLoop();
setTimeout(surfaceLoop, 3000);
setTimeout(runCalibration, 5000);
setInterval(runCalibration, 120000);
setTimeout(() => backfill().catch((e) => (status.backfill = `failed: ${e.message}`)), 1500);
server.listen(PORT, HOST, () => log(`BTC 5m IV app on http://${HOST}:${PORT}`));
