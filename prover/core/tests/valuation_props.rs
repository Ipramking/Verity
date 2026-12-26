//! Invariants of the collateral valuation (issue #520), checked on generated
//! markets. `PROPTEST_CASES=5000` runs more cases than the default 256.
//!
//! Inputs go in as JSON through `parse_input`, the only way to make one.

use std::ops::RangeInclusive;

use proptest::collection::vec;
use proptest::prelude::*;
use proptest::sample::Index;
use serde_json::{json, Value};
use verity_prover_core::valuation::{
    parse_input, value, Method, ValuationOutput, INPUT_SCHEMA, MAX_BPS,
};

#[derive(Debug, Clone)]
struct Trade {
    price: u64,
    volume: u64,
    ts: u64,
}

#[derive(Debug, Clone)]
struct Market {
    nav: u64,
    as_of: u64,
    window_s: u64,
    min_trade_volume: u64,
    min_total_volume: u64,
    max_nav_deviation_bps: u64,
    trades: Vec<Trade>,
}

impl Market {
    fn json(&self) -> Value {
        let trades: Vec<Value> = self
            .trades
            .iter()
            .map(|t| json!({ "price": t.price.to_string(), "volume": t.volume.to_string(), "ts": t.ts }))
            .collect();
        json!({
            "schema": INPUT_SCHEMA,
            "asset": "USTRY",
            "nav": self.nav.to_string(),
            "as_of": self.as_of,
            "params": {
                "window_s": self.window_s,
                "min_trade_volume": self.min_trade_volume.to_string(),
                "min_total_volume": self.min_total_volume.to_string(),
                "max_nav_deviation_bps": self.max_nav_deviation_bps
            },
            "trades": trades
        })
    }

    fn value(&self) -> ValuationOutput {
        value(&parse_input(self.json().to_string().as_bytes()).expect("generated input is valid"))
    }

    /// The valuation before clamping. The median does not depend on the NAV, and
    /// the band around the largest NAV at 100% holds every 64-bit price.
    fn unclamped(&self) -> ValuationOutput {
        let output = Market {
            nav: u64::MAX,
            max_nav_deviation_bps: MAX_BPS,
            ..self.clone()
        }
        .value();
        assert!(!output.capped);
        output
    }

    fn window(&self) -> RangeInclusive<u64> {
        self.as_of.saturating_sub(self.window_s)..=self.as_of
    }

    fn eligible(&self) -> impl Iterator<Item = &Trade> {
        self.trades
            .iter()
            .filter(|t| self.window().contains(&t.ts) && t.volume >= self.min_trade_volume)
    }

    fn eligible_volume(&self) -> u128 {
        self.eligible().map(|t| u128::from(t.volume)).sum()
    }

    /// Lowest and highest eligible price. There must be an eligible trade.
    fn price_range(&self) -> RangeInclusive<u128> {
        let prices = || self.eligible().map(|t| u128::from(t.price));
        prices().min().unwrap()..=prices().max().unwrap()
    }

    fn nav_band(&self) -> RangeInclusive<u128> {
        let (nav, bps) = (u128::from(self.nav), u128::from(self.max_nav_deviation_bps));
        let scale = u128::from(MAX_BPS);
        nav * (scale - bps) / scale..=nav * (scale + bps) / scale
    }

    fn with_trade(&self, trade: Trade, at: Index) -> Market {
        let mut market = self.clone();
        market.trades.insert(at.index(self.trades.len() + 1), trade);
        market
    }
}

/// Markets whose integers all come from `amount` and `time`.
fn market_of(
    amount: impl Strategy<Value = u64> + Clone,
    time: impl Strategy<Value = u64> + Clone,
) -> impl Strategy<Value = Market> {
    let trade = (amount.clone(), amount.clone(), time.clone())
        .prop_map(|(price, volume, ts)| Trade { price, volume, ts });
    (
        amount.clone(),
        time.clone(),
        time,
        amount.clone(),
        amount,
        0..=MAX_BPS,
        vec(trade, 0..=32),
    )
        .prop_map(
            |(
                nav,
                as_of,
                window_s,
                min_trade_volume,
                min_total_volume,
                max_nav_deviation_bps,
                trades,
            )| Market {
                nav,
                as_of,
                window_s,
                min_trade_volume,
                min_total_volume,
                max_nav_deviation_bps,
                trades,
            },
        )
}

/// Any valid market: small numbers, where ties and exact halves are common, or
/// the full 64-bit range, where sums and products overflow `u64` but not `u128`.
fn market() -> impl Strategy<Value = Market> {
    let wide = prop_oneof![8 => any::<u64>(), 1 => Just(0), 1 => Just(u64::MAX)];
    prop_oneof![
        market_of(0..=30u64, 0..=30u64),
        market_of(wide.clone(), wide)
    ]
}

/// A market with at least two eligible trades of non-zero volume, so that no case
/// has to be discarded for having no price range.
fn traded_market() -> impl Strategy<Value = Market> {
    (market(), any::<[u64; 2]>()).prop_map(|(mut market, prices)| {
        for price in prices {
            market.trades.push(Trade {
                price: price % market.nav.saturating_mul(2).max(1),
                volume: market.min_trade_volume.max(1),
                ts: market.as_of,
            });
        }
        market
    })
}

fn market_and_shuffle() -> impl Strategy<Value = (Market, Market)> {
    market().prop_flat_map(|market| {
        let shuffled = Just(market.trades.clone()).prop_shuffle();
        (Just(market), shuffled).prop_map(|(market, trades)| {
            let shuffled = Market {
                trades,
                ..market.clone()
            };
            (market, shuffled)
        })
    })
}

/// A market and a trade below its `min_trade_volume` but inside its window.
fn market_and_dust() -> impl Strategy<Value = (Market, Trade)> {
    market().prop_flat_map(|mut market| {
        market.min_trade_volume = market.min_trade_volume.max(1);
        let dust = (any::<u64>(), 0..market.min_trade_volume, market.window())
            .prop_map(|(price, volume, ts)| Trade { price, volume, ts });
        (Just(market), dust)
    })
}

/// A market and a trade that is large enough but before or after its window.
fn market_and_trade_outside_window() -> impl Strategy<Value = (Market, Trade)> {
    market().prop_flat_map(|mut market| {
        // Leaves room for a later trade.
        market.as_of = market.as_of.min(u64::MAX - 1);
        let (start, end) = market.window().into_inner();
        let after = prop_oneof![Just(end + 1), end + 1..=u64::MAX];
        let ts = if start == 0 {
            after.boxed()
        } else {
            prop_oneof![after, Just(start - 1), 0..start].boxed()
        };
        let trade = (any::<u64>(), market.min_trade_volume..=u64::MAX, ts)
            .prop_map(|(price, volume, ts)| Trade { price, volume, ts });
        (Just(market), trade)
    })
}

/// A market and an eligible trade with less than half of the total eligible
/// volume, itself included: that is, less than all the others together.
fn market_and_minority_trade() -> impl Strategy<Value = (Market, Trade)> {
    traded_market().prop_flat_map(|market| {
        let most = u64::try_from(market.eligible_volume() - 1).unwrap_or(u64::MAX);
        let volume = prop_oneof![Just(most), market.min_trade_volume..=most];
        let price = prop_oneof![Just(0), Just(u64::MAX), any::<u64>()];
        let trade = (price, volume, market.window()).prop_map(|(price, volume, ts)| Trade {
            price,
            volume,
            ts,
        });
        (Just(market), trade)
    })
}

/// A number with a fraction and an exponent, written as JSON text. The exponent
/// stays below the largest that serde_json accepts.
fn decimal() -> impl Strategy<Value = Value> {
    (any::<i64>(), any::<u32>(), -300..=280i32).prop_map(|(whole, fraction, exponent)| {
        serde_json::from_str(&format!("{whole}.{fraction}e{exponent}")).unwrap()
    })
}

fn any_json() -> impl Strategy<Value = Value> {
    let text = vec(any::<char>(), 0..12).prop_map(String::from_iter);
    let leaf = prop_oneof![
        Just(Value::Null),
        any::<bool>().prop_map(Value::from),
        any::<u64>().prop_map(Value::from),
        any::<i64>().prop_map(Value::from),
        decimal(),
        // Up to 20 digits, the longest amount allowed; most do not fit in 64 bits.
        (0..10u128.pow(20)).prop_map(|n| Value::from(n.to_string())),
        text.clone().prop_map(Value::from),
    ];
    leaf.prop_recursive(4, 32, 6, move |inner| {
        prop_oneof![
            vec(inner.clone(), 0..6).prop_map(Value::from),
            vec((text.clone(), inner), 0..6)
                .prop_map(|fields| Value::Object(fields.into_iter().collect())),
        ]
    })
}

/// A valid input with one field replaced by arbitrary JSON.
fn input_with_a_replaced_field() -> impl Strategy<Value = Value> {
    let pointer = prop::sample::select(vec![
        "/schema",
        "/asset",
        "/nav",
        "/as_of",
        "/params",
        "/params/window_s",
        "/params/min_trade_volume",
        "/params/min_total_volume",
        "/params/max_nav_deviation_bps",
        "/trades",
        "/trades/0",
        "/trades/0/price",
        "/trades/0/volume",
        "/trades/0/ts",
    ]);
    (traded_market(), pointer, any_json()).prop_map(|(market, pointer, new)| {
        let mut input = market.json();
        *input.pointer_mut(pointer).unwrap() = new;
        input
    })
}

/// A valid input with a few bytes overwritten, then cut short or left whole.
fn damaged_input() -> impl Strategy<Value = Vec<u8>> {
    let edits = vec((any::<Index>(), any::<u8>()), 0..4);
    (market(), edits, any::<Option<Index>>()).prop_map(|(market, edits, cut)| {
        let mut bytes = market.json().to_string().into_bytes();
        for (at, byte) in edits {
            let at = at.index(bytes.len());
            bytes[at] = byte;
        }
        if let Some(cut) = cut {
            bytes.truncate(cut.index(bytes.len()));
        }
        bytes
    })
}

proptest! {
    #[test]
    fn median_before_clamping_is_within_the_eligible_price_range(mut market in traded_market()) {
        // Enough volume for the median to be used.
        let volume = u64::try_from(market.eligible_volume()).unwrap_or(u64::MAX);
        market.min_total_volume = market.min_total_volume.min(volume);

        let output = market.unclamped();
        prop_assert_eq!(output.method, Method::VwMedian);
        prop_assert!(market.price_range().contains(&output.value));

        // `unclamped` is what `value` clamps.
        let (low, high) = market.nav_band().into_inner();
        prop_assert_eq!(market.value().value, output.value.clamp(low, high));
    }

    #[test]
    fn value_is_always_inside_the_nav_band(market in market()) {
        let output = market.value();
        prop_assert!(market.nav_band().contains(&output.value));
    }

    #[test]
    fn shuffling_the_trades_never_changes_the_output((market, shuffled) in market_and_shuffle()) {
        prop_assert_eq!(shuffled.value(), market.value());
    }

    #[test]
    fn a_trade_below_min_trade_volume_never_changes_the_output(
        (market, dust) in market_and_dust(),
        at in any::<Index>(),
    ) {
        prop_assert_eq!(market.with_trade(dust, at).value(), market.value());
    }

    #[test]
    fn a_trade_outside_the_window_never_changes_the_output(
        (market, trade) in market_and_trade_outside_window(),
        at in any::<Index>(),
    ) {
        prop_assert_eq!(market.with_trade(trade, at).value(), market.value());
    }

    /// "Inside the price range or the NAV band" alone would always hold, since
    /// every result is inside the band. So this checks the price before clamping,
    /// then that clamping leaves it no further out than the original prices.
    #[test]
    fn a_minority_trade_cannot_move_the_value_outside_the_original_prices(
        (market, extra) in market_and_minority_trade(),
        at in any::<Index>(),
    ) {
        let attacked = market.with_trade(extra, at);
        let output = attacked.value();
        prop_assert_eq!(output.eligible_trades, market.value().eligible_trades + 1);
        match output.method {
            Method::NavFallback => prop_assert_eq!(output.value, u128::from(market.nav)),
            Method::VwMedian => {
                let (lowest, highest) = market.price_range().into_inner();
                let unclamped = attacked.unclamped().value;
                prop_assert!((lowest..=highest).contains(&unclamped));

                let (low, high) = market.nav_band().into_inner();
                let reachable = lowest.clamp(low, high)..=highest.clamp(low, high);
                prop_assert!(reachable.contains(&output.value));
            }
        }
    }

    #[test]
    fn value_never_panics_on_a_valid_input(market in market()) {
        let output = market.value();
        prop_assert_eq!(output.eligible_volume, market.eligible_volume());
    }

    #[test]
    fn parse_input_rejects_arbitrary_json_without_panicking(json in any_json()) {
        prop_assert!(parse_input(json.to_string().as_bytes()).is_err());
    }

    #[test]
    fn parse_input_rejects_arbitrary_bytes_without_panicking(bytes in vec(any::<u8>(), 0..512)) {
        prop_assert!(parse_input(&bytes).is_err());
    }

    /// The new field can be valid too, so here only a panic fails, in parsing or in
    /// valuing what was accepted.
    #[test]
    fn a_replaced_field_never_causes_a_panic(json in input_with_a_replaced_field()) {
        if let Ok(input) = parse_input(json.to_string().as_bytes()) {
            value(&input);
        }
    }

    /// As above: some damaged inputs are still valid.
    #[test]
    fn damaged_bytes_never_cause_a_panic(bytes in damaged_input()) {
        if let Ok(input) = parse_input(&bytes) {
            value(&input);
        }
    }
}
