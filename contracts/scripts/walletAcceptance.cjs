const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { Interface, parseEther, parseUnits, ZeroAddress, keccak256, toUtf8Bytes } = require("ethers");
const { frontendOrigin: origin, localRpcUrl: rpcUrl, waitForFrontend } = require("./frontendReadiness.cjs");
const { activateTaskPanel } = require("./taskNavigation.cjs");
const { beginTransactionOperation, captureOnlyNewTransactions } = require("./transactionCapture.cjs");

const token = new Interface([
  "function balanceOf(address) view returns (uint256)",
  "function faucetState() view returns (uint256,uint256,uint256,uint256)",
  "function totalSupply() view returns (uint256)",
  "function faucet()",
  "function approve(address,uint256)",
]);
const factory = new Interface(["function getPair(address,address) view returns (address)"]);
const pair = new Interface([
  "function reserve0() view returns (uint256)", "function reserve1() view returns (uint256)",
  "function token0() view returns (address)", "function token1() view returns (address)",
  "function factory() view returns (address)",
]);
const router = new Interface([
  "function getAmountsOut(uint256,address[]) view returns (uint256[])",
  "function addLiquidity(address,address,uint256,uint256,uint256,uint256,address,uint256)",
  "function removeLiquidity(address,address,uint256,uint256,uint256,address,uint256)",
  "function swapExactTokensForTokens(uint256,uint256,address[],address,uint256)",
  "function addLiquidityQMS(address,uint256,uint256,uint256,address,uint256)",
  "function removeLiquidityQMS(address,uint256,uint256,uint256,address,uint256)",
  "function swapExactQMSForTokens(uint256,address[],address,uint256)",
  "function swapExactTokensForQMS(uint256,uint256,address[],address,uint256)",
]);
const wqms = new Interface([
  "function deposit() payable",
  "function withdraw(uint256)",
  "function approve(address,uint256)",
  "function transfer(address,uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
]);
let rpcId = 0;
async function directRpc(method, params = []) {
  const response = await fetch(rpcUrl, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const body = await response.json();
  if (!response.ok || body.error) throw new Error(body.error?.message ?? "Local RPC failed.");
  return body.result;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function verifyDigest({ digest, ...body }) {
  assert.equal(keccak256(toUtf8Bytes(canonicalJson(body))), digest);
}

async function main() {
  const { chromium } = require(process.env.FLUXDEX_PLAYWRIGHT);
  const record = JSON.parse(fs.readFileSync(process.env.FLUXDEX_RECORD_FILE, "utf8"));
  const admission = process.env.FLUXDEX_LOCAL_ADMISSION_FILE &&
    JSON.parse(fs.readFileSync(process.env.FLUXDEX_LOCAL_ADMISSION_FILE, "utf8"));
  const output = process.env.FLUXDEX_ACCEPTANCE_OUTPUT;
  const providerMode = process.env.FLUXDEX_PROVIDER_SMOKE;
  const swapOnly = process.env.FLUXDEX_ACCEPTANCE_JOURNEY === "mock-swaps";
  const liquidityExit = process.env.FLUXDEX_ACCEPTANCE_JOURNEY === "liquidity-exit";
  const nativeExit = process.env.FLUXDEX_ACCEPTANCE_JOURNEY === "native-withdrawal";
  const nativeJourney = nativeExit || process.env.FLUXDEX_ACCEPTANCE_JOURNEY === "native-qms";
  const nativeResume = process.env.FLUXDEX_NATIVE_RESUME === "1";
  const reviewOnly = process.env.FLUXDEX_REVIEW_ONLY === "1";
  const providerOnly = ["1", "lifecycle", "mixed", "native"].includes(providerMode);
  if (nativeExit) assert(!providerOnly && !admission && !nativeResume, "Native withdrawal requires a fresh core local fixture.");
  if (swapOnly) assert(!providerOnly && !admission, "Mock Swap acceptance requires the frontend and core local assets only.");
  if (liquidityExit) assert(!providerOnly && !admission, "Liquidity exit acceptance requires the frontend and core local assets only.");
  fs.mkdirSync(output, { recursive: true });
  const roles = Object.fromEntries(record.contracts.map(({ role, address }) => [role, address]));
  const assets = {
    tUSDC: { address: roles.TestUSDC, decimals: 18 },
    tUSDT: { address: roles.TestUSDT, decimals: 18 },
    WQMS: { address: roles.WQMS, decimals: 18 },
    ...(admission ? Object.fromEntries(admission.assets.map((asset) => [asset.symbol, asset])) : {}),
  };
  if (admission) {
    assert.equal(admission.deploymentId, record.deploymentId);
    assert.equal(admission.chainId, 31337);
    assert.equal(admission.genesisHash, record.network.genesisHash);
    assert.equal(admission.approval, "local-swap-and-liquidity");
  }
  const allowedAssets = new Set(Object.values(assets).map(({ address }) => address));
  const account = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
  let checkpoint = "verify isolated release";
  const retryRpc = nativeJourney && process.env.FLUXDEX_RPC_RECOVERY === "1";
  let nonce;
  const { createLocalAcceptanceRpc, verifyRecoveryIdentity } = require("./localAcceptanceRpc.cjs");
  const nodeStatus = () => {
    const pid = Number(process.env.FLUXDEX_HARDHAT_PID);
    if (!Number.isSafeInteger(pid) || pid <= 0) return { pid: null, alive: false };
    try { process.kill(pid, 0); return { pid, alive: true }; }
    catch { return { pid, alive: false }; }
  };
  if (retryRpc) assert(nodeStatus().alive, "Owned Hardhat process is unavailable.");
  const reliability = retryRpc ? createLocalAcceptanceRpc({
    url: rpcUrl, checkpoint: () => checkpoint, nodeStatus,
    diagnostics: (entry) => fs.appendFileSync(path.join(output, "rpc-diagnostics.jsonl"), JSON.stringify(entry) + "\n"),
    recover: (read, hashes) => verifyRecoveryIdentity(read, { record, account, nonce, hashes, runtimeHash: keccak256 }),
  }) : undefined;
  const rpc = reliability?.rpc ?? directRpc;
  if (retryRpc) {
    fs.writeFileSync(path.join(output, "rpc-diagnostics.jsonl"), "", { flag: "wx" });
    process.once("exit", () => fs.writeFileSync(path.join(output, "rpc-stats.json"), JSON.stringify(reliability.stats(), null, 2)));
  }
  const verifyNode = async () => {
    assert.equal(await rpc("eth_chainId"), "0x7a69");
    assert.equal((await rpc("eth_getBlockByNumber", ["0x0", false])).hash, record.network.genesisHash);
    assert.equal((await rpc("eth_getBlockByNumber", ["0x" + BigInt(record.confirmation.blockNumber).toString(16), false])).hash,
      record.confirmation.blockHash);
  };
  assert.equal(record.environment, "local");
  assert.equal(record.network.chainId, 31337);
  assert.equal(record.status, "verified");
  verifyDigest(record);
  if (admission) verifyDigest(admission);
  await verifyNode();
  if (retryRpc) nonce = BigInt(await rpc("eth_getTransactionCount", [account, "latest"]));
  assert((await rpc("eth_accounts")).includes(account));
  await Promise.all(record.contracts.map(async ({ address, expectedRuntimeHash }) =>
    assert.equal(keccak256(await rpc("eth_getCode", [address, "latest"])), expectedRuntimeHash)));
  await Promise.all((admission?.assets ?? []).map(async ({ address, runtimeHash }) =>
    assert.equal(keccak256(await rpc("eth_getCode", [address, "latest"])), runtimeHash)));
  if (nativeJourney) fs.writeFileSync(path.join(output, "browser-release-verification.json"), JSON.stringify({
    deploymentId: record.deploymentId, rpcUrl, chainId: 31337, network: record.network,
    confirmation: record.confirmation, contracts: record.contracts.map(({ role, address, expectedRuntimeHash }) =>
      ({ role, address, expectedRuntimeHash })),
  }, null, 2));
  console.log("Verified loopback release " + record.deploymentId);

  async function read(address, abi, name, args = [], block = "latest") {
    return abi.decodeFunctionResult(name, await rpc("eth_call", [{ to: address, data: abi.encodeFunctionData(name, args) }, block]));
  }
  const balance = async (address, owner = account) => (await read(address, token, "balanceOf", [owner]))[0];
  const getPair = async (a = roles.TestUSDC, b = roles.TestUSDT, block) =>
    (await read(roles.DEXFactory, factory, "getPair", [a, b], block))[0].toLowerCase();
  const verifiedPools = new Set();
  async function verifyPool(a, b, block) {
    const address = await getPair(a, b, block);
    assert.notEqual(address, ZeroAddress);
    assert.equal(await getPair(b, a, block), address);
    assert.equal((await read(address, pair, "factory", [], block))[0].toLowerCase(), roles.DEXFactory);
    const tokens = await Promise.all(["token0", "token1"].map(async (name) => (await read(address, pair, name, [], block))[0].toLowerCase()));
    assert.deepEqual(tokens, [a, b].sort());
    verifiedPools.add(address);
    return address;
  }
  async function withdrawalSnapshot(pool, percent) {
    const lp = await balance(pool);
    const redeemed = lp * BigInt(percent) / 100n;
    const [supply] = await read(pool, token, "totalSupply");
    const tokens = await Promise.all(["token0", "token1"].map(async (name) => (await read(pool, pair, name))[0]));
    const balances = await Promise.all(tokens.map(async (address) => ({
      address, before: await balance(address), expected: await balance(address, pool) * redeemed / supply,
    })));
    return { remaining: lp - redeemed, balances };
  }
  async function checkWithdrawal(pool, snapshot) {
    assert.equal(await balance(pool), snapshot.remaining);
    assert.equal(await balance(pool, pool), 0n);
    assert.equal(await balance(pool, roles.DEXRouter), 0n);
    for (const { address, before, expected } of snapshot.balances) {
      assert.equal(await balance(address) - before, expected);
    }
  }
  const receipts = [];
  const transactions = [];
  const writeEvidence = (name, data) => fs.writeFileSync(path.join(output, name),
    JSON.stringify(data, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2));
  let pendingSwap;
  let pendingWithdrawal;
  let pendingNative;
  checkpoint = "open application";
  const browserErrors = [];
  if (!providerOnly) {
    const ready = await waitForFrontend();
    console.log(`FluxDEX shell ready (HTTP ${ready.status}, ${ready.bytes} bytes).`);
  }
  const browser = await chromium.launch({ channel: "msedge", headless: true, args: ["--disable-extensions"] });
  const context = await browser.newContext({
    viewport: { width: 1600, height: 900 }, reducedMotion: nativeJourney ? "no-preference" : "reduce", serviceWorkers: "block", locale: "en-US", timezoneId: "UTC",
  });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return url.origin === origin || url.origin === rpcUrl ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on("pageerror", (error) => browserErrors.push({ type: "pageerror", message: error.message }));
  page.on("console", (message) => {
    if (message.type() === "error" && browserErrors.length < 100) browserErrors.push({ type: "console", message: message.text() });
  });
  page.on("requestfailed", (request) => {
    if (browserErrors.length >= 100) return;
    const url = new URL(request.url());
    browserErrors.push({ type: "requestfailed", url: url.origin + url.pathname, message: request.failure()?.errorText });
  });
  await page.exposeBinding("fluxLocalRequest", async ({ frame }, { method, params = [] }) => {
    assert.equal(new URL(frame.url()).origin, origin);
    if (method === "eth_requestAccounts" || method === "eth_accounts") return [account];
    if (method === "wallet_switchEthereumChain") {
      assert.deepEqual(params, [{ chainId: "0x7a69" }]);
      await verifyNode();
      return null;
    }
    if (method === "eth_sendTransaction" || method === "eth_estimateGas") {
      const [tx] = params;
      assert.equal(params.length, 1);
      assert.equal(tx.from?.toLowerCase(), account);
      assert(tx.chainId === undefined || Number(tx.chainId) === 31337);
      const value = BigInt(tx.value ?? 0);
      await verifyNode();
      const target = tx.to?.toLowerCase();
      const data = tx.data ?? tx.input;
      let confirmationDisabled;
      let pendingControl;
      if (target === roles.DEXRouter) {
        const call = router.parseTransaction({ data });
        assert(call);
        if (nativeExit && method === "eth_sendTransaction") {
          assert(pendingNative && ["addLiquidityQMS", "removeLiquidityQMS"].includes(call.name),
            "Native withdrawal journey only dispatches reviewed native liquidity operations.");
        }
        if (nativeJourney && method === "eth_sendTransaction" && call.name.startsWith("swap")) {
          assert(pendingNative?.id, "Native Swap has no ready, reviewed operation.");
        }
        const payable = ["addLiquidityQMS", "swapExactQMSForTokens"].includes(call.name);
        assert(payable ? value > 0n : value === 0n);
        const args = call.args;
        const swapPath = call.name.startsWith("swap") ? args[call.name === "swapExactQMSForTokens" ? 1 : 2] : undefined;
        const route = swapPath ?? (call.name === "addLiquidityQMS" ? [args[0], roles.WQMS] :
          call.name === "removeLiquidityQMS" ? [args[0], roles.WQMS] :
          [args[0], args[1]]);
        assert.equal(route.length, 2);
        assert(route.every((address) => allowedAssets.has(address.toLowerCase())));
        assert.equal(args[args.length - 2].toLowerCase(), account);
        if (swapOnly) assert.equal(call.name, pendingSwap ? "swapExactTokensForTokens" : "addLiquidity");
      } else {
        assert(allowedAssets.has(target) || verifiedPools.has(target));
        const call = target === roles.WQMS ? wqms.parseTransaction({ data }) : token.parseTransaction({ data });
        assert(call && (call.name === "approve" || call.name === "deposit" || call.name === "withdraw" ||
          (call.name === "faucet" && [roles.TestUSDC, roles.TestUSDT].includes(target))));
        assert(call.name === "deposit" ? value > 0n : value === 0n);
        if (call.name === "approve") {
          assert([roles.DEXRouter, ...verifiedPools].some((address) =>
            address.toLowerCase() === call.args[0].toLowerCase()),
            "Approval spender is outside the verified DEX Router or pair.");
        }
      }
      if (nativeJourney && method === "eth_sendTransaction" && pendingNative) {
        assert.equal(tx.from.toLowerCase(), pendingNative.account ?? account);
        assert([pendingNative.approval, pendingNative.transaction].some((request) =>
          request && target === request.to && data === request.data &&
          value === BigInt(request.value ?? 0)), "Dispatch differs from reviewed native transaction or exact approval.");
        assert(!transactions.slice(pendingNative.start).some((entry) =>
          entry.to === target && entry.data === data), "Duplicate native lifecycle dispatch.");
        const dialogConfirm = page.getByRole("dialog").filter({ hasText: /Review/i })
          .getByRole("button", { name: "Confirming…", exact: true });
        pendingControl = await dialogConfirm.count() ? "review confirmation" : "Native action while review is closed";
        confirmationDisabled = await (pendingControl === "review confirmation" ? dialogConfirm :
          page.locator("#swap .swap-card > button.primary-btn, #liquidity .liquidity-card > button.primary-btn").first()).isDisabled({ timeout: 2_000 }).catch(() => false);
      }
      if (swapOnly && method === "eth_sendTransaction" && pendingSwap) {
        assert([pendingSwap.approval, pendingSwap.swap].some((request) =>
          request && target === request.to && data === request.data), "Dispatch differs from reviewed Swap or exact approval.");
        assert(!transactions.slice(pendingSwap.start).some((entry) => entry.to === target && entry.data === data), "Duplicate Swap dispatch.");
        const reviewConfirm = page.getByRole("dialog", { name: "Review swap", exact: true })
          .getByRole("button", { name: "Confirming…", exact: true });
        pendingControl = await reviewConfirm.count() ? "review confirmation" : "Swap action while review is closed";
        confirmationDisabled = await (pendingControl === "review confirmation" ? reviewConfirm :
          page.locator("#swap .swap-card > button.primary-btn")).isDisabled({ timeout: 2_000 }).catch(() => false);
      }
      if (liquidityExit && method === "eth_sendTransaction" && pendingWithdrawal) {
        assert([pendingWithdrawal.approval, pendingWithdrawal.remove].some((request) =>
          request && target === request.to && data === request.data), "Dispatch differs from reviewed LP approval or withdrawal.");
        assert(!transactions.slice(pendingWithdrawal.start).some((entry) => entry.to === target && entry.data === data),
          "Duplicate liquidity withdrawal dispatch.");
        const dialogConfirm = page.getByRole("dialog", { name: "Review liquidity", exact: true })
          .getByRole("button", { name: "Confirming…", exact: true });
        pendingControl = await dialogConfirm.count() ? "review confirmation" : "Liquidity action while review is closed";
        confirmationDisabled = await (pendingControl === "review confirmation" ? dialogConfirm :
          page.locator("#liquidity .liquidity-card > button.primary-btn")).isDisabled({ timeout: 2_000 }).catch(() => false);
      }
      const previousVerifiedBlock = swapOnly && method === "eth_sendTransaction"
        ? await page.locator(".network-strip").getAttribute("data-verified-block", { timeout: 3_000 }).catch(() => null)
        : undefined;
      const result = await rpc(method, params);
      if (method === "eth_sendTransaction") {
        const observedReceipt = swapOnly ? await rpc("eth_getTransactionReceipt", [result]).catch(() => null) : null;
        transactions.push({ hash: result, to: target, data, confirmationDisabled, pendingControl, previousVerifiedBlock,
          receiptObservedAt: observedReceipt ? Date.now() : undefined });
        if (swapOnly || nativeJourney) writeEvidence("submitted.json", { deploymentId: record.deploymentId, transactions });
      }
      return result;
    }
    assert(["eth_chainId", "eth_getBalance", "eth_call", "eth_getCode", "eth_blockNumber",
      "eth_getBlockByNumber", "eth_getTransactionReceipt", "eth_getTransactionByHash",
      "eth_gasPrice", "eth_getTransactionCount"].includes(method), "Unsupported wallet method: " + method);
    await verifyNode();
    return rpc(method, params);
  });
  await page.addInitScript(({ account }) => {
    const listeners = new Map();
    const provider = {
      isMetaMask: true,
      selectedAddress: account,
      chainId: "0x7a69",
      request: (request) => window.fluxLocalRequest(request),
      on(event, listener) {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event).add(listener);
        return provider;
      },
      removeListener(event, listener) {
        listeners.get(event)?.delete(listener);
        return provider;
      },
    };
    Object.defineProperty(window, "ethereum", { value: provider });
  }, { account });

  async function capture(label, start, count) {
    const operation = beginTransactionOperation({
      transactions: transactions.slice(0, start),
      account,
      chainId: 31337,
      deploymentId: record.deploymentId,
      id: `${label}-${Date.now()}`,
      approval: undefined,
      routerTransaction: pendingNative?.transaction,
    });
    let unique;
    const deadline = Date.now() + 30_000;
    do {
      unique = captureOnlyNewTransactions(operation, transactions);
      if (unique.length >= count) break;
      if (Date.now() >= deadline) {
        throw new Error(`Transaction capture timeout for ${label}: expected ${count} new transaction(s), observed ${unique.length}.`);
      }
      await delay(50);
    } while (true);
    assert.equal(unique.length, count, "Unexpected transaction count for " + label);
    const captured = [];
    for (const sent of unique) {
      const receipt = await rpc("eth_getTransactionReceipt", [sent.hash]);
      const tx = await rpc("eth_getTransactionByHash", [sent.hash]);
      if (!receipt || receipt.status !== "0x1") throw new Error(`Transaction reverted or receipt unavailable: ${sent.hash}`);
      assert.equal(receipt.transactionHash, sent.hash);
      assert.equal((await rpc("eth_getBlockByNumber", [receipt.blockNumber, false])).hash, receipt.blockHash);
      assert.equal(tx.from, account);
      assert.equal(tx.to, sent.to);
      assert.equal(tx.input, sent.data);
      const entry = { label, ...sent, receipt };
      receipts.push(entry);
      captured.push(entry);
    }
    fs.writeFileSync(path.join(output, "receipts.json"), JSON.stringify({ deploymentId: record.deploymentId, receipts }, null, 2));
    console.log(label + ": " + receipts.slice(start).map(({ hash }) => hash).join(", "));
    if (!providerOnly && !nativeJourney) {
      await page.getByRole("button", { name: "Dismiss notification" }).click();
    }
    return captured;
  }
  const nav = (name) => activateTaskPanel(page, name);
  const screenshot = async (label) => {
    assert(await page.locator("dialog[open]").evaluate((dialog) => {
      const rect = dialog.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
    }));
    await page.screenshot({ path: path.join(output, label + ".png") });
  };
  const confirm = () => page.getByRole("button", { name: "Confirm and sign" }).click();
  const waitFor = (message) => page.getByRole("status").filter({ hasText: message }).waitFor();
  async function verifyProviderRestrictions() {
    for (const request of [
      { method: "wallet_switchEthereumChain", params: [{ chainId: "0x4c18" }] },
      { method: "wallet_addEthereumChain", params: [{ rpcUrls: ["https://example.com"] }] },
      { method: "eth_sendTransaction", params: [{ from: account, to: account, data: "0x" }] },
      { method: "eth_sendTransaction", params: [{ from: ZeroAddress, to: roles.TestUSDC, data: token.encodeFunctionData("faucet") }] },
    ]) {
      assert(await page.evaluate(async (request) => {
        try { await window.ethereum.request(request); return false; } catch { return true; }
      }, request));
    }
    assert.equal(transactions.length, 0);
  }
  try {
    if (providerOnly) {
      const smokeUrl = origin + "/__fluxdex_provider_smoke";
      await page.route(smokeUrl, (route) => route.fulfill({
        contentType: "text/html", body: "<!doctype html><title>FluxDEX provider smoke</title>",
      }));
      await page.goto(smokeUrl);
      const request = (method, params) => page.evaluate(
        ({ method, params }) => window.ethereum.request({ method, params }), { method, params },
      );
      assert.deepEqual(await request("eth_requestAccounts"), [account]);
      assert.equal(await request("eth_chainId"), "0x7a69");
      await verifyProviderRestrictions();
      const deadline = () => Math.ceil(Date.now() / 1000) + 1200;
      const send = (to, abi, name, args, value = 0n) =>
        request("eth_sendTransaction", [{
          from: account, to, data: abi.encodeFunctionData(name, args), value: "0x" + value.toString(16),
        }]);
      const approve = (address, amount) => send(address, token, "approve", [roles.DEXRouter, amount]);
      async function providerTokenLifecycle(left, right, deposits) {
        const { address: a, decimals: decimalsA } = assets[left];
        const { address: b, decimals: decimalsB } = assets[right];
        assert.equal(await getPair(a, b), ZeroAddress);
        let depositedA = 0n;
        let depositedB = 0n;
        for (const [unitsA, unitsB] of deposits) {
          const amountA = parseUnits(unitsA, decimalsA);
          const amountB = parseUnits(unitsB, decimalsB);
          const before = await Promise.all([balance(a), balance(b)]);
          const start = transactions.length;
          await approve(a, amountA);
          await approve(b, amountB);
          await send(roles.DEXRouter, router, "addLiquidity",
            [a, b, amountA, amountB, amountA * 995n / 1000n, amountB * 995n / 1000n, account, deadline()]);
          await capture(`provider-only add ${unitsA} ${left} and ${unitsB} ${right}`, start, 3);
          assert.equal(before[0] - await balance(a), amountA);
          assert.equal(before[1] - await balance(b), amountB);
          depositedA += amountA;
          depositedB += amountB;
        }
        const pool = await verifyPool(a, b);
        assert.equal(await balance(a, pool), depositedA);
        assert.equal(await balance(b, pool), depositedB);
        for (const [from, to] of [[left, right], [right, left]]) {
          const { address: input, decimals } = assets[from];
          const { address: output } = assets[to];
          const amount = parseUnits(decimals === 18 ? "1" : "1.000001", decimals);
          const start = transactions.length;
          const before = await Promise.all([balance(input), balance(output), balance(input, pool), balance(output, pool)]);
          const expected = (await read(roles.DEXRouter, router, "getAmountsOut", [amount, [input, output]]))[0][1];
          await approve(input, amount);
          await send(roles.DEXRouter, router, "swapExactTokensForTokens",
            [amount, expected * 995n / 1000n, [input, output], account, deadline()]);
          await capture(`provider-only swap ${from} to ${to}`, start, 2);
          assert.equal(before[0] - await balance(input), amount);
          assert.equal(await balance(output) - before[1], expected);
          assert.equal(await balance(input, pool) - before[2], amount);
          assert.equal(before[3] - await balance(output, pool), expected);
        }
        for (const percent of [25, 100]) {
          const amount = await balance(pool) * BigInt(percent) / 100n;
          const snapshot = await withdrawalSnapshot(pool, percent);
          const minima = [a, b].map((address) => snapshot.balances
            .find((asset) => asset.address.toLowerCase() === address).expected * 995n / 1000n);
          const start = transactions.length;
          await approve(pool, amount);
          await send(roles.DEXRouter, router, "removeLiquidity",
            [a, b, amount, ...minima, account, deadline()]);
          await capture(`provider-only remove ${percent}% ${left}/${right} liquidity`, start, 2);
          await checkWithdrawal(pool, snapshot);
        }
      }
      if (providerMode === "lifecycle") {
        await providerTokenLifecycle("tUSDC", "tUSDT", [["100", "100"], ["10", "10"]]);
        return;
      }
      if (providerMode === "mixed") {
        assert(admission);
        await providerTokenLifecycle("USDC", "WBTC", [["100.000001", "100.00000001"]]);
        await providerTokenLifecycle("USDT", "WETH", [["100.000001", "100.00000001"]]);
        return;
      }
      if (providerMode === "native") {
        assert(admission);
        const stable = assets.USDT.address;
        const wrapped = assets.WQMS.address;
        const amountToken = parseUnits("100", 6);
        const amountNative = parseEther("10");
        assert.equal(await getPair(stable, wrapped), ZeroAddress);
        let start = transactions.length;
        await approve(stable, amountToken);
        await send(roles.DEXRouter, router, "addLiquidityQMS",
          [stable, amountToken, amountToken * 995n / 1000n, amountNative * 995n / 1000n, account, deadline()], amountNative);
        await capture("provider-only native liquidity", start, 2);
        const pool = await verifyPool(stable, wrapped);
        assert.equal(await balance(stable, pool), amountToken);
        assert.equal(await balance(wrapped, pool), amountNative);
        for (const [from, to, units, method] of [
          ["QMS", "USDT", "0.1", "swapExactQMSForTokens"],
          ["USDT", "QMS", "1", "swapExactTokensForQMS"],
          ["USDT", "WQMS", "1", "swapExactTokensForTokens"],
          ["WQMS", "USDT", "0.01", "swapExactTokensForTokens"],
        ]) {
          const input = from === "USDT" ? stable : wrapped;
          const output = to === "USDT" ? stable : wrapped;
          const amount = parseUnits(units, from === "USDT" ? 6 : 18);
          const path = [input, output];
          const expected = (await read(roles.DEXRouter, router, "getAmountsOut", [amount, path]))[0][1];
          const minimum = expected * 995n / 1000n;
          assert(minimum > 0n);
          const before = to === "QMS" ? BigInt(await rpc("eth_getBalance", [account, "latest"])) : await balance(output);
          start = transactions.length;
          if (from === "QMS") {
            await send(roles.DEXRouter, router, method, [minimum, path, account, deadline()], amount);
          } else {
            await approve(input, amount);
            await send(roles.DEXRouter, router, method, [amount, minimum, path, account, deadline()]);
          }
          await capture(`provider-only swap ${from} to ${to}`, start, from === "QMS" ? 1 : 2);
          if (to === "QMS") {
            const fees = receipts.slice(start).reduce((total, { receipt }) =>
              total + BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice), 0n);
            assert.equal(BigInt(await rpc("eth_getBalance", [account, "latest"])) - before + fees, expected);
          } else {
            assert.equal(await balance(output) - before, expected);
          }
        }
        return;
      }
      for (const role of ["TestUSDC", "TestUSDT"]) {
        const address = roles[role];
        const before = await balance(address);
        const inventory = (await read(address, token, "faucetState"))[3];
        const start = transactions.length;
        await request("eth_sendTransaction", [{ from: account, to: address, data: token.encodeFunctionData("faucet") }]);
        await capture(role + " provider smoke claim", start, 1);
        assert.equal(await balance(address) - before, parseEther("10000"));
        assert.equal(inventory - (await read(address, token, "faucetState"))[3], parseEther("10000"));
      }
      return;
    }
    const { createPairSelector, selectionCatalog } = require("./pairSelection.cjs");
    const selectPair = createPairSelector(page, {
      catalog: selectionCatalog(roles, record.network, record.deploymentId, admission),
      network: record.network,
      wrapper: roles.WQMS,
    });
    await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 300_000 });
    console.log("Isolated frontend loaded");
    checkpoint = "connect injected wallet and verify deployment";
    await page.getByRole("button", { name: "Connect Wallet" }).click();
    const walletOption = page.getByRole("dialog").getByText(/Injected|MetaMask|Browser Wallet/i).first();
    try {
      await walletOption.click({ timeout: 5_000 });
    } catch {
      await page.keyboard.press("Escape").catch(() => undefined);
    }
    if (swapOnly || nativeJourney) {
      // RainbowKit's connected button abbreviates the address more than the
      // wallet-operation notice. Accept its short display, then bind the full
      // address through the injected account and reviewed transaction recipient.
      const shortAccount = new RegExp(`^${account.slice(0, 4)}(?:${account.slice(4, 6)})?(?:…|\\.{3})${account.slice(-4)}$`, "i");
      const wallet = page.locator(".wallet-pill").filter({ hasText: shortAccount });
      await wallet.waitFor({ timeout: 20_000 });
      assert.deepEqual(await page.evaluate(() => window.ethereum.request({ method: "eth_accounts" })), [account]);
      const ribbon = page.locator(".network-strip");
      await ribbon.getByText("31337", { exact: true }).waitFor();
      await ribbon.getByText("Contracts verified", { exact: true }).waitFor();
      writeEvidence("wallet.json", { account, label: await wallet.innerText(), network: await ribbon.innerText(),
        deploymentId: record.deploymentId, genesis: record.network.genesisHash });
      await page.screenshot({ path: path.join(output, "wallet-connected.png") });
    } else await page.locator(".wallet-pill").waitFor({ timeout: 20_000 });
    console.log("Disposable account connected");
    await verifyProviderRestrictions();
    if (!nativeResume) await nav("faucet");
    const faucetRoles = nativeJourney ? [["TestUSDC", "tUSDC"]] : [["TestUSDC", "tUSDC"], ["TestUSDT", "tUSDT"]];
    for (const [role, symbol] of nativeResume ? [] : faucetRoles) {
      checkpoint = "claim " + symbol + " via Faucet UI";
      const address = roles[role];
      const before = await balance(address);
      const inventory = (await read(address, token, "faucetState"))[3];
      const start = transactions.length;
      await page.locator("#faucet .faucet-row").filter({ hasText: symbol }).getByRole("button", { name: "Claim 10000" }).click();
      await page.getByRole("button", { name: "Confirm claim" }).waitFor();
      await screenshot("faucet-" + symbol);
      await page.getByRole("button", { name: "Confirm claim" }).click();
      await page.getByRole("status").filter({ hasText: /Operation confirmed|delivered to your wallet/i }).waitFor({ timeout: 180_000 });
      await capture(symbol + " claim", start, 1);
      assert.equal(await balance(address) - before, parseEther("10000"));
      assert.equal(inventory - (await read(address, token, "faucetState"))[3], parseEther("10000"));
    }
    await nav("liquidity");
    if (nativeJourney) {
      const { runNativeQmsAcceptance } = require("./nativeQmsAcceptance.cjs");
      const nativeOptions = {
        page, read, rpc, pair, token, router, wqms, roles, account, record, transactions,
        selectPair, screenshot, confirm, waitFor, capture, writeEvidence,
        setPending: (value) => { pendingNative = value; },
        setCheckpoint: (value) => { checkpoint = value; },
        resumeNative: nativeResume,
        reviewOnly,
      };
      await runNativeQmsAcceptance({ ...nativeOptions, afterInitialDeposit: nativeExit ? async (pool, deposit) => {
        checkpoint = "fixture settled: verify canonical factory pair and token order";
        writeEvidence("post-fixture-rpc-checkpoint.json", { checkpoint, pool, deposit: deposit.hash, block: deposit.receipt.blockNumber });
        assert.equal(await verifyPool(roles.WQMS, roles.TestUSDC, deposit.receipt.blockNumber), pool);
        const { runNativeWithdrawal } = require("./nativeWithdrawalAcceptance.cjs");
        await runNativeWithdrawal({ ...nativeOptions, pool, deposit, output, retryRpc });
      } : undefined });
      await page.screenshot({ path: path.join(output, "final-application.png") });
      writeEvidence("browser-diagnostics.json", { browserErrors, checkpoint });
      return;
    }
    checkpoint = "create and fund the mock pair via Liquidity UI";
    assert.equal(await getPair(), ZeroAddress);
    await selectPair("liquidity", "tUSDC", "tUSDT");
    for (const amount of (swapOnly || liquidityExit) ? ["100"] : ["100", "10"]) {
      const start = transactions.length;
      const balances = await Promise.all([balance(roles.TestUSDC), balance(roles.TestUSDT)]);
      await page.getByLabel("Token A amount").fill(amount);
      await page.getByLabel("Token B amount").fill(amount);
      await page.getByRole("button", { name: "Add liquidity" }).click();
      await page.getByRole("dialog", { name: "Review liquidity" }).waitFor();
      await screenshot("liquidity-add-" + amount);
      await confirm();
      await waitFor("Liquidity added.");
      await capture("add liquidity " + amount, start, 3);
      const args = router.decodeFunctionData("addLiquidity", transactions[start + 2].data);
      assert(args[4] > 0n && args[5] > 0n);
      for (const tx of transactions.slice(start, start + 2)) {
        assert.equal(token.decodeFunctionData("approve", tx.data)[1], parseEther(amount));
      }
      assert.equal(balances[0] - await balance(roles.TestUSDC), parseEther(amount));
      assert.equal(balances[1] - await balance(roles.TestUSDT), parseEther(amount));
    }
    const pool = await verifyPool(roles.TestUSDC, roles.TestUSDT);
    const seed = parseEther((swapOnly || liquidityExit) ? "100" : "110");
    assert.equal((await read(pool, pair, "reserve0"))[0], seed);
    assert.equal((await read(pool, pair, "reserve1"))[0], seed);
    assert(await balance(pool) > 0n);
    if (swapOnly) {
      const { runMockSwaps, verifyMockPoolSetup } = require("./mockSwapAcceptance.cjs");
      await verifyMockPoolSetup({ read, pair, token, roles, pool, account, receipts, writeEvidence });
      await nav("swap");
      await runMockSwaps({
        page, read, rpc, pair, token, router, roles, pool, account, assets, record, transactions,
        selectPair, screenshot, confirm, waitFor, capture, writeEvidence,
        deposit: receipts.find(({ label, to }) => label === "add liquidity 100" && to === roles.DEXRouter),
        setPending: (value) => { pendingSwap = value; },
        setCheckpoint: (value) => { checkpoint = value; },
      });
      await page.screenshot({ path: path.join(output, "final-application.png") });
      writeEvidence("browser-diagnostics.json", { browserErrors });
      return;
    }
    if (liquidityExit) {
      const { runLiquidityExit } = require("./liquidityExitAcceptance.cjs");
      await runLiquidityExit({
        page, read, rpc, pair, token, router, roles, pool, account, record, transactions,
        selectPair, screenshot, confirm, waitFor, capture, writeEvidence,
        setPending: (value) => { pendingWithdrawal = value; },
        setCheckpoint: (value) => { checkpoint = value; },
      });
      await page.screenshot({ path: path.join(output, "final-application.png") });
      writeEvidence("browser-diagnostics.json", { browserErrors });
      return;
    }
    await nav("swap");
    for (const [from, to] of [["tUSDC", "tUSDT"], ["tUSDT", "tUSDC"]]) {
      await selectPair("swap", from, to);
      await page.getByLabel("Input amount").fill("1");
      const start = transactions.length;
      const [input, output] = [assets[from].address, assets[to].address];
      const [beforeInput, beforeOutput] = await Promise.all([balance(input), balance(output)]);
      const [poolInput, poolOutput] = await Promise.all([balance(input, pool), balance(output, pool)]);
      const expected = (await read(roles.DEXRouter, router, "getAmountsOut", [parseEther("1"), [input, output]]))[0][1];
      await page.getByRole("button", { name: "Review swap" }).click();
      await page.getByRole("dialog", { name: "Review swap" }).waitFor();
      await screenshot("swap-" + from);
      await confirm();
      await waitFor("Swap confirmed.");
      await capture("swap " + from, start, 2);
      assert.equal(token.decodeFunctionData("approve", transactions[start].data)[1], parseEther("1"));
      assert(router.decodeFunctionData("swapExactTokensForTokens", transactions[start + 1].data)[1] > 0n);
      assert.equal(beforeInput - await balance(input), parseEther("1"));
      assert.equal(await balance(output) - beforeOutput, expected);
      assert.equal(await balance(input, pool) - poolInput, parseEther("1"));
      assert.equal(poolOutput - await balance(output, pool), expected);
    }
    await nav("liquidity");
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    for (const percent of [25, 100]) {
      await page.getByRole("button", { name: percent + "%", exact: true }).click();
      const snapshot = await withdrawalSnapshot(pool, percent);
      const start = transactions.length;
      await page.getByRole("button", { name: "Remove " + percent + "% liquidity" }).click();
      await page.getByRole("dialog", { name: "Review liquidity" }).waitFor();
      await screenshot("liquidity-remove-" + percent);
      await confirm();
      await waitFor("Liquidity removed.");
      await capture("remove liquidity " + percent, start, 2);
      await checkWithdrawal(pool, snapshot);
    }
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await selectPair("liquidity", "QMS", "tUSDC");
    await page.getByLabel("Token A amount").fill("10");
    await page.getByLabel("Token B amount").fill("100");
    let nativeStart = transactions.length;
    await page.getByRole("button", { name: "Add liquidity" }).click();
    await page.getByRole("dialog", { name: "Review liquidity" }).waitFor();
    await screenshot("native-liquidity");
    await confirm();
    await waitFor("Liquidity added.");
    await capture("native liquidity", nativeStart, 2);
    await verifyPool(roles.WQMS, roles.TestUSDC);
    await nav("swap");
    for (const [from, to, amount, selector] of [
      ["QMS", "tUSDC", "0.1", "swapExactQMSForTokens"],
      ["tUSDC", "QMS", "1", "swapExactTokensForQMS"],
      ["tUSDC", "WQMS", "1", "swapExactTokensForTokens"],
      ["WQMS", "tUSDC", "0.01", "swapExactTokensForTokens"],
    ]) {
      await selectPair("swap", from, to);
      await page.getByLabel("Input amount").fill(amount);
      nativeStart = transactions.length;
      await page.getByRole("button", { name: "Review swap" }).click();
      await page.getByRole("dialog", { name: "Review swap" }).waitFor();
      await screenshot("swap-" + from + "-" + to);
      const a = from === "QMS" ? assets.WQMS : assets[from];
      const b = to === "QMS" ? assets.WQMS : assets[to];
      const expected = (await read(roles.DEXRouter, router, "getAmountsOut", [parseEther(amount), [a.address, b.address]]))[0][1];
      const before = to === "QMS" ? BigInt(await rpc("eth_getBalance", [account, "latest"])) : await balance(b.address);
      await confirm();
      await waitFor("Swap confirmed.");
      await capture("swap " + from + " to " + to, nativeStart, from === "QMS" ? 1 : 2);
      const sent = transactions.at(-1);
      assert.equal(router.parseTransaction({ data: sent.data }).name, selector);
      if (to === "QMS") {
        const fees = receipts.slice(nativeStart).reduce((total, { receipt }) =>
          total + BigInt(receipt.effectiveGasPrice) * BigInt(receipt.gasUsed), 0n);
        assert.equal(BigInt(await rpc("eth_getBalance", [account, "latest"])) - before + fees, expected);
      } else {
        assert.equal(await balance(b.address) - before, expected);
      }
    }
    if (admission) {
      await nav("faucet");
      await page.getByRole("button", { name: "All assets" }).click();
      for (const { symbol } of admission.assets) {
        const row = page.locator("dialog[open] .faucet-row").filter({ hasText: "Local " + symbol });
        await row.waitFor();
        assert.equal(await row.getByRole("button", { name: /Claim/ }).count(), 0);
      }
      await screenshot("local-acquisition-directory");
      await page.keyboard.press("Escape");
      for (const [left, right] of [["USDC", "WBTC"], ["USDT", "WETH"]]) {
        await nav("liquidity");
        await page.getByRole("button", { name: "Add", exact: true }).click();
        await selectPair("liquidity", left, right);
        const [a, b] = [assets[left], assets[right]];
        assert.equal(await getPair(a.address, b.address), ZeroAddress);
        await page.getByLabel("Token A amount").fill("100.000001");
        await page.getByLabel("Token B amount").fill("100.00000001");
        let start = transactions.length;
        await page.getByRole("button", { name: "Add liquidity" }).click();
        await page.getByRole("dialog", { name: "Review liquidity" }).waitFor();
        await screenshot("mixed-add-" + left);
        await confirm();
        await waitFor("Liquidity added.");
        await capture("mixed liquidity " + left + "/" + right, start, 3);
        assert.equal(token.decodeFunctionData("approve", transactions[start].data)[1], parseUnits("100.000001", a.decimals));
        assert.equal(token.decodeFunctionData("approve", transactions[start + 1].data)[1], parseUnits("100.00000001", b.decimals));
        const lpToken = await verifyPool(a.address, b.address);
        await nav("swap");
        await selectPair("swap", left, right);
        await page.getByLabel("Input amount").fill("1.000001");
        const before = await balance(b.address);
        start = transactions.length;
        await page.getByRole("button", { name: "Review swap" }).click();
        await page.getByRole("dialog", { name: "Review swap" }).waitFor();
        await screenshot("mixed-swap-" + left);
        await confirm();
        await waitFor("Swap confirmed.");
        await capture("mixed swap " + left + "/" + right, start, 2);
        assert.equal(token.decodeFunctionData("approve", transactions[start].data)[1], parseUnits("1.000001", a.decimals));
        assert(await balance(b.address) > before);
        await nav("liquidity");
        await page.getByRole("button", { name: "Remove", exact: true }).click();
        for (const percent of [25, 100]) {
          await page.getByRole("button", { name: percent + "%", exact: true }).click();
          const snapshot = await withdrawalSnapshot(lpToken, percent);
          start = transactions.length;
          await page.getByRole("button", { name: "Remove " + percent + "% liquidity" }).click();
          await page.getByRole("dialog", { name: "Review liquidity" }).waitFor();
          await confirm();
          await waitFor("Liquidity removed.");
          await capture("mixed withdrawal " + left + " " + percent + "%", start, 2);
          await checkWithdrawal(lpToken, snapshot);
        }
      }
    }
  } catch (error) {
    if (swapOnly || nativeJourney) {
      await page.content().then((html) => fs.writeFileSync(path.join(output, "failure.html"), html)).catch(() => {});
      const readText = (locator) => locator.innerText({ timeout: 2_000 }).catch(() => null);
      const submitted = [];
      for (const entry of transactions) {
        const receipt = await rpc("eth_getTransactionReceipt", [entry.hash]).catch(() => null);
        const block = receipt && await rpc("eth_getBlockByNumber", [receipt.blockNumber, false]).catch(() => null);
        submitted.push({ ...entry, receipt, canonical: Boolean(block && block.hash === receipt.blockHash) });
      }
      writeEvidence("failure.json", { checkpoint, reason: error.message, browserErrors, submitted,
        pair: await page.locator("#swap .token-select").allTextContents().catch(() => []),
        wallet: await readText(page.locator(".wallet-pill")), network: await readText(page.locator(".network-strip")),
        blocks: await page.locator(".network-strip").evaluate((element) => ({ ...element.dataset })).catch(() => null),
        pool: await page.locator("#swap .swap-card").evaluate((element) => ({ ...element.dataset })).catch(() => null),
        statuses: await page.getByRole("status").allTextContents().catch(() => []),
        review: await readText(page.getByRole("dialog")),
      });
    }
    console.error(await page.locator("body").innerText({ timeout: 3000 }).catch(() => page.url()));
    await page.screenshot({ path: path.join(output, "failure.png"), timeout: 3000 }).catch(() => {});
    throw error;
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
