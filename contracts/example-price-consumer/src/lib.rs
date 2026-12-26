#![no_std]

//! Reference price consumer: a toy lending pool's price feed that accepts a
//! collateral valuation only from the output a `Verified` EscrowGate v2
//! submission committed to. An inflated claim that was challenged and slashed
//! can never be posted.
//!
//! What a posted price shows: a submission that named the reviewed valuation
//! program finalized as `Verified`, and the price was read from exactly the
//! output that submission claimed. If the claim was challenged and settled by a
//! proof, the proof covers the calculation: that program, run on the committed
//! input, gives this output.
//!
//! What it does not show: that the trades and the NAV in that input are
//! genuine. Nothing here checks them. A verdict whose method is `WindowElapsed`
//! shows less still: nobody challenged the claim in time, and nobody checked it
//! either. `require_checked` refuses those.
//!
//! The story is an illustrative reconstruction of the February 2026 YieldBlox
//! price-manipulation loss. It is not a claim that Verity would have stopped
//! that attack, which hit an oracle rather than a paid agent.
//!
//! This is an example, not an oracle: it has no maximum price age, no admin and
//! no way to change its settings after deployment.

mod events;
mod output;

use events::PricePosted;
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, vec, Address, Bytes, BytesN, Env, IntoVal,
    Symbol,
};
use verity_common::{ResolutionMethod, SubmissionRecord, Verdict};

soroban_sdk::contractmeta!(key = "Description", val = "Verity example price consumer: accepts a valuation only from the output a verified submission committed");
soroban_sdk::contractmeta!(key = "verity_contract", val = env!("CARGO_PKG_NAME"));
soroban_sdk::contractmeta!(key = "verity_version", val = env!("CARGO_PKG_VERSION"));

const MAX_BPS: u32 = 10_000;

// The thresholds EscrowGate uses (contracts/escrow-gate-v2/src/storage.rs).
const BUMP_THRESHOLD: u32 = 100_000;
const BUMP_TO: u32 = 500_000;

/// This contract's own errors. They are not in `verity_common::Error`, which is
/// part of the deployed contracts' interface and bindings, and the codes do not
/// overlap with it.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PriceError {
    /// The gate has no such submission.
    SubmissionNotFound = 100,
    /// The submission is not finalized as `Verified`.
    NotVerified = 101,
    /// The submission named another task program, or none.
    WrongProgram = 102,
    /// `require_checked` is set and the submission was verified only because
    /// its challenge window elapsed.
    NotChecked = 103,
    /// `output` does not hash to the submission's `claimed_output_hash`.
    OutputMismatch = 104,
    /// `output` is not a `verity.valuation.v1.result` in canonical JSON.
    OutputMalformed = 105,
    /// The stored price is as recent as this one, or more recent.
    NotNewer = 106,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Gate,
    ValuationImageId,
    RequireChecked,
    Price(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PriceRecord {
    /// What one unit of the asset is worth, with 7 implied decimals.
    pub price: i128,
    /// When the valuation was committed: the submission's `submitted_at`. The
    /// gate sets it from the ledger clock. The valuation output carries no time
    /// of its own, so this is not the `as_of` of the input's trade data, which
    /// can be older.
    pub as_of: u64,
    pub submission_id: u64,
}

#[contract]
pub struct ExamplePriceConsumer;

#[contractimpl]
impl ExamplePriceConsumer {
    /// Fixes, atomically with deployment, the EscrowGate v2 whose verdicts are
    /// trusted and the one valuation program whose outputs are prices.
    /// `require_checked` refuses verdicts that nobody checked.
    pub fn __constructor(
        e: Env,
        gate: Address,
        valuation_image_id: BytesN<32>,
        require_checked: bool,
    ) {
        let s = e.storage().instance();
        s.set(&DataKey::Gate, &gate);
        s.set(&DataKey::ValuationImageId, &valuation_image_id);
        s.set(&DataKey::RequireChecked, &require_checked);
    }

    /// Makes the valuation in `output` its asset's price. Anyone may call it:
    /// `output` has to be the canonical JSON that submission `submission_id`
    /// committed to, so the caller chooses nothing.
    ///
    /// The submission must already be finalized. This never finalizes it.
    pub fn post_price(e: Env, submission_id: u64, output: Bytes) -> Result<(), PriceError> {
        let config = e.storage().instance();
        // The constructor always sets all three.
        let gate: Address = config.get(&DataKey::Gate).unwrap();
        let valuation_image_id: BytesN<32> = config.get(&DataKey::ValuationImageId).unwrap();
        let require_checked: bool = config.get(&DataKey::RequireChecked).unwrap();

        // The gate is reached by address only, never as a crate dependency:
        // that would link its entrypoints into this contract's wasm.
        let args = vec![&e, submission_id.into_val(&e)];
        let submission: Option<SubmissionRecord> =
            e.invoke_contract(&gate, &Symbol::new(&e, "get_submission"), args.clone());
        let submission = submission.ok_or(PriceError::SubmissionNotFound)?;
        if !submission.finalized || submission.verdict != Verdict::Verified {
            return Err(PriceError::NotVerified);
        }
        let image_id: Option<BytesN<32>> =
            e.invoke_contract(&gate, &Symbol::new(&e, "get_image_id"), args);
        if image_id != Some(valuation_image_id) {
            return Err(PriceError::WrongProgram);
        }
        if require_checked && submission.resolution_method == ResolutionMethod::WindowElapsed {
            return Err(PriceError::NotChecked);
        }
        if e.crypto().sha256(&output).to_bytes() != submission.claimed_output_hash {
            return Err(PriceError::OutputMismatch);
        }
        // A verdict can default to Verified on any claimed hash, so the bytes
        // behind it are still untrusted.
        let output::Valuation { asset, price } =
            output::parse(&e, &output).ok_or(PriceError::OutputMalformed)?;

        let as_of = submission.submitted_at;
        let stored = Self::get_price(e.clone(), asset.clone());
        if stored.is_some_and(|stored| as_of <= stored.as_of) {
            return Err(PriceError::NotNewer);
        }

        let key = DataKey::Price(asset.clone());
        let prices = e.storage().persistent();
        prices.set(
            &key,
            &PriceRecord {
                price,
                as_of,
                submission_id,
            },
        );
        prices.extend_ttl(&key, BUMP_THRESHOLD, BUMP_TO);
        config.extend_ttl(BUMP_THRESHOLD, BUMP_TO);

        PricePosted {
            asset,
            price,
            as_of,
            submission_id,
        }
        .publish(&e);
        Ok(())
    }

    /// The latest posted price of `asset`, for example `USTRY`.
    pub fn get_price(e: Env, asset: Symbol) -> Option<PriceRecord> {
        e.storage().persistent().get(&DataKey::Price(asset))
    }

    /// A toy view for the demo: what `collateral_units` whole units of `asset`
    /// let someone borrow at a loan-to-value of `ltv_bps`, with the price's 7
    /// implied decimals, rounded down. `None` without a price, for a negative
    /// amount, for more than 10,000 bps, or if the result would overflow.
    ///
    /// It does not look at the price's age. A real pool has to.
    pub fn borrow_limit(
        e: Env,
        asset: Symbol,
        collateral_units: i128,
        ltv_bps: u32,
    ) -> Option<i128> {
        if collateral_units < 0 || ltv_bps > MAX_BPS {
            return None;
        }
        Self::get_price(e, asset)?
            .price
            .checked_mul(collateral_units)?
            .checked_mul(i128::from(ltv_bps))
            .map(|scaled| scaled / i128::from(MAX_BPS))
    }
}

#[cfg(test)]
mod test;
