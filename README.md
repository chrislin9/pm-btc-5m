# BTC 5-minute implied volatility (Polymarket US)

A live web app that backs a **Black-Scholes implied volatility** out of the
**midpoint price** of Polymarket US's "BTC Up or Down 5m" contracts and graphs it.

```
npm start            # http://127.0.0.1:8000
npm test             # math unit tests
```

Requires Node 22+ (uses the built-in `fetch` and `WebSocket`). There are no npm dependencies.

Environment variables: `PORT` (8000), `HOST` (127.0.0.1), `BACKFILL_HOURS` (2, max 6, 0 = off), `RETAIN_HOURS` (24), `DATA_DIR` (`./data`).

## What it shows

* **Implied volatility (annualized)**: one point per second from the Up contract's
  (bid + ask)/2. The shaded band is the IV at the best bid and at the best ask, which
  shows how much the 1¢ spread alone leaves σ undetermined. The dashed line is the
  1-hour realized vol from Coinbase 1-minute returns. Ticks along the bottom mark
  seconds where no Black-Scholes IV exists (see below).
* **Up contract price** (mid with bid–ask band) and **spot minus price to beat**, on
  the same time axis, with a crosshair tooltip synced across all three charts.
* Stat tiles, a regime banner (first 4 minutes vs final minute, with the live
  formula), matching regime cards with worked calculations, a model-vs-market
  graph with a deviation chart and mean |deviation|, a table view (per-window
  summary and latest observations), and CSV export.
* Controls: range (this window / 15 min / 1 hour / all), spot source, model, IV axis scale.

## Volatility surface tab

**Live: all BTC contracts.** Every BTC digital on Polymarket US settles on the same
index with the same rule, so together they trace one surface:

* Up/Down 5m, 15m, 1h and 1d windows, each with one strike (the price to beat);
* Above/Below ladders: hourly (about 100 strikes), daily (about 40) and weekly (about 80).

The server discovers them once a minute and fetches each live BBO, stamped with the
BRTI at that moment. A sweep takes about 10 s at roughly 8 requests/s. Each quote's
IV comes from the same digital inversion. Points are plotted at standardized moneyness
z = ln(K/S)/√τ and log-expiry.

* **3D view.** Drag to rotate; the presets give exact 2D projections: "Along expiry"
  shows the smile, "Along moneyness" the term structure, and "From above" a heat map.
  The grey mesh is a smooth weighted fit, IV = a₀+a₁L+a₂L²+(b₀+b₁L)z+(c₀+c₁L)z² with
  L = log₁₀τ, drawn only near quotes. Stalks join each point to it.
* **Smile, term structure, bump/dent check and implied-probability charts.**
* **Bump/dent test.** Each strike is compared with the straight line between its
  neighbouring strikes at the same expiry. The tolerance is half the bid–ask IV range,
  widened for ±2 s of spot-timing error, plus the neighbours' tolerances, weighted
  by distance. |residual| > 1 means no line through the neighbours' bid–ask ranges
  reaches this strike's range.
  * Flagged points are removed from their neighbours' references, so one real bump
    doesn't create ghost dents.
  * Ladder ends and wide gaps are not tested.
  * 5m and 15m are alone at their expiries, so they are tested against the surface
    refitted without them, at twice their tolerance.
* **No-arbitrage.** A digital's price must not rise with strike (higher strike's
  bid > lower strike's ask is a violation).
* **Quote filters.** A quote must be two-sided, with its mid between 3¢ and 97¢ and a
  spread of at most 10¢. Quotes whose IV is ill-conditioned near the money are excluded:
  tolerance over ±4 points and over 12% of the IV. There the digital's vega vanishes,
  so σ can't be pinned down.

**5-minute history.** Every live second of the 5m contract that passes the quote
filters goes into a (time-left × z) grid of 30 s × 0.25 cells. Each window contributes
one median per cell, since seconds within a window are correlated. Cells are shown
from 3 windows and tested from 8. Each cell is compared with a local quadratic through
its well-covered neighbours, and flagged beyond 3.5 standard errors. This view fills in
as windows are recorded.

Validation: `test/surface.test.js` plants bumps and dents in synthetic surfaces and
checks that exactly those are flagged, with no ghosts. On 200 synthetic 5m windows with
a planted 4-point bump, only that cell was flagged.

## The model

The Up side pays $1 if the BTC settlement value at the window end is at or above the
window-start value ("price to beat", K). With r = 0 that payoff is a digital call:

```
P = N(d2),   d2 = [ln(S/K) − σ²τ/2] / (σ√τ),   τ = (window end − now) in years (365 d)
```

With x = N⁻¹(P_mid), m = ln(S/K) and s = σ√τ, this becomes s²/2 + x·s − m = 0, so it is
solved in closed form. Above the strike, s = −x + √(x²+2m). Below the strike, the
low-volatility root s = −x − √(x²+2m) is used. Then σ = s/√τ.

**No IV** is reported when the mid and spot disagree on direction (spot above K with
Up below 50¢, or the reverse). Black-Scholes could only fit that through the −σ²τ/2
drift term with absurd σ, or not at all. No IV is reported exactly at the money
(the digital's vega is 0) or when one side of the book is empty.

**Optional settlement-averaging model.** Each end value is the mean of 60 one-second
BRTI prints, so less variance remains than τ implies. This uses the moment-matched
lognormal approximation: τ_eff = (T − 60 − t) + 20 s before the final minute. Inside
the final minute, F = (known avg × elapsed + S × remaining)/60 and
τ_eff = f²·remaining/3 with f = S·remaining/(60F).

**Unified fair value.** Both regimes are one digital on the forward of the
settlement average, P = N(d₂) with s = σ√(τ_eff/year); only F and τ_eff change
(`modelFairValue` in `lib/bs.js`). Before the final minute the forward is spot,
so the price is a textbook digital with τ − 40 s on the clock. The model σ
defaults to the trailing 15-minute vol of the index itself (per point,
time-weighted). Fit against recorded mids: the averaging correction beats the
plain digital by ~2¢ mean error (and by ~20¢ inside a competitive final minute),
makers track ~30–35% short-horizon vol, and no ≥1 s latency gap was measurable. See "Model vs market" in the page's Method
notes.

## Data sources (all public, no keys)

| Data | Source |
|---|---|
| Live window, price to beat, settlement | `gateway.polymarket.us/v1/market/slug/cpc-btc-updown-5m-YYYY-MM-DD-HHMMz` |
| Best bid / ask | `gateway.polymarket.us/v1/markets/{slug}/bbo` (polled 1×/s) |
| **BRTI (settlement index)**, default S | `gateway.polymarket.us/v1/asset-prices/history?bucket=ASSET_PRICE_BUCKET_1M`: the in-progress minute's close is the latest print |
| Coinbase BTC-USD | `wss://ws-feed.exchange.coinbase.com` ticker; REST fallback |
| Backfill (1-min) | `/v1/price-history` (Yes display = ask, 1 − No display = bid) + 1M BRTI closes + Coinbase candles |

Two findings matter here. The gateway's 1-second BTC series is the **trailing 60 s
average** of the BRTI: at T−1 s it equals the price to beat exactly, and it runs about
30 s behind spot, so it is not used as S. The 1-minute series is raw BRTI.

## Files

* `lib/surface.js`: surface points, quote filters, the smooth fit, bump/dent tests,
  monotonicity and history binning.
* `lib/bs.js`: Black-Scholes digital pricing, the closed-form IV inversion, the
  averaging model, the unified regime-aware fair value, and trailing realized
  vol. Shared by the server, the tests and the browser.
* `server.js`: 1 Hz recorder (appends to `data/samples.jsonl`), backfill, SSE stream, static files.
* `public/`: the UI: `app.js`, `chart.js` (time series), `surface-view.js`, `surface3d.js`
  (canvas 3D), `xychart.js` (numeric XY charts) and `styles.css`. All dependency-free.
* `test/bs.test.js`, `test/surface.test.js`: math and surface-diagnostic tests.
