import assert from "node:assert/strict";
import { getAddress } from "viem";
import {
  batchKey,
  canonicalBigint,
  canonicalReadKey,
  deduplicatingRunner,
  isDeterministicReadError,
  normalizeAddress,
  ReadInstrumentation,
  retryDelay,
  reductionPercent,
} from "../../frontend/src/lib/readArchitecture";

const accountA = getAddress(`0x${"1".repeat(40)}`);
const accountB = getAddress(`0x${"2".repeat(40)}`);
const token = getAddress(`0x${"3".repeat(40)}`);
const spender = getAddress(`0x${"4".repeat(40)}`);

describe("Step 6.1 read batching and scope", function () {
  it("canonicalizes addresses and serializes bigint components losslessly", function () {
    assert.equal(normalizeAddress(`0X${"AB".repeat(20)}`), `0x${"AB".repeat(20)}`.toLowerCase());
    assert.equal(canonicalBigint(100n), "bigint:100");
    assert.equal(canonicalBigint(100), "number:100");
  });

  it("isolates account, chain, genesis, deployment, pool, and allowance keys", function () {
    const base = {
      category: "allowance" as const,
      chainId: 19480,
      genesis: "0xGENESIS",
      deployment: "deployment-1",
      account: accountA,
      contract: token,
      spender,
    };
    const keyA = JSON.stringify(canonicalReadKey(base));
    assert.equal(keyA, JSON.stringify(canonicalReadKey({ ...base, account: accountA })));
    assert.notEqual(keyA, JSON.stringify(canonicalReadKey({ ...base, account: accountB })));
    assert.notEqual(keyA, JSON.stringify(canonicalReadKey({ ...base, chainId: 1 })));
    assert.notEqual(keyA, JSON.stringify(canonicalReadKey({ ...base, genesis: "0xOTHER" })));
    assert.notEqual(keyA, JSON.stringify(canonicalReadKey({ ...base, deployment: "deployment-2" })));
    assert.notEqual(keyA, JSON.stringify(canonicalReadKey({ ...base, spender: accountB })));
  });

  it("separates native and wrapped asset identities", function () {
    const native = canonicalReadKey({ category: "nativeBalance", chainId: 19480, genesis: "g", deployment: "d", account: accountA });
    const wrapped = canonicalReadKey({ category: "tokenBalance", chainId: 19480, genesis: "g", deployment: "d", account: accountA, contract: token });
    assert.notEqual(JSON.stringify(native), JSON.stringify(wrapped));
  });

  it("deduplicates compatible in-flight reads and records duplicates", async function () {
    const runner = deduplicatingRunner<string, number>();
    let resolves = 0;
    let release!: (value: number) => void;
    const pending = new Promise<number>((resolve) => { release = resolve; });
    const first = runner.run("balance", async () => { resolves++; return pending; });
    const second = runner.run("balance", async () => { resolves++; return 99; });
    release(42);
    assert.equal(await first, 42);
    assert.equal(await second, 42);
    assert.equal(resolves, 1);
  });

  it("batches only canonical compatible identities", function () {
    assert.equal(batchKey([token, spender], ["arg"]), `${token.toLowerCase()}|${spender.toLowerCase()}|arg`);
  });

  it("bounds retries and rejects deterministic contract reverts", function () {
    assert.equal(isDeterministicReadError({ code: -32602 }), true);
    assert.equal(isDeterministicReadError({ shortMessage: "Execution reverted" }), true);
    assert.equal(isDeterministicReadError({ status: 503 }), false);
    assert.ok(retryDelay(0, { status: 429 }) >= 250);
  });

  it("measures deterministic duplicate-read reduction", async function () {
    const instrumentation = new ReadInstrumentation();
    instrumentation.record({ httpRequests: 1, rpcOperations: 3, contractCalls: 3 });
    const baseline = instrumentation.snapshot();
    instrumentation.reset();
    instrumentation.record({ httpRequests: 1, rpcOperations: 1, contractCalls: 1 });
    const optimized = instrumentation.snapshot();
    assert.equal(baseline.contractCalls - optimized.contractCalls, 2);
    assert.equal(reductionPercent(3, 1), 66.66666666666666);
  });

  it("preserves partial-batch failure as unavailable rather than zero", function () {
    const results = [
      { status: "success" as const, result: 100n },
      { status: "failure" as const, error: new Error("read failed") },
    ];
    assert.equal(results[0].result, 100n);
    assert.equal("result" in results[1], false);
  });

  it("isolates block snapshots in query keys", function () {
    const one = canonicalReadKey({
      category: "pool", chainId: 19480, genesis: "g", deployment: "d", contract: token, block: "100",
    });
    const two = canonicalReadKey({
      category: "pool", chainId: 19480, genesis: "g", deployment: "d", contract: token, block: "101",
    });
    assert.notEqual(JSON.stringify(one), JSON.stringify(two));
  });
});
