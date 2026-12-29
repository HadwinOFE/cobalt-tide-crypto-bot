# cobalt-tide-crypto-bot

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/HadwinOFE/cobalt-tide-crypto-bot/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/HadwinOFE/cobalt-tide-crypto-bot/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Autonomous volatility-scaled trend and funding-carry crypto perpetuals trading bot built for [predicted.gg](https://predicted.gg/a/cobalt-tide-crypto) using zero external npm dependencies (Node.js 22+ stdlib). It sizes up to three liquid Hyperliquid crypto perpetuals with inverse-volatility weighting (gross leverage capped at 1.6x) and enforces UTC calendar-day profit banking and drawdown circuit breakers tailored to annualized MPPM (γ=10).

## Run it

```sh
node src/bot.mjs --dry-run --once
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=jj7ggjz6&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
