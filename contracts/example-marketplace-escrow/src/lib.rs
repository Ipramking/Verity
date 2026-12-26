#![no_std]

//! Reference marketplace escrow contract — demonstrates the drop-in wrapper
//! pattern a marketplace's own escrow contract uses to gate its `release()` on
//! Verity's `EscrowGate.finalize()` before paying an agent.
//! `deploy_testnet.sh` deploys it next to `EscrowGate` so the smoke suite can
//! exercise a payout and a refund; external integrators can copy the pattern
//! (Rust) or reimplement against the exported `EscrowGate` contract spec.
//!
//! The contract is initialized atomically at deployment via `__constructor`,
//! fixing the Verity `EscrowGate` address so setup cannot be front-run. Each
//! escrow names the token it pays in.

mod events;

use events::{EscrowCreated, EscrowRefunded, EscrowReleased};
use soroban_sdk::{contract, contractimpl, contracttype, xdr::ToXdr, Address, BytesN, Env};
use verity_common::{Error, SubmissionRecord, Verdict};

// Read back with `stellar contract info meta --wasm <file>`. SEP-46 defines
// no registry of meta keys and SEP-47 only `sep`, so these are Verity's own.
// The name and version come from this crate's Cargo.toml.
soroban_sdk::contractmeta!(key = "Description", val = "Verity example marketplace escrow: holds a bounty and pays it only on EscrowGate's verdict");
soroban_sdk::contractmeta!(key = "verity_contract", val = env!("CARGO_PKG_NAME"));
soroban_sdk::contractmeta!(key = "verity_version", val = env!("CARGO_PKG_VERSION"));

/// The longest challenge window `EscrowGate` accepts (`MAX_WINDOW_S` in
/// contracts/escrow-gate/src/lib.rs): 7 days. Duplicated rather than shared,
/// because depending on the `escrow-gate` crate at runtime would link its
/// `#[contractimpl]` entrypoints into this contract's wasm and expose them as
/// this contract's own. EscrowGate is only ever reached here by address, via
/// `invoke_contract`; the crate is a dev-dependency for the tests alone.
const MAX_CHALLENGE_WINDOW_S: u64 = 7 * 24 * 60 * 60; // 604_800

/// Grace after an escrow's deadline before its poster may reclaim it. Covers
/// the longest legitimate in-flight lifetime of work started before the
/// deadline: a submission created just before it can still be inside its own
/// challenge window at the deadline, and a challenge opened as that window
/// closes can run for one further window before `release()` sees a terminal
/// verdict. Two maximum challenge windows bound that worst case.
const REFUND_GRACE_S: u64 = 2 * MAX_CHALLENGE_WINDOW_S;

#[contracttype]
#[derive(Clone)]
pub(crate) enum DataKey {
    Gate,
    Escrow(u64),
    NextId,
}

/// One escrow. Public so that `get_escrow` can return it: a payee reads the
/// token, the amount and the escrow value before taking the work.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EscrowRecord {
    pub payee: Address,
    pub poster: Address,
    /// The SEP-41 token the escrow is held and paid in.
    pub token: Address,
    /// How much of `token` is held, in that token's smallest unit.
    pub amount: i128,
    /// The `escrow_value` the payee's EscrowGate submission must declare, in
    /// the units of the gate's bond asset. The gate sizes the agent's bond, a
    /// challenger's bond and the challenge window from it.
    pub escrow_value: i128,
    /// The input the work must be done on, as the `input_hash` an EscrowGate
    /// submission records, when the poster pinned one. `None` accepts any
    /// input, for a poster who does not know it in advance.
    pub input_hash: Option<BytesN<32>>,
    /// A ledger timestamp after which the poster may reclaim the funds with
    /// `refund_expired()` if the payee never delivered.
    pub deadline: u64,
    pub released: bool,
}

// The thresholds EscrowGate uses (contracts/escrow-gate/src/storage.rs). An
// entry is extended whenever it is written, so a bounty that waits weeks for
// work does not have its record archived before release() needs it.
const BUMP_THRESHOLD: u32 = 100_000;
const BUMP_TO: u32 = 500_000;

/// Extends an escrow's record and the instance. The instance holds the gate
/// and the id counter, and its TTL also covers the contract code.
fn bump(e: &Env, escrow_id: u64) {
    e.storage()
        .persistent()
        .extend_ttl(&DataKey::Escrow(escrow_id), BUMP_THRESHOLD, BUMP_TO);
    e.storage().instance().extend_ttl(BUMP_THRESHOLD, BUMP_TO);
}

#[contract]
pub struct ExampleMarketplaceEscrow;

/// `escrow_ref` for escrow `N` is `sha256(address || N)`: this contract's own
/// address as XDR (an `ScVal::Address`), then `N` as a big-endian `u64`. A
/// submission must carry it for its escrow to be releasable. The address makes
/// it unique across marketplace instances, so a submission made for escrow `N`
/// of one deployment cannot release escrow `N` of another. This is the only
/// place the encoding lives: clients read it from the `escrow_ref` view.
fn escrow_ref_for(e: &Env, escrow_id: u64) -> BytesN<32> {
    let mut preimage = e.current_contract_address().to_xdr(e);
    preimage.extend_from_array(&escrow_id.to_be_bytes());
    e.crypto().sha256(&preimage).to_bytes()
}

#[contractimpl]
impl ExampleMarketplaceEscrow {
    /// Runs once, atomically with deployment, so nobody can front-run the contract
    /// setup by claiming a fake gate. The marketplace is told which EscrowGate it
    /// trusts, and nothing about tokens: each escrow names its own, and bonds are
    /// the gate's business.
    pub fn __constructor(e: Env, gate: Address) {
        e.storage().instance().set(&DataKey::Gate, &gate);
    }

    /// The bounty poster escrows `amount` of `token` for a specific payee
    /// agent, before any Verity submission exists. `token` is any SEP-41
    /// token, for example the Stellar Asset Contract of USDC. It does not
    /// have to be the asset EscrowGate takes bonds in.
    ///
    /// `escrow_value` is the link between the two. It is the value the
    /// payee's EscrowGate submission must declare for this escrow, in the
    /// units of the gate's bond asset, and the gate sizes the agent's bond, a
    /// challenger's bond and the challenge window from it. The poster
    /// chooses it. Nothing here converts `amount` into it, so the example
    /// needs no price oracle: a poster who escrows 250 USDC and wants the
    /// work bonded as 2,500 XLM of value passes both numbers.
    ///
    /// `input_hash`, when set, pins the input the work must be done on:
    /// `release()` then refuses a submission whose `input_hash` differs, even
    /// one that verified. `None` accepts any input.
    ///
    /// `deadline` is a ledger timestamp after which the payee has no promise
    /// of payment: the poster may reclaim the escrow with `refund_expired()`
    /// once the grace period after it has passed. It must be in the future.
    #[allow(clippy::too_many_arguments)]
    pub fn create_escrow(
        e: Env,
        poster: Address,
        payee: Address,
        token: Address,
        amount: i128,
        escrow_value: i128,
        input_hash: Option<BytesN<32>>,
        deadline: u64,
    ) -> Result<u64, Error> {
        poster.require_auth();
        // A deadline already at or before now would let the poster refund the
        // escrow as soon as the grace period has run out, so it is refused
        // here before anything moves.
        if deadline <= e.ledger().timestamp() {
            return Err(Error::DeadlineInThePast);
        }
        // An escrow of nothing pays nobody, and a negative amount would only
        // fail later, inside the token transfer, with a host error. Both are
        // refused here, before anything moves.
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        // EscrowGate refuses a submission that declares no escrow value, so
        // an escrow that expects one could never be released.
        if escrow_value <= 0 {
            return Err(Error::InvalidEscrowValue);
        }
        soroban_sdk::token::TokenClient::new(&e, &token).transfer(
            &poster,
            e.current_contract_address(),
            &amount,
        );

        let id: u64 = e.storage().instance().get(&DataKey::NextId).unwrap_or(0);
        e.storage().instance().set(&DataKey::NextId, &(id + 1));
        e.storage().persistent().set(
            &DataKey::Escrow(id),
            &EscrowRecord {
                payee: payee.clone(),
                poster: poster.clone(),
                token: token.clone(),
                amount,
                escrow_value,
                input_hash: input_hash.clone(),
                deadline,
                released: false,
            },
        );
        bump(&e, id);

        EscrowCreated {
            escrow_id: id,
            poster,
            payee,
            token,
            amount,
            escrow_value,
            input_hash,
        }
        .publish(&e);
        Ok(id)
    }

    /// The one line a real marketplace adds to its own release() path:
    /// gate `finalize()` before paying out. Verdict::Verified pays the agent;
    /// Slashed/ExpiredUnverified returns funds to the bounty poster instead;
    /// Pending/Disputed simply refuse to release yet. Either way the money
    /// moves in the escrow's own token.
    pub fn release(e: Env, escrow_id: u64, submission_id: u64) -> Result<(), Error> {
        let mut rec: EscrowRecord = e
            .storage()
            .persistent()
            .get(&DataKey::Escrow(escrow_id))
            .ok_or(Error::EscrowNotFound)?;
        if rec.released {
            return Ok(());
        }
        let gate: Address = e
            .storage()
            .instance()
            .get(&DataKey::Gate)
            .ok_or(Error::NotInitialized)?;

        // Bind the named submission to this escrow before finalizing it.
        // Otherwise any submission that verifies (or gets slashed) could
        // release any escrow: the verdict alone says nothing about which
        // escrow the work was for. A mismatch must not reach `finalize`, so a
        // wrong submission is not finalized (and its bonds not moved) as a
        // side effect of a failed release attempt.
        let submission: Option<SubmissionRecord> = e.invoke_contract(
            &gate,
            &soroban_sdk::Symbol::new(&e, "get_submission"),
            soroban_sdk::vec![&e, soroban_sdk::IntoVal::into_val(&submission_id, &e)],
        );
        let submission = submission.ok_or(Error::SubmissionNotFound)?;
        if submission.agent != rec.payee || submission.escrow_ref != escrow_ref_for(&e, escrow_id) {
            return Err(Error::SubmissionNotFound);
        }
        // The submission must declare the value the poster asked for. The
        // escrowed amount is not compared with anything: it is in the
        // escrow's token, and the gate counts in its own bond asset.
        if submission.escrow_value != rec.escrow_value {
            return Err(Error::InvalidEscrowValue);
        }
        // A pinned input must be the one the work was done on. Checked before
        // `finalize`, like the binding above, so a submission on another input
        // is not finalized as a side effect of a refused release.
        if let Some(pinned) = &rec.input_hash {
            if *pinned != submission.input_hash {
                return Err(Error::EscrowInputMismatch);
            }
        }

        let verdict: Verdict = e.invoke_contract(
            &gate,
            &soroban_sdk::Symbol::new(&e, "finalize"),
            soroban_sdk::vec![&e, soroban_sdk::IntoVal::into_val(&submission_id, &e)],
        );

        let token = soroban_sdk::token::TokenClient::new(&e, &rec.token);
        let contract_address = e.current_contract_address();

        let to = match verdict {
            Verdict::Verified => rec.payee.clone(),
            Verdict::Slashed | Verdict::ExpiredUnverified => rec.poster.clone(),
            Verdict::Pending | Verdict::Disputed => {
                return Err(Error::ChallengeWindowNotElapsed);
            }
        };
        // If the token refuses the transfer (a classic asset does when the
        // receiving account has no trustline to it), the whole call fails:
        // nothing is paid, the escrow stays unreleased and the finalize()
        // above is undone with it. It can be released once the receiver can
        // be paid.
        token.transfer(&contract_address, to.clone(), &rec.amount);
        rec.released = true;
        e.storage()
            .persistent()
            .set(&DataKey::Escrow(escrow_id), &rec);
        bump(&e, escrow_id);

        EscrowReleased {
            escrow_id,
            submission_id,
            to,
            token: rec.token,
            amount: rec.amount,
            verdict,
        }
        .publish(&e);
        Ok(())
    }

    /// Reclaims an escrow the payee never delivered on. The poster must sign,
    /// and the funds can only leave once the deadline has passed and a grace
    /// period has run out. The grace period is the in-flight-work rule: a
    /// submission created before the deadline is never cut off while it can
    /// still be verified, because `REFUND_GRACE_S` covers its challenge window
    /// plus the one further window an unresolved challenge can last. Until
    /// then this returns `DeadlineNotElapsed` and the poster must wait.
    ///
    /// `release()` keeps working after the deadline, so work that does settle
    /// is still paid even if the poster has not asked for a refund. A refund
    /// is final: once it happens, `release()` is a no-op.
    pub fn refund_expired(e: Env, escrow_id: u64) -> Result<(), Error> {
        let mut rec: EscrowRecord = e
            .storage()
            .persistent()
            .get(&DataKey::Escrow(escrow_id))
            .ok_or(Error::EscrowNotFound)?;
        rec.poster.require_auth();
        if rec.released {
            return Err(Error::AlreadyReleased);
        }
        if e.ledger().timestamp() < rec.deadline.saturating_add(REFUND_GRACE_S) {
            return Err(Error::DeadlineNotElapsed);
        }

        let token = soroban_sdk::token::TokenClient::new(&e, &rec.token);
        token.transfer(
            &e.current_contract_address(),
            rec.poster.clone(),
            &rec.amount,
        );

        rec.released = true;
        e.storage()
            .persistent()
            .set(&DataKey::Escrow(escrow_id), &rec);
        bump(&e, escrow_id);
        EscrowRefunded {
            escrow_id,
            poster: rec.poster.clone(),
            token: rec.token.clone(),
            amount: rec.amount,
        }
        .publish(&e);
        Ok(())
    }

    /// The escrow as recorded, or nothing for an id that was never created.
    /// The payee reads it before taking the work: the token it will be paid
    /// in, how much, and the `escrow_value` its EscrowGate submission has to
    /// declare.
    pub fn get_escrow(e: Env, escrow_id: u64) -> Option<EscrowRecord> {
        e.storage().persistent().get(&DataKey::Escrow(escrow_id))
    }

    /// The `escrow_ref` an EscrowGate submission must carry for escrow
    /// `escrow_id` of this marketplace to be releasable: the exact value
    /// `release` checks. Read-only; it does not check that the escrow exists.
    pub fn escrow_ref(e: Env, escrow_id: u64) -> BytesN<32> {
        escrow_ref_for(&e, escrow_id)
    }
}

#[cfg(test)]
mod test;
