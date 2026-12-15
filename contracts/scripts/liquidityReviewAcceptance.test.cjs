const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createServer } = require("node:http");
const fs = require("node:fs");
const { Interface, keccak256, parseEther, toUtf8Bytes } = require("ethers");
const { createPublicClient, defineChain, http: viemHttp } = require("viem");
const {
  createFaucetOnlyWriteGuard,
  activeLiquidityPanel,
  reviewButton,
  reviewDialog,
  createBrowserRpcRoute,
  rpcReads,
  assertReviewEligibility,
  validateReview,
  safeCaptureFailure,
  runReviewSequence,
  verifyLocalRelease,
} = require("./liquidityReviewAcceptance.cjs");

const account = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const tUSDC = "0x00000000000000000000000000000000000000aa";
const wrapper = "0x00000000000000000000000000000000000000bb";
const faucetData = new Interface(["function faucet()"]).getFunction("faucet").selector;
const faucetRequest = {
  from: account, chainId: 31337, to: tUSDC, data: faucetData, value: 0n,
};
const stableJson = (value) => {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.keys(value).sort()
    .map((key) => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
  return JSON.stringify(value);
};

test("the allowlist permits exactly one zero-value tUSDC faucet dispatch", async () => {
  const guard = createFaucetOnlyWriteGuard({ account, chainId: 31337, faucetAddress: tUSDC });
  guard.validateEstimate(faucetRequest);
  let submitted = 0;
  await guard.dispatch(faucetRequest, async () => { submitted++; return "0xclaim"; });
  assert.equal(submitted, 1);
  assert.deepEqual(guard.inventory(), { dispatchAttempted: true, dispatchCount: 1 });
  await assert.rejects(guard.dispatch(faucetRequest, async () => { submitted++; }), /already attempted/);
  assert.equal(submitted, 1);
});

test("local release verifier supplies chain, canonical block, runtime, and disposable-wallet checks", async () => {
  const genesisHash = "0x" + "11".repeat(32);
  const blockHash = "0x" + "22".repeat(32);
  const runtime = "0x60016000";
  const contractHash = keccak256(runtime);
  const body = {
    deploymentId: "local-test",
    environment: "local",
    network: { chainId: 31337, genesisHash },
    status: "verified",
    confirmation: { blockNumber: "7", blockHash },
    contracts: [{ role: "TestUSDC", address: tUSDC, expectedRuntimeHash: contractHash }],
  };
  const record = { ...body, digest: keccak256(toUtf8Bytes(stableJson(body))) };
  const calls = [];
  const rpc = async (method, params = []) => {
    calls.push([method, params]);
    if (method === "eth_chainId") return "0x7a69";
    if (method === "eth_getBlockByNumber" && params[0] === "0x0") return { hash: genesisHash };
    if (method === "eth_getBlockByNumber") return { hash: blockHash };
    if (method === "eth_getCode") return runtime;
    if (method === "eth_accounts") return [account];
    assert.fail(`Unexpected release verifier RPC: ${method}`);
  };
  const result = await verifyLocalRelease(record, rpc);
  assert.equal(result.chainId, 31337);
  assert.equal(result.genesisHash, genesisHash);
  assert.deepEqual(calls.map(([method]) => method), [
    "eth_chainId", "eth_getBlockByNumber", "eth_getBlockByNumber", "eth_getCode", "eth_accounts",
  ]);
});

test("the allowlist rejects incorrect sender, chain, target, selector, and value before submit", async () => {
  const guard = createFaucetOnlyWriteGuard({ account, chainId: 31337, faucetAddress: tUSDC });
  const invalid = [
    { ...faucetRequest, from: wrapper },
    { ...faucetRequest, chainId: 19480 },
    { ...faucetRequest, to: wrapper },
    { ...faucetRequest, data: "0xdeadbeef" },
    { ...faucetRequest, value: parseEther("1") },
  ];
  let submitted = 0;
  for (const request of invalid) {
    await assert.rejects(guard.dispatch(request, async () => { submitted++; }));
  }
  assert.equal(submitted, 0);
  assert.deepEqual(guard.inventory(), { dispatchAttempted: false, dispatchCount: 0 });
});

test("browser RPC route blocks direct writes before forwarding and limits gas estimates to faucet", async () => {
  const guard = createFaucetOnlyWriteGuard({ account, chainId: 31337, faucetAddress: tUSDC });
  const rejected = [];
  const evidence = [];
  const routeHandler = createBrowserRpcRoute({
    frontendOrigin: "http://127.0.0.1:3027",
    localRpcUrl: "http://127.0.0.1:8545",
    rpcReads: new Set(["eth_chainId", "eth_blockNumber", "eth_estimateGas"]),
    faucetGuard: guard,
    rejectedWriteAttempts: rejected,
    writeEvidence: (name, value) => evidence.push([name, value]),
  });
  const invoke = async ({ origin = "http://127.0.0.1:8545", method = "POST", payload }) => {
    const outcome = [];
    await routeHandler({
      request: () => ({
        url: () => origin + "/",
        method: () => method,
        postDataJSON: () => payload,
      }),
      continue: async () => outcome.push("forwarded"),
      abort: async (reason) => outcome.push(["blocked", reason]),
    });
    return outcome;
  };
  assert.deepEqual(await invoke({ payload: { method: "eth_blockNumber" } }), ["forwarded"]);
  assert.deepEqual(await invoke({ payload: [
    { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] },
    { jsonrpc: "2.0", id: 2, method: "eth_blockNumber", params: [] },
  ] }), ["forwarded"]);
  const estimate = { ...faucetRequest, value: "0x0" };
  assert.deepEqual(await invoke({ payload: { method: "eth_estimateGas", params: [estimate] } }), ["forwarded"]);
  const unauthorizedEstimate = { ...estimate, to: wrapper, data: "0x095ea7b3" };
  assert.deepEqual(await invoke({ payload: { method: "eth_estimateGas", params: [unauthorizedEstimate] } }),
    [["blocked", "blockedbyclient"]]);
  assert.deepEqual(await invoke({ payload: [
    { jsonrpc: "2.0", id: 3, method: "eth_blockNumber", params: [] },
    { jsonrpc: "2.0", id: 4, method: "eth_sendTransaction", params: [faucetRequest] },
  ] }), [["blocked", "blockedbyclient"]]);
  assert.deepEqual(await invoke({ payload: { method: "eth_sendTransaction", params: [faucetRequest] } }),
    [["blocked", "blockedbyclient"]]);
  assert.deepEqual(await invoke({
    origin: "https://example.invalid", payload: { method: "eth_blockNumber" },
  }), [["blocked", undefined]]);
  assert.equal(rejected.length, 3);
  assert.equal(evidence.length, 3);
  assert.deepEqual(guard.inventory(), { dispatchAttempted: false, dispatchCount: 0 });
});

test("wrap, unwrap, approval, liquidity add/remove, and Swap writes are rejected", async () => {
  const guard = createFaucetOnlyWriteGuard({ account, chainId: 31337, faucetAddress: tUSDC });
  const forbidden = [
    { ...faucetRequest, to: wrapper, data: "0xd0e30db0", value: 1n },
    { ...faucetRequest, to: wrapper, data: "0x2e1a7d4d" },
    { ...faucetRequest, data: "0x095ea7b3" },
    { ...faucetRequest, to: wrapper, data: "0xaddLiquidity" },
    { ...faucetRequest, to: wrapper, data: "0xremoveLiquidity" },
    { ...faucetRequest, to: wrapper, data: "0xswap" },
  ];
  for (const request of forbidden) {
    await assert.rejects(guard.dispatch(request, async () => assert.fail("Forbidden write reached submit.")));
  }
  assert.equal(guard.inventory().dispatchCount, 0);
});

test("active Liquidity panel scopes both Review button and review dialog locators", () => {
  const calls = [];
  const page = { locator(selector) { calls.push(["panel", selector]); return panel; } };
  const panel = {
    getByRole(role, options) { calls.push(["role", role, options]); return { scoped: true }; },
  };
  const active = activeLiquidityPanel(page);
  assert.equal(reviewButton(active).scoped, true);
  assert.equal(reviewDialog(active).scoped, true);
  assert.deepEqual(calls, [
    ["panel", '#liquidity[aria-hidden="false"]:not([inert])'],
    ["role", "button", { name: "Add liquidity", exact: true }],
    ["role", "dialog", { name: "Review liquidity", exact: true }],
  ]);
});

test("review orchestration claims once, validates the intent, cancels, and dispatches no later write", async () => {
  const calls = [];
  const inventory = ["0xclaim"];
  const now = Math.floor(Date.now() / 1000) * 1000;
  const before = {
    inputs: { tokenA: "0.1", tokenB: "100" },
    locator: { count: 1, disabled: false },
    eligibility: {
      activePanel: true, addMode: true, canonicalPair: true, positiveAmounts: true,
      nativeBalanceWithGasReserve: true, sufficientCounterpartBalance: true,
      balancesReady: true, balanceFreshAfterClaim: true, deploymentVerified: true, coordinatorAvailable: true,
      walletIdentityMatches: true, poolIsInitial: true, actionable: true,
    },
  };
  const reviewed = {
    pool: "QMS / tUSDC", tokenAddresses: [wrapper, tUSDC],
    maximumDesired: "0.1 QMS · 100 tUSDC",
    expectedConsumed: "0.1 QMS · 100 tUSDC",
    minimumAccepted: "0.0995 QMS · 99.5 tUSDC",
    minimumQms: "99500000000000000",
    minimumTUSDC: "99500000000000000000",
    recipient: account, quoteBlock: "7", currentBlock: "7",
    quoteExpires: new Date(now + 60_000).toLocaleTimeString("en-US", { timeZone: "UTC" }),
    transactionDeadline: new Date(now + 20 * 60_000).toLocaleTimeString("en-US", { timeZone: "UTC" }),
    validatedAt: now, handler: { phase: "ready", attempts: "1" },
  };
  const action = (name, value) => async () => { calls.push(name); return value; };
  const result = await runReviewSequence({
    connect: action("connect"),
    claim: action("claim", { hash: inventory[0] }),
    verifyClaim: action("verifyClaim"),
    waitForCoordinator: action("coordinator"),
    waitForBalance: action("balance"),
    navigate: action("navigate"),
    selectPair: action("pair"),
    selectAddMode: action("add"),
    enterAmounts: action("amounts"),
    captureBefore: action("diagnostics", before),
    clickReview: action("click"),
    captureAfterClick: action("afterClick", { click: { completed: true } }),
    waitForReview: action("dialog"),
    readReview: action("readReview", reviewed),
    screenshot: action("screenshot"),
    transactionInventory: action("inventory", inventory),
    cancelReview: action("cancel"),
    waitForReviewClosed: action("closed"),
    failureReads: {},
    writeEvidence: action("evidence"),
  }, { account, wrapper, tUSDC });
  assert.equal(result.cancelled, true);
  assert.deepEqual(result.transactionInventory, ["0xclaim"]);
  assert.deepEqual(calls, [
    "connect", "claim", "verifyClaim", "coordinator", "navigate", "add", "pair", "balance",
    "amounts", "diagnostics", "evidence", "click", "afterClick", "evidence", "dialog",
    "readReview", "screenshot", "evidence", "inventory", "cancel", "closed", "inventory", "evidence",
  ]);
});

test("review orchestration rejects an incomplete mocked helper contract before work starts", async () => {
  let called = false;
  await assert.rejects(runReviewSequence({
    connect: async () => { called = true; },
  }, { account, wrapper, tUSDC }), /Review runner action is undefined: claim/);
  assert.equal(called, false);
});

test("failure diagnostics survive rejecting locators without a secondary exception", async () => {
  const result = await safeCaptureFailure({
    failureReads: {
      panel: async () => { throw new Error("panel unavailable"); },
      dialog: async () => { throw new Error("dialog unavailable"); },
    },
    writeEvidence: async (_name, evidence) => {
      assert.equal(evidence.diagnostics.panel.unavailable, "panel unavailable");
      throw new Error("disk unavailable");
    },
  }, "click", new Error("original failure"));
  assert.equal(result.error, "original failure");
  assert.equal(result.diagnostics.dialog.unavailable, "dialog unavailable");
  assert.equal(result.evidenceWriteError, "disk unavailable");
});

test("review eligibility rejects any unavailable balance or disabled control", () => {
  const diagnostic = {
    inputs: { tokenA: "0.1", tokenB: "100" },
    locator: { count: 1, disabled: false },
    eligibility: {
      activePanel: true, addMode: true, canonicalPair: true, positiveAmounts: true,
      nativeBalanceWithGasReserve: true, sufficientCounterpartBalance: false,
      balancesReady: true, balanceFreshAfterClaim: true, deploymentVerified: true,
      walletIdentityMatches: true, coordinatorAvailable: true, poolIsInitial: true, actionable: true,
    },
  };
  assert.throws(() => assertReviewEligibility(diagnostic), /sufficientCounterpartBalance/);
  diagnostic.eligibility.sufficientCounterpartBalance = true;
  for (const [condition, message] of [
    ["balancesReady", /balancesReady/],
    ["balanceFreshAfterClaim", /balanceFreshAfterClaim/],
    ["walletIdentityMatches", /walletIdentityMatches/],
  ]) {
    const previous = diagnostic.eligibility[condition];
    diagnostic.eligibility[condition] = false;
    assert.throws(() => assertReviewEligibility(diagnostic), message);
    diagnostic.eligibility[condition] = previous ?? true;
  }
  diagnostic.locator.disabled = true;
  assert.throws(() => assertReviewEligibility(diagnostic), /disabled/);
});

test("review validation rejects stale quotes, expired intent, changed recipient, and zero minima", () => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const valid = {
    pool: "QMS / tUSDC", tokenAddresses: [wrapper, tUSDC],
    maximumDesired: "0.1 QMS · 100 tUSDC",
    expectedConsumed: "0.1 QMS · 100 tUSDC",
    minimumAccepted: "0.0995 QMS · 99.5 tUSDC",
    minimumQms: "99500000000000000",
    minimumTUSDC: "99500000000000000000",
    recipient: account, quoteBlock: "7", currentBlock: "7",
    quoteExpires: new Date(now + 60_000).toLocaleTimeString("en-US", { timeZone: "UTC" }),
    transactionDeadline: new Date(now + 20 * 60_000).toLocaleTimeString("en-US", { timeZone: "UTC" }),
    validatedAt: now, handler: { phase: "ready", attempts: "1" },
  };
  const expected = { account, wrapper, tUSDC };
  assert.doesNotThrow(() => validateReview(valid, expected));
  assert.throws(() => validateReview({ ...valid, currentBlock: "9" }, expected), /stale/);
  assert.throws(() => validateReview({ ...valid, recipient: wrapper }, expected), /recipient/);
  assert.throws(() => validateReview({ ...valid, minimumQms: "0" }, expected), /nonzero/);
  assert.throws(() => validateReview({
    ...valid,
    quoteExpires: new Date(now - 1_000).toLocaleTimeString("en-US", { timeZone: "UTC" }),
  }, expected), /expired/);
});

test("installed Viem HTTP transport routes real batches through the faucet-only RPC policy", async () => {
  const startedAt = new Date().toISOString();
  const requestsSeen = [];
  const responseIdsSent = [];
  const routed = [];
  const endpoint = createServer(async (request, response) => {
    let payload;
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      response.writeHead(400).end();
      return;
    }
    const batch = Array.isArray(payload);
    const members = batch ? payload : [payload];
    requestsSeen.push({
      shape: batch ? "batch" : "single",
      methods: members.map((member) => member.method),
      ids: members.map((member) => member.id),
      blockTags: members.map((member) =>
        member.method === "eth_call" ? member.params?.[1] : undefined),
    });
    const replies = members.map(({ id, method }) => ({
      jsonrpc: "2.0",
      id,
      result: ({
        eth_chainId: "0x7a69",
        eth_blockNumber: "0x2a",
        eth_getBalance: "0x64",
        eth_call: "0x",
        eth_sendTransaction: "0x" + "ab".repeat(32),
      })[method],
    })).reverse();
      responseIdsSent.push(replies.map((reply) => reply.id));
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(batch ? replies : replies[0]));
  });

  await new Promise((resolve, reject) => {
    endpoint.once("error", reject);
    endpoint.listen(0, "127.0.0.1", resolve);
  });
  const address = endpoint.address();
  assert(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  const nativeFetch = globalThis.fetch;
  const intercepted = [];
  const policy = createBrowserRpcRoute({
    frontendOrigin: "http://127.0.0.1:3027",
    localRpcUrl: url,
    rpcReads,
    faucetGuard: createFaucetOnlyWriteGuard({ account, chainId: 31337, faucetAddress: tUSDC }),
    rejectedWriteAttempts: [],
    writeEvidence: (_name, value) => routed.push({ rejected: value[value.length - 1] }),
  });
  const policyFetch = async (target, init) => {
    let payload;
    try { payload = JSON.parse(init.body); } catch { payload = undefined; }
    const members = Array.isArray(payload) ? payload : [payload];
    intercepted.push({
      shape: Array.isArray(payload) ? "batch" : payload ? "single" : "unparsed",
      methods: members.map((member) => member?.method),
      ids: members.map((member) => member?.id),
      blockTags: members.map((member) => member?.method === "eth_call" ? member.params?.[1] : undefined),
    });
    let upstreamResponse;
    let blockedReason;
    await policy({
      request: () => ({
        url: () => String(target),
        method: () => init.method,
        postDataJSON: () => JSON.parse(init.body),
      }),
      continue: async () => { upstreamResponse = await nativeFetch(target, init); },
      abort: async (reason) => { blockedReason = reason ?? "blocked"; },
    });
    if (blockedReason) throw new Error(`RPC policy rejected request: ${blockedReason}`);
    assert(upstreamResponse, "RPC policy neither forwarded nor rejected the request.");
    return upstreamResponse;
  };
  const chain = defineChain({
    id: 31337,
    name: "FluxDEX RPC policy integration",
    nativeCurrency: { name: "Local Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [url] } },
  });
  const makeClient = (transport) => createPublicClient({ chain, transport });
  const singleClient = makeClient(viemHttp(url, {
    timeout: 15_000, retryCount: 0, fetchFn: policyFetch,
  }));
  const batchedClient = makeClient(viemHttp(url, {
    batch: { batchSize: 50, wait: 10 },
    timeout: 15_000, retryCount: 0, fetchFn: policyFetch,
  }));
  const sanitizedRequests = () => requestsSeen.map((request) => ({
    shape: request.shape,
    count: request.methods.length,
    methods: request.methods,
    idTypes: request.ids.map((id) => typeof id),
  }));

  try {
    assert.equal(await singleClient.request({ method: "eth_chainId" }), "0x7a69");
    assert.equal(requestsSeen.at(-1).shape, "single", "A lone unbatched RPC request must remain an object.");

    const [chainId, blockNumber, balance] = await Promise.all([
      batchedClient.request({ method: "eth_chainId" }),
      batchedClient.request({ method: "eth_blockNumber" }),
      batchedClient.request({ method: "eth_getBalance", params: [account, "latest"] }),
    ]);
    assert.deepEqual([chainId, blockNumber, balance], ["0x7a69", "0x2a", "0x64"]);
    const batch = requestsSeen.findLast((request) =>
      request.shape === "batch" && request.methods.length === 3);
    assert(batch, "Viem did not emit the expected actual JSON-RPC batch.");
    assert.equal(new Set(batch.ids.map(String)).size, 3, "Batched request IDs must be unique.");
    assert.deepEqual(batch.methods, ["eth_chainId", "eth_blockNumber", "eth_getBalance"]);
    assert.deepEqual(responseIdsSent[requestsSeen.indexOf(batch)], [...batch.ids].reverse(),
      "The endpoint must return out-of-order replies so Viem ID correlation is exercised.");

    assert.equal(await batchedClient.request({
      method: "eth_call",
      params: [{ to: tUSDC, data: "0x70a08231" }, "0x2a"],
    }), "0x");
    assert(requestsSeen.some((request) =>
      request.methods.includes("eth_call") && request.blockTags.includes("0x2a")),
    "The block-pinned eth_call parameters were not preserved.");

    const forwardedBeforeRejects = requestsSeen.length;
    await assert.rejects(singleClient.request({ method: "eth_sign", params: [account, "0x"] }));
    await assert.rejects(singleClient.request({
      method: "eth_sendTransaction",
      params: [{ from: account, to: tUSDC, data: faucetData, value: "0x0" }],
    }));
    assert.equal(requestsSeen.length, forwardedBeforeRejects,
      "Unknown methods and direct writes must be rejected before forwarding.");

    const mixed = await Promise.allSettled([
      batchedClient.request({ method: "eth_blockNumber" }),
      batchedClient.request({
        method: "eth_sendTransaction",
        params: [{ from: account, to: tUSDC, data: faucetData, value: "0x0" }],
      }),
    ]);
    assert(mixed.every((result) => result.status === "rejected"),
      "A mixed read/write batch must be rejected as a whole.");
    const mixedInterception = routed.find((entry) =>
      entry.rejected?.methods?.includes("eth_sendTransaction"));
    assert(mixedInterception, "The mixed batch was not rejected by the existing route policy.");
    assert.equal(requestsSeen.length, forwardedBeforeRejects);

    await assert.rejects(policyFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{malformed",
    }));
    assert.equal(requestsSeen.length, forwardedBeforeRejects,
      "Malformed JSON-RPC must be rejected before reaching the endpoint.");

    const guard = createFaucetOnlyWriteGuard({ account, chainId: 31337, faucetAddress: tUSDC });
    const permitted = { ...faucetRequest, value: "0x0" };
    const submit = async (transaction) => {
      const response = await nativeFetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: "guarded-faucet-claim", method: "eth_sendTransaction", params: [transaction],
        }),
      });
      assert.equal(response.status, 200);
      return (await response.json()).result;
    };
    const claimHash = await guard.dispatch(permitted, submit);
    assert.equal(claimHash, "0x" + "ab".repeat(32));
    await assert.rejects(guard.dispatch(permitted, submit), /already attempted/);
    assert.deepEqual(guard.inventory(), { dispatchAttempted: true, dispatchCount: 1 });
    assert.equal(requestsSeen.filter((request) => request.methods.includes("eth_sendTransaction")).length, 1,
      "The one guarded faucet submission must be the only write forwarded to the endpoint.");

    const evidence = {
      startedAt,
      finishedAt: new Date().toISOString(),
      viemVersion: JSON.parse(fs.readFileSync(
        require.resolve("viem").replace(/_cjs[\\/]+index\.js$/, "package.json"), "utf8")).version,
      transport: { batchSize: 50, waitMs: 10, retryCount: 0, endpoint: "127.0.0.1:ephemeral" },
      intercepted: intercepted.map((request) => ({
        shape: request.shape,
        methods: request.methods,
        ids: request.ids,
        blockTags: request.blockTags,
      })),
      forwarded: sanitizedRequests(),
      pinnedBlockCall: { method: "eth_call", blockTag: "0x2a", preserved: true },
      batchCorrelation: {
        requestIds: batch.ids,
        responseIds: responseIdsSent[requestsSeen.indexOf(batch)],
        resolvedResults: { eth_chainId: chainId, eth_blockNumber: blockNumber, eth_getBalance: balance },
        verified: true,
      },
      rejected: {
        unknownMethod: true, directWrite: true, mixedBatch: true, malformedPayload: true,
        forwardedWriteCountBeforeGuard: 0,
      },
      faucet: {
        method: "eth_sendTransaction", selector: faucetData, value: "0x0",
        senderMatches: true, targetMatches: true,
        dispatchAttempted: guard.inventory().dispatchAttempted,
        dispatchCount: guard.inventory().dispatchCount,
        duplicateRejected: true,
      },
    };
    const evidencePath = process.env.FLUXDEX_BATCH_TEST_EVIDENCE;
    if (evidencePath) fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
  } finally {
    await new Promise((resolve, reject) => endpoint.close((error) => error ? reject(error) : resolve()));
  }
});
