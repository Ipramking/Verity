# Proof-settled disputes (EscrowGate v2)

**Status: design, partly in review.** Nothing in this document is merged yet.
Every interface is marked either **in review** (with the pull request that
adds it) or **proposed** (no pull request yet). Update the marks as pull
requests land; a name in this document must match the merged code or say
"proposed".

## Summary

Work is still paid optimistically: a submission that nobody challenges is
"Verified by default" when its window closes, exactly as in v1. What changes is
how a challenge can end. In v1 the only way is a bonded majority of re-executor
votes. In EscrowGate v2, a challenge on a **proof-eligible** submission can also
be settled by a [RISC Zero](https://risczero.com) proof, checked on Stellar in
one transaction by a Groth16 verifier contract, that:

> the task program the agent committed to (its `image_id`), run on an input
> whose sha256 is the committed `input_hash`, produces a given output.

If that output differs from the agent's claim, the challenge is upheld.
Otherwise it is rejected. No vote is needed and no re-executor has to agree.

**What a proof does not show: that the input data was genuine.** It proves
the computation, not the data. If the input was fabricated, stale or chosen
by the agent, the proof still verifies, and an honest program run on bad data
gives a correctly computed wrong answer. Proof settlement is therefore offered
only for `Deterministic` tasks. `Retrieval` tasks, whose input is a live web
response, stay optimistic (see [Trust assumptions and limits](#8-trust-assumptions-and-limits)).

## Where each piece lives

| Piece | Name | Status |
|---|---|---|
| The v2 contract | `contracts/escrow-gate-v2`, a copy of v1 | in review: #650 (#494) |
| Error codes | `ImageNotRegistered` (70) … `ImageAlreadyRegistered` (76); `VerifierNotRegistered` (50) and `ProofRejected` (52) are reused | in review: #654 (#489) |
| Commit the program at submit | `submit(…, image_id: Option<BytesN<32>>)`, `get_image_id(id)`, event `ProgramCommitted` | in review: #642 (#495) |
| Allow-list of task programs | `register_task_program`, `retire_task_program`, `is_task_program`, events `TaskProgramRegistered` / `TaskProgramRetired` | in review: #643 (#496) |
| Verifier address on the registry | `ZkVerifierRegistry::get_verifier(proof_system) -> Option<Address>` | in review: #657 (#484) |
| Freeze the verifier at submit | `__constructor(…, registry)`, `get_registry()`, `get_proof_verifier(id)` | in review: #645 (#499) |
| Journal decoder | `escrow_gate_v2::journal::{Journal, decode, digest}`, `JOURNAL_LEN = 68` | in review: #662 (#497) |
| Journal spec | `prover/JOURNAL.md` | in review: #616 (#517) |
| Test verifier | `MockRiscZeroVerifier`, `valid_seal` (tests only) | in review: #641 (#490) |
| Settle by proof | `resolve_challenge_with_proof(submission_id, seal, journal) -> Result<Verdict, Error>` | in review: #680 (#508) |
| Record the settling proof | event and storage for the proof that settled a challenge | **proposed** (#500) |
| Case matrix | honest, wrong-output, wrong-input, wrong-program and garbage proofs | **proposed** (#501) |
| A proof overrules the votes | `ProofPeriodOpen` (77), and the timing in [§2](#2-flow) | in review (#509) |
| Challenge and settle in one call | `challenge_with_proof(challenger, submission_id, bond, seal, journal) -> Result<Verdict, Error>` | in review (#507) |

## 1. Problem and claim

v1 can only settle a challenge by a bonded majority of re-executor votes.
`resolve_challenge` refuses `ResolutionMethod::ZkProof` outright
(`contracts/escrow-gate/src/lib.rs`, the doc comment above `resolve_challenge`).
v1 has no upgrade entrypoint, either (`README.md`, "Contracts"). So a proof path
needs a **new contract**, v2, deployed beside v1. v1 keeps running as it is.

Votes have two weaknesses that a proof removes for the tasks it covers:

- **Liveness.** A challenge nobody has quorum to resolve ends
  `expired_unverified`: every bond is returned and nothing is established.
- **Collusion.** The verdict is only as good as the bonded majority.

Deterministic replay in v1 runs JavaScript in QuickJS (`README.md`, "Sandbox
engine"), which is impractical to prove. So **proof-eligible work is a Rust
task program** compiled for the RISC Zero zkVM and identified by its
`image_id`. The agent commits that `image_id` at `submit`, alongside the input
and output hashes it already commits.

**What can be claimed:** "A challenge on a proof-eligible Verity task is
settled by a RISC Zero proof verified on Stellar, without trusting any voter."
"Proof-eligible" has to be said, every time. It means a `Deterministic` task
whose agent committed a reviewed program.

**What cannot be claimed:**

- That every verdict is ZK-verified. Unchallenged work is still "Verified by
  default", and work without an `image_id` is still settled by votes. The UI
  and API must keep saying how each verdict was reached.
- That the input data was true. See the summary.
- "First ZK verification on Stellar". It isn't:
  [Stellar's developer blog](https://stellar.org/blog/developers/risc-zero-verifier)
  walks through verifying a RISC Zero proof with Nethermind's verifier, and
  [Boundless](https://boundless.network/blog/verifying-proofs-on-stellar) has
  published a proof verified on testnet. A narrower "first" (for
  example, the first agent-work escrow to settle disputes by proof on
  Stellar) is unverified. Don't use it until someone has checked
  ([open question 1](#9-open-questions)).

## 2. Flow

1. **Submit.** The agent calls `submit` with the escrow reference, the value,
   `task_type = Deterministic`, `input_hash`, `output_hash`, a bond, and
   `image_id = Some(id)` (#495). In the same call, before any token moves:
   - a `Retrieval` task with an `image_id` is refused (`ImageNotAllowedForTask`);
   - an `image_id` the admin has not registered, or has retired, is refused
     (`ImageNotRegistered`, #496);
   - the contract reads `get_verifier("risc0_g16")` from the registry and
     **freezes** that address for the submission (`VerifierNotRegistered` if
     there is none, #499).

   The config is frozen into the record as in v1. `ProgramCommitted` is
   published right after `SubmissionCreated`.
2. **Window.** As in v1. Unchallenged, the submission finalizes as "Verified
   by default".
3. **Challenge.** As in v1: anyone except the submitting address opens a
   bonded challenge inside the window.
4. **Prove (off-chain).** Anyone runs the committed program on the input
   artifact in the RISC Zero zkVM and gets a Groth16 seal and the journal. The
   challenger wants this if the agent lied, and the agent wants it if it
   didn't. Nobody is paid to prove ([open question 4](#9-open-questions)).
5. **Settle (#508, in review in #680).** Anyone calls
   `resolve_challenge_with_proof(submission_id, seal, journal)`. The checks
   in [§3](#3-what-the-contract-checks-in-order) run. Then
   `resolution_method = ZkProof`, `ChallengeResolved` is published, and
   `finalize` writes the terminal verdict and settles the bonds.

   A challenger who already holds a proof can do steps 3 and 5 in one call,
   `challenge_with_proof(challenger, submission_id, bond, seal, journal)`
   (#507). It runs the same checks and ends in the same state. If anything
   fails, no bond moves and no challenge is stored. The proof does not name
   its challenger, so someone who sees the transaction before it lands can
   copy the proof and challenge first. Opening the challenge in its own
   transaction avoids that.
6. **Bonds**, the same as a v1 resolution by consensus (`README.md`, the
   verdict table and the paragraph after it):
   - **Upheld** (the proven output differs from the claim): the verdict is
     `slashed`. The challenger gets its bond back plus the frozen
     `cfg_slash_split_challenger_bps` share of the agent's bond (20% as
     deployed), and the rest of the agent's bond goes to the treasury.
   - **Rejected** (the proven output equals the claim): the verdict is
     `verified`. The challenger's bond goes to the agent.

   A proof can arrive at any time until the submission is finalized. If no proof
   and no quorum arrive, the challenge ends as v1's does.

**A vote cannot shut the door on a proof (#509).** For a submission with an
`image_id`, where W is its challenge window:

- A consensus does not finalize it before the window ends.
- It can be challenged even when the votes already decide it.
- For one W after the challenge opens (the proof period),
  `resolve_challenge` by consensus is refused with `ProofPeriodOpen`. Afterwards
  a consensus may resolve the challenge, or a proof still can.

Without an `image_id`, v1's rules apply unchanged. The proof period ends exactly
when an unresolved challenge may expire, so the longest a submission waits before
anyone can settle it stays **2W, as in v1**: 14 days with the longest window. That
fits the storage TTL (about 28.9 days) and equals the example marketplace's
`REFUND_GRACE_S`. A separate expiry window after the proof period would make it 3W,
and the grace would then have to grow to match.

This has a cost. After a mismatch majority on a provable submission, a challenger
can bond late, wait out the proof period and take the challenger's share of a slash
the votes had already decided. v1 refuses that challenge; here it can't be told apart
from one made to prove the voters wrong.

## 3. What the contract checks, in order

Added by #680 (#508). The cheap checks run first, and **nothing is written to
state until the verifier has accepted**:

1. The submission exists (`SubmissionNotFound`), it has a challenge
   (`ChallengeNotFound`) that is not resolved (`ChallengeAlreadyResolved`), and
   it is not finalized.
2. It committed an `image_id` (`NotProofEligible`), and a verifier was frozen
   for it (`VerifierNotRegistered`).
3. **Recompute the journal digest and decode the journal**: `sha256(journal)`
   is what the verifier is asked about. Decoding gives `JournalMalformed` for
   any length but 68 and `JournalVersionUnsupported` for any version but 1.
4. **The journal's input hash equals the committed one**
   (`JournalInputMismatch`). Without this check a proof of the right program
   on a *different* input would settle the dispute.
5. **Call the verifier**: `verify(seal, image_id, sha256(journal))` on the
   frozen address, never a fresh registry read. A refusal is `ProofRejected`.
6. **Compare the proven output hash with the claimed one.** Different: the
   challenge is upheld. Equal: it is rejected.

Reusing a valid proof for another submission with the same program and input
is harmless, because it proves the same output.

## 4. Journal layout

The guest commits exactly 68 bytes with `env::commit_slice`. The spec is
`prover/JOURNAL.md` (#517, in review in #616), and the decoder in #662 follows
it:

| Offset | Length | Field | Meaning |
|---|---|---|---|
| 0 | 4 | `version` | `u32` big-endian. `1` for this layout |
| 4 | 32 | `input_hash` | sha256 of the raw input artifact bytes, as uploaded |
| 36 | 32 | `output_hash` | sha256 of the output's canonical JSON. 32 zero bytes: "no output" |

- `version` versions the **journal layout**. The **task program's** version is
  its `image_id`: a rebuilt guest has a new one, which the admin registers
  separately (#496).
- "No output" decodes normally. `submit` never accepts an all-zero claimed
  output, so such a proof always differs from the claim and upholds the
  challenge.
- Worked example: `version = 1`, `input_hash = 0x11 × 32`,
  `output_hash = 0x22 × 32` is `00000001 1111…11 2222…22`, and its sha256
  is `22892f9a092fc1bf62fdfc5b81b1c7a2c207e5d9d636216b3ac5ec49f2481cb4`. The
  same value is a test vector in #662.

## 5. Verifier

**Interface: confirmed from source, not from a live contract.** In
[NethermindEth/stellar-risc0-verifier](https://github.com/NethermindEth/stellar-risc0-verifier)
at `e8ff6ea202db195352c0141ecc533ff649393fe4`, `contracts/interface/src/lib.rs`
(`RiscZeroVerifierInterface`) has:

```rust
fn verify(env: Env, seal: Bytes, image_id: BytesN<32>, journal: BytesN<32>)
    -> Result<(), VerifierError>;
```

- **The order is `seal, image_id, journal`**, and `journal` is the sha256
  *digest* of the journal bytes. Earlier research reported
  `verify(journal_sha256, image_id, seal)`. That order is wrong.
- **A bad proof is a returned contract error, not `false` and not a panic.**
  `VerifierError` (in `contracts/interface/src/types.rs`) has `InvalidProof`
  (0), `MalformedPublicInputs` (1), `MalformedSeal` (2) and
  `InvalidSelector` (3), among others. A seal is `selector (4 bytes) || proof`.
- The router's `verify` has the same signature. This is why the registry's
  `bool` route cannot be used ([§7](#7-why-not)), and why the test mock (#641)
  copies these error codes.

**Testnet contract: the reported ID does not exist.** Earlier research gave
`CBY3GOBGQXDGRR4K2KYJO2UOXDW5NRW6UKIQHUBNBNU2V3BXQBXGTVX7`, which appears as
the example deployment in
[Stellar's developer blog post on the RISC Zero verifier](https://stellar.org/blog/developers/risc-zero-verifier). Checked on 2026-12-23:

```console
$ stellar contract info interface --network testnet --contract-id CBY3GOBGQXDGRR4K2KYJO2UOXDW5NRW6UKIQHUBNBNU2V3BXQBXGTVX7
❌ error: Contract not found: CBY3GOBGQXDGRR4K2KYJO2UOXDW5NRW6UKIQHUBNBNU2V3BXQBXGTVX7
```

The repo's `deployment.toml` lists no testnet or mainnet router either.
Because of this, **v2 hard-codes no verifier ID**. It reads whatever is
registered as `risc0_g16` in `ZkVerifierRegistry` at submit (#499), and
Verity's deploy scripts must deploy a verifier (or find a maintained one) and
register it. **This remains a blocker:** the interface must be re-checked
against whichever contract is actually registered, with the command and
output recorded here, before proof settlement is used on testnet.

**The verifier has to match the prover's RISC Zero release.** A verifier takes
only proofs made with the parameters it was built with, and the first 4 bytes of
a seal (the selector) name them. Upstream's `parameters.json` at that commit has
selector `73c457ba`. `prover/` pins `risc0-zkvm` 3.2.0, whose proofs carry
`2f34b762`, with a different control root and verification key. **An unmodified
upstream verifier therefore refuses every Verity proof** (`InvalidSelector`).
The contract to register is upstream's code built with 3.2.0's parameters:
`contracts/escrow-gate-v2/testdata/` has the parameters, the build script and the
wasm, and `src/test/real_proof.rs` settles disputes with it.

**Who controls it.** From the same source:

- **No contract in that repo can be upgraded.** None calls
  `update_current_contract_wasm`. A deployed `Groth16Verifier` accepts exactly
  what its code accepts, for good.
- The **router** is owned by a `TimelockController` with proposer, executor and
  canceller roles. All of its changes go through the timelock delay: adding or
  removing a verifier for a selector, and changing roles. The template's
  mainnet delay is `604800` s (7 days), and its testnet delay is `0`.
- An **`EmergencyStop`** wrapper, owned by an admin (the deployer by default,
  not the timelock), can permanently pause a verifier at once.

What v2 should freeze is therefore a choice ([open question 2](#9-open-questions)):

- **A bare `Groth16Verifier`**: nobody can change what it accepts or pause it.
- **Its `EmergencyStop` wrapper**: the owner can stop proofs from being
  accepted, but not make bad ones pass. A stopped verifier means disputes fall
  back to votes or expiry.
- **The router**: the timelock can re-point selectors, so changes after
  submit *would* reach frozen submissions. That would undo #499.

## 6. Costs

**Measured: one Groth16 `verify`, in the Soroban host's own metering.**

```console
$ git clone https://github.com/NethermindEth/stellar-risc0-verifier && cd stellar-risc0-verifier
$ git checkout e8ff6ea202db195352c0141ecc533ff649393fe4
$ cargo update -p ethnum --precise 1.5.3   # 1.5.2 no longer compiles on current stable Rust
$ cargo test --locked -p groth16-verifier bench_ -- --nocapture
```

The repo's `bench_*` tests verify its real 260-byte test seal and print
`env.cost_estimate().budget()`. They register the contract natively, so only
host functions are metered (`WasmInsnExec` is 0). To include the verifier's own
instructions, I added one test that registers the compiled wasm instead
(`cargo build --locked --release --target wasm32v1-none -p groth16-verifier`,
27,094 bytes):

```rust
#[test]
fn bench_verify_wasm() {
    const WASM: &[u8] = include_bytes!("<target>/wasm32v1-none/release/groth16_verifier.wasm");
    let env = Env::default();
    let client = RiscZeroGroth16VerifierClient::new(&env, &env.register(WASM, ()));
    let (seal, image_id, journal_digest) = prepare_inputs(&env);
    assert_eq!(client.verify(&seal, &image_id, &journal_digest), ());
    print_budget(&env, "verify() as wasm");
}
```

The results, from soroban-env-host 25.0.1:

| Call | CPU instructions | Memory bytes |
|---|---|---|
| **`verify`, as wasm** | **35,932,625** | **1,527,870** |
| `verify`, as wasm, with one seal byte flipped (refused) | 6,626,590 | 1,330,754 |
| `verify`, native (host functions only) | 35,266,847 | 216,123 |
| `verify_integrity`, native | 35,216,748 | 212,127 |
| `ReceiptClaim::digest`, native | 97,358 | 14,237 |

Almost all of it is BN254 host work: the pairing (17,528,691), the G2 subgroup
check (11,751,020) and G1 multiplication (5,752,175). The guest's own wasm adds
218,384 instructions. **This test environment charges nothing for VM
instantiation** (`VmInstantiation` and the `ParseWasm*` costs are 0), so on chain
the cost of instantiating a 27 KB module comes on top.

To put that in context, using testnet's live settings
(`stellar network settings --network testnet`, read 2026-12-23):

- `tx_max_instructions` is 400,000,000, so one verify (as wasm) uses 9.0% of
  a transaction's instruction limit. v2's checks around it have plenty of room.
- `fee_rate_per_instructions_increment` is 3 stroops per 10,000 instructions,
  so **the instruction part of the resource fee is 10,780 stroops (0.001078
  XLM)**: `ceil(35,932,625 × 3 / 10,000)`.

**Not measured, so not quoted:**

- The full transaction fee. It adds read and write bytes, the transaction
  size (a seal is 260 bytes), events and the inclusion fee, and needs a
  simulation against a deployed verifier (`stellar contract invoke --sim-only`).

**Measured since (#504):** the whole `resolve_challenge_with_proof` call, in
`contracts/escrow-gate-v2/src/test/cost_report.rs`. It uses about 34 million
instructions in the test and 36.4 million on testnet, about 9% of a
transaction's limit. The escrow logic is about 2 million of that on testnet. The
test fails if the call passes half the limit. Mainnet's `tx_max_instructions` is
also 400,000,000 (read 2026-12-25).

## 7. Why not

**The registry route.** `ZkVerifierRegistry::verify_proof` calls a verifier
that returns a bare `bool` for `(submission_id, proof)`
(`contracts/zk-verifier-registry/src/lib.rs`, `verify_proof`). A `bool` can't
say *which* output was proven, so the contract couldn't compare it with the
claim. And RISC Zero's verifier reports failure as an error, not `false`.
Looking the verifier up at dispute time would also let the registry admin swap
in one that accepts anything: invariant 4's worry. So v2 uses the registry only
as a directory, read once at submit, and calls the frozen verifier directly
(#499).

**zkML of a model.** Agents' work is mostly model inference. Proving inference
of a model of useful size is far beyond what one Soroban transaction verifies
today, and the PRD forbids claiming full ZK-ML verification. A RISC Zero proof
of a small deterministic Rust program is practical now. That is why
proof-eligibility is limited to such programs.

**TEEs (trusted execution environments).** An attestation moves the trust to a
hardware vendor's keys and to the enclave's resistance to side channels. Verity's
principle is that verdicts come from checking, not trusting. A proof can be
checked by anyone with the verifier's code. An attestation can only be
believed.

**zkTLS.** A zkTLS proof shows a response came from a given TLS server. It
addresses a different problem, the **input data's** authenticity, which is
exactly what a RISC Zero proof leaves open (and why `Retrieval` tasks stay
optimistic). It complements this design rather than replacing it, and has no
Soroban verifier today. It's a candidate for proving `Retrieval` inputs later
([open question 6](#9-open-questions)).

## 8. Trust assumptions and limits

- **The input data is not proven.** Repeated from the summary on purpose. A
  proof shows `program(input) = output` for an input with the committed hash,
  and nothing about whether that input was genuine, current or chosen fairly.
- **Prover liveness.** Someone has to generate a proof, which takes real
  compute off-chain. If nobody does, the challenge ends as in v1: by a quorum
  of votes, or `expired_unverified` with every bond returned.
- **Who registers task programs.** The v2 admin (#496). A program that ignores
  its input and always returns the claimed output would "prove" a lie, so a
  program has to be reviewed before it is registered. Registering and
  retiring affect only *new* submissions. A retired program's existing
  submissions can still be proven.
- **The registry admin** decides which verifier new submissions freeze, but
  can't change the verifier of a submission already made (#499).
- **The verifier.** The design trusts the soundness of the RISC Zero zkVM and
  of the Groth16 verifier's code, parameters and control root (from
  RISC Zero's trusted setup), and whoever controls the frozen address
  ([§5](#5-verifier)).
- **Agents choose to be provable.** An agent that commits no `image_id` keeps
  v1's vote-only path.
- **Testnet only. Unaudited**, like the rest of Verity (`README.md`, "Known
  limits").

## 9. Open questions

1. **Can a narrower "first on Stellar" claim be made?** Nobody has checked
   yet.
2. **Which verifier address to register** as `risc0_g16`: a bare
   `Groth16Verifier`, its `EmergencyStop` wrapper, or the router
   ([§5](#5-verifier)). The router would undo the freeze at submit.
3. **Where the verifier comes from.** No maintained testnet deployment was
   found. Verity's deploy scripts deploying one is the likely answer.
4. **Paying the prover.** Nothing pays for a proof today. Should part of the
   losing bond go to whoever submits the settling proof?
5. **The full fee**, measured by simulation against a deployed verifier, and
   v2's overhead around the call ([§6](#6-costs)).
6. **Proving `Retrieval` inputs**, for example with zkTLS, so those tasks can
   be proof-eligible too.
