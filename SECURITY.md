# Security

## Reporting a problem

If you find a bug that could put funds at risk, please do not open a public issue.
Send a direct message to [@DiogenesElysium](https://x.com/DiogenesElysium) on X with:

- the contract and function concerned,
- the steps to reproduce it,
- what an attacker could gain.

You will get an answer, and credit in the fix if you want it.

## What is in scope

The three contracts deployed on Elysium (chain 99901) and listed in the README:
`OutcomeExchange`, `PriceFeed`, `Parlay`, and the price signer in `signer/`.

## What you should know before using it

- The contracts are **not audited**.
- Prices and results are signed by one key held by the team (threshold 1). That key cannot move funds or change rules, and replacing it takes a two-day onchain notice. It is still a point of trust.
- The owner of `PriceFeed` can freeze all prices at once. Freezing stops trading only: splitting, merging, settling and redeeming keep working.
- `OutcomeExchange` has no owner. Its fees, price band and price lifetime are constants.

## Check it yourself

The deployed bytecode is verified on the Elysium explorer, and `verify/` holds the inputs used.
`cd contracts && forge test` runs the 29 tests, including a fuzz test over 512 random trading histories.
