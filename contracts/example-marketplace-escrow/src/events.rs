//! What the reference marketplace publishes, so an off-chain UI can list
//! escrows and see payouts without polling contract storage.

use soroban_sdk::{contractevent, Address, BytesN};
use verity_common::Verdict;

/// `amount` is in `token`. `escrow_value` is in the units of EscrowGate's bond
/// asset: it is what the payee's submission has to declare.
#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EscrowCreated {
    #[topic]
    pub escrow_id: u64,
    pub poster: Address,
    pub payee: Address,
    pub token: Address,
    pub amount: i128,
    pub escrow_value: i128,
    /// The input the escrow pins, or `None` when it accepts any.
    pub input_hash: Option<BytesN<32>>,
}

/// The poster reclaimed an escrow that reached its deadline and grace period
/// without a release. `amount` is in `token`.
#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EscrowRefunded {
    #[topic]
    pub escrow_id: u64,
    pub poster: Address,
    pub token: Address,
    pub amount: i128,
}

/// The escrow paid out, `amount` of `token`. `to` is the payee after a
/// `Verified` verdict and the poster after `Slashed` or `ExpiredUnverified`;
/// `verdict` says which.
#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EscrowReleased {
    #[topic]
    pub escrow_id: u64,
    pub submission_id: u64,
    pub to: Address,
    pub token: Address,
    pub amount: i128,
    pub verdict: Verdict,
}
