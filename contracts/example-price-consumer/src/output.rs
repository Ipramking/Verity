//! Reads the asset and the price out of a valuation output, without a general
//! JSON parser.
//!
//! The output is Verity canonical JSON (`prover/core/src/canonical.rs`): sorted
//! keys, no whitespace, no string escapes. So its bytes are fixed apart from the
//! values, and anything else is refused. The tests read the prover's own
//! vectors, `prover/core/tests/canonical_vectors.json`.

use soroban_sdk::{Bytes, Env, Symbol};

/// Longer than any output the valuation program can produce.
const MAX_OUTPUT_BYTES: usize = 256;
/// The asset rule of the program's input: `[A-Z0-9]{1,12}`.
const MAX_ASSET_LEN: usize = 12;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Valuation {
    pub asset: Symbol,
    /// The output's `value`, with 7 implied decimals.
    pub price: i128,
}

/// `None` unless `output` is exactly a `verity.valuation.v1.result`.
pub(crate) fn parse(e: &Env, output: &Bytes) -> Option<Valuation> {
    let len = output.len() as usize;
    let mut buf = [0u8; MAX_OUTPUT_BYTES];
    let bytes = buf.get_mut(..len)?;
    output.copy_into_slice(bytes);

    let mut s = Scanner(bytes);
    s.expect(b"{\"asset\":\"")?;
    let asset = s.take_while(|b| b.is_ascii_uppercase() || b.is_ascii_digit());
    if asset.is_empty() || asset.len() > MAX_ASSET_LEN {
        return None;
    }
    s.expect(b"\",\"capped\":")?;
    s.expect_either(b"true", b"false")?;
    s.expect(b",\"eligible_trades\":")?;
    s.integer()?;
    s.expect(b",\"eligible_volume\":\"")?;
    s.integer()?;
    s.expect(b"\",\"method\":\"")?;
    s.expect_either(b"vw_median", b"nav_fallback")?;
    s.expect(b"\",\"schema\":\"verity.valuation.v1.result\",\"value\":\"")?;
    let price = s.integer()?;
    s.expect(b"\"}")?;
    if !s.0.is_empty() {
        return None;
    }

    Some(Valuation {
        asset: Symbol::new(e, core::str::from_utf8(asset).ok()?),
        price,
    })
}

/// The bytes not read yet.
struct Scanner<'a>(&'a [u8]);

impl<'a> Scanner<'a> {
    fn expect(&mut self, literal: &[u8]) -> Option<()> {
        self.0 = self.0.strip_prefix(literal)?;
        Some(())
    }

    fn expect_either(&mut self, a: &[u8], b: &[u8]) -> Option<()> {
        self.expect(a).or_else(|| self.expect(b))
    }

    fn take_while(&mut self, accept: impl Fn(&u8) -> bool) -> &'a [u8] {
        let end = self.0.iter().take_while(|b| accept(b)).count();
        let (taken, rest) = self.0.split_at(end);
        self.0 = rest;
        taken
    }

    /// Digits only, with no leading zero, that fit in an `i128`.
    fn integer(&mut self) -> Option<i128> {
        let digits = self.take_while(u8::is_ascii_digit);
        if digits.is_empty() || (digits.len() > 1 && digits[0] == b'0') {
            return None;
        }
        digits.iter().try_fold(0i128, |n, d| {
            n.checked_mul(10)?.checked_add(i128::from(d - b'0'))
        })
    }
}
