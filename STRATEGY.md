# Calm-Water Blend — Solana 1H Bar Paper Sprint (Dec 26)

Competition: `u-bryanphan-solana-1h-bar-paper-00ada55c` (house template `solana-bars-1h`,
`bars-forward-72h`, ranked by Net PnL; paid places must beat buy-and-hold, with at least
8 trades and maximum drawdown at most 25%). Universe: FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH, WIF on hourly bars. Paper money only.

## Idea

A regime- and volatility-adaptive blend of mean reversion and trend-following, instead of a
single-signal bot. Over a 72-hour window the same asset can range for a day and then trend
hard for six hours: a pure RSI/Bollinger dip-buyer keeps catching the knife in the trend leg,
while a pure EMA-cross bot whipsaws in the range and pays fees on every false cross. So each
symbol is first classified by its own volatility regime, and only the playbook that fits that
regime may open a position.

## Regime classification (per symbol)

ATR(14)/close is compared with the median of that symbol's last 48 ATR% readings:

- **Calm** (ATR% ≤ 1.10× median): mean-reversion entries at full size; calm breakouts allowed.
- **Normal** (≤ 1.60× median): mean reversion at ¾ size; trend entries allowed.
- **Storm** (> 1.60× median): no new mean reversion; only a trend dip, at half size.

The comparison is relative to each symbol's own history, so a quiet WETH hour and a quiet
FARTCOIN hour are both "calm" even though their absolute ATR% differ by multiples.

## Entries (ranked by score; at most 4 open positions)

1. **Mean reversion** (calm/normal): RSI(14) < 38 and Bollinger z(20, typical price) < −1.2,
   only while the close is still within 8% under EMA(18) — a dip inside a structure, not a
   collapse.
2. **Trend dip** (any regime): EMA(6) > EMA(18), z between −1.5 and +0.2, RSI 40–62 — buying
   the pullback of an intact uptrend rather than chasing its extension.
3. **Calm breakout** (calm only): z > 1.0 with EMA(6) > EMA(18) and RSI < 72.

Sizing is volatility-targeted: a 16%-of-equity base scaled by clamp(1.2%/ATR%, 0.5, 1.1),
capped per asset (18% of equity; 12% for the meme names FARTCOIN, POPCAT, WIF), with 25% of
equity always kept as a cash reserve. An order is skipped when the modelled pool impact
(`state.impactBps`) exceeds 60 bps, so thin pools are not pushed around. Slippage caps are
100 bps (150 bps for memes); a refused exit is re-sent while its reason holds, and a 3-bar
cooldown after an exit prevents immediate re-entry churn.

## Exits (whole position)

- **ATR stop**: value ≤ cost × (1 − max(4%, 2.2 × ATR% at entry)); hard stop at −10%.
- **Trailing stop**: once up 6% over cost, exit on a fall from peak value of
  max(3%, 1.5 × current ATR%).
- **Mean reached** (mean-reversion entries): z back above −0.2 after ≥ 2 bars held.
- **Exhaustion**: RSI > 74 or z > 1.9. **Trend break**: EMA(6) < EMA(18) with z < 0.
- **Time stop**: 36 bars held, so capital cannot sit dead through half the final window.

## Guardrail pacing

If 30 tradable bars pass with fewer than 6 fills, entry thresholds relax one notch
(RSI < 45, z < −0.8) so the bot reaches the 8-trade minimum rather than finishing
ineligible. Drawdown control comes from the cash reserve, per-asset caps, volatility-scaled
sizing, and the ATR/trailing stops — no single position can dominate the book.

## Determinism and protocol

Long only, no leverage, no shorts. Indicators use float64 `+ − * /` and `Math.sqrt` only;
the bot reads no clock, environment, randomness, or network, so its two grading runs produce
byte-identical action logs. Warm-up batches feed the indicators but send no orders. Orders
are decided on a bar's close and fill at the next open, per `agent-fun/bars-replay/v1`,
spoken through the vendored `vendor/makefun-bars.ts` shim (`runBars`).

## Usage

The grader runs `node /bot/main.ts` with this repository mounted at `/bot` (Node 22.18+ runs
the TypeScript as-is). Locally, with the competition kit unpacked:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```

Validated locally before submission.
