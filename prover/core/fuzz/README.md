# Fuzzing the valuation

The guest parses bytes chosen by an agent. If any input makes it panic, no proof
can be produced for that input, so a dispute over it cannot be settled by proof.
These [cargo-fuzz](https://rust-fuzz.github.io/book/cargo-fuzz.html) targets look
for such inputs:

| Target | Input |
|---|---|
| `parse_and_value` | Raw bytes, seeded from `corpus/parse_and_value/*.json` |
| `structured_input` | Valid JSON with extreme integers and up to 2,001 trades, sometimes with one field replaced |

Both run `parse_input`, then `value` and `output_hash` if the input is accepted.
Integer overflow counts as a crash, because cargo-fuzz turns on debug assertions.

## Running

Needs a nightly toolchain, and Linux or macOS (WSL works on Windows).

```bash
rustup toolchain install nightly
cargo install cargo-fuzz
cd prover/core
cargo +nightly fuzz run parse_and_value -- -max_total_time=600
cargo +nightly fuzz run structured_input -- -max_total_time=600
```

New inputs are saved in `corpus/<target>/` and git ignores them. To add a seed,
give it a name ending in `.json`.

## When it finds a crash

The input is saved in `artifacts/<target>/`.

1. Shrink it: `cargo +nightly fuzz tmin <target> <file>`.
2. Fix `src/valuation.rs` and add the shrunk input as a unit test there, so that
   the normal `cargo test` covers it. For `structured_input` the file is not JSON:
   `cargo +nightly fuzz fmt structured_input <file>` prints the fields it stands for.
3. Run the target on the file again: `cargo +nightly fuzz run <target> <file>`.
