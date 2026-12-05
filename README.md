# Diogenes

Yes/No markets on Hyperliquid's HIP-4 outcomes, traded on Elysium at the HIP-4 price.

Diogenes carried a lamp in daylight, looking for an honest man. This exchange is built so you
do not have to take anyone's word: every price sits next to the HIP-4 price it copies, every
share is backed by one USDC held in the contract, and the rules cannot be changed by anyone.

## How it works

- **Same outcomes as HIP-4.** A market uses HIP-4's own outcome id.
- **Priced at HIP-4.** A keeper posts the mid of the Yes order book from Hyperliquid's public API.
  No trade may end more than 0.03 away from it. A price older than 15 minutes pauses trading.
- **Fully collateralized.** Buying n shares mints n Yes + n No backed by n USDC. The buyer pays
  the price of their side, the vault pays the rest and keeps the other side. When the vault holds
  both sides it merges them back into USDC. Redemption can never come up short.
- **A vault anyone can fund.** It takes the other side of trades, earns the 1% fee, and carries
  the outcome risk. Its position in one market is capped at a tenth of its value.
- **Results from Hyperliquid.** The keeper posts the published result. Anyone can challenge a
  posting once within 24 hours; then anyone can finalize and settle.
- **Parlays.** 2 to 5 legs; winnings roll into the next leg under a price limit.

## Contracts

| Contract | Role |
| --- | --- |
| `PriceFeed.sol` | HIP-4 prices and results, challenge window, timelocked keeper rotation |
| `OutcomeExchange.sol` | Markets, trading, split/merge, settlement, vault. No owner, no admin function |
| `Parlay.sol` | Rolling parlays on top of the exchange |

```
cd contracts && forge test
```

16 tests, including a fuzz test that plays random trading histories and checks that the
contract's USDC always equals vault cash plus the backing of every outstanding share.

## Keeper

```
cd keeper && npm install
node wallet.mjs            # creates keeper/.env on your machine
node deploy.mjs            # deploys the three contracts
node keeper.mjs list       # live HIP-4 outcomes
node keeper.mjs add 1480   # open a market for an outcome
node keeper.mjs run        # keep prices and results flowing
```

## What you still trust

Elysium cannot read HyperCore directly yet, so the keeper is trusted to copy HIP-4 prices and
results faithfully. It cannot touch funds or change rules, its postings are public and can be
compared with Hyperliquid at any time, and replacing it takes a two-day onchain notice.

The contracts are **not audited**. Independent project, not affiliated with Hyperliquid,
Kinetiq or Elysium.

MIT license.
