# Holding an x402 payment until the Verity verdict

A paid API where the seller is paid only for an answer that passes
re-execution. The payment waits in
[`example-marketplace-escrow`](../../contracts/example-marketplace-escrow/) and
goes back to the buyer if the answer is slashed. x402 itself has no refunds: the
escrow and the service around it provide them.

## Can `payTo` be a contract address?

**Yes, but it does not help here.** Checked on `stellar:testnet` with the
x402.org facilitator and `@x402/stellar` 2.35.0 on 2026-12-23.

- The [scheme spec](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_stellar.md)
  requires the transfer's `to` argument to equal `payTo` exactly, and says
  nothing limiting it to a `G...` account.
- A payment to the escrow contract
  [settled](https://stellar.expert/explorer/testnet/tx/f5ee2fcbe1b80c8b59b8c54fbab60d89fd5bc98e297ec9cc55748e854fbed710).
- The first attempt, when the contract had never held USDC, was rejected:
  `invalid_exact_stellar_payload_fee_exceeds_maximum` (254613 stroops against
  the facilitator's ceiling of 50000), since that transfer also creates the
  contract's balance entry.
- A bare transfer creates no escrow record. The escrow only releases money it
  took in through `create_escrow`, so the payment above stays there for good.

So `payTo` is the operator's `G...` account, and the service moves the money into
escrow in the same request.

## Who holds the money

| Step | Holder | Who has to be trusted |
|---|---|---|
| Before the request | buyer | |
| x402 settles | operator | **the operator**, to escrow it |
| `create_escrow` | escrow contract | nobody |
| verdict `verified` | seller, by `release()` | nobody |
| verdict `slashed` or `expired_unverified` | operator, by `release()` | **the operator**, to pass it back |
| refund payment | buyer | |

The operator is the escrow's `poster`, because the poster's tokens are what
`create_escrow` takes and x402 has already moved them out of the buyer's account.
**A dishonest operator can keep the money at both steps marked above.** This
protects a buyer against a bad seller behind an operator the buyer trusts, such
as a marketplace. It does not protect against the operator. Removing that trust
means the buyer calling `create_escrow` themselves, which is not an x402 `exact`
payment.

## What a buyer can lose, and how long a seller waits

- A verdict normally arrives in under a minute with a quorum of re-executors
  online. A challenge can extend it by one more window, and with no quorum
  nothing settles until the window ends (10 minutes on a dev deployment, 1 to 24
  hours on a public one).
- If the escrow is created but the submission then fails, the money stays in the
  contract until the deadline (1 hour) plus the contract's 14-day grace, after
  which the operator can call `refund_expired` and pass it on. The service does
  not do that for you.
- If the buyer's USDC trustline is gone, the refund fails until it is back.
- The worker keeps who is owed what in `state.json`. Losing that file loses the
  mapping, though the escrow records remain on chain.

## Run it on testnet

You need a Verity deployment with a quorum of re-executors, and a public address
for `WEBHOOK_URL`: Verity refuses to deliver webhooks to private addresses.

```bash
pnpm --filter @verity/sdk build
cd examples/x402-held-payment
pnpm run accounts   # operator, seller and buyer; then set WEBHOOK_URL in .env
pnpm service        # terminal 1
pnpm buyer          # terminal 2
```

`SIMULATE_WRONG_RESULT=true pnpm service` sells wrong answers. Also read:
`VERITY_API_URL`, `DEPLOYMENT_FILE` (default `../../deployments/testnet.json`),
`PRICE` (`$0.10`), `MIN_BOND_STROOPS`, `PORT` (`4021`), `SERVICE_URL`,
`FACILITATOR_URL`.

The service subscribes to the seller's `verified`, `slashed` and
`expired_unverified` webhooks, checks `x-verity-signature` and the delivery's age
before acting ([`worker.ts`](worker.ts)), and answers with an error when a
release fails so that Verity retries.

## Test

```bash
pnpm test
```
