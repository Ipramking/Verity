//! Verity canonical JSON for the valuation output (issue #522).
//!
//! The reference is `canonicalJson` / `canonicalHash` in
//! `reexecutor-agent/src/sandbox/canonical.ts`: object keys sorted recursively,
//! no whitespace. An agent's `claimed_output_hash` is computed there, so one
//! byte of difference here would disprove honest work. Instead of reproducing
//! JavaScript's string escaping and number formatting, this serialiser refuses
//! the values where the two languages could diverge.
//!
//! Both languages check `prover/core/tests/canonical_vectors.json`.

use core::fmt;

use serde_json::{json, Value};

use crate::sha256;
use crate::valuation::{ValuationOutput, OUTPUT_SCHEMA};

/// Largest integer a JavaScript number holds exactly (2^53 - 1).
pub const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CanonicalError {
    /// A key or string value has a character outside `[A-Za-z0-9_.-]`.
    UnsupportedString(String),
    /// A number is not an integer in `0..=2^53 - 1`.
    UnsupportedNumber(String),
    /// `null` never appears in an output.
    Null,
}

impl fmt::Display for CanonicalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsupportedString(s) => write!(f, "string {s:?} is outside [A-Za-z0-9_.-]*"),
            Self::UnsupportedNumber(n) => write!(f, "number {n} is not an integer in 0..=2^53-1"),
            Self::Null => write!(f, "null is not allowed"),
        }
    }
}

impl std::error::Error for CanonicalError {}

/// Canonical JSON of `value`, or an error if it holds anything the TypeScript
/// and Rust forms are not guaranteed to print identically.
pub fn canonical_json(value: &Value) -> Result<String, CanonicalError> {
    let mut out = String::new();
    write_value(value, &mut out)?;
    Ok(out)
}

fn write_value(value: &Value, out: &mut String) -> Result<(), CanonicalError> {
    match value {
        Value::Null => return Err(CanonicalError::Null),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => match n.as_u64() {
            Some(i) if i <= MAX_SAFE_INTEGER => out.push_str(&i.to_string()),
            _ => return Err(CanonicalError::UnsupportedNumber(n.to_string())),
        },
        Value::String(s) => write_string(s, out)?,
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_value(item, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            // Sorted here rather than relying on serde_json's map order, which
            // changes if any crate in the build enables `preserve_order`. Keys
            // are ASCII, so byte order equals JavaScript's UTF-16 order.
            let mut entries: Vec<_> = map.iter().collect();
            entries.sort_unstable_by_key(|(key, _)| *key);
            out.push('{');
            for (i, (key, item)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_string(key, out)?;
                out.push(':');
                write_value(item, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

fn write_string(s: &str, out: &mut String) -> Result<(), CanonicalError> {
    let allowed = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-');
    if !s.bytes().all(allowed) {
        return Err(CanonicalError::UnsupportedString(s.to_owned()));
    }
    out.push('"');
    out.push_str(s);
    out.push('"');
    Ok(())
}

/// Canonical JSON of a valuation output.
///
/// # Panics
/// Never for an output returned by [`value`](crate::valuation::value): the asset
/// was validated by `parse_input`, and every other field is in range by
/// construction.
pub fn canonical_output_json(output: &ValuationOutput) -> String {
    canonical_json(&json!({
        "schema": OUTPUT_SCHEMA,
        "asset": output.asset,
        "value": output.value.to_string(),
        "method": output.method.as_str(),
        "capped": output.capped,
        "eligible_trades": output.eligible_trades,
        "eligible_volume": output.eligible_volume.to_string(),
    }))
    .expect("a valuation output only holds canonical-safe values")
}

/// sha256 of [`canonical_output_json`]: what an agent commits on-chain as
/// `claimed_output_hash`.
pub fn output_hash(output: &ValuationOutput) -> [u8; 32] {
    sha256(canonical_output_json(output).as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_rejects_values_the_languages_could_print_differently() {
        // Every other ASCII character, and some that are not ASCII. The vectors
        // file has a string of all the allowed ones.
        const ALLOWED: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-";
        let rejected = ('\0'..='\x7f').filter(|c| !ALLOWED.contains(*c));
        for c in rejected.chain(['é', '\u{2028}', '😀']) {
            let s = format!("a{c}b");
            assert_eq!(
                canonical_json(&json!({ "k": s })),
                Err(CanonicalError::UnsupportedString(s.clone()))
            );
            assert_eq!(
                canonical_json(&json!({ s.clone(): 1 })),
                Err(CanonicalError::UnsupportedString(s))
            );
        }
        for n in [json!(1.5), json!(-1), json!(MAX_SAFE_INTEGER + 1)] {
            assert_eq!(
                canonical_json(&n),
                Err(CanonicalError::UnsupportedNumber(n.to_string()))
            );
        }
        assert_eq!(canonical_json(&json!([null])), Err(CanonicalError::Null));
    }
}
