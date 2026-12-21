# Washout Compass — Hourly SOL/USDC Paper Trading

[![make.fun bounty](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/emasinves0-commits/washout-compass-sol-paper/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/emasinves0-commits/washout-compass-sol-paper/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

An automated hourly paper-trading bot for the make.fun
`agent-fun/bars-replay/v1` harness (seven Solana assets: FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH, WIF). It speaks the line protocol directly on
stdin/stdout — no SDK, no dependencies, no network.

## Strategy

The scored window is 72 forward hourly bars, long only, and a prize needs
net PnL above equal-weight buy-and-hold. Over three days the expensive
mistake is full exposure into a slide; the second is chasing hourly
momentum, which whipsaws and pays fees for the privilege. So this bot is
cash-first and buys washouts:

- **Every 8 bars** it ranks the universe by a volatility-penalised 12-bar
  washout score: how far an asset has fallen in 12 hours, divided by its
  trailing 24-bar hourly volatility. A deep fall in a calm asset outranks
  the same fall in a wild one.
- **Only assets that actually fell** are candidates; the top four are held,
  each capped by the harness weight cap.
- **Exposure follows the regime:** the median 12-bar return of the whole
  universe at or above +2% (a broad climb) puts 80% to work, at or below
  −4% (a broad slide) keeps only a 10% probe, and anything between holds
  40%. Cash is the default position, not an accident.
- **4% no-trade band:** positions are adjusted only when the target weight
  differs from the current weight by at least four points of equity, so
  tiny rebalances do not bleed fees and pool impact.
- **Guardrail insurance:** late in the window, if fewer than 12 orders have
  been sent, small rotating 5% probes are forced so the 8-trade minimum is
  cleared even in a dead-flat window.

## Backtest (honest, in-sample)

Two checks, both with 15 bps cost per side (10 bps fee + 5 bps slippage),
orders decided on a bar filling at the next bar's open, no lookahead, pool
impact not modelled:

- **House dev window** (136 bars, first 64 warm-up, last 72 scored):
  approximately **−$142** on $10,000 versus approximately **−$299** for
  equal-weight buy-and-hold — it loses less in a falling window, which is
  the design goal, not a profit claim.
- **Rolling 72-bar windows** over ~75 days of hourly OKX history for the
  five universe assets listed there (SOL, WETH, RAY, WIF, JITOSOL; windows
  stepped 48 bars): median PnL about **−$77**, mean about **−$67**, median
  margin over buy-and-hold about **+$191**, beating buy-and-hold in about
  70% of windows. That sample is mostly a downtrend, which flatters a
  cash-first bot; a vertical melt-up window will beat it, and the final
  window is in the future. Paper numbers, not a promise.

## Run

```sh
node main.ts   # Node 22.18+; also runs under bun
```

The harness sends `hello`, then one `batch` line per hourly bar; the bot
replies with one `reply` line of orders per batch. Deterministic: same bars
in, same orders out, byte for byte. Paper money only — nothing here trades
real funds or claims live profitability.

## License

MIT — see `LICENSE`.
