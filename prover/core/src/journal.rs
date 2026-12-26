//! The proof journal: the 68 public bytes the guest commits and EscrowGate v2
//! decodes (issue #517). Raw bytes, no RISC Zero serde framing. Uses only `core`,
//! and allocates nothing.
//!
//! | Offset | Length | Field         | Meaning                                |
//! |--------|--------|---------------|----------------------------------------|
//! | 0      | 4      | `version`     | `u32` big-endian, `1` for this layout  |
//! | 4      | 32     | `input_hash`  | sha256 of the raw input artifact bytes |
//! | 36     | 32     | `output_hash` | sha256 of the output's canonical JSON, |
//! |        |        |               | or 32 zero bytes for "no output"       |

use core::fmt;

pub const JOURNAL_VERSION: u32 = 1;
pub const JOURNAL_LEN: usize = 68;

/// The `output_hash` of an input that yields no output. EscrowGate refuses it as
/// a claim at submit, so it always differs from what the agent claimed. Same
/// value as `NO_OUTPUT_HASH` in `reexecutor-agent/src/vote.ts`.
pub const NO_OUTPUT_HASH: [u8; 32] = [0; 32];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Journal {
    pub input_hash: [u8; 32],
    pub output_hash: [u8; 32],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JournalError {
    /// The slice is not exactly [`JOURNAL_LEN`] bytes; carries its length.
    WrongLength(usize),
    /// The version field is not [`JOURNAL_VERSION`]; carries what it was.
    UnknownVersion(u32),
}

impl fmt::Display for JournalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::WrongLength(n) => write!(f, "journal is {n} bytes, expected {JOURNAL_LEN}"),
            Self::UnknownVersion(v) => {
                write!(f, "journal version is {v}, expected {JOURNAL_VERSION}")
            }
        }
    }
}

impl core::error::Error for JournalError {}

pub fn encode_journal(input_hash: [u8; 32], output_hash: [u8; 32]) -> [u8; JOURNAL_LEN] {
    let mut out = [0u8; JOURNAL_LEN];
    out[..4].copy_from_slice(&JOURNAL_VERSION.to_be_bytes());
    out[4..36].copy_from_slice(&input_hash);
    out[36..].copy_from_slice(&output_hash);
    out
}

pub fn decode_journal(bytes: &[u8]) -> Result<Journal, JournalError> {
    let bytes: &[u8; JOURNAL_LEN] = bytes
        .try_into()
        .map_err(|_| JournalError::WrongLength(bytes.len()))?;

    let mut version = [0u8; 4];
    version.copy_from_slice(&bytes[..4]);
    let version = u32::from_be_bytes(version);
    if version != JOURNAL_VERSION {
        return Err(JournalError::UnknownVersion(version));
    }

    let mut journal = Journal {
        input_hash: [0; 32],
        output_hash: [0; 32],
    };
    journal.input_hash.copy_from_slice(&bytes[4..36]);
    journal.output_hash.copy_from_slice(&bytes[36..]);
    Ok(journal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn journal_layout_is_fixed() {
        let bytes = encode_journal([0xaa; 32], [0xbb; 32]);
        assert_eq!(bytes[..4], [0, 0, 0, 1]);
        assert_eq!(bytes[4..36], [0xaa; 32]);
        assert_eq!(bytes[36..], [0xbb; 32]);
    }

    #[test]
    fn journal_round_trips() {
        for i in 0..=255u8 {
            let input_hash = crate::sha256(&[i]);
            let output_hash = crate::sha256(&input_hash);
            let journal = Journal {
                input_hash,
                output_hash,
            };
            assert_eq!(
                decode_journal(&encode_journal(input_hash, output_hash)),
                Ok(journal)
            );
        }
    }

    #[test]
    fn journal_rejects_wrong_length_and_version() {
        assert_eq!(decode_journal(&[0; 67]), Err(JournalError::WrongLength(67)));
        assert_eq!(decode_journal(&[0; 69]), Err(JournalError::WrongLength(69)));
        let mut bytes = encode_journal([1; 32], [2; 32]);
        bytes[3] = 2;
        assert_eq!(decode_journal(&bytes), Err(JournalError::UnknownVersion(2)));
    }
}
