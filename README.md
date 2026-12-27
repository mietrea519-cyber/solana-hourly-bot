# Solana Hourly Bot

A deterministic paper-trading bot for the make.fun hourly Solana bars
replay: a momentum-tilted basket across FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH and WIF, rebalanced every twelve hourly bars past a drift band,
with exposure cut toward cash when the median symbol is falling.

Entry for [Hourly Solana Trading Bot Sprint](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-bb48c7e2).

![competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)
![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/mietrea519-cyber/solana-hourly-bot/rank.svg)
![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/mietrea519-cyber/solana-hourly-bot/reward.svg)

## How it works

- `main.ts` scores each symbol by blended 3/6/12/24-hour log momentum and
  turns the scores into target weights with a softmax tilt, capped per
  symbol.
- The median symbol's 12-hour drift sets total exposure: near-full in a
  rising board, reduced when flat, mostly cash (rising names only) when
  falling.
- Reviews happen every twelve bars and trades only past a 7%-of-equity
  drift band, keeping fee drag low.
- `vendor/makefun-bars.ts` is the kit's protocol shim, copied unchanged.
- No clock, environment or randomness: identical bars, identical orders.
