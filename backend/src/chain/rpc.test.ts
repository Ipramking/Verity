import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Keypair,
  nativeToScVal,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

const GATE = StrKey.encodeContract(Buffer.alloc(32, 1));
const OTHER_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 2));

Object.assign(process.env, {
  SOROBAN_RPC_URL: "https://soroban-testnet.stellar.org",
  NETWORK_PASSPHRASE: Networks.TESTNET,
  ESCROW_GATE_CONTRACT_ID: GATE,
  ZK_VERIFIER_REGISTRY_CONTRACT_ID: StrKey.encodeContract(Buffer.alloc(32)),
  BOND_ASSET_CONTRACT_ID: StrKey.encodeContract(Buffer.alloc(32)),
  DATABASE_URL: "postgres://unused:unused@127.0.0.1:1/unused",
  KEEPER_SECRET_KEY: Keypair.random().secret(),
  JWT_SECRET: "a".repeat(32),
  WEB_AUTH_DOMAIN: "localhost:3001",
  HOME_DOMAIN: "localhost",
});

const {
  parseGateCall,
  assertGateCall,
  assertSimulated,
  buildWithAccountCheck,
  checkNetwork,
  assertRpcNetwork,
  readFeeCharged,
  server,
} = await import("./rpc.js");
const { contractErrorName } = await import("./actions.js");
const { HttpError } = await import("../http-error.js");
const { env } = await import("../config/env.js");

function expectHttpError(
  fn: () => unknown,
  status: number,
  message: string,
): void {
  assert.throws(
    fn,
    (e: unknown) =>
      e instanceof HttpError && e.statusCode === status && e.message === message,
  );
}

function buildTx(
  source: Keypair,
  operations: any[],
): ReturnType<TransactionBuilder["build"]> {
  const account = new Account(source.publicKey(), "0");
  const builder = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  }).setTimeout(300);
  for (const op of operations) {
    builder.addOperation(op);
  }
  return builder.build();
}

describe("checkNetwork", () => {
  it("returns null when expected and RPC network passphrases match", () => {
    assert.equal(checkNetwork(Networks.TESTNET, Networks.TESTNET), null);
    assert.equal(checkNetwork(Networks.PUBLIC, Networks.PUBLIC), null);
  });

  it("returns error string when network passphrases differ", () => {
    const err = checkNetwork(Networks.TESTNET, Networks.PUBLIC);
    assert.equal(
      err,
      `SOROBAN_RPC_URL serves "${Networks.PUBLIC}" but NETWORK_PASSPHRASE is "${Networks.TESTNET}"`
    );
  });
});

describe("assertRpcNetwork", () => {
  const run = (read: () => Promise<string>, timeoutMs?: number) => {
    const warnings: string[] = [];
    const done = assertRpcNetwork({
      read,
      expected: Networks.TESTNET,
      warn: (message) => warnings.push(message),
      timeoutMs,
    });
    return { done, warnings };
  };

  it("stops startup with both passphrases when the RPC serves another network", async () => {
    const { done, warnings } = run(async () => Networks.FUTURENET);
    await assert.rejects(done, {
      message: `SOROBAN_RPC_URL serves "${Networks.FUTURENET}" but NETWORK_PASSPHRASE is "${Networks.TESTNET}"`,
    });
    assert.deepEqual(warnings, []);
  });

  it("starts silently on the configured network", async () => {
    const { done, warnings } = run(async () => Networks.TESTNET);
    await done;
    assert.deepEqual(warnings, []);
  });

  it("warns and starts when the RPC cannot be reached", async () => {
    const { done, warnings } = run(async () => {
      throw new Error("ECONNREFUSED");
    });
    await done;
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /not verified: ECONNREFUSED/);
  });

  it("does not wait forever on an RPC that never answers", async () => {
    const { done, warnings } = run(() => new Promise<string>(() => {}), 20);
    await done;
    assert.match(warnings[0], /no answer within 20 ms/);
  });
});

describe("parseGateCall", () => {
  const source = Keypair.random();
  const otherAccount = Keypair.random();

  it('rejects invalid XDR with 400 "signed_transaction_xdr is not a valid transaction for this network"', () => {
    expectHttpError(
      () => parseGateCall("not xdr"),
      400,
      "signed_transaction_xdr is not a valid transaction for this network",
    );
  });

  it('rejects fee-bump transactions with 400 "fee-bump transactions are not relayed"', () => {
    const innerTx = buildTx(source, [
      Operation.invokeContractFunction({
        contract: GATE,
        function: "submit",
        args: [new Address(source.publicKey()).toScVal()],
      }),
    ]);
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(
      otherAccount,
      "200",
      innerTx,
      Networks.TESTNET,
    );
    expectHttpError(
      () => parseGateCall(feeBump.toXDR()),
      400,
      "fee-bump transactions are not relayed",
    );
  });

  it('rejects zero operations with 400 "transaction must be a single EscrowGate contract call"', () => {
    const tx = buildTx(source, []);
    expectHttpError(
      () => parseGateCall(tx.toXDR()),
      400,
      "transaction must be a single EscrowGate contract call",
    );
  });

  it('rejects two invokeContractFunction operations with 400 "transaction must be a single EscrowGate contract call"', () => {
    const op = Operation.invokeContractFunction({
      contract: GATE,
      function: "submit",
      args: [new Address(source.publicKey()).toScVal()],
    });
    const tx = buildTx(source, [op, op]);
    expectHttpError(
      () => parseGateCall(tx.toXDR()),
      400,
      "transaction must be a single EscrowGate contract call",
    );
  });

  it('rejects payment operation with 400 "transaction must be a single EscrowGate contract call"', () => {
    const tx = buildTx(source, [
      Operation.payment({
        destination: otherAccount.publicKey(),
        asset: Asset.native(),
        amount: "1",
      }),
    ]);
    expectHttpError(
      () => parseGateCall(tx.toXDR()),
      400,
      "transaction must be a single EscrowGate contract call",
    );
  });

  it('rejects uploadContractWasm with 400 "transaction must be a single EscrowGate contract call"', () => {
    const tx = buildTx(source, [
      Operation.uploadContractWasm({ wasm: Buffer.from([0, 1, 2]) }),
    ]);
    expectHttpError(
      () => parseGateCall(tx.toXDR()),
      400,
      "transaction must be a single EscrowGate contract call",
    );
  });

  it('rejects operation source mismatch with 400 "operation source must be the transaction source"', () => {
    const tx = buildTx(source, [
      Operation.invokeContractFunction({
        contract: GATE,
        function: "submit",
        args: [new Address(source.publicKey()).toScVal()],
        source: otherAccount.publicKey(),
      }),
    ]);
    expectHttpError(
      () => parseGateCall(tx.toXDR()),
      400,
      "operation source must be the transaction source",
    );
  });

  it('rejects call to contract other than ESCROW_GATE_CONTRACT_ID with 400 "transaction does not call this deployment\'s EscrowGate contract"', () => {
    const tx = buildTx(source, [
      Operation.invokeContractFunction({
        contract: OTHER_CONTRACT,
        function: "submit",
        args: [new Address(source.publicKey()).toScVal()],
      }),
    ]);
    expectHttpError(
      () => parseGateCall(tx.toXDR()),
      400,
      "transaction does not call this deployment's EscrowGate contract",
    );
  });

  it("accepts operation when operation source equals transaction source", () => {
    const tx = buildTx(source, [
      Operation.invokeContractFunction({
        contract: GATE,
        function: "submit",
        args: [new Address(source.publicKey()).toScVal()],
        source: source.publicKey(),
      }),
    ]);
    const call = parseGateCall(tx.toXDR());
    assert.equal(call.source, source.publicKey());
    assert.equal(call.fn, "submit");
  });

  it("accepts operation when no operation source is provided", () => {
    const tx = buildTx(source, [
      Operation.invokeContractFunction({
        contract: GATE,
        function: "submit",
        args: [new Address(source.publicKey()).toScVal()],
      }),
    ]);
    const call = parseGateCall(tx.toXDR());
    assert.equal(call.source, source.publicKey());
    assert.equal(call.fn, "submit");
  });

  it("decodes valid call args and preserves hash before and after signing", () => {
    const unsignedTx = buildTx(source, [
      Operation.invokeContractFunction({
        contract: GATE,
        function: "submit",
        args: [
          new Address(source.publicKey()).toScVal(),
          nativeToScVal(7, { type: "u32" }),
          nativeToScVal(100000000000000000000n, { type: "i128" }),
          nativeToScVal("hi"),
        ],
      }),
    ]);

    const unsignedCall = parseGateCall(unsignedTx.toXDR());
    assert.equal(unsignedCall.source, source.publicKey());
    assert.equal(unsignedCall.fn, "submit");
    assert.deepEqual(unsignedCall.args, [
      source.publicKey(),
      7,
      100000000000000000000n,
      "hi",
    ]);
    assert.match(unsignedCall.hash, /^[0-9a-f]{64}$/);
    assert.equal(
      unsignedCall.hash,
      Buffer.from(unsignedTx.hash()).toString("hex"),
    );

    const signedTx = buildTx(source, [
      Operation.invokeContractFunction({
        contract: GATE,
        function: "submit",
        args: [
          new Address(source.publicKey()).toScVal(),
          nativeToScVal(7, { type: "u32" }),
          nativeToScVal(100000000000000000000n, { type: "i128" }),
          nativeToScVal("hi"),
        ],
      }),
    ]);
    signedTx.sign(source);

    const signedCall = parseGateCall(signedTx.toXDR());
    assert.equal(signedCall.hash, unsignedCall.hash);
    assert.deepEqual(signedCall.args, unsignedCall.args);
  });
});

describe("assertGateCall", () => {
  const source = Keypair.random();
  const otherAccount = Keypair.random();

  function makeCallXdr(
    fn: string,
    args: any[],
    txSource: Keypair = source,
  ): string {
    const tx = buildTx(txSource, [
      Operation.invokeContractFunction({
        contract: GATE,
        function: fn,
        args,
      }),
    ]);
    return tx.toXDR();
  }

  it('rejects function not in fns with 400 "this endpoint relays submit / challenge only, not finalize"', () => {
    const xdr = makeCallXdr("finalize", [
      new Address(source.publicKey()).toScVal(),
    ]);
    expectHttpError(
      () =>
        assertGateCall(xdr, {
          account: source.publicKey(),
          fns: ["submit", "challenge"],
        }),
      400,
      "this endpoint relays submit / challenge only, not finalize",
    );
  });

  it("checks function before account when both function and account are wrong", () => {
    const xdr = makeCallXdr(
      "finalize",
      [new Address(otherAccount.publicKey()).toScVal()],
      otherAccount,
    );
    expectHttpError(
      () =>
        assertGateCall(xdr, {
          account: source.publicKey(),
          fns: ["submit", "challenge"],
        }),
      400,
      "this endpoint relays submit / challenge only, not finalize",
    );
  });

  it('rejects when transaction source is another account with 403 "transaction must be sent by, and act for, the authenticated account"', () => {
    const xdr = makeCallXdr(
      "submit",
      [new Address(source.publicKey()).toScVal()],
      otherAccount,
    );
    expectHttpError(
      () =>
        assertGateCall(xdr, {
          account: source.publicKey(),
          fns: ["submit"],
        }),
      403,
      "transaction must be sent by, and act for, the authenticated account",
    );
  });

  it('rejects when first argument is another account with 403 "transaction must be sent by, and act for, the authenticated account"', () => {
    const xdr = makeCallXdr("submit", [
      new Address(otherAccount.publicKey()).toScVal(),
    ]);
    expectHttpError(
      () =>
        assertGateCall(xdr, {
          account: source.publicKey(),
          fns: ["submit"],
        }),
      403,
      "transaction must be sent by, and act for, the authenticated account",
    );
  });

  it('rejects when no arguments are passed with 403 "transaction must be sent by, and act for, the authenticated account"', () => {
    const xdr = makeCallXdr("submit", []);
    expectHttpError(
      () =>
        assertGateCall(xdr, {
          account: source.publicKey(),
          fns: ["submit"],
        }),
      403,
      "transaction must be sent by, and act for, the authenticated account",
    );
  });

  it('rejects when first argument is a string (not an address) with 403 "transaction must be sent by, and act for, the authenticated account"', () => {
    const xdr = makeCallXdr("submit", [nativeToScVal("not-an-address")]);
    expectHttpError(
      () =>
        assertGateCall(xdr, {
          account: source.publicKey(),
          fns: ["submit"],
        }),
      403,
      "transaction must be sent by, and act for, the authenticated account",
    );
  });

  it('rejects when check returns a message with 400 "no sevens"', () => {
    const xdr = makeCallXdr("submit", [
      new Address(source.publicKey()).toScVal(),
      nativeToScVal(7, { type: "u32" }),
    ]);
    expectHttpError(
      () =>
        assertGateCall(xdr, {
          account: source.publicKey(),
          fns: ["submit"],
          check: (call) => (call.args[1] === 7 ? "no sevens" : null),
        }),
      400,
      "no sevens",
    );
  });

  it("returns decoded call when check returns null", () => {
    const xdr = makeCallXdr("submit", [
      new Address(source.publicKey()).toScVal(),
      nativeToScVal(8, { type: "u32" }),
    ]);
    let checkCalledWith: unknown = null;
    const res = assertGateCall(xdr, {
      account: source.publicKey(),
      fns: ["submit"],
      check: (call) => {
        checkCalledWith = call;
        return null;
      },
    });
    assert.equal(res.fn, "submit");
    assert.equal(checkCalledWith, res);
  });

  it("does not run check after an earlier rejection", () => {
    const xdr = makeCallXdr("finalize", [
      new Address(source.publicKey()).toScVal(),
    ]);
    let checkCalled = false;
    expectHttpError(
      () =>
        assertGateCall(xdr, {
          account: source.publicKey(),
          fns: ["submit"],
          check: () => {
            checkCalled = true;
            return null;
          },
        }),
      400,
      "this endpoint relays submit only, not finalize",
    );
    assert.equal(checkCalled, false);
  });

  it("allows check to compare a u64 bigint argument to a BigInt id", () => {
    const expectedSubmissionId = 42n;
    const xdr = makeCallXdr("challenge", [
      new Address(source.publicKey()).toScVal(),
      nativeToScVal(42n, { type: "u64" }),
    ]);
    const res = assertGateCall(xdr, {
      account: source.publicKey(),
      fns: ["challenge"],
      check: (call) => {
        const id = call.args[1];
        if (typeof id !== "bigint" || id !== expectedSubmissionId) {
          return "id mismatch";
        }
        return null;
      },
    });
    assert.equal(res.fn, "challenge");
    assert.equal(res.args[1], 42n);
  });
});

describe("assertSimulated", () => {
  it("accepts a successful simulation", () => {
    const assembled = {
      simulation: {
        transactionData: {} as any,
        minResourceFee: "100",
        events: [],
        results: [],
      } as any,
    };
    assert.doesNotThrow(() => assertSimulated(assembled));
  });

  it("throws 422 if simulation is missing", () => {
    expectHttpError(
      () => assertSimulated({} as any),
      422,
      "simulation missing from assembled transaction"
    );
  });

  it("throws contract error when simulation fails with contract error code", () => {
    const assembled = {
      simulation: {
        error: "HostError: Error(Contract, #11)",
      } as any,
    };
    assert.throws(
      () => assertSimulated(assembled),
      (e: unknown) => {
        assert.ok(e instanceof Error);
        assert.equal(contractErrorName(e), "BondTooLow");
        return true;
      }
    );
  });

  it("throws HttpError 422 for non-contract simulation error", () => {
    const assembled = {
      simulation: {
        error: "HostError: Error(Budget, ExceededLimit)",
      } as any,
    };
    expectHttpError(
      () => assertSimulated(assembled),
      422,
      "simulation failed: HostError: Error(Budget, ExceededLimit)"
    );
  });

  it("throws HttpError 409 when simulation reports restore needed", () => {
    const assembled = {
      simulation: {
        transactionData: {} as any,
        restorePreamble: {
          transactionData: {} as any,
          minResourceFee: "100",
        },
      } as any,
    };
    expectHttpError(
      () => assertSimulated(assembled),
      409,
      "contract state expired and needs restoring"
    );
  });
});

describe("buildWithAccountCheck", () => {
  it("returns function result on success", async () => {
    const result = await buildWithAccountCheck(async () => 123);
    assert.equal(result, 123);
  });

  it("maps Account not found to HttpError 400 with helpful message", async () => {
    const account = "GBZXN7PIRZGNMHGA72W2M2UMQLF5RHYU3D3B3PFFXGG3QFF4TGG6A62V";
    await assert.rejects(
      () =>
        buildWithAccountCheck(async () => {
          throw new Error(`Account not found: ${account}`);
        }),
      (err: unknown) => {
        assert.ok(err instanceof HttpError);
        assert.equal(err.statusCode, 400);
        assert.equal(
          err.message,
          `account ${account} does not exist on this network; fund it first`
        );
        return true;
      }
    );
  });

  it("rethrows other errors unchanged", async () => {
    await assert.rejects(
      () =>
        buildWithAccountCheck(async () => {
          throw new Error("unrelated error");
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal((err as Error).message, "unrelated error");
        return true;
      }
    );
  });
});

describe("readFeeCharged", () => {
  // A testnet invocation that offered 10724611 stroops and was charged 627181.
  const HASH = "c42e9311812507bbcee950164e2645ada1cb2ddd941989ecd81c5c33d9bf69ac";
  const RESULT_XDR = "AAAAAAAJke0AAAAAAAAAAQAAAAAAAAAYAAAAACMDclURiQo2x+BhBnm3VnLg0L6jG9lAqGjT5v378796AAAAAA==";

  /** Runs with getTransaction and console.warn replaced. */
  async function read(getTransaction: (hash: string) => Promise<unknown>, timeoutMs?: number) {
    const original = { getTransaction: server.getTransaction, warn: console.warn };
    const warnings: string[] = [];
    server.getTransaction = getTransaction as any;
    console.warn = (message: string) => warnings.push(message);
    try {
      return { fee: await readFeeCharged(HASH, timeoutMs), warnings };
    } finally {
      server.getTransaction = original.getTransaction;
      console.warn = original.warn;
    }
  }

  it("reads the fee charged from a recorded result", async () => {
    const asked: string[] = [];
    const { fee, warnings } = await read(async (hash) => {
      asked.push(hash);
      return { status: "SUCCESS", resultXdr: xdr.TransactionResult.fromXDR(RESULT_XDR, "base64") };
    });
    assert.equal(fee, 627181n);
    assert.deepEqual(asked, [HASH]);
    assert.deepEqual(warnings, []);
  });

  const failures: Array<[string, () => Promise<unknown>, RegExp]> = [
    ["the RPC fails", () => Promise.reject(new Error("ECONNREFUSED")), /ECONNREFUSED/],
    ["the transaction is unknown", async () => ({ status: "NOT_FOUND" }), /does not have it/],
    ["the RPC never answers", () => new Promise(() => {}), /no answer within 20 ms/],
  ];
  for (const [name, getTransaction, reason] of failures) {
    it(`warns and gives null when ${name}`, async () => {
      const { fee, warnings } = await read(getTransaction, 20);
      assert.equal(fee, null);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], reason);
      assert.ok(warnings[0].includes(HASH));
    });
  }
});

describe("assertGateCall for a contract account", () => {
  const sponsor = Keypair.random();
  const account = StrKey.encodeContract(Buffer.alloc(32, 7));
  const other = StrKey.encodeContract(Buffer.alloc(32, 8));

  const call = (fn: string, actor: string) =>
    new xdr.InvokeContractArgs({
      contractAddress: new Address(env.ESCROW_GATE_CONTRACT_ID).toScAddress(),
      functionName: fn,
      args: [new Address(actor).toScVal()],
    });

  const entry = (signer: string, invocation: xdr.InvokeContractArgs) =>
    new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: new Address(signer).toScAddress(),
          nonce: 1n,
          signatureExpirationLedger: 10,
          signature: xdr.ScVal.scvVoid(),
        })
      ),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(invocation),
        subInvocations: [],
      }),
    });

  const tx = (auth: xdr.SorobanAuthorizationEntry[], source = sponsor, actor = account) =>
    buildTx(source, [
      Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeInvokeContract(call("submit", actor)),
        auth,
      }),
    ]).toXDR();

  const relay = (signedXdr: string, allowContract = true) =>
    assertGateCall(signedXdr, { account, fns: ["submit"], allowContract });

  it("accepts a call the account authorized and another account pays for", () => {
    assert.equal(relay(tx([entry(account, call("submit", account))])).source, sponsor.publicKey());
  });

  it("rejects an authorization entry for another address", () => {
    expectHttpError(() => relay(tx([entry(other, call("submit", account))])), 403, "the authorization entry is not the authenticated account's");
  });

  it("rejects an authorization entry for a different call", () => {
    expectHttpError(() => relay(tx([entry(account, call("open_challenge", account))])), 403, "the authorization entry is for a different call");
  });

  it("rejects a call acting for another address", () => {
    expectHttpError(() => relay(tx([entry(account, call("submit", other))], sponsor, other)), 403, "transaction must act for the authenticated account");
  });

  it("rejects a missing or an extra authorization entry", () => {
    const mine = entry(account, call("submit", account));
    for (const auth of [[], [mine, entry(other, call("submit", account))]]) {
      expectHttpError(() => relay(tx(auth)), 403, "transaction must carry one authorization entry, the contract account's");
    }
  });

  it("rejects a transaction the backend's own key would pay for", () => {
    const keeper = Keypair.fromSecret(env.KEEPER_SECRET_KEY);
    expectHttpError(() => relay(tx([entry(account, call("submit", account))], keeper)), 400, "the backend's own account cannot pay the fees of a user's transaction");
  });

  it("is off unless the endpoint allows contract accounts", () => {
    expectHttpError(() => relay(tx([entry(account, call("submit", account))]), false), 403, "transaction must be sent by, and act for, the authenticated account");
  });
});
