//! The collateral valuation Verity proves (issue #519): a volume-weighted median
//! of recent trades that one tiny trade cannot move, with a NAV fallback and a
//! band around the NAV. Integers only.
//!
//! A proof shows that this program, run on the committed input, gives the
//! claimed output. It does not show that the trades or the NAV are genuine.

use core::fmt;
use core::marker::PhantomData;

use serde::de::value::MapAccessDeserializer;
use serde::de::{Deserialize, Deserializer, MapAccess, Visitor};

use crate::canonical::output_hash;
use crate::journal::{encode_journal, JOURNAL_LEN, NO_OUTPUT_HASH};
use crate::sha256;

pub const INPUT_SCHEMA: &str = "verity.valuation.v1";
pub const OUTPUT_SCHEMA: &str = "verity.valuation.v1.result";
/// Largest input that is parsed; the default of the backend's
/// `ARTIFACT_MAX_BYTES`. It bounds how long a proof can take.
pub const MAX_INPUT_BYTES: usize = 262_144;
pub const MAX_TRADES: usize = 2000;
pub const MAX_BPS: u64 = 10_000;
const MAX_AMOUNT_DIGITS: usize = 20;
const MAX_ASSET_LEN: usize = 12;
/// Why the checked arithmetic in [`value`] always succeeds.
const FITS: &str = "64-bit amounts and at most MAX_TRADES trades fit in u128";

/// A validated input. The fields are private so that [`parse_input`] is the only
/// way to make one, which is what lets [`value`] be infallible.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValuationInput {
    asset: String,
    nav: u64,
    as_of: u64,
    window_s: u64,
    min_trade_volume: u64,
    min_total_volume: u64,
    max_nav_deviation_bps: u64,
    trades: Vec<Trade>,
}

/// Field order is the sort order of the algorithm: `(price, ts, volume)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Trade {
    price: u64,
    ts: u64,
    volume: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    VwMedian,
    NavFallback,
}

impl Method {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::VwMedian => "vw_median",
            Self::NavFallback => "nav_fallback",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct ValuationOutput {
    pub asset: String,
    pub value: u128,
    pub method: Method,
    pub capped: bool,
    pub eligible_trades: u64,
    pub eligible_volume: u128,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InputError {
    /// More than [`MAX_INPUT_BYTES`]; carries the size. Not parsed.
    TooLarge(usize),
    /// Not JSON.
    Json(String),
    /// JSON of the wrong shape: an unknown, missing or repeated field, or a
    /// value of the wrong type.
    Shape(String),
    /// `schema` is not [`INPUT_SCHEMA`].
    Schema,
    /// `asset` does not match `[A-Z0-9]{1,12}`.
    Asset,
    /// An amount is not digits only, has a leading zero or exceeds 20 digits.
    Amount(&'static str),
    /// An amount does not fit in 64 bits.
    Overflow(&'static str),
    /// `max_nav_deviation_bps` is above [`MAX_BPS`].
    Bps,
    /// More than [`MAX_TRADES`] trades.
    TooManyTrades(usize),
}

impl fmt::Display for InputError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooLarge(n) => write!(f, "input is {n} bytes, at most {MAX_INPUT_BYTES} allowed"),
            Self::Json(e) => write!(f, "input is not valid JSON: {e}"),
            Self::Shape(e) => write!(f, "input does not match the schema: {e}"),
            Self::Schema => write!(f, "schema must be {INPUT_SCHEMA:?}"),
            Self::Asset => write!(f, "asset must match [A-Z0-9]{{1,12}}"),
            Self::Amount(name) => write!(
                f,
                "{name} must be 1 to {MAX_AMOUNT_DIGITS} digits with no sign or leading zero"
            ),
            Self::Overflow(name) => write!(f, "{name} does not fit in 64 bits"),
            Self::Bps => write!(f, "max_nav_deviation_bps must be at most {MAX_BPS}"),
            Self::TooManyTrades(n) => write!(f, "{n} trades, at most {MAX_TRADES} allowed"),
        }
    }
}

impl std::error::Error for InputError {}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct RawInput {
    schema: String,
    asset: String,
    nav: String,
    as_of: u64,
    params: Object<RawParams>,
    trades: Vec<Object<RawTrade>>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct RawParams {
    window_s: u64,
    min_trade_volume: String,
    min_total_volume: String,
    max_nav_deviation_bps: u64,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct RawTrade {
    price: String,
    volume: String,
    ts: u64,
}

/// Accepts `T` from a JSON object only. serde's derived structs also accept an
/// array of the fields in order, which no JavaScript reader of the same input
/// would.
struct Object<T>(T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Object<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ObjectVisitor<T>(PhantomData<T>);

        impl<'de, T: Deserialize<'de>> Visitor<'de> for ObjectVisitor<T> {
            type Value = Object<T>;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an object")
            }

            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
                T::deserialize(MapAccessDeserializer::new(map)).map(Object)
            }
        }

        deserializer.deserialize_map(ObjectVisitor(PhantomData))
    }
}

/// The whole provable task: the journal for `bytes`, and the output or the reason
/// there is none. The guest commits the journal; the host runs the same function
/// to explain it.
///
/// Never panics. A guest that panics yields no proof, so an agent could otherwise
/// submit an input that crashes it, claim any output and leave a challenger with
/// nothing to prove. `input_hash` always covers every byte as received.
pub fn evaluate(bytes: &[u8]) -> ([u8; JOURNAL_LEN], Result<ValuationOutput, InputError>) {
    let result = parse_input(bytes).map(|input| value(&input));
    let output_hash = result.as_ref().map_or(NO_OUTPUT_HASH, output_hash);
    (encode_journal(sha256(bytes), output_hash), result)
}

/// Parses and validates the raw input artifact bytes. Never panics.
pub fn parse_input(bytes: &[u8]) -> Result<ValuationInput, InputError> {
    if bytes.len() > MAX_INPUT_BYTES {
        return Err(InputError::TooLarge(bytes.len()));
    }
    let Object(raw): Object<RawInput> = serde_json::from_slice(bytes).map_err(|e| {
        if e.is_data() {
            InputError::Shape(e.to_string())
        } else {
            InputError::Json(e.to_string())
        }
    })?;
    let Object(params) = raw.params;

    if raw.schema != INPUT_SCHEMA {
        return Err(InputError::Schema);
    }
    let asset_char = |b: u8| b.is_ascii_uppercase() || b.is_ascii_digit();
    if raw.asset.is_empty() || raw.asset.len() > MAX_ASSET_LEN || !raw.asset.bytes().all(asset_char)
    {
        return Err(InputError::Asset);
    }
    if params.max_nav_deviation_bps > MAX_BPS {
        return Err(InputError::Bps);
    }
    if raw.trades.len() > MAX_TRADES {
        return Err(InputError::TooManyTrades(raw.trades.len()));
    }

    let trades = raw
        .trades
        .iter()
        .map(|Object(t)| {
            Ok(Trade {
                price: parse_amount(&t.price, "price")?,
                ts: t.ts,
                volume: parse_amount(&t.volume, "volume")?,
            })
        })
        .collect::<Result<_, InputError>>()?;

    Ok(ValuationInput {
        nav: parse_amount(&raw.nav, "nav")?,
        as_of: raw.as_of,
        window_s: params.window_s,
        min_trade_volume: parse_amount(&params.min_trade_volume, "min_trade_volume")?,
        min_total_volume: parse_amount(&params.min_total_volume, "min_total_volume")?,
        max_nav_deviation_bps: params.max_nav_deviation_bps,
        asset: raw.asset,
        trades,
    })
}

fn parse_amount(s: &str, name: &'static str) -> Result<u64, InputError> {
    let well_formed = !s.is_empty()
        && s.len() <= MAX_AMOUNT_DIGITS
        && s.bytes().all(|b| b.is_ascii_digit())
        && (s == "0" || !s.starts_with('0'));
    if !well_formed {
        return Err(InputError::Amount(name));
    }
    s.parse().map_err(|_| InputError::Overflow(name))
}

/// Values the asset. Never panics: [`parse_input`] only accepts 64-bit amounts and
/// at most [`MAX_TRADES`] trades, so no `u128` sum or product below can overflow.
/// They are checked all the same, so that loosening those limits could never make
/// a release build, the guest included, wrap to a wrong value.
///
/// ```
/// use verity_prover_core::valuation::{parse_input, value, Method};
///
/// // Volumes 10, 30 and 20 total 60. Sorted by price they accumulate to 10, 40
/// // and 60; 40 * 2 is the first to reach 60, so the median price is 101. The
/// // band around a NAV of 100 at 500 bps is 95..=105, so it is not capped.
/// let input = parse_input(br#"{
///   "schema": "verity.valuation.v1", "asset": "USTRY", "nav": "100", "as_of": 1000,
///   "params": { "window_s": 100, "min_trade_volume": "5",
///               "min_total_volume": "50", "max_nav_deviation_bps": 500 },
///   "trades": [ { "price": "102", "volume": "20", "ts": 950 },
///               { "price": "99", "volume": "10", "ts": 960 },
///               { "price": "101", "volume": "30", "ts": 970 } ]
/// }"#).unwrap();
/// let output = value(&input);
/// assert_eq!((output.value, output.method, output.capped), (101, Method::VwMedian, false));
/// assert_eq!((output.eligible_trades, output.eligible_volume), (3, 60));
/// ```
pub fn value(input: &ValuationInput) -> ValuationOutput {
    // 1. Eligible trades: inside the window (both ends included) and not dust.
    //    A window longer than `as_of` simply starts at 0.
    let window = input.as_of.saturating_sub(input.window_s)..=input.as_of;
    let mut eligible: Vec<Trade> = input
        .trades
        .iter()
        .filter(|t| window.contains(&t.ts) && t.volume >= input.min_trade_volume)
        .copied()
        .collect();
    let eligible_volume = eligible
        .iter()
        .try_fold(0u128, |sum, t| sum.checked_add(u128::from(t.volume)))
        .expect(FITS);

    // 2. Too little volume to trust: use the NAV. With `min_total_volume` = 0 the
    //    total can be 0, and zero volume has no weighted median either.
    let too_thin = eligible_volume == 0 || eligible_volume < u128::from(input.min_total_volume);
    let (uncapped, method) = if too_thin {
        (input.nav, Method::NavFallback)
    } else {
        // 3. The first price at which cumulative volume reaches half the total.
        eligible.sort_unstable();
        (median_price(&eligible, eligible_volume), Method::VwMedian)
    };

    // 4. Clamp to the band around the NAV, rounding toward zero.
    let uncapped = u128::from(uncapped);
    let nav = u128::from(input.nav);
    let bps = u128::from(input.max_nav_deviation_bps);
    let scale = u128::from(MAX_BPS);
    let low = scale.checked_sub(bps).and_then(|f| nav.checked_mul(f));
    let high = scale.checked_add(bps).and_then(|f| nav.checked_mul(f));
    let value = uncapped.clamp(low.expect(FITS) / scale, high.expect(FITS) / scale);

    ValuationOutput {
        asset: input.asset.clone(),
        value,
        method,
        capped: value != uncapped,
        eligible_trades: eligible.len() as u64,
        eligible_volume,
    }
}

fn median_price(sorted: &[Trade], total: u128) -> u64 {
    let mut cumulative = 0u128;
    for trade in sorted {
        cumulative = cumulative
            .checked_add(u128::from(trade.volume))
            .expect(FITS);
        if cumulative.checked_mul(2).expect(FITS) >= total {
            return trade.price;
        }
    }
    unreachable!("the full cumulative volume is the total")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    const AS_OF: u64 = 1_760_000_000;

    fn trade(price: u64, volume: u64, ts: u64) -> Value {
        json!({ "price": price.to_string(), "volume": volume.to_string(), "ts": ts })
    }

    fn input(trades: Vec<Value>) -> Value {
        json!({
            "schema": INPUT_SCHEMA,
            "asset": "USTRY",
            "nav": "10000",
            "as_of": AS_OF,
            "params": {
                "window_s": 100,
                "min_trade_volume": "10",
                "min_total_volume": "100",
                "max_nav_deviation_bps": 500
            },
            "trades": trades
        })
    }

    fn parse(v: &Value) -> Result<ValuationInput, InputError> {
        parse_input(v.to_string().as_bytes())
    }

    fn run(v: &Value) -> ValuationOutput {
        value(&parse(v).unwrap())
    }

    /// A valid input with the value at a JSON pointer replaced.
    fn with(pointer: &str, new: Value) -> Value {
        let mut v = input(vec![trade(10_000, 100, AS_OF)]);
        *v.pointer_mut(pointer).unwrap() = new;
        v
    }

    fn calm() -> Vec<Value> {
        vec![
            trade(9_990, 100, AS_OF - 30),
            trade(10_010, 100, AS_OF - 20),
            trade(10_020, 100, AS_OF - 10),
        ]
    }

    #[test]
    fn valuation_falls_back_to_nav_below_min_total_volume() {
        let out = run(&input(vec![trade(10_100, 99, AS_OF)]));
        assert_eq!((out.value, out.method), (10_000, Method::NavFallback));
        assert_eq!((out.eligible_trades, out.eligible_volume), (1, 99));

        let out = run(&input(vec![trade(10_100, 100, AS_OF)]));
        assert_eq!((out.value, out.method), (10_100, Method::VwMedian));
    }

    #[test]
    fn valuation_falls_back_to_nav_when_there_is_no_volume_at_all() {
        for trades in [vec![], vec![trade(1, 0, AS_OF)]] {
            let mut v = input(trades);
            v["params"]["min_total_volume"] = json!("0");
            v["params"]["min_trade_volume"] = json!("0");
            let out = run(&v);
            assert_eq!((out.value, out.method), (10_000, Method::NavFallback));
        }
    }

    #[test]
    fn valuation_ignores_a_tiny_trade_at_100x_nav() {
        let before = run(&input(calm()));
        assert_eq!(before.value, 10_010);

        let mut trades = calm();
        trades.push(trade(1_000_000, 1, AS_OF));
        assert_eq!(run(&input(trades.clone())), before);

        // Even when dust is let through, it cannot move the median.
        let mut v = input(trades);
        v["params"]["min_trade_volume"] = json!("0");
        let out = run(&v);
        assert_eq!((out.value, out.eligible_trades), (before.value, 4));
    }

    #[test]
    fn valuation_window_and_min_volume_bounds_are_inclusive() {
        let out = run(&input(vec![
            trade(10_000, 100, AS_OF - 101),
            trade(10_000, 100, AS_OF - 100),
            trade(10_000, 100, AS_OF),
            trade(10_000, 100, AS_OF + 1),
            trade(10_000, 10, AS_OF),
            trade(10_000, 9, AS_OF),
        ]));
        assert_eq!((out.eligible_trades, out.eligible_volume), (3, 210));
    }

    #[test]
    fn valuation_clamps_to_the_nav_band() {
        for (price, value, capped) in [
            (20_000, 10_500, true),
            (10_500, 10_500, false),
            (9_500, 9_500, false),
            (1, 9_500, true),
        ] {
            let out = run(&input(vec![trade(price, 100, AS_OF)]));
            assert_eq!((out.value, out.capped), (value, capped), "price {price}");
        }
    }

    #[test]
    fn valuation_does_not_depend_on_trade_order() {
        let mut trades = vec![
            trade(10_010, 40, AS_OF - 5),
            trade(10_010, 60, AS_OF - 5),
            trade(10_010, 50, AS_OF - 9),
            trade(9_990, 149, AS_OF),
        ];
        let expected = run(&input(trades.clone()));
        assert_eq!(expected.value, 10_010);
        for _ in 0..trades.len() {
            trades.rotate_left(1);
            assert_eq!(run(&input(trades.clone())), expected);
        }
    }

    #[test]
    fn valuation_survives_the_largest_accepted_input() {
        let mut v = input(vec![trade(u64::MAX, u64::MAX, u64::MAX); MAX_TRADES]);
        v["nav"] = json!(u64::MAX.to_string());
        v["as_of"] = json!(u64::MAX);
        v["params"]["window_s"] = json!(u64::MAX);
        v["params"]["max_nav_deviation_bps"] = json!(MAX_BPS);
        let out = run(&v);
        assert_eq!(out.value, u128::from(u64::MAX));
        assert_eq!(
            out.eligible_volume,
            u128::from(u64::MAX) * MAX_TRADES as u128
        );
    }

    #[test]
    fn valuation_input_size_limit_is_inclusive() {
        let mut bytes = input(calm()).to_string().into_bytes();
        bytes.resize(MAX_INPUT_BYTES, b' ');
        assert!(evaluate(&bytes).1.is_ok());

        bytes.push(b' ');
        let (journal, result) = evaluate(&bytes);
        assert_eq!(result, Err(InputError::TooLarge(MAX_INPUT_BYTES + 1)));
        assert_eq!(journal, encode_journal(sha256(&bytes), NO_OUTPUT_HASH));
    }

    /// Damages a valid input many ways. Reaching the end is the point: nothing may
    /// panic, and a zero hash must mean exactly "no output".
    #[test]
    fn valuation_never_panics_on_damaged_input() {
        let valid = input(calm()).to_string().into_bytes();
        let mut state = 1u64;
        let mut random = |bound: usize| {
            // xorshift64: deterministic, so a failure can be reproduced.
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state % bound as u64) as usize
        };
        let interesting = b"\"\\{}[],:-+.019eE \n\0\x80\xff";
        let mut rejected = 0;
        for _ in 0..20_000 {
            let mut bytes = valid.clone();
            for _ in 0..=random(3) {
                let at = random(bytes.len());
                match random(4) {
                    0 => bytes[at] = interesting[random(interesting.len())],
                    1 => bytes.insert(at, interesting[random(interesting.len())]),
                    2 => bytes.truncate(at + 1),
                    _ => drop(bytes.remove(at)),
                }
                if bytes.is_empty() {
                    break;
                }
            }
            let (journal, result) = evaluate(&bytes);
            assert_eq!(journal[4..36], sha256(&bytes));
            assert_eq!(journal[36..] == NO_OUTPUT_HASH, result.is_err());
            rejected += usize::from(result.is_err());
        }
        assert!(rejected > 1_000 && rejected < 20_000, "{rejected} rejected");
    }

    #[test]
    fn valuation_input_rejects_malformed_json() {
        let twice = format!("{0}{0}", input(vec![]));
        for bytes in [&b""[..], b"{", twice.as_bytes()] {
            assert!(matches!(parse_input(bytes), Err(InputError::Json(_))));
        }
    }

    #[test]
    fn valuation_input_rejects_the_wrong_shape() {
        let mut unknown_top = input(vec![]);
        unknown_top["extra"] = json!(1);
        let mut unknown_param = input(vec![]);
        unknown_param["params"]["extra"] = json!(1);
        let mut unknown_trade = input(calm());
        unknown_trade["trades"][0]["extra"] = json!(1);
        let mut missing = input(vec![]);
        missing.as_object_mut().unwrap().remove("nav");

        for v in [
            unknown_top,
            unknown_param,
            unknown_trade,
            missing,
            with("/nav", json!(10_000)),
            with("/as_of", json!(1.5)),
            with("/as_of", json!(-1)),
            with("/trades/0", json!(["10000", "100", AS_OF])),
            json!([]),
        ] {
            assert!(matches!(parse(&v), Err(InputError::Shape(_))), "{v}");
        }

        let repeated = input(vec![]).to_string().replacen('{', r#"{"nav":"1","#, 1);
        assert!(matches!(
            parse_input(repeated.as_bytes()),
            Err(InputError::Shape(_))
        ));
    }

    #[test]
    fn valuation_input_rejects_bad_schema_and_asset() {
        assert_eq!(
            parse(&with("/schema", json!("verity.valuation.v2"))),
            Err(InputError::Schema)
        );
        for asset in ["", "ustry", "US-TRY", "ABCDEFGHIJKLM", "É"] {
            assert_eq!(
                parse(&with("/asset", json!(asset))),
                Err(InputError::Asset),
                "{asset}"
            );
        }
        assert!(parse(&with("/asset", json!("ABCDEFGHIJ12"))).is_ok());
    }

    #[test]
    fn valuation_input_rejects_bad_amounts() {
        let too_long = "1".repeat(MAX_AMOUNT_DIGITS + 1);
        for (pointer, name) in [
            ("/nav", "nav"),
            ("/params/min_trade_volume", "min_trade_volume"),
            ("/params/min_total_volume", "min_total_volume"),
            ("/trades/0/price", "price"),
            ("/trades/0/volume", "volume"),
        ] {
            for bad in ["", "+1", "-1", "01", "00", "1.0", " 1", "1e3", &too_long] {
                assert_eq!(
                    parse(&with(pointer, json!(bad))),
                    Err(InputError::Amount(name)),
                    "{pointer} = {bad:?}"
                );
            }
            assert_eq!(
                parse(&with(pointer, json!("18446744073709551616"))),
                Err(InputError::Overflow(name))
            );
            for good in ["0", "18446744073709551615"] {
                assert!(parse(&with(pointer, json!(good))).is_ok());
            }
        }
    }

    #[test]
    fn valuation_input_rejects_bps_and_trade_count_above_the_limits() {
        let pointer = "/params/max_nav_deviation_bps";
        assert_eq!(parse(&with(pointer, json!(10_001))), Err(InputError::Bps));
        assert!(parse(&with(pointer, json!(10_000))).is_ok());

        assert!(parse(&input(vec![trade(1, 1, 1); MAX_TRADES])).is_ok());
        assert_eq!(
            parse(&input(vec![trade(1, 1, 1); MAX_TRADES + 1])),
            Err(InputError::TooManyTrades(MAX_TRADES + 1))
        );
    }
}
