//! The proof journal: the public bytes a RISC Zero guest commits.
//!
//! **The source of truth is `prover/JOURNAL.md`** (#517), the spec the guest
//! writes against. This module decodes exactly that layout and defines none of
//! its own. If the prover's spec changes, this decoder follows it.
//!
//! A verifier contract checks only `sha256(journal)`, so EscrowGate v2 reads the
//! journal itself to learn which input was used and which output was produced.
//! The guest writes 68 raw bytes with `env::commit_slice`:
//!
//! | Offset | Length | Field         | Meaning                                                          |
//! |--------|--------|---------------|------------------------------------------------------------------|
//! | 0      | 4      | `version`     | `u32` big-endian, `1` for this layout                            |
//! | 4      | 32     | `input_hash`  | sha256 of the raw input artifact bytes, as uploaded              |
//! | 36     | 32     | `output_hash` | sha256 of the output's canonical JSON; 32 zero bytes: no output  |
//!
//! **A proof of "no output" decodes normally**, with an all-zero `output_hash`.
//! `submit` never accepts an all-zero claimed output, so such a proof always
//! differs from the claim and upholds the challenge. Nothing here special-cases
//! it, and nothing should.
//!
//! [`decode`] never panics: any length other than 68 is
//! [`Error::JournalMalformed`], and any version other than 1 is
//! [`Error::JournalVersionUnsupported`]. Length is checked first, so a short
//! journal is malformed whatever its first bytes say.

use soroban_sdk::{Bytes, BytesN, Env};
use verity_common::Error;

/// Bytes in a version-1 journal.
pub const JOURNAL_LEN: u32 = 68;
/// The only layout version this decoder reads.
pub const JOURNAL_VERSION: u32 = 1;

const VERSION_END: u32 = 4;
const INPUT_END: u32 = VERSION_END + 32;

/// A decoded journal. Construct one only through [`decode`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Journal {
    pub version: u32,
    /// sha256 of the raw input artifact bytes.
    pub input_hash: BytesN<32>,
    /// sha256 of the output's canonical JSON; all zero when the guest produced no output.
    pub output_hash: BytesN<32>,
}

/// Decodes a journal, strictly: exactly 68 bytes, version 1.
pub fn decode(e: &Env, journal: &Bytes) -> Result<Journal, Error> {
    if journal.len() != JOURNAL_LEN {
        return Err(Error::JournalMalformed);
    }

    let mut version = [0u8; 4];
    journal.slice(0..VERSION_END).copy_into_slice(&mut version);
    let version = u32::from_be_bytes(version);
    if version != JOURNAL_VERSION {
        return Err(Error::JournalVersionUnsupported);
    }

    let mut input_hash = [0u8; 32];
    journal
        .slice(VERSION_END..INPUT_END)
        .copy_into_slice(&mut input_hash);
    let mut output_hash = [0u8; 32];
    journal
        .slice(INPUT_END..JOURNAL_LEN)
        .copy_into_slice(&mut output_hash);

    Ok(Journal {
        version,
        input_hash: BytesN::from_array(e, &input_hash),
        output_hash: BytesN::from_array(e, &output_hash),
    })
}

/// sha256 of the raw journal bytes: what the verifier checks the proof against.
pub fn digest(e: &Env, journal: &Bytes) -> BytesN<32> {
    e.crypto().sha256(journal).to_bytes()
}
