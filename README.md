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
* Stat tiles, a table view (per-window summary and latest observations), and CSV export.
* Controls: range (this window / 15 min / 1 hour / all), spot source, model, IV axis scale.

## Pricing regimes and the market-maker fit

The time-series tab opens with a **regime banner**: a 5-minute timeline split at T−60 s with a moving
"now" marker. It says which calculation is in use, and the matching card is outlined while the other is dimmed.

One forecast of the 60-print settlement average covers both regimes (`lib/pricing.js`, `settlementGap`):

* **Regime 1, minutes 0–4.** No settlement print exists yet, so F = S and sd² = σ²S²(τ − 40.5 s)/year. That is
  exactly the textbook digital option with τ replaced by τ_eff = τ − 40.5 s. The averaging changes the clock, not the
  formula. The trailing 60 s average is shown but not used (it is how K was set).
* **Regime 2, final minute.** The fixed prints enter F, as described below.

**Market vs model.** Current Up and Down bid/ask/mid from the book, and the YES price from three models: textbook,
our settlement-aware model, and the market-maker fit. Charts plot market mid (with bid–ask band) against the models
over the selected range, plus model − mid in cents, with final minutes shaded. A table gives RMSE, bias and
share of seconds inside the spread for each regime.

**Replicating the market makers.** The server fits a ladder of models to the recorded mids every 2 minutes in a
worker thread (`lib/calibrate-worker.js`). Each step adds one ingredient:
textbook → settlement averaging → σ estimator and scale → latency lead (−3…+6 s in 0.5 s steps, interpolated)
and spot source → Student-t tails → index uncertainty c (sd² += c²) → final-minute σ multiplier and a refinement
pass. Holdout columns fit on the older 70% of windows and score the newest 30%. The card turns the
fitted parameters into a plain-language account of how the market makers price, and adds a calibration curve and
error by time left. `node scripts/calibrate.js` prints the same ladder from `data/samples.jsonl`.

## Final minute: expected YES price

The time-series tab has a card that prices the YES contract from the settlement rule itself: the mean of the
60 one-second BRTI prints at T−60 … T−1 s.

* **Average determined.** n of 60 prints are fixed, and their mean is Ā. m = 60 − n are still to come.
* **Required average.** The remaining prints must average R* = (60K − n·Ā)/m for YES. The card shows R* − K
  (how far from the strike each remaining print must sit on average) and R* − S (the move needed from spot).
* **Likelihood.** Under a driftless random walk with σ₁ = S·σ/√year dollars per √s, the mean of the
  remaining prints is normal around S with Var = σ₁²·[g + (m+1)(2m+1)/(6m)]. Here g is the wait before the averaging
  starts. P(YES) = N((S − R*)/sd) is the expected YES price.
* **σ choices.** Realized from 1 s BRTI prints (10 min), from Coinbase 15 min or 1 h, or the averaging-model IV
  at T−60 s, all shown side by side. The σ that reproduces the market mid is backed out too.
* **Worked calculation.** Every step is shown with the live numbers plugged in. Charts show model vs market and
  known/required averages through the final minute. Outside the final minute they replay the last one and
  compare the recorded average with the official settlement.

Math: `lib/settle.js`, tests: `test/settle.test.js` (brute-force variance sum, Monte Carlo of the 1 s path).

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
* `lib/settle.js`: final-minute settlement-average forecast and 1 s realized vol.
* `lib/pricing.js`: both pricing regimes, per-second features, model specs and the market-maker calibration;
  `lib/calibrate-worker.js` runs it off the main thread; `scripts/calibrate.js` is the CLI report.
* `lib/bs.js`: Black-Scholes digital pricing, the closed-form IV inversion, and the
  averaging model. Shared by the server, the tests and the browser.
* `server.js`: 1 Hz recorder (appends to `data/samples.jsonl`), backfill, SSE stream, static files.
* `public/`: the UI: `app.js`, `chart.js` (time series), `surface-view.js`, `surface3d.js`
  (canvas 3D), `final-minute.js` (final-minute card), `pricing-view.js` (regime banner, market vs model,
  regime 1 and market-maker cards), `xychart.js` (numeric XY charts) and `styles.css`. All dependency-free.
* `test/bs.test.js`, `test/settle.test.js`, `test/pricing.test.js`, `test/surface.test.js`: math, settlement,
  pricing/calibration (recovers a planted market-maker model) and surface-diagnostic tests.
