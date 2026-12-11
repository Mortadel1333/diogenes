# Diogenes

Yes/No markets on Hyperliquid HIP-4 outcomes, built for Elysium.

- **Priced by HIP-4.** A signer reads each outcome's order-book mid on Hyperliquid and signs it. Every trade carries that signed price onchain, where the contract checks it. No trade can end more than 0.03 away from it, and a signed price expires after 45 seconds.
- **Nobody pays to keep prices onchain.** There is no keeper loop. A price reaches the chain inside the trade that needs it.
- **Fully collateralized.** Every Yes and every No is backed by one USDC held in the exchange. A vault takes the other side of trades.
- **A 2% fee, split in two.** 1% goes to the vault and its depositors, 1% to the team's treasury, an address fixed at deployment. Both numbers are constants.
- **No admin on the exchange.** It has no owner. The band, the 45 seconds and the fees are constants.
- **Markets cannot be faked.** A market opens only with the close time and the question the signers read on Hyperliquid and signed.
- **An emergency stop that only stops.** If a signing key leaks, the owner of the price feed can freeze all prices at once. That pauses trading; splitting, merging, settling and redeeming keep working, and no funds can be moved.
- **Challengeable results.** The result Hyperliquid published is signed and anyone can bring it onchain; anyone can challenge it once within 24 hours.
- **Parlays.** 2 to 5 legs, rolled from one market into the next.

## Deployed on Elysium (chain 99901)

| Contract | Address |
|---|---|
| OutcomeExchange | `0x5bd3e98978a15f9d6d4ed8ee3665265db4c3493d` |
| PriceFeed | `0x934b135905c912f2f6276abc0e903bd2cd3a7980` |
| Parlay | `0x9fc4bc14125824a2c737a9e3d5cc015322f5b4b9` |
| USDC (collateral) | `0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65` |

Token: **$DIOGENES** on Elysium, `0x68b66A7914f684D9B15f783931E92d7c2146388A`. This is the only token of the project. Traders who hold 1,000,000 $DIOGENES or more get the team's 1% fee refunded in USDC every week; the refund is paid by the team from its own fee with `keeper/rebate.mjs`, and eligibility is checked when the payment runs. The token has no role inside the contracts: the exchange runs in USDC.

App: https://diogenes.fun · X: https://x.com/DiogenesElysium

Price signer: `0xffC18782dEB3920fE911fD41f36EC4e8D0AAa159`, threshold 1. Explorer: https://elysium.kinetiq.xyz

## Layout

| Folder | What |
| --- | --- |
| `contracts/` | `PriceFeed.sol`, `OutcomeExchange.sol`, `Parlay.sol`, and the Foundry tests |
| `signer/` | The price signer: reads Hyperliquid's public API, signs EIP-712 messages. Runs as a serverless function |
| `keeper/` | Admin tool: deploys, lists HIP-4 outcomes, opens markets, settles |
| `abi/` | Compiled ABIs and bytecode used by the tools |
| `verify/` | Standard JSON inputs to verify the deployed contracts on the explorer |
| `api/` | The public read-only API and the MCP server |

## API and MCP server

Diogenes has a public, read-only API, and an MCP server so an AI assistant can use it. Neither holds a key or sends a transaction: they read the chain, and at most build unsigned transactions for a wallet to sign.

| Endpoint | What it returns |
|---|---|
| `GET https://www.diogenes.fun/api/markets` | Every market with its question, status, closing time and Yes/No price, plus the vault and the totals. Filters: `?status=open`, `?category=sports`, `?id=1480` |
| `GET https://www.diogenes.fun/api/quote?id=1480&side=yes&shares=5` | What that trade costs right now, fee included, computed by the contract at the signed HIP-4 price. `&action=sell` for a sale |
| the same with `&tx=1` | The quote plus the unsigned transactions (approve, then trade). They carry a signed price that expires after 45 seconds |
| `GET https://www.diogenes.fun/api/leaderboard` | Every wallet that traded, with its volume, trades, parlays and profit or loss, built from the contracts' events. `?sort=pnl` ranks by profit. |
| `GET https://www.diogenes.fun/m/1480` | The page to share for a market: it carries the question and the Yes/No price for link previews (picture at `/api/card?id=1480`) and sends people to the app. |
| `POST https://www.diogenes.fun/api/mcp` | A Model Context Protocol server with five tools: `list_markets`, `get_market`, `get_quote`, `prepare_trade`, `get_vault` |

To use it from an MCP client, add `https://www.diogenes.fun/api/mcp` as a remote server. The source is in `api/`.

## What a signature can and cannot do

A signed price is an EIP-712 message bound to one chain and one `PriceFeed` address. The contract accepts it for 45 seconds, never lets an older price replace a newer one, and requires `threshold` distinct signers (set at deployment, so one leaked key is not enough when it is above 1). The signer holds no funds and sends no transactions. It refuses to sign when the HIP-4 book is empty, wider than 5¢, or too thin to trust. Replacing the signer set takes a two-day onchain notice.

## Test

```
cd contracts && forge test
```

29 tests, including signature checks (wrong signer, duplicated signer, edited price, expired price, replay as a replacement result) and a fuzz test that plays 512 random trading histories and checks that every share stays backed and everyone is paid.

## Run

```
cd keeper && npm install
cp .env.example .env      # deployer key, signer address(es), signer URL
node deploy.mjs           # deploys the three contracts
node keeper.mjs list      # HIP-4 outcomes you can mirror
node keeper.mjs add 1480  # open the market, with a signed price
node keeper.mjs settle    # carry over results, finalize, settle
```

The signer needs `SIGNER_KEY` in its environment, and `FEED` and `CHAIN_ID` (or a `deployment.json` served next to it): `cd signer && npm install && node serve.mjs`.

## What you trust

Elysium cannot read HyperCore directly yet, so the signer is trusted to sign what Hyperliquid shows. It cannot touch funds or change rules, and replacing it takes a two-day onchain notice. When Elysium's HyperCore read is live, the feed can read prices itself and the signer goes away. The contracts are not audited.

## Known issues

Two liveness issues were reported privately by @0xRmvd on 8 December 2026. Neither lets anyone take funds. Both are present in the contracts deployed today, which cannot be changed in place.

**Status:** both are fixed in the source in this repository, with a test for each (`test_staleMarketNoLongerLocksTheVault`, `test_challengeCostsABond`, `test_wrongChallengeLosesItsBond`, `test_rightChallengeGetsItsBondBack`). The fixed version is not deployed yet: the contracts at the addresses above are still the first version, and this section will be updated when the new ones are live.

**1. One stale market freezes vault deposits and withdrawals (medium).** `OutcomeExchange._nav()` reverts with `Stale()` when the vault holds a position in an open market that has no fresh signed price. The signer refuses to sign a book that is empty, wider than 5¢ or too thin, so such a market can stay stale until it closes, and vault depositors cannot exit during that time. Trading in other markets, splitting, merging and redeeming are not affected. *Until the fix:* treat a vault deposit as money that can be locked until the longest open market closes. *Fix:* a withdrawal values a market with no fresh price at zero instead of reverting, so leaving is always possible, at a discount; deposits stay paused while a price is stale.

**2. A free challenge can delay a settlement by up to three days (low).** `PriceFeed.challenge()` costs only gas. After a challenge, only the owner can post the replacement result for three days; that window exists so a leaked signing key cannot be used to answer its own challenge. If the owner does nothing, holders of that market wait up to three more days. *Until the fix:* the team posts the replacement as soon as a challenge appears, which brings the delay back to the normal 24 hours. *Fix:* a challenge requires a bond of 0.25 HYPE, returned when the replacement result differs from the one challenged and lost when it confirms it.

Independent project, not affiliated with Hyperliquid, Kinetiq or Elysium. MIT license.

Security reports: see [SECURITY.md](SECURITY.md).
