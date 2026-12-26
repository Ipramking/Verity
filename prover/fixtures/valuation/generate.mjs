#!/usr/bin/env node
// Writes the SYNTHETIC valuation fixtures next to this file: calm.json,
// spike.json and claims.json. The trades are made up by a seeded generator. They
// are an illustrative reconstruction of a thin-market price spike, not real
// USTRY trades. See README.md.
//
//   node prover/fixtures/valuation/generate.mjs           write the files
//   node prover/fixtures/valuation/generate.mjs --check   exit 1 if they differ
//
// No dependencies, and no floating point reaches the output except through
// exact integer arithmetic, so every machine writes the same bytes.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
// The proven outputs. Their `output` is canonical JSON, so its keys are sorted.
const PROVEN = JSON.parse(readFileSync(new URL("../../proofs/MANIFEST.json", import.meta.url), "utf8")).proofs;

const DIR = dirname(fileURLToPath(import.meta.url));

/** Every parameter of the generated data. The README lists these. */
export const PARAMS = {
  seed: 0x5eed0525,
  asset: "USTRY",
  /** 1.05 with 7 implied decimals. */
  nav: 10_500_000,
  asOf: 1_760_000_000,
  windowS: 86_400,
  trades: 200,
  /** Calm prices fall within ±0.5% of the NAV. */
  priceBandBps: 50,
  /** Calm volumes, in whole units: 10 to 500. */
  minVolumeUnits: 10,
  maxVolumeUnits: 500,
  /** Calm trades end this long before `asOf`, leaving room for the spike. */
  calmEndsBeforeAsOfS: 300,
  /** The spike: one trade at 100x the NAV, 1 unit of volume, last in time. */
  spikeMultiple: 100,
  spikeVolumeUnits: 1,
  spikeBeforeAsOfS: 60,
  /** The valuation params written into both inputs (schema verity.valuation.v1). */
  valuation: {
    window_s: 86_400,
    // 1 unit, so the spike trade is eligible: it must be the median that
    // ignores it, not the volume floor that filters it out.
    min_trade_volume: "10000000",
    min_total_volume: "50000000000",
    max_nav_deviation_bps: 500,
  },
};

const UNIT = 10_000_000; // 7 decimals

/** mulberry32: a 32-bit seeded generator. Integer ops only, so it is identical everywhere. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

/** A uniform integer in [lo, hi], by rejection, so there is no modulo bias.
 * A span over 32 bits takes 53 bits from two draws; every step stays an exact
 * integer below 2^53. */
function intIn(next, lo, hi) {
  const span = hi - lo + 1;
  if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(span) || span <= 0) throw new Error(`bad range ${lo}..${hi}`);
  const wide = span > 2 ** 32;
  const size = wide ? 2 ** 53 : 2 ** 32;
  const limit = size - (size % span);
  for (;;) {
    const r = wide ? (next() >>> 11) * 2 ** 32 + next() : next();
    if (r < limit) return lo + (r % span);
  }
}

function input(trades) {
  return {
    schema: "verity.valuation.v1",
    asset: PARAMS.asset,
    nav: String(PARAMS.nav),
    as_of: PARAMS.asOf,
    params: PARAMS.valuation,
    trades,
  };
}

/** Builds all three fixtures in memory, as the exact text each file holds. */
export function build(p = PARAMS) {
  const next = mulberry32(p.seed);
  const band = (p.nav * p.priceBandBps) / 10_000; // exact: 52,500
  const [priceLo, priceHi] = [p.nav - band, p.nav + band];
  const [tsLo, tsHi] = [p.asOf - p.windowS, p.asOf - p.calmEndsBeforeAsOfS];

  const calm = [];
  for (let i = 0; i < p.trades; i++) {
    calm.push({
      price: intIn(next, priceLo, priceHi),
      volume: intIn(next, p.minVolumeUnits * UNIT, p.maxVolumeUnits * UNIT),
      ts: intIn(next, tsLo, tsHi),
    });
  }
  // Oldest first. Ties keep generation order (Array.prototype.sort is stable).
  calm.sort((a, b) => a.ts - b.ts);
  const asJson = (t) => ({ price: String(t.price), volume: String(t.volume), ts: t.ts });
  const calmTrades = calm.map(asJson);

  const spikeTrade = asJson({
    price: p.nav * p.spikeMultiple,
    volume: p.spikeVolumeUnits * UNIT,
    ts: p.asOf - p.spikeBeforeAsOfS,
  });
  const spikeTrades = [...calmTrades, spikeTrade];

  // The properties the fixtures promise. Fail loudly rather than write data
  // that does not have them.
  for (const t of calmTrades) {
    const [price, volume] = [Number(t.price), Number(t.volume)];
    if (price < priceLo || price > priceHi) throw new Error(`calm price ${price} outside ±0.5% of NAV`);
    if (volume < p.minVolumeUnits * UNIT || volume > p.maxVolumeUnits * UNIT) throw new Error(`volume ${volume}`);
    if (t.ts < p.asOf - p.windowS || t.ts > p.asOf) throw new Error(`ts ${t.ts} outside the window`);
  }
  if (!calmTrades.every((t) => t.ts < spikeTrade.ts)) throw new Error("the spike must be last in time");

  // The honest claim is the proven output. The inflated one is the same output
  // with another `value`, hashed the same way.
  const claim = (name, inflated) => {
    const { output, output_hash } = PROVEN[name];
    const honest = JSON.parse(output);
    return {
      honest: { value: honest.value, output_hash },
      inflated: { value: inflated, output_hash: sha256(JSON.stringify({ ...honest, value: inflated })) },
    };
  };
  const claims = {
    note: "SYNTHETIC. The honest claim is the output proven in prover/proofs. The inflated claim is that output with the spike price as its value.",
    calm: { input: "calm.json", ...claim("calm", spikeTrade.price) },
    spike: { input: "spike.json", ...claim("spike", spikeTrade.price) },
  };

  const text = (v) => `${JSON.stringify(v, null, 2)}\n`;
  return {
    "calm.json": text(input(calmTrades)),
    "spike.json": text(input(spikeTrades)),
    "claims.json": text(claims),
  };
}

function main(argv) {
  const files = build();
  if (argv.includes("--check")) {
    const stale = Object.entries(files).filter(([name, want]) => {
      try {
        return readFileSync(join(DIR, name), "utf8") !== want;
      } catch {
        return true;
      }
    });
    for (const [name] of stale) console.error(`${name} differs from what generate.mjs writes`);
    if (stale.length) {
      console.error("Run: node prover/fixtures/valuation/generate.mjs");
      process.exit(1);
    }
    console.log(`valuation fixtures are up to date (${Object.keys(files).join(", ")})`);
    return;
  }
  for (const [name, content] of Object.entries(files)) writeFileSync(join(DIR, name), content);
  console.log(`wrote ${Object.keys(files).join(", ")}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
