use soroban_sdk::{contractevent, Symbol};

/// A verified valuation became the price of `asset`. The fields are those of
/// the stored [`PriceRecord`](crate::PriceRecord).
#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PricePosted {
    #[topic]
    pub asset: Symbol,
    pub price: i128,
    pub as_of: u64,
    pub submission_id: u64,
}
