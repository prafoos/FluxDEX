const assert = require("node:assert/strict");
const test = require("node:test");
const { createLocalAcceptanceRpc, verifyRecoveryIdentity } = require("./localAcceptanceRpc.cjs");

function fixture(actions, recover = async () => {}) {
  const calls = [], waits = [], failures = [];
  const client = createLocalAcceptanceRpc({
    url: "http://127.0.0.1:8545", timeoutMs: 10, recover,
    checkpoint: () => "post-deposit snapshot", nodeStatus: () => ({ pid: 123, alive: true }),
    diagnostics: (details) => failures.push(details),
    backoff: async (ms) => { waits.push(ms); },
    fetchRequest: async (_, options) => {
      calls.push(JSON.parse(options.body));
      const next = actions.shift();
      if (typeof next === "function") return next(options);
      if (next instanceof Error) throw next;
      return { ok: true, json: async () => next };
    },
  });
  return { ...client, calls, waits, failures };
}
const reset = () => new TypeError("fetch failed", { cause: Object.assign(new Error("socket reset"), {
  code: "ECONNRESET", syscall: "read",
}) });

test("ECONNRESET recovers the same local read with one backoff", async () => {
  let checks = 0;
  const f = fixture([reset(), { result: "0x7a69" }], async () => { checks++; });
  assert.equal(await f.rpc("eth_chainId"), "0x7a69");
  assert.equal(checks, 1);
  assert.deepEqual(f.waits, [250]);
});

test("bounded timeout retries after the request signal aborts", async () => {
  const f = fixture([({ signal }) => new Promise((_, reject) => {
    const keepAlive = setTimeout(() => reject(new Error("Unbounded request")), 1000);
    signal.addEventListener("abort", () => { clearTimeout(keepAlive); reject(signal.reason); }, { once: true });
  }), { result: "0x8" }]);
  assert.equal(await f.rpc("eth_blockNumber"), "0x8");
  assert.equal(f.failures[0].code, "TimeoutError");
  assert.deepEqual(f.waits, [250]);
});

test("exhausted retry budget stops after three attempts", async () => {
  const f = fixture([reset(), reset(), reset()]);
  await assert.rejects(f.rpc("eth_blockNumber"), /fetch failed/);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.waits, [250, 500]);
});

test("deterministic contract revert and invalid params do not retry", async () => {
  for (const code of [-32000, -32602]) {
    const f = fixture([{ error: { code, message: "execution reverted" } }]);
    await assert.rejects(f.rpc("eth_call", [{ to: "0x01" }, "0x8"]), /execution reverted/);
    assert.equal(f.calls.length, 1);
    assert.equal(f.failures[0].code, code);
  }
});

test("transaction submission never retries", async () => {
  const f = fixture([reset()]);
  await assert.rejects(f.rpc("eth_sendTransaction", [{ to: "0x01" }]), /fetch failed/);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.waits, []);
});

test("block-pinned params are immutable across retries", async () => {
  const params = [{ to: "0x01", data: "0xabcdef123456" }, { blockHash: "0xabcdef", requireCanonical: true }];
  const pinned = structuredClone(params);
  const f = fixture([reset(), { result: "0x1234" }], async () => { params[1].blockHash = "0x0"; });
  assert.equal(await f.rpc("eth_call", params), "0x1234");
  assert.deepEqual(f.calls.map(({ params }) => params), [pinned, pinned]);
});

test("changed chain or deployment identity is rejected before retry", async () => {
  const record = { network: { genesisHash: "genesis" }, confirmation: { blockNumber: 5, blockHash: "release" },
    contracts: [{ address: "0x01", expectedRuntimeHash: "runtime" }] };
  for (const [chain, release] of [["0x1", "release"], ["0x7a69", "changed"]]) {
    const f = fixture([reset()], () => verifyRecoveryIdentity(async (method, params) =>
      method === "eth_chainId" ? chain : { hash: params[0] === "0x0" ? "genesis" : release },
    { record, account: "0x01", nonce: 0n, hashes: [], runtimeHash: (x) => x }));
    await assert.rejects(f.rpc("eth_blockNumber"), /changed/);
    assert.equal(f.calls.length, 1);
    assert(f.stats().writeBlocked);
  }
});

test("unknown write outcome blocks further writes", async () => {
  const f = fixture([reset(), { result: "0x" + "ab".repeat(32) }]);
  await assert.rejects(f.rpc("eth_sendTransaction", [{}]));
  await assert.rejects(f.rpc("eth_sendTransaction", [{}]), /Further writes blocked/);
  assert.equal(f.calls.length, 1);
});

test("diagnostics identify the failed RPC and sanitize call data and opaque fields", async () => {
  const f = fixture([reset(), { result: "0x1" }]);
  await f.rpc("eth_call", [{ to: "0xaa", data: "0xabcdef123456", credential: "do-not-log" }, "0x8"]);
  const entry = f.failures[0];
  assert.equal(entry.method, "eth_call");
  assert.equal(entry.code, "ECONNRESET");
  assert.equal(entry.cause, "read");
  assert.equal(entry.attempt, 1);
  assert.equal(entry.checkpoint, "post-deposit snapshot");
  assert.deepEqual(entry.params, [{ to: "0xaa", data: { selector: "0xabcdef12", length: 14 } }, "0x8"]);
  assert.equal(entry.hardhat.pid, 123);
  assert.ok(entry.durationMs >= 0 && Number.isFinite(Date.parse(entry.timestamp)));
});
