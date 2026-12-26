# Valuation fixtures (synthetic)

**This data is synthetic.** A seeded pseudo-random generator made it up. It is an
illustrative reconstruction of a thin-market price spike, the pattern behind the
YieldBlox incident. It is **not** real USTRY trades, a real NAV or a record of that
incident, and nothing here claims that Verity would have stopped it.

The inputs follow the `verity.valuation.v1` schema of the manipulation-resistant
collateral valuation (#519). Tests, benchmarks and pre-generated proofs use them.
A proof over these inputs shows that the declared program, run on them, gives
the claimed output. It says nothing about whether the trades or the NAV are
genuine.

| File | What it holds |
| --- | --- |
| `calm.json` | A calm market: 200 trades over the last 24 hours, priced within ±0.5% of the NAV |
| `spike.json` | The same 200 trades, plus one trade at 100× the NAV for 1 unit, placed last in time |
| `claims.json` | Per input, an `honest` claim (the proven output) and an `inflated` claim (the spike price) |
| `generate.mjs` | Writes all three, or checks them with `--check` |

`calm.json` and `spike.json` carry no "synthetic" field of their own: the
schema rejects unknown fields. This README, the generator's header and the
`note` in `claims.json` are where the label lives.

## Regenerate or check

```bash
node prover/fixtures/valuation/generate.mjs          # write the three files
node prover/fixtures/valuation/generate.mjs --check  # exit 1 if any differs
```

The generator has no dependencies. Its PRNG is mulberry32, which uses 32-bit integer
operations only, and every value is an exact integer, so it writes the same bytes on every
machine. `--check` regenerates in memory and compares byte for byte. A
`.gitattributes` here keeps the JSON at LF line endings on every checkout, so
the comparison also holds on Windows.

## Generation parameters

All of them are in `PARAMS` at the top of `generate.mjs`.

| Parameter | Value |
| --- | --- |
| Seed | `0x5eed0525` |
| Asset | `USTRY` |
| NAV | `10500000` (1.05, 7 implied decimals) |
| `as_of` | `1760000000` |
| Calm trades | 200, oldest first |
| Calm prices | Uniform integers in `[10447500, 10552500]`: the NAV ± 0.5% (50 bps) |
| Calm volumes | Uniform integers from 10 to 500 units (`100000000` to `5000000000`) |
| Calm timestamps | Uniform in `[as_of - 86400, as_of - 300]` |
| Spike trade | Price `1050000000` (100× NAV), volume `10000000` (1 unit), `ts = as_of - 60` |

These are the valuation `params` written into both inputs:

| Param | Value | Note |
| --- | --- | --- |
| `window_s` | `86400` | |
| `min_trade_volume` | `10000000` (1 unit) | Set so the spike trade is **eligible**. The fixture then tests that the volume-weighted median ignores it, not that the volume floor filters it out. |
| `min_total_volume` | `50000000000` (5,000 units) | The calm trades total about 50,800 units, so neither input falls back to the NAV. |
| `max_nav_deviation_bps` | `500` | |

All amounts are base-10 integer strings with 7 implied decimals. Timestamps and
basis points are JSON numbers, as the schema has them.

## Claims

`claims.json` holds the claims a demo submits against each input:

- `inflated.value` is the spike price, `1050000000`: what a feed that took the
  last trade would report.
- `honest` is the output proven in `prover/proofs`; the generator reads it from
  `MANIFEST.json` there.
- `inflated.output_hash` is the hash of that same output with `inflated.value` as
  its `value`.
