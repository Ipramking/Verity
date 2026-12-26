# Verity

An optimistic verification layer for Soroban escrow. A marketplace's escrow
contract asks Verity's `EscrowGate` for a verdict before it pays an AI agent;
the verdict comes from bonded re-executors replaying the agent's work, with a
challenge window and slashing behind it.

**What is and is not proven.** Phase 1 (this repo) is *economically enforced
and replay-checked*. It is not cryptographic proof of model correctness.
`EscrowGate` accepts no ZK proofs: its challenge resolution rejects the ZK
method outright, so no code path can report a ZK-verified result. The
`ZKVerifierRegistry` contract is deployed empty as the anchor for Phase 2. See
[`docs/PRD.md`](docs/PRD.md) for the full scope.

## How a submission is verified

```
agent ── submit() + bond ──▶ EscrowGate (Soroban, testnet)
                                 │ SubmissionCreated event
                                 ▼
                    backend indexer ── assigns online re-executors
                                 │
        re-executor agents ◀─────┘  fetch the declared artifacts, re-derive the
                 │                  output, hash it canonically
                 └── attest_replay(matched) ──▶ EscrowGate (bonded vote)
                                                   │
backend keeper ── finalize() / resolve_challenge() ┘  verdict + bond settlement
               └─ release_attestation_lock()  slashes a wrong-side voter, then
                                              unlocks the stake
```

| Task type | How it is checked |
|---|---|
| `deterministic` | A quorum (plus one spare) replays the declared function over the declared input in a WebAssembly sandbox and votes match/mismatch. A bonded supermajority finalizes immediately. |
| `retrieval` | One sampled re-executor re-fetches the declared URL (spot-check). A match leaves the submission to be verified by default when its challenge window closes; a mismatch escalates it — and the agent's other pending submissions — to a full quorum. |

Every verdict records how it was reached, and the dashboard shows it:

| Verdict | Reached by | Meaning |
|---|---|---|
| `verified` | re-execution consensus | A bonded supermajority replayed the work and it matched. Agent bond returned. |
| `verified` | window elapsed | Nobody challenged and no quorum formed. **Not replayed to quorum**; shown as "Verified by default". Agent bond returned. |
| `slashed` | re-execution consensus | A bonded supermajority found a mismatch. Agent bond forfeited. |
| `expired_unverified` | window elapsed | Either a challenge that no quorum could resolve, or a window that closed with a mismatch reported but no quorum. Nothing was established; every bond is returned and nobody is slashed. |

Anyone can open a bonded challenge inside the window. If the challenge is
upheld, the challenger gets their bond back plus 20% of the agent's, and the
rest of the agent's bond goes to the treasury. If it is rejected,
the challenger's bond goes to the agent. The agent cannot challenge its own
submission: the contract refuses the address that submitted. It cannot tell
when a different address belongs to the same agent, so that is not prevented
on-chain.

A re-executor whose vote a bonded consensus proves wrong loses a fixed share
of its stake (10% as deployed). The amount is set on-chain and applied when
its stake lock is released, so it can be neither chosen by the caller nor
escaped by withdrawing first. A verdict that only defaulted proves nobody
wrong and slashes nobody.

Outputs are hashed as **canonical JSON** (keys sorted, no whitespace), so key
order and formatting never cause a false mismatch. The same function lives in
`reexecutor-agent/src/sandbox/canonical.ts`, `frontend/src/lib/canonical.ts`
and `backend/src/chain/canonical.ts`.

## Repository layout

| Path | What |
|---|---|
| `contracts/` | Soroban contracts: `escrow-gate`, `zk-verifier-registry`, `example-marketplace-escrow` (reference escrow, deployed by `deploy_testnet.sh` for the smoke test; no real marketplace uses it), `example-price-consumer` (reference price feed, not deployed), shared `common` types |
| `backend/` | Fastify API, SEP-10 auth, chain indexer, keeper/scheduler |
| `packages/sdk/` | `@verity/sdk`, the TypeScript library for integrators ([TypeScript SDK](#typescript-sdk)) |
| `reexecutor-agent/` | Worker that replays assignments and attests on-chain with its own key |
| `frontend/` | Next.js dashboard (Freighter wallet) |
| `db/` | Kysely schema, migrations, embedded Postgres for Docker-free dev |
| `deployments/<name>.json` | Deployed contract IDs and public keys, one file per deployment |
| `scripts/` | Deploy, bootstrap, approve, bindings, dev runner, smoke test |
| `docs/DEPLOY.md` | Running a public deployment from the container images |
| `docs/MAINNET.md` | Mainnet readiness checklist and current blockers |
| `docs/PROOF_SETTLED_DISPUTES.md` | Design for EscrowGate v2, which settles a challenge by a RISC Zero proof (in review, not deployed) |

## Run it

Requirements: Node 22.6+, pnpm 10, [stellar-cli](https://developers.stellar.org/docs/tools/cli) 30 or newer.
Docker is not needed. Rust is needed to deploy contracts (the deploy script
builds them) and to change or test them, but not to run against a deployment
that already exists.

```bash
pnpm install
pnpm dev
```

`pnpm dev` starts Postgres, runs migrations, and starts the backend, one
re-executor agent per bootstrap identity, and the dashboard, all against the
contracts recorded in `deployments/testnet.json`. Ctrl+C stops everything.

- Dashboard: http://localhost:3000
- API: http://localhost:3001

Ports are configurable when those are taken:

```bash
VERITY_API_PORT=4001 VERITY_WEB_PORT=4000 pnpm dev
```

The re-executor agents sign with stellar-cli identities `rex1`…`rex5`
(override with `VERITY_REEXECUTORS="alias1 alias2 alias3"`). On a fresh
machine, or after a testnet reset, create the deployment first:

```bash
scripts/deploy_testnet.sh --force   # deploys contracts, writes deployments/testnet.json
scripts/bootstrap_reexecutors.sh    # stakes rex1..rex5 and approves them as voters
pnpm db:reset                       # the local database still mirrors the old contract
```

`deployments/testnet.json` is the **dev** deployment: 10-minute challenge
windows, used by `pnpm dev` and `pnpm smoke`. A deployment for other people is
separate, with its own contracts and keys — see [`docs/DEPLOY.md`](docs/DEPLOY.md).
`VERITY_DEPLOYMENT=<name>` selects `deployments/<name>.json` in every script.

The stellar-cli keystore is one flat namespace shared by every project on your
machine. The dev deployment uses the short aliases `deployer`, `keeper` and
`rex1`…`rex5`; if another project generates an identity under one of those
names, it replaces yours. The scripts compare the keystore with
`deployments/testnet.json` and stop if the admin or a staked re-executor is no
longer the recorded account (a replaced keeper is only reported: it holds no
authority on-chain). Named deployments use `verity-<name>-…` aliases.

Secrets stay in your stellar-cli keystore. `pnpm dev` reads them at start-up
and passes them to each process through its environment. The only secret it
writes to disk is the session `JWT_SECRET` in `backend/.env` (gitignored), and
only if that file does not exist yet; it also creates the local database under `.pgdata/`.

### Prove it works end to end

[![Scheduled E2E Smoke Test](https://github.com/DevQwinB/Verity/actions/workflows/e2e.yml/badge.svg)](https://github.com/DevQwinB/Verity/actions/workflows/e2e.yml)

With `pnpm dev` running, in another terminal:

```bash
pnpm smoke                       # VERITY_API_PORT=4001 pnpm smoke if you changed it
```

This plays an agent, a challenger and one rogue re-executor against the live
stack and real testnet. It checks honest and dishonest deterministic work, a
challenged submission, that a relay endpoint refuses a transaction it was not
built for, honest and dishonest retrieval work, and that a re-executor who
votes wrong is slashed exactly the on-chain rate and can then withdraw. For
every verdict it checks how the contract says it was reached and verifies the
signed attestation. It never attests on a fleet re-executor's behalf — the
running agents do that.

`escrow-honest` and `escrow-dishonest` also drive
[`example-marketplace-escrow`](#gating-a-marketplaces-escrow): the challenger
account escrows 100 XLM for the agent, and `release()` must pay the agent for
honest work and refund the poster for dishonest work. They need a deployment
that records the escrow contract.

Two slower modes wait out real challenge windows:

```bash
SMOKE_SLOW=1 pnpm smoke          # also: a spot-checked retrieval verifies by default

# with fewer than a quorum online, so no consensus can form:
VERITY_REEXECUTORS="rex1 rex2" pnpm dev
SMOKE_PROFILE=underquorum pnpm smoke
```

The second proves the no-quorum paths: honest work verifies by default (and is
labelled as not replayed), contested work expires unverified, an unresolved
challenge expires with both bonds returned, and nobody is slashed in any of
them.

Smoke submissions are real on-chain records. The script only runs against a
local backend, and refuses a deployment marked public.

### Use the dashboard

Install [Freighter](https://www.freighter.app/), switch it to Testnet, connect,
and use "Fund my testnet account" on the home page. Then:

- **Submissions → New** to submit work. A deterministic example:
  input `{"n": 21}`, function body `return { doubled: input.n * 2 };`,
  claimed output `{"doubled": 42}`. Change the claimed output to anything else
  to watch the bond get slashed.
- **Re-executors → Register** to stake (the on-chain floor is 500 XLM). The
  account then shows as pending until the deployment admin approves it:
  `scripts/approve_reexecutor.sh G...`. Run your own worker from the published
  container image (see [Run a re-executor](#run-a-re-executor)) or from a
  checkout with
  `REEXECUTOR_SECRET_KEY=S... ESCROW_GATE_CONTRACT_ID=C... pnpm --filter @verity/reexecutor-agent start`
  (see `reexecutor-agent/.env.example`); work is only assigned to accounts
  whose worker is polling. At startup the worker checks its
  `ESCROW_GATE_CONTRACT_ID` and `NETWORK_PASSPHRASE` against the backend's
  `GET /v1/config` and exits if either differs.
- Open a pending submission to challenge it while its window is open.
- A re-executor can withdraw stake from its own page, but not while any of its
  votes sits on a submission that has not settled.

## Run a re-executor

Third-party operators can run a standalone re-executor worker from the
published multi-arch image (`linux/amd64`, `linux/arm64`) without cloning the
repository.

### Prerequisites

1. **Funded Stellar testnet account.** Generate or pick a keypair whose secret
   key (`S...`) the worker will sign SEP-10 challenges and `attest_replay`
   transactions with.
2. **On-chain stake.** Register and stake at or above the contract floor (500
   XLM by default) in the dashboard under **Re-executors → Register**.
3. **Admin approval.** On deployments with `reexecutor_allowlist` enabled (the
   default on testnet), the deployment admin must approve your public key
   (`scripts/approve_reexecutor.sh G...`). Until the account is both active
   (staked) and approved, the worker starts, syncs its on-chain state, logs a
   warning, and receives no assignments.
4. **Deployment endpoints.** Know the backend API URL (`BACKEND_URL`) and the
   deployment's `EscrowGate` contract ID (`ESCROW_GATE_CONTRACT_ID`, also
   published by `GET /v1/config` on the backend).

### One-command run

Write the secret key to a file readable by the container user (`node`, UID
1000) and mount it read-only via `REEXECUTOR_SECRET_KEY_FILE` so the secret
does not appear in `docker inspect`, process arguments, or Compose files:

```bash
umask 077 && printf '%s\n' 'S...' > rex.secret

docker run -d --name verity-rex --restart unless-stopped --stop-timeout 30 \
  -e BACKEND_URL=https://<verity-backend> -e ESCROW_GATE_CONTRACT_ID=C... \
  -e REEXECUTOR_SECRET_KEY_FILE=/run/secrets/rex -v $PWD/rex.secret:/run/secrets/rex:ro \
  ghcr.io/devqwinb/verity-reexecutor:<version>
```

Check `docker logs -f verity-rex` to confirm the worker logs its public key,
replay engine (`quickjs-emscripten@0.32.0 (wasm sandbox, worker-isolated)`),
and synced `stake`/`active`/`approved` status.

### Docker Compose snippet

```yaml
services:
  verity-rex:
    image: ghcr.io/devqwinb/verity-reexecutor:<version>
    restart: unless-stopped
    stop_grace_period: 30s
    environment:
      BACKEND_URL: https://<verity-backend>
      ESCROW_GATE_CONTRACT_ID: C...
      REEXECUTOR_SECRET_KEY_FILE: /run/secrets/rex
    volumes:
      - ./rex.secret:/run/secrets/rex:ro
```

### Stopping the worker

On the first `SIGTERM` or `SIGINT` (`docker stop`, `docker compose down`, Ctrl-C) the worker
starts no new assignment, stops its heartbeat, gives the assignment in progress up to 25 s to
finish, including its vote, and exits with code `0`. The log names any submission it had to
abandon; it is picked up again after a restart. A second signal exits at once with code `130`
(a repeat within half a second is ignored, since `pnpm start` forwards Ctrl-C a second time).
Allow more than 25 s for the container to stop: `docker-compose.yml` sets
`stop_grace_period: 30s`, and with `docker run` pass `--stop-timeout 30` (as above).

### One poll (`--once`)

With `--once` the worker polls for assignments once, works through them and exits, for a cron
job or a CI check. It exits `0` when there was nothing to do or every assignment was voted or
needed no vote. It exits `1` when the poll itself failed, or when any assignment failed or was
postponed for a retry (an inconclusive retrieval included). In that case its last line names
those submissions:

```text
[reexecutor GABC1234] --once: 1 assignment(s) failed or were postponed, not voted: submission #7
```

The long-running mode is unchanged: failed assignments are logged and retried with backoff.

### Health and metrics

With `METRICS_PORT` set, the worker serves two endpoints:

- `GET /healthz` answers `200` while the last successful assignment poll is less than
  `3 x POLL_INTERVAL_MS` old and `503` otherwise, with `last_poll_ok_at`, `voting_blocked_until`
  and `heartbeat_failing`. The worker does not poll again until the assignments of the last poll
  are done, nor while the contract refuses its votes, so both show as `503`.
- `GET /metrics` is Prometheus text: `verity_reexecutor_polls_total`, `_votes_total`,
  `_vote_errors_total`, `_replay_duration_seconds`, `_replay_infrastructure_errors_total`,
  `_retrieval_transient_total`, `_assignments_pending`, `_voting_blocked`,
  `_heartbeat_failures_total` and `_last_poll_success_timestamp_seconds`.

The image and `docker-compose.yml` health checks call `/healthz` when `METRICS_PORT` is set.
Docker only marks the container unhealthy; it does not restart it on that alone.

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `ESCROW_GATE_CONTRACT_ID` | *(required)* | `EscrowGate` contract address (`C...`) for the deployment. |
| `REEXECUTOR_SECRET_KEY_FILE` | *(one of `*_FILE` or `*_KEY` required)* | Path to a file containing the re-executor's Stellar secret key (`S...`); leading and trailing whitespace is trimmed. Setting both `REEXECUTOR_SECRET_KEY_FILE` and `REEXECUTOR_SECRET_KEY` fails at startup. |
| `REEXECUTOR_SECRET_KEY` | *(one of `*_FILE` or `*_KEY` required)* | Re-executor Stellar secret key (`S...`) passed directly in the environment. Prefer `REEXECUTOR_SECRET_KEY_FILE` in containers. |
| `BACKEND_URL` | `http://localhost:3001` | Base URL of the Verity backend API. |
| `SOROBAN_RPC_URL` | `https://soroban-testnet.stellar.org` | Soroban RPC URL used to read submissions and send `attest_replay` transactions. |
| `NETWORK_PASSPHRASE` | `Test SDF Network ; September 2015` | Stellar network passphrase used to verify SEP-10 challenges and sign transactions. |
| `POLL_INTERVAL_MS` | `3000` | Milliseconds between assignment polls (minimum `250`). |
| `HEARTBEAT_INTERVAL_MS` | `15000` | Milliseconds between background liveness heartbeats (`POST /v1/reexecutors/:id/heartbeat`, minimum `1000`); keep well under the backend's `REEXECUTOR_LIVENESS_S` (`60` s). |
| `RETRIEVAL_RETRY_BUDGET_S` | `120` | Seconds an unreachable retrieval target is retried before checking outbound connectivity and voting mismatch (capped at half the submission's challenge window, minimum `1`). |
| `REPLAY_CONCURRENCY` | `1` | Assignments worked on at the same time (minimum `1`). Votes are still sent one at a time. |
| `METRICS_PORT` | *(unset)* | Port for `GET /healthz` and `GET /metrics`. Nothing listens when unset. |
| `METRICS_HOST` | `127.0.0.1` | Address the health and metrics listener binds. It has no authentication. |
| `CONNECTIVITY_CHECK_URL` | `SOROBAN_RPC_URL` | Endpoint probed before blaming a retrieval target for a transient network failure; if unreachable, the worker casts no vote. |

## Writing replayable work

Work submitted to Verity must be deterministic: honest re-executors independently
reproduce the output and vote on whether it matches the claimed output hash.
Depending on the task type, replay runs either in a sandboxed WebAssembly JavaScript
runtime or as a guarded HTTP retrieval spot-check.

### Deterministic tasks

Deterministic tasks run in a sandboxed JavaScript runtime:

1. **Function body shape.** The function source must be a JavaScript function body,
   not an entire module or function declaration. It runs as `(function(input){ ... })(__input)`.
   To return an answer, use `return`.
2. **Arguments and global scope.** The input artifact is parsed as JSON and passed as
   the `input` argument. It is also available as the global `__input`.
3. **Sandbox engine.** QuickJS compiled to WebAssembly (`quickjs-emscripten`),
   executed in an isolated worker thread with an empty environment (`env: {}`) and
   a fresh runtime instance per replay.
4. **Environment and globals.** `Date` and `Math.random` are explicitly deleted
   before execution, so calling `new Date()` or `Math.random()` throws. Other `Math`
   functions remain available. Standard platform globals such as `console`,
   `setTimeout`, `fetch`, `process`, and `require` are absent (`typeof` each is
   `"undefined"`).
5. **Execution limits.**
   - Memory: 64 MiB (`64 * 1024 * 1024` bytes).
   - Stack: 128 KiB (`128 * 1024` bytes).
   - Computation: 25,000,000 WebAssembly fuel units enforced by the fuel-instrumented
     QuickJS WASM build (1 unit per WASM function entry and loop back-edge, plus 1 unit
     per 16 bytes for bulk memory operations). This meters JavaScript bytecode, native
     builtins (such as `Array.prototype.indexOf`, `join`, regexes, and typed-array
     fills), JSON parsing/serialization, and error inspection identically on every
     re-executor. Functions that exceed the fuel budget fail with
     `computation budget exceeded`, which counts as a mismatch.
   - Output size: serialized output can be at most 1,000,000 bytes.
   - Wall-clock timeout: 20 s host safety-net kill switch. The fuel budget above is sized
     to finish well inside this window even on slow hosts; the wall-clock timeout only
     trips if a host itself is genuinely broken or severely overloaded. If triggered,
     the re-executor casts no vote and retries later (`ReplayInfrastructureError`). It
     does not count as a mismatch against the submission.
6. **Failure handling.** If the function throws an exception or exceeds an engine limit
   (memory, stack, computation budget, or output size), the re-executor produces a
   32-zero-byte output hash, which never matches a legitimate claimed output hash and
   results in a mismatch vote.
7. **Return values and JSON serialization.** The return value is serialized via `JSON.stringify`:
   - A function that returns nothing (`undefined`) yields `null`.
   - `NaN` and `Infinity` serialize to `null`.
   - Object properties with `undefined` values are omitted.
   - Returning a `BigInt` throws an error and counts as a mismatch.
   - Async functions returning a `Promise` serialize to `{}`. Write synchronous code.
8. **Artifact upload limits.** Each artifact (function, input, claimed output) may be
   at most 262144 bytes (`ARTIFACT_MAX_BYTES`). The upload's request body limit follows
   that setting (its base64 length plus 4096 bytes); other request bodies cap at 1 MiB.
   Each account may upload 30 artifacts per minute (`ARTIFACT_UPLOADS_PER_MINUTE`),
   and the store holds at most 10 GiB (`ARTIFACT_MAX_TOTAL_BYTES`); uploading new
   content past that returns HTTP 507. Content already stored never counts again.
   Artifacts are **public**: `GET /v1/artifacts/:hash` needs no token, because
   anyone must be able to fetch what a verdict was computed from. Do not upload
   secrets.

### Canonical JSON and claimed outputs

9. **Hashing format.** Outputs are hashed as canonical JSON: object keys sorted
   recursively, no whitespace, `undefined`-valued object properties omitted, and
   hashed with SHA-256.
10. **Dashboard input formatting.** The dashboard "Claimed output" field parses input
    as JSON if valid; otherwise, trimmed text is treated as a JSON string and canonicalized.
    Formatting whitespace does not affect the hash: `{"doubled": 42}` and `{ "doubled":42 }`
    produce identical hashes. Numeric formatting follows `JSON.stringify` (e.g. `1.0` is `1`).
11. **Worked example.**
    - Input artifact: `{"n": 21}`
    - Function body: `return { doubled: input.n * 2 };`
    - Claimed output: `{"doubled": 42}`
    - Verification locally (from `reexecutor-agent/`):
      ```bash
      pnpm exec tsx -e '(async () => { const { runDeterministicFunction } = await import("./src/sandbox/runner.ts"); console.log(await runDeterministicFunction("return { doubled: input.n * 2 };", { n: 21 })); process.exit(0); })()'
      ```
      This evaluates the function and outputs `output: { doubled: 42 }` along with its
      canonical `outputHash`.

### Retrieval tasks

12. **Spec format.** The input artifact must be JSON conforming to `{"url": "...", "pointer"?: "/..."}`.
    Invalid JSON or a missing string `url` counts as a mismatch.
13. **HTTP request rules.** The re-executor issues a single `GET` request with
    `accept: application/json, text/plain;q=0.9, */*;q=0.1` and
    `user-agent: Verity-Reexecutor/1 (+https://github.com/DevQwinB/Verity)`, and no
    credentials, auth headers, or cookies. URLs containing embedded credentials
    (`user:pass@`) are rejected as a mismatch before any request is sent. The endpoint must
    be publicly accessible without authentication. Only `http:` and `https:` schemes are
    supported. The URL must resolve to a public IP address under the same non-public range
    guard used for [Webhooks](#webhooks) (`reexecutor-agent/src/sandbox/address.ts`):
    private, loopback, link-local, multicast, documentation and reserved ranges — plus IPv6
    forms that wrap IPv4 addresses — are rejected, and the request connects directly to the
    validated IP.
14. **Redirects, response codes, and encodings.** When the host has several addresses, all of them are
    checked and tried in turn, IPv4 first, while the connection itself fails (refused, unreachable or
    timed out). Once an address accepts the connection its answer is final. If the worker has no route
    to any of the addresses (for example an IPv6-only target on an IPv4-only host), that is a fault of
    this host: it casts no vote. Redirects are not followed; HTTP 3xx status codes
    are treated as a mismatch. Definitive 4xx statuses (for example 404 or 410) and other
    non-2xx responses are also mismatches. Statuses 401, 403, 408, 429, 451 and anything
    from 500 up, DNS failures, timeouts, and network errors are treated as transient: the worker retries for up to `min(RETRIEVAL_RETRY_BUDGET_S, challenge window / 2)`
    seconds (default `RETRIEVAL_RETRY_BUDGET_S` is 120 s), verifies its own network
    connectivity (via `CONNECTIVITY_CHECK_URL`, defaulting to `SOROBAN_RPC_URL`), and requires proof of public internet access (via `INTERNET_CHECK_URL`, defaulting to Horizon) if the connectivity probe resolves to a private address, only voting mismatch if public internet access is proven. Each HTTP request
    times out after 10 s of silence or 30 s overall, and response bodies are capped at 1,000,000 decompressed bytes.
    On a 2xx response, `Content-Encoding: gzip`, `x-gzip`, `deflate` and `br` are decompressed, and
    any other non-identity encoding, or a body that fails to decompress, is a mismatch. The status of a
    non-2xx response decides on its own, whatever its encoding. Bodies are always decoded as UTF-8,
    with one leading byte-order mark (BOM) removed; the `charset` parameter is ignored.
    A failed assignment is retried with exponential backoff and jitter (twice the poll interval,
    doubling up to 60 s), never past the time left to vote. A longer `Retry-After` on a 429 or 503
    is honoured, but an attempt still runs when the retry budget ends, before any mismatch vote.
    Assignments whose deadline is closest run first.
15. **JSON pointers.** If the response body is JSON, an optional RFC 6901 pointer (e.g. `/data/0/price`)
    selects the targeted value (`~1` escapes `/`, `~0` escapes `~`). The pointer must start
    with `/`; an empty pointer `""` selects the entire document. A pointer that fails to resolve
    or is specified on non-JSON content is a mismatch. If no pointer is specified, the full parsed
    JSON body is used; if the body is not JSON, the raw response text string is used.
16. **Text whitespace caveat.** The dashboard trims plain-text claimed output, whereas a
    re-executor checks the raw untrimmed response body when no pointer is specified. An endpoint
    returning text ending with a newline will not match trimmed text; prefer JSON responses
    with a JSON pointer. In addition, endpoints whose content changes between the submission
    and re-execution will produce a mismatch.

## Contracts

```bash
pnpm test:contracts                # cargo test in contracts/
```

`EscrowGate` has no upgrade entrypoint: a contract change means a new
deployment (`scripts/deploy_testnet.sh --force`), a new contract ID in
`deployments/<name>.json`, and re-staking re-executors. Each contract is
configured by its constructor in the same transaction that deploys it. If the
interface changes, regenerate the TypeScript bindings under
`backend/src/chain/generated/` with `scripts/generate_bindings.sh`.

Each release wasm carries the contract's name and version from its crate's
`Cargo.toml` (`verity_contract`, `verity_version`) and a `Description`, as
contract metadata. Metadata is not part of the interface, so it leaves the
bindings unchanged. To read it back:

```bash
stellar contract info meta --wasm contracts/target/wasm32v1-none/release/escrow_gate.wasm
```

The admin (the deploying account, until it hands the role on) can change the
configuration future submissions use, and decides which staked accounts may
vote while `reexecutor_allowlist` is on. It cannot set, change or override a
verdict.

The admin role moves in two steps. The admin calls `propose_admin` with the new
address, and that address calls `accept_admin`. Nothing changes until it
accepts, so a mistyped address cannot take the role. ZkVerifierRegistry has the
same two calls.

Forfeited agent bonds and slashed stake are paid to the treasury. It starts as
the admin, the admin changes it with `set_treasury`, and it does not move when
the admin role does. It has to be an account that can receive the bond asset:
a settlement that cannot pay it fails. See
[docs/DEPLOY.md](docs/DEPLOY.md) for the commands.

### Gating a marketplace's escrow

`example-marketplace-escrow` is the reference for a marketplace that holds a
bounty and pays it only on Verity's verdict. `scripts/deploy_testnet.sh`
deploys it next to `EscrowGate` and records
`example_marketplace_escrow_contract_id`; no real marketplace is integrated.
Each escrow names its own SEP-41 token, so a bounty can be held in USDC while EscrowGate
keeps taking bonds in its own asset:

1. The poster calls
   `create_escrow(poster, payee, token, amount, escrow_value, input_hash, deadline)`.
   `token` and `amount` are the payment: for 250 USDC, the USDC asset contract
   and `2_500_000_000` (a classic asset has seven decimals). `escrow_value` is
   not a payment. It is the value the payee must declare to EscrowGate for this
   job, in the gate's bond asset, and the gate sizes the agent's bond, a
   challenger's bond and the challenge window from it. Nothing converts one
   into the other. The poster chooses both, so no price oracle is involved.
   `input_hash` is optional. Set to the `input_hash` an EscrowGate submission
   records for the input the work must be done on, it pins that input: `release()` refuses a submission whose
   `input_hash` differs (`EscrowInputMismatch`), even one that verified.
   `None` accepts any input, for a poster who does not know it in advance.
2. The payee reads the escrow with `get_escrow(escrow_id)` and submits to
   EscrowGate with the escrow's `escrow_value`, and with `escrow_ref` set to
   what the marketplace's read-only `escrow_ref(escrow_id)` returns: 32 bytes,
   the SHA-256 of the marketplace's own address and the escrow id, so it names
   this escrow of this marketplace and no other. Its bond is posted in the
   gate's asset, not in USDC. Through this API, send those 32 bytes as 64 hex
   characters in `escrow_ref` (in the dashboard, the escrow reference field).
   A reference in that 32-byte hex form is committed as it is; any other string
   is committed as its SHA-256, which `release()` will not match.
3. Once there is a verdict, anyone calls `release(escrow_id, submission_id)`.
   It refuses a submission by another agent, for another escrow, declaring
   another `escrow_value`, or on another input than a pinned one. `verified` pays the `amount` of `token` to the payee;
   `slashed` and `expired_unverified` return it to the poster.

`deadline` is a ledger timestamp and must be in the future. `release()` keeps
working after it. If the payee never delivers, the poster can call
`refund_expired(escrow_id)` once the deadline plus a two-challenge-window grace
period has passed: the grace period keeps work already under verification at
the deadline from being cut off. A refund is final, and a later `release()` is
a no-op.

**Trustlines.** A classic asset's contract cannot pay an account that has no
trustline to the asset. If the payee has no USDC trustline, `release` fails as a
whole: nothing is paid, the escrow stays unreleased, and the same call works once
the trustline exists. The same holds for the poster on a refund.

The example accepts any token contract. A marketplace that promises payment in a
particular asset should check `token` against the assets it supports, and a payee
should check it before taking the work.

### Using a verified valuation

`example-price-consumer` is the reference for a contract that uses a verified
value, here a toy lending pool's price of a collateral asset. No script deploys
it. It is deployed with an EscrowGate v2 address and the image ID of the
reviewed valuation program. Anyone can call `post_price(submission_id, output)`,
and it stores the price only if the submission is finalized as `Verified`, named
that program, and claimed exactly the SHA-256 of `output`. So an inflated claim
that was challenged and slashed can never be posted. With `require_checked` it
also refuses a `WindowElapsed` verdict, which nobody checked. A price's `as_of`
is when its submission was made, by the ledger clock, not the age of the trade
data, and an older one never replaces a newer one.

**What is proven.** A proof covers the calculation: this program, run on the
committed input, gives this output. It does not cover whether the trades and the
NAV in that input are genuine, and nothing in the example checks them. The story
is an illustrative reconstruction of the February 2026 YieldBlox
price-manipulation loss, not a claim that Verity would have stopped that attack,
which hit an oracle rather than a paid agent.

## TypeScript SDK

`packages/sdk` (`@verity/sdk`) wraps the flow below for integrators:
`VerityClient` (SEP-10 login, artifact upload, build, sign and relay, waiting
for the verdict and the attestation), `verifyAttestation`, `verifyWebhook`,
`canonicalJson` and `canonicalHash`. It is part of this workspace and is not
published to npm:

```bash
pnpm --filter @verity/sdk build
```

Before signing, the client checks that a login challenge cannot be executed and
that a submission transaction is the `submit()` call you asked for. Pass
`networkPassphrase` and `escrowGateContractId` from your deployment record so
the API does not choose them, and give `verifyAttestation` a signer you got the
same way.

A submission's `resolution_method` and an attestation claim's are typed as
`ResolutionMethod` (`"reexecution_consensus" | "window_elapsed" | "zk_proof"`),
so a `switch` over it can be exhaustive. `window_elapsed` means the challenge
window closed without a bonded consensus: the work was not replayed to quorum.

With `pnpm dev` running, this submits deterministic work with a funded testnet
account, waits for the verdict and verifies the attestation. It sends a real
testnet transaction and locks a real bond:

```bash
AGENT_SECRET_KEY=S... pnpm --filter @verity/sdk exec tsx examples/submit.ts
```

`client.getProof(id)` reads a submission's proof record without logging in. It
returns `{ kind: "none", reason }` when no proof is stored (every submission on
EscrowGate v1), or `{ kind: "recorded", proofSystem, verifierContract, txHash,
verifiedOnchain, provingTimeMs, cost, createdAt }`, and throws on any other
response. It reports the record; it does not re-verify the proof. This example
needs no key and sends no transaction. It prints the verdict, its resolution
method and the proof record with stellar.expert links, and exits `1` when the
verdict credits `zk_proof` but no record says the proof was verified on-chain:

```bash
SUBMISSION_ID=<uuid> pnpm --filter @verity/sdk exec tsx examples/proof.ts
```

## Integrations

- [Verify-then-pay for x402 APIs](examples/x402-verified-api/): sell an answer
  over x402, bond it on Verity, and let the buyer check the verdict. It does not
  hold the buyer's money.
- [Held x402 payments](examples/x402-held-payment/): keep the payment in escrow
  until the verdict, and refund it if the answer is slashed.

## API

SEP-10 JWT auth (`GET /auth?account=G…`, sign, `POST /auth`). Every
state-changing call is build → sign → relay: the backend returns unsigned
XDR, the caller signs with their own key, and posts it back. The backend
never holds a user's key, and a relay endpoint forwards only the EscrowGate
call it was built for.

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /auth?account=G…` | — | SEP-10 challenge: `{ transaction, network_passphrase }` |
| `POST /auth` | — | signed challenge in, `{ token }` out (400 `{ error }` on failure, 503 if the account cannot be read from the RPC) |
| `GET /auth/contract?account=C…` | — | SEP-45 challenge for a contract account: `{ authorization_entries, network_passphrase }` |
| `POST /auth/contract` | — | signed entries in (JSON or form), `{ token }` out |
| `GET /health`, `/health/live` | — | readiness (DB, RPC, RPC network matches `NETWORK_PASSPHRASE`, indexer) / liveness |
| `GET /v1/config` | — | the contract's live rules |
| `POST /v1/artifacts` | Bearer | upload a content-addressed artifact |
| `GET /v1/artifacts/:hash` | — | public by design; 400 for a malformed hash, 404 if unknown |
| `POST /v1/submissions` | Bearer | build `submit()` → unsigned XDR (idempotent, see below) |
| `POST /v1/submissions/:id/relay` | Bearer | relay the signed XDR (403 unless you are the submitting agent) |
| `GET /v1/submissions[/:id]` | — | status, replays, spot-checks, challenge; the detail route adds `payouts` |
| `GET /v1/submissions/:id/attestation` | — | signed record of a settled verdict |
| `POST /v1/submissions/:id/challenge` | Bearer | build `open_challenge()` → unsigned XDR |
| `POST /v1/submissions/:id/challenge/relay` | Bearer | |
| `GET /v1/submissions/:id/proof` | — | always "not available" in Phase 1 |
| `POST /v1/reexecutors` | Bearer | build `register_reexecutor()` → unsigned XDR |
| `POST /v1/reexecutors/:id/withdraw` | Bearer | build `withdraw_stake()` → unsigned XDR (403 unless yours) |
| `POST /v1/reexecutors/:id/relay` | Bearer | relay a signed stake or withdrawal (403 unless yours) |
| `POST /v1/reexecutors/:id/heartbeat` | Bearer | marks a worker online without fetching work (204; 403 unless yours) |
| `POST /v1/reexecutors/sync` | Bearer | mirror existing on-chain stake |
| `GET /v1/reexecutors[/:id]` | — | stake, standing, record; the list is paginated (`?limit=&offset=`, default 50, max 200, total in `x-total-count`) |
| `GET /v1/reexecutors/:id/assignments` | Bearer | work queue (403 for another account's id) |
| `GET /v1/challenges` | — | Filters: `resolved`, `resolution` (`upheld`, `rejected`, `expired`), `resolution_method` (`reexecution_consensus`, `zk_proof`, `manual_review`) |
| `GET /v1/taxonomy` | — | |
| `GET /v1/reports/verification-rates` | — | |
| `POST /v1/marketplaces` | Bearer | 201 on creation, 200 on rename; 400 for a name that is blank after trimming or over 100 characters |
| `POST /v1/marketplaces/:id/webhooks` | Bearer | 400 for an unknown event name; 403 for another account's marketplace |
| `GET /v1/marketplaces/:id/webhooks` | Bearer | your subscriptions, without `secret`; 403 for another account's marketplace |
| `PATCH /v1/marketplaces/:id/webhooks/:webhookId` | Bearer | `{"active": boolean}`; 403 for another account's marketplace, 404 for an unknown webhook |
| `DELETE /v1/marketplaces/:id/webhooks/:webhookId` | Bearer | removes subscription and its delivery history, freeing a slot; 204 on success, 403 for another account's marketplace, 404 for an unknown webhook |

### Authentication and token lifetime

`GET /auth?account=G…` returns a SEP-10 challenge transaction (valid for
300 seconds) plus `network_passphrase`; sign it and `POST /auth` with
`{ transaction }` to get `{ token }`.

For an account that exists on the ledger, the signatures on the challenge must
add up to its medium threshold using its on-chain ed25519 signers (at least 1
when the threshold is 0), so a revoked master key (weight 0) cannot sign in and
a multisig account signs in with enough of its signers. An account that does
not exist yet is verified against its own master key. Failing either is 400
`{ error }`. If the Soroban RPC cannot be read, the answer is 503 `{ error }`
and no token is issued.

Send `Authorization: Bearer <token>`
on the routes marked above. The JWT lasts
**1 hour** and carries the account as `sub`; a missing header is 401
`{ "error": "missing bearer token" }` and a bad or expired token 401
`{ "error": "invalid or expired token" }`.
`GET /.well-known/stellar.toml` advertises the auth endpoint and signing key.
`GET /auth`, `POST /auth`, and `OPTIONS /auth` send `Access-Control-Allow-Origin: *`
so browser wallets can complete SEP-10 directly from third-party origins.

Only `GET /auth` and `POST /v1/submissions` return `network_passphrase`.
The other build endpoints do not: `POST /v1/submissions/:id/challenge`
returns 201 `{ unsigned_transaction_xdr }` alone, and `POST /v1/reexecutors`
/ `…/withdraw` return the unsigned XDR with the re-executor row — when
signing those, take the passphrase from `GET /v1/config`, a submission
response, or your own configuration.

### Contract accounts (SEP-45)

A smart wallet (`C…` address) can be an agent or a challenger. This is off
until `WEB_AUTH_CONTRACT_ID` names a deployed
[SEP-45 web-auth contract](https://github.com/stellar/sep45-reference/tree/main/contracts/web_auth);
the server's SEP-10 key must be an account that exists on the network.

**Sign in.** `GET /auth/contract?account=C…` returns two authorization entries
for `web_auth_verify`: the server's, already signed, and yours. Sign yours the
way your account signs any Soroban authorization, with an expiration no later
than the server entry's, and `POST /auth/contract` with
`{ authorization_entries }`. The backend simulates the call with authorization
enforced, so your account's own `__check_auth` decides. A challenge works once.
The token is the same JWT, with `sub` set to the `C…` address.
`client_domain` is not supported.

**Submit and challenge.** A contract account cannot pay fees, so send
`fee_source`, a funded `G…` account of yours or of a sponsor you use, with
`POST /v1/submissions` and `POST /v1/submissions/:id/challenge`. The backend's
own keeper account is refused. Then, with the returned `unsigned_transaction_xdr`:

1. sign the contract account's authorization entry (`authorizeEntry` in the
   Stellar SDK);
2. simulate again (`server.prepareTransaction`), so the fee and footprint cover
   your account's signature check;
3. have `fee_source` sign the transaction, and post it to the relay endpoint.

The relay accepts only the call it built, carrying one authorization entry, that
of the signed-in account. The bond is paid from the contract account's balance.
Running a re-executor still needs a `G…` account.

### Errors

Every error body is `{ "error": "<message>" }`, with one addition:

| Status | When | Body |
|---|---|---|
| 400 | request validation | `{ "error": "<path>: <message>; …" }` (one entry per invalid field) |
| 400/403/404 | hand-written route checks | `{ "error": … }` — e.g. 404 `{ "error": "not found" }`, 403 `{ "error": "forbidden" }` on the ownership checks above |
| 400/403/422/502/503/504 | relay checks | `{ "error": … }` |
| 413 | artifact over `ARTIFACT_MAX_BYTES` (default 262144), or a request body over its limit: 1 MiB, and for `POST /v1/artifacts` the base64 length of `ARTIFACT_MAX_BYTES` plus 4096 bytes | `{ "error": … }` |
| 507 | artifact store is full (`ARTIFACT_MAX_TOTAL_BYTES`) | `{ "error": … }` |
| 422 | the contract rejected the transaction | `{ "error": "EscrowGate rejected the transaction: <ErrorName>", "contract_error": "<ErrorName>" }` |
| 500 | anything unexpected | `{ "error": "internal error" }` |

`contract_error` appears **only** on that contract-rejection path; the 422
the relayer produces for a network rejection carries `error` alone.

### Rate limiting

Two limits apply to every request, and a request must stay under both:

- `RATE_LIMIT_PER_MINUTE` requests per minute (default 300) per **client
  address**. Every account a client signs in as draws from that same address
  budget, so minting identities does not multiply it.
- `RATE_LIMIT_PER_MINUTE` requests per minute per **authenticated account**,
  on top of the address budget. Unauthenticated requests, and requests with
  an invalid token, skip this one.

Sign-in has its own, much lower per-address budget:
`AUTH_REQUESTS_PER_MINUTE` (default 20) covers `GET /auth` and `POST /auth`
together. `POST /v1/artifacts` additionally allows only
`ARTIFACT_UPLOADS_PER_MINUTE` uploads per minute per account **and** per
client address. `/health*` is exempt.

The client address comes from `X-Forwarded-For` only when `TRUST_PROXY=true`.
The dashboard's server proxies every visitor, so behind it the backend must
trust the proxy; otherwise all visitors share one budget.

### Idempotency of `POST /v1/submissions`

`idempotency_key` is required and scoped to the authenticated account. Retries
are safe — a wallet prompt can be dismissed or a tab closed between build and
relay:

| Case | Response |
|---|---|
| key used by a *different* account | keys are scoped to the authenticated account; another account may reuse the same key independently (201 with its own draft) |
| same account, submission already on-chain, same fields | 200 `{ submission, unsigned_transaction_xdr: null, network_passphrase }` — nothing to sign |
| same account, relayed transaction already landed, same fields | 200 `{ submission, unsigned_transaction_xdr: null, network_passphrase }` — nothing to sign; the indexer attaches `chain_submission_id` |
| same account, submission already on-chain or already landed, any field changed | 409 `{ "error": "idempotency_key was already used for a different submission (<fields> differ). …" }` — the earlier submission is unchanged; send the new one with a new key |
| same account, draft relayed and possibly still landing (within the 5.5-minute validity window) | 409 `{ "error": "An earlier attempt for this idempotency_key was already sent to the network and may still confirm. Retry in a few minutes; it will resolve to that submission if it lands." }` — retry after a few minutes |
| same account, draft never relayed, or earlier relay failed or expired | draft updated, fresh transaction built; 200 `{ submission, unsigned_transaction_xdr, network_passphrase }` |
| new key for this account | 201 with the same three fields |

Unsigned drafts older than `DRAFT_TTL_S` (default 3600 s) are purged by the
scheduler. In the rare race where a concurrent request for the same account
collides with a draft that is purged between insert and re-read, the endpoint
returns 409 `{ "error": "idempotency_key is already in use" }`.

See [Webhooks](#webhooks) for registration, payloads and signature verification.

### Webhooks

Webhooks notify the marketplace associated with the account that submitted the
work. `POST /v1/submissions` finds or creates this marketplace for the
authenticated submitting Stellar account. Alternatively,
`POST /v1/marketplaces` (bearer token; `{"name":"My marketplace"}`) creates
or renames that account's marketplace (1–100 characters, trimmed).

Register a subscription with
`POST /v1/marketplaces/:id/webhooks`, using a bearer token belonging to that
marketplace's Stellar account:

```json
{
  "url": "https://example.org/verity-webhook",
  "secret": "replace-with-a-long-random-secret",
  "events": ["submission.verified", "submission.slashed", "submission.expired_unverified", "submission.disputed"]
}
```

The request requires a valid URL of at most 2048 characters, a `secret` of 8
to 256 characters, and a non-empty `events` array drawn from `submission.verified`,
`submission.slashed`, `submission.expired_unverified` and `submission.disputed`; any other name is rejected
with HTTP 400 and duplicates are stored once. The marketplace ID is a UUID;
only its own account may register a webhook (otherwise HTTP 403). A
successful registration returns the subscription row with HTTP 201. A
marketplace can hold at most 10 subscriptions (HTTP 409 beyond that);
delete an existing subscription to free a slot (deactivating one does not).
The URL must resolve to a public address: private, loopback, link-local,
multicast, documentation and reserved ranges (and IPv6 forms that wrap IPv4
addresses) are refused with HTTP 400, both at registration and again at every
delivery, which connects to the address it just checked.

`GET /v1/marketplaces/:id/webhooks` lists the marketplace's subscriptions
(`id`, `url`, `events`, `active`, `created_at`; the `secret` is never
returned). `PATCH /v1/marketplaces/:id/webhooks/:webhookId` with
`{"active": false}` stops deliveries to a subscription and `{"active": true}`
resumes them; it returns the updated subscription, or HTTP 404 if that
webhook does not exist on this marketplace. `DELETE /v1/marketplaces/:id/webhooks/:webhookId`
permanently removes a subscription, cascades and deletes its delivery history,
and frees its slot (returning HTTP 204, or HTTP 404 if not found). All require
the marketplace's own account (otherwise HTTP 403).

| Event | When emitted | `data` |
| --- | --- | --- |
| `submission.verified` | First transition into the `verified` terminal status | `submission_id`, `chain_submission_id`, `escrow_ref`, `status: "verified"`, `resolution_method`, `tx_hash` |
| `submission.slashed` | First transition into the `slashed` terminal status | `submission_id`, `chain_submission_id`, `escrow_ref`, `status: "slashed"`, `resolution_method`, `tx_hash` |
| `submission.expired_unverified` | First transition into the `expired_unverified` terminal status | `submission_id`, `chain_submission_id`, `escrow_ref`, `status: "expired_unverified"`, `resolution_method`, `tx_hash` |
| `submission.disputed` | When a new on-chain challenge is first recorded | `submission_id`, `status: "disputed"`, `tx_hash` |

The `submission_id` is Verity's submission **UUID**, `chain_submission_id` is its numeric on-chain submission ID (or `null`), and `escrow_ref` is the caller's escrow reference. `tx_hash` is the relevant finalize/resolve or challenge transaction hash and can be `null` if a terminal verdict is first observed by reconciliation. The verdict's `resolution_method` (`reexecution_consensus`, `window_elapsed`, `zk_proof`) is stored and included directly in the payload, so a `submission.verified` that came from a window expiring without consensus can be told apart without another request.

Each delivery is an HTTP `POST` with `content-type: application/json` and
three headers (`x-verity-delivery`, `x-verity-timestamp`, `x-verity-signature`), containing the UTF-8 JSON serialization
`JSON.stringify({ event: eventType, data: payload })`. For example, this is
only a **shape example**; the identifiers below are placeholders:

```json
{
  "event": "submission.verified",
  "data": {
    "submission_id": "<verity-submission-uuid>",
    "chain_submission_id": "7",
    "escrow_ref": "order-1234",
    "status": "verified",
    "resolution_method": "reexecution_consensus",
    "tx_hash": null
  }
}
```

`x-verity-delivery` is the delivery UUID and `x-verity-timestamp` is the Unix
time, in whole seconds, when the request was sent. `x-verity-signature` is the
**lowercase hexadecimal HMAC-SHA256** digest using the registration `secret` as
the key over the string `${timestamp}.${deliveryId}.${rawBody}`, where
`rawBody` is the **exact raw request body**. Verify before parsing JSON:
re-serializing a parsed object may change the signed bytes. Reject deliveries
whose timestamp is outside a tolerance window (for example 5 minutes) to stop
replays, and use the delivery id to deduplicate. A valid HMAC shows that a
holder of the shared secret authenticated these bytes; it does not prove the
verdict or other payload data is correct. Any holder of the secret can
generate signatures.

This minimal receiver uses `verifyWebhook` from the
[TypeScript SDK](#typescript-sdk), which checks the headers, the timestamp and
the signature before parsing. Save it inside `packages/sdk` (or in a workspace
package that depends on `@verity/sdk`) after building the SDK:

```js
import { createServer } from "node:http";
import { verifyWebhook } from "@verity/sdk";

const secret = process.env.VERITY_WEBHOOK_SECRET;
if (!secret || secret.length < 8) throw new Error("Set VERITY_WEBHOOK_SECRET");

createServer(async (req, res) => {
  if (req.method !== "POST") {
    res.writeHead(405).end();
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const rawBody = Buffer.concat(chunks);

  let message;
  try {
    message = verifyWebhook({ rawBody, headers: req.headers, secret, toleranceS: 300 });
  } catch {
    res.writeHead(401).end();
    return;
  }
  console.log(message.deliveryId, message.event, message.data);
  res.writeHead(204).end();
}).listen(8080);
```

Without the SDK, compare `x-verity-signature` in constant time with the
HMAC-SHA256 of `${timestamp}.${deliveryId}.` followed by the raw body, and
reject timestamps outside your tolerance.

**URL rule: public addresses only.** Use a publicly reachable `http:` or
`https:` receiver URL whose host resolves. At registration, an unresolvable
host or an address rejected by `assertPublicHttpUrl` returns HTTP 400.
As stated above, the guard (`backend/src/modules/webhooks/url-guard.ts`,
shared in lockstep with `reexecutor-agent/src/sandbox/address.ts` for
retrieval tasks) rejects all non-public IPv4 ranges (`0.0.0.0/8`,
`10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`,
`172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.88.99.0/24`,
`192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`,
`224.0.0.0/4`, `240.0.0.0/4`), non-public IPv6 ranges (`::/128`, `::1/128`,
`100::/64`, `2001:db8::/32`, `fc00::/7`, `fe80::/10`, `fec0::/10`,
`ff00::/8`), deprecated IPv4-compatible IPv6 addresses (`::/96`), and
IPv4-mapped (`::ffff:0:0/96`), NAT64 (`64:ff9b::/96`) and 6to4 (`2002::/16`)
addresses whose embedded IPv4 address is non-public.
The address check runs both at registration and immediately before delivery,
and the delivery connects directly to the checked address.
Redirects are not followed: any redirect fails the delivery.
An application-level address check is not network isolation: operators should
also enforce outbound egress filtering on the host for the backend and
re-executor workers.

**Delivery is best-effort, with retries.** A delivery times out after 5
seconds and counts as delivered only on HTTP 2xx. Timeouts, transport errors,
5xx, 408 and 429 are retried up to 8 attempts in total, waiting 1, 2, 4, 8, 16,
32 and then 64 minutes between them (about two hours); other 4xx answers and
redirects are final. Every attempt keeps the same `x-verity-delivery` id, is
signed with a fresh timestamp, and re-runs the address check. Inactive
subscriptions are not retried. Retries run on the backend's workers
(`RUN_WORKERS`); a delivery that was still `pending` when the process exited is
picked up once it is 5 minutes old. The backend records attempts internally but
provides no delivery-history API. Sending happens after the verdict is recorded
and never blocks it. No delivery to a receiver is guaranteed.


### Verify an attestation

Fetch `GET /v1/submissions/:id/attestation` using Verity's submission UUID,
not the on-chain submission ID. Replace the example UUID below with a real
settled submission from your backend:

```bash
curl --fail-with-body http://localhost:3001/v1/submissions/00000000-0000-0000-0000-000000000000/attestation
```

A non-UUID ID returns HTTP 400. HTTP 404 means no attestation exists yet:
it is issued in the settlement pass after a terminal verdict and release of
indexed attestation locks, not immediately on finalisation.

The response contains `payload`, `canonical`, `signature`,
`signature_algorithm`, `signer`, `delivered_to` and `issued_at`:

- `canonical` is the exact UTF-8 string that was signed: canonical JSON of
  `payload`, with object keys sorted recursively and no whitespace. The API
  recomputes it from the stored payload. Verify these bytes directly and
  confirm that the response `payload` canonicalizes to the same string;
  verifying the signature on `canonical` alone does **not** authenticate
  a separately modified `payload`.
- `signature` is the base64-encoded raw 64-byte ed25519 signature;
  `signature_algorithm` is `"ed25519"`.
- `signer` is the attestation signing key's Stellar G-address, also recorded as
  `payload.attestor.stellar_account`. It is the keeper unless the operator set
  `ATTESTATION_SIGNING_SECRET`, in which case it is that separate key. Pin it to
  the key your deployment operator publishes: `attestation_public_key` in your
  trusted `deployments/<name>.json` (the keeper key when no separate key is set;
  records written before this field have only `keeper_public_key`). The running
  deployment also publishes the key it signs with now, as
  `attestation_signing_key` in `GET /v1/config` and
  `VERITY_ATTESTATION_SIGNING_KEY` in `/.well-known/stellar.toml`. Fetch these
  over HTTPS from the operator's domain to cross-check the record. If the signing
  key rotates, **independently** verify the replacement public key with your
  deployment operator and explicitly pin it with
  `TRUSTED_ATTESTATION_PUBLIC_KEY` (or `TRUSTED_KEEPER_PUBLIC_KEY`) for new
  attestations. Keep the old pin for historical records: the deployment JSON may
  retain the original key.
  Never derive a trusted key from this unverified response.
- `delivered_to` is `null`: the record is signed and served by the API,
  with nothing pushed to Stellar 8004 or any other registry.

The signed `verity.attestation.v2` payload identifies the network and
EscrowGate contract, attestor, subject (agent, escrow reference, Verity UUID
and chain submission ID), claim (task type, verdict, resolution method and
indexed attestations), submit/finalise transaction hashes and `issued_at`.
Each claim attestation contains `reexecutor`, `matched` and `tx_hash`.
Verdicts are `verified`, `slashed` or `expired_unverified`.
`payload.issued_at` is inside the signed bytes; the response-level
`issued_at` is the database export time and is **not** signed.

From the repository root after `pnpm install`, run this Node.js example. It
uses `verifyAttestation` from the [TypeScript SDK](#typescript-sdk), so it
builds the SDK and runs inside `packages/sdk`.
Set `SUBMISSION_ID` to a real settled UUID. `API` defaults to the local
backend; `DEPLOYMENT` selects the trusted deployment file (default `testnet`).
If your signing key rotated, first verify its **new** G-address through a
separately authenticated operator/deployment channel, then run the example
with `TRUSTED_ATTESTATION_PUBLIC_KEY=G...` to explicitly trust it. Do not set the
override to `att.signer` or copy the response value before verifying its
provenance. An old attestation must still be checked against its old key.
Select the **trusted deployment configuration for the specific submission**,
not one supplied by an untrusted API. A valid signature alone does not
prove that the attestation concerns the UUID or contract you requested.

```bash
pnpm --filter @verity/sdk build
cd packages/sdk
SUBMISSION_ID=00000000-0000-0000-0000-000000000000 node --input-type=module <<'JS'
import { readFileSync } from "node:fs";
import { verifyAttestation } from "@verity/sdk";

const API = process.env.API ?? "http://localhost:3001";
const id = process.env.SUBMISSION_ID;
if (!id) throw new Error("Set SUBMISSION_ID to a settled Verity submission UUID");
const deployment = JSON.parse(readFileSync(
  `../../deployments/${process.env.DEPLOYMENT ?? "testnet"}.json`, "utf8"
));
const response = await fetch(`${API}/v1/submissions/${encodeURIComponent(id)}/attestation`);
if (!response.ok) throw new Error(`Attestation HTTP ${response.status}: ${await response.text()}`);
const att = await response.json();

const payload = verifyAttestation(att, {
  trustedSigner:
    process.env.TRUSTED_ATTESTATION_PUBLIC_KEY ??
    process.env.TRUSTED_KEEPER_PUBLIC_KEY ??
    deployment.attestation_public_key ??
    deployment.keeper_public_key,
  networkPassphrase: deployment.network_passphrase,
  escrowGateContractId: deployment.escrow_gate_contract_id,
  submissionId: id,
});

console.log("Signature valid; signer, submission and deployment context verified:", payload.claim?.verdict);
JS
```

Without the SDK, check all of the following. `signature_algorithm` is
`ed25519`; `signer` equals your trusted key and
`payload.attestor.stellar_account`; the canonical JSON of `payload` equals
`canonical`; the signature verifies over the UTF-8 bytes of `canonical` with
your trusted key; and `schema` is `verity.attestation.v2`, with
`subject.submission_id`, `network_passphrase` and `escrow_gate_contract_id`
matching the request and your deployment record.

A valid signature shows that Verity's attestation key attested to these verdict
record bytes; it is not a cryptographic proof of correctness. Check the
signed record's `finalize_tx_hash` and the contract for the verdict itself:
the contract is the authority. `claim.attestations` contains only votes the
backend indexed as `confirmed_onchain`, ordered by transaction hash. If the
indexer is missing votes, settlement waits up to 600 seconds, then may issue
the record with incomplete evidence. Read the on-chain submission for the
full tally.

## Known limits

- **Testnet only. Contracts are unaudited.** See [`docs/MAINNET.md`](docs/MAINNET.md)
  for the mainnet readiness checklist and every current blocker.
- **What "verified" covers.** The input and claimed-output hashes are
  committed on-chain; the function is stored by hash but not committed. A
  verdict means "consistent with the artifacts the agent declared".
- **No real marketplace is integrated.** `example-marketplace-escrow` is a
  reference that `deploy_testnet.sh` deploys and the `escrow-honest` and
  `escrow-dishonest` smoke scenarios drive: XLM escrowed, then paid to the
  agent on `verified` or returned to the poster on `slashed`, with both
  balances checked. That shows the pattern, not real use. The committed
  `deployments/testnet.json` predates it and records no escrow, so those two
  scenarios need a new deployment. `escrow_value` is still declared by the
  agent.
- **Voter set.** Stake is free on testnet, so an open voter set could be
  captured at no cost. Deployments here run with `reexecutor_allowlist` on:
  the admin approves which staked accounts may vote.
- **Sandbox limits.** Replay limits and constraints are detailed in
  [Writing replayable work](#writing-replayable-work). Computation is metered
  deterministically at the WebAssembly level (covering both JS bytecode and
  native builtins), so exceeding an engine limit or throwing produces a
  mismatch vote on every re-executor. The 20 s wall-clock kill switch remains
  only as a safety net for a genuinely broken or overloaded host (which casts
  no vote and retries).
- **Assignment** is deterministic and auditable but uniform, not
  stake-weighted. It only picks re-executors whose worker is online, and asks
  another when one goes quiet.
- **Stellar 8004.** Verdicts are stored as signed attestation payloads and
  served by the API; they are not pushed to an 8004 registry, whose ingestion
  schema is not published.
- **False-accept rate** needs a manual audit sample and is reported as `null`.
- **One backend instance** runs the indexer and keeper; artifacts are on its
  local disk; webhook retries stop after 8 attempts, about two hours.
- **Containers.** CI builds the three images, and its `compose-up` job starts
  Postgres, the migration, the backend and the dashboard from
  `docker-compose.yml` with throwaway keys against the dev deployment's
  contract IDs. It fails if the migration does not exit 0, if `/health/live` or
  the dashboard does not answer, or if `/health` does not report a working
  database; a testnet outage alone does not fail it. It runs neither the
  re-executors (the `fleet` profile) nor the smoke test. The full stack with
  three re-executors has passed the smoke test from these images under podman,
  with the services started one by one.

## License

Apache License 2.0. See [`LICENSE`](LICENSE).

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for setup, checks and the PR flow,
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for a map of the code, and
[`SECURITY.md`](SECURITY.md) for reporting a vulnerability. Licensed under
[Apache-2.0](LICENSE).
