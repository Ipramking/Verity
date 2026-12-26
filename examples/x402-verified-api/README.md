# Verify-then-pay for x402 APIs

A paid API whose answers can be checked. The buyer pays in USDC over
[x402](https://developers.stellar.org/docs/build/agentic-payments/x402), the
seller bonds that answer on Verity, and independent re-executors replay it. A
wrong answer costs the seller its bond.

## What is and is not protected

- **The buyer's money is not held.** x402's `exact` scheme pays the seller at
  request time. Nothing here escrows it or refunds it.
- A wrong answer is marked `slashed` and the seller loses its bond.
- A buyer who challenges and is upheld gets their own bond back plus 20% of the
  seller's. The rest goes to the deployment's treasury and the voting
  re-executors. A buyer who does not challenge gets nothing back.
- A seller can take a payment and bond nothing. The buyer sees that the
  `X-Verity-Submission-Id` header is missing, but the money has moved.
- Only work that is a pure function of its input can be checked this way. A
  retrieval task cannot point at a paywalled URL: the re-executor's fetch would
  get a 402, which counts as a mismatch.
- The submission's input, function and output hashes are read from the Verity
  API. The attestation signs the verdict, the payment hash and the seller.

## Bond economics

The contract's minimum is 5% of `escrow_value`. On a 0.10 USDC call that is
0.005 USDC, which deters nothing, so the seller posts at least
`MIN_BOND_STROOPS` (default 5 units of the bond asset). Choose it from what a
wrong answer would be worth to a cheating seller, not from the price.

`escrow_value` is the price in USDC's seven-decimal units. The bond is in the
deployment's bond asset (test XLM on the dev deployment), so the two are not
converted into each other.

A challenge can only be opened while the challenge window is open and before
re-executors have reached a verdict, which with an online fleet takes well under
a minute.

## Run it on testnet

You need a running Verity deployment with a quorum of re-executors (`pnpm dev`
from the repository root; see the main README).

```bash
pnpm --filter @verity/sdk build
cd examples/x402-verified-api
pnpm run accounts   # testnet seller and buyer, 2 test USDC, keys in .env
pnpm seller         # terminal 1
pnpm buyer          # terminal 2
```

The buyer checks the payment on the ledger, waits for the verdict and verifies
the attestation against the trusted values in `deployments/testnet.json`.

To see a dishonest seller caught, restart the seller with
`SIMULATE_WRONG_RESULT=true pnpm seller` and run `CHALLENGE=true pnpm buyer`.

| Variable | Default | Used by |
|---|---|---|
| `VERITY_API_URL` | `http://localhost:3001` | both |
| `SELLER_SECRET_KEY`, `BUYER_SECRET_KEY` | written by `pnpm run accounts` | one each |
| `PRICE` | `$0.10` | seller |
| `MIN_BOND_STROOPS` | `50000000` | seller |
| `FACILITATOR_URL` | `https://x402.org/facilitator` (testnet, no key) | seller |
| `PORT` / `SELLER_URL` | `4020` / `http://localhost:4020` | seller / buyer |
| `MAX_PRICE_STROOPS` | `1000000` (0.10 USDC) | buyer |
| `DEPLOYMENT_FILE` | `../../deployments/testnet.json` | buyer |
| `CHALLENGE`, `CHALLENGE_BOND_STROOPS` | off, `50000000` | buyer |

The buyer pays its own network fee only when it challenges; x402 payments are
fee-sponsored by the facilitator.
