//! JSON of the right shape with extreme integers and many trades, and sometimes
//! one field replaced. Random bytes rarely get this far past the JSON parser.

#![no_main]

use libfuzzer_sys::arbitrary::{self, Arbitrary};
use libfuzzer_sys::fuzz_target;
use serde_json::{json, Value};
use verity_prover_core::canonical::output_hash;
use verity_prover_core::valuation::{parse_input, value, INPUT_SCHEMA, MAX_BPS, MAX_TRADES};

#[derive(Debug, Arbitrary)]
struct Input {
    nav: u64,
    as_of: u64,
    window_s: u64,
    min_trade_volume: u64,
    min_total_volume: u64,
    max_nav_deviation_bps: u16,
    trades: Vec<Trades>,
    replace: Option<(Field, Replacement)>,
}

/// The same trade many times over, so that a short input can hold many trades.
#[derive(Debug, Arbitrary)]
struct Trades {
    price: u64,
    volume: u64,
    /// Seconds before `as_of`, so that trades are often inside the window.
    age: u64,
    copies: u16,
}

#[derive(Debug, Arbitrary)]
enum Field {
    Schema,
    Asset,
    Nav,
    AsOf,
    Params,
    WindowS,
    MinTradeVolume,
    MinTotalVolume,
    MaxNavDeviationBps,
    Trades,
    Trade,
    Price,
    Volume,
    Ts,
}

impl Field {
    fn pointer(&self) -> &'static str {
        match self {
            Self::Schema => "/schema",
            Self::Asset => "/asset",
            Self::Nav => "/nav",
            Self::AsOf => "/as_of",
            Self::Params => "/params",
            Self::WindowS => "/params/window_s",
            Self::MinTradeVolume => "/params/min_trade_volume",
            Self::MinTotalVolume => "/params/min_total_volume",
            Self::MaxNavDeviationBps => "/params/max_nav_deviation_bps",
            Self::Trades => "/trades",
            Self::Trade => "/trades/0",
            Self::Price => "/trades/0/price",
            Self::Volume => "/trades/0/volume",
            Self::Ts => "/trades/0/ts",
        }
    }
}

#[derive(Debug, Arbitrary)]
enum Replacement {
    Null,
    Bool(bool),
    Unsigned(u64),
    Signed(i64),
    /// A number with a fraction and an exponent.
    Decimal(i64, u32, i8),
    /// An amount, which may not fit in 64 bits.
    Amount(u128),
    /// An amount just past 64 bits, still within the 20 digits allowed.
    AmountPastU64(u32),
    Text(String),
    List(Vec<u64>),
    Object(Vec<(String, u64)>),
}

impl From<Replacement> for Value {
    fn from(replacement: Replacement) -> Value {
        match replacement {
            Replacement::Null => Value::Null,
            Replacement::Bool(b) => b.into(),
            Replacement::Unsigned(n) => n.into(),
            Replacement::Signed(n) => n.into(),
            Replacement::Decimal(whole, fraction, exponent) => {
                serde_json::from_str(&format!("{whole}.{fraction}e{exponent}")).unwrap()
            }
            Replacement::Amount(n) => n.to_string().into(),
            Replacement::AmountPastU64(n) => (u128::from(u64::MAX) + 1 + u128::from(n))
                .to_string()
                .into(),
            Replacement::Text(s) => s.into(),
            Replacement::List(items) => items.into(),
            Replacement::Object(fields) => {
                Value::Object(fields.into_iter().map(|(k, v)| (k, v.into())).collect())
            }
        }
    }
}

impl Input {
    fn json(self) -> Value {
        let as_of = self.as_of;
        let trades: Vec<Value> = self
            .trades
            .iter()
            .flat_map(|t| {
                let trade = json!({
                    "price": t.price.to_string(),
                    "volume": t.volume.to_string(),
                    "ts": as_of.wrapping_sub(t.age)
                });
                std::iter::repeat_n(trade, usize::from(t.copies))
            })
            // One more than is accepted.
            .take(MAX_TRADES + 1)
            .collect();
        let mut input = json!({
            "schema": INPUT_SCHEMA,
            "asset": "USTRY",
            "nav": self.nav.to_string(),
            "as_of": as_of,
            "params": {
                "window_s": self.window_s,
                "min_trade_volume": self.min_trade_volume.to_string(),
                "min_total_volume": self.min_total_volume.to_string(),
                // Up to one more than is accepted.
                "max_nav_deviation_bps": u64::from(self.max_nav_deviation_bps) % (MAX_BPS + 2)
            },
            "trades": trades
        });
        if let Some((field, new)) = self.replace {
            // There may be no trade to replace.
            if let Some(old) = input.pointer_mut(field.pointer()) {
                *old = new.into();
            }
        }
        input
    }
}

fuzz_target!(|input: Input| {
    if let Ok(input) = parse_input(input.json().to_string().as_bytes()) {
        output_hash(&value(&input));
    }
});
