const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Interface, ZeroAddress, formatUnits, keccak256, parseEther, toUtf8Bytes } = require("ethers");
const {
  frontendOrigin, localRpcUrl, waitForFrontend,
} = require("./frontendReadiness.cjs");
const { activateTaskPanel } = require("./taskNavigation.cjs");
const { createPairSelector, selectionCatalog } = require("./pairSelection.cjs");
const {
  beginTransactionOperation, observeTransactionRequest, settleOperationReceipts,
} = require("./transactionCapture.cjs");
const {
  createLocalAcceptanceRpc, verifyRecoveryIdentity,
} = require("./localAcceptanceRpc.cjs");

const ACCOUNT = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const CHAIN_ID = 31337;
const tokenInterface = new Interface([
  "function balanceOf(address) view returns (uint256)",
  "function faucet()",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
]);
const factoryInterface = new Interface(["function getPair(address,address) view returns (address)"]);
const pairInterface = new Interface([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function getReserves() view returns (uint112,uint112,uint32)",
]);
const faucetSelector = tokenInterface.getFunction("faucet").selector;
const rpcReads = new Set([
  "eth_accounts", "eth_chainId", "eth_blockNumber", "eth_call", "eth_estimateGas",
  "eth_getBalance", "eth_getBlockByNumber", "eth_getCode", "eth_getTransactionByHash",
  "eth_getTransactionCount", "eth_getTransactionReceipt", "eth_gasPrice", "eth_maxPriorityFeePerGas",
]);

function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((key) =>
      JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function verifyRecordDigest({ digest, ...body }) {
  assert.equal(keccak256(toUtf8Bytes(canonicalJson(body))), digest, "Local deployment record digest mismatch.");
}

function createFaucetOnlyWriteGuard({ account, chainId, faucetAddress }) {
  assert(account && faucetAddress && Number.isInteger(chainId), "Faucet allowlist identity is incomplete.");
  let dispatchAttempted = false;
  let dispatchCount = 0;

  function validate(request) {
    assert.equal(request.from?.toLowerCase(), account.toLowerCase(), "Application write sender is not the disposable wallet.");
    assert.equal(request.chainId === undefined ? chainId : Number(request.chainId), chainId,
      "Application write chain is not the verified local chain.");
    assert.equal(request.to?.toLowerCase(), faucetAddress.toLowerCase(), "Application write target is not the verified tUSDC faucet.");
    assert.equal((request.data ?? request.input)?.toLowerCase(), faucetSelector,
      "Application write is not the no-argument tUSDC faucet claim.");
    assert.equal(BigInt(request.value ?? 0), 0n, "The tUSDC faucet claim must send zero native value.");
  }

  return Object.freeze({
    validateEstimate(request) {
      validate(request);
    },
    async dispatch(request, submit) {
      validate(request);
      assert.equal(typeof submit, "function", "A guarded submit callback is required.");
      assert.equal(dispatchAttempted, false, "The single permitted faucet transaction was already attempted.");
      dispatchAttempted = true;
      const result = await submit(request);
      dispatchCount++;
      return result;
    },
    inventory() {
      return Object.freeze({ dispatchAttempted, dispatchCount });
    },
  });
}

function activeLiquidityPanel(page) {
  return page.locator('#liquidity[aria-hidden="false"]:not([inert])');
}

function createBrowserRpcRoute({ frontendOrigin, localRpcUrl, rpcReads, faucetGuard, rejectedWriteAttempts, writeEvidence }) {
  return async function browserRpcRoute(route) {
    const url = new URL(route.request().url());
    if (url.origin === frontendOrigin) return route.continue();
    if (url.origin !== localRpcUrl) return route.abort();
    if (route.request().method() === "POST") {
      let payload;
      try {
        payload = route.request().postDataJSON();
      } catch {
        payload = undefined;
      }
      const requests = Array.isArray(payload) ? payload : [payload];
      const methods = requests.map((request) => request?.method);
      const denied = requests.filter((request) =>
        request?.method === "eth_sendTransaction" || request?.method === "eth_sendRawTransaction" ||
        request?.method === "wallet_sendCalls" || !rpcReads.has(request?.method));
      const deniedEstimates = [];
      for (const request of requests) {
        if (request?.method !== "eth_estimateGas") continue;
        try {
          faucetGuard.validateEstimate(request.params?.[0] ?? {});
        } catch {
          deniedEstimates.push(request);
        }
      }
      if (denied.length || deniedEstimates.length || !requests.length || requests.some((request) => !request)) {
        const blocked = [...denied, ...deniedEstimates];
        rejectedWriteAttempts.push({
          methods,
          payloadShape: Array.isArray(payload) ? "json-rpc-batch" : payload ? "json-rpc-object" : "unparsed",
          selectors: blocked.map((request) => {
            const data = request?.params?.[0]?.data ?? request?.params?.[0]?.input;
            return typeof data === "string" ? data.slice(0, 10) : undefined;
          }),
          reason: "Browser RPC request was rejected before forwarding by the read-only/faucet-only policy.",
        });
        writeEvidence("blocked-write-attempts.json", rejectedWriteAttempts);
        return route.abort("blockedbyclient");
      }
    }
    return route.continue();
  };
}

function reviewButton(panel) {
  return panel.getByRole("button", { name: "Add liquidity", exact: true });
}

function reviewDialog(panel) {
  return panel.getByRole("dialog", { name: "Review liquidity", exact: true });
}

function assertReviewEligibility(diagnostic) {
  const checks = diagnostic.eligibility;
  const required = [
    "activePanel", "addMode", "canonicalPair", "positiveAmounts",
    "nativeBalanceWithGasReserve", "sufficientCounterpartBalance", "balancesReady",
    "balanceFreshAfterClaim", "deploymentVerified", "walletIdentityMatches", "coordinatorAvailable", "poolIsInitial",
    "actionable",
  ];
  for (const name of required) {
    assert.equal(Object.hasOwn(checks, name), true, `Review eligibility diagnostic is missing: ${name}`);
  }
  for (const [name, passed] of Object.entries(checks)) {
    assert.equal(passed, true, `Review eligibility failed: ${name}`);
  }
  assert.equal(diagnostic.inputs.tokenA, "0.1");
  assert.equal(diagnostic.inputs.tokenB, "100");
  assert.equal(diagnostic.locator.count, 1, "Review control must resolve to one active-panel button.");
  assert.equal(diagnostic.locator.disabled, false, "Review control is disabled.");
}

function validateReview(review, expected) {
  assert.equal(review.pool, "QMS / tUSDC");
  assert.deepEqual(review.tokenAddresses.map((address) => address.toLowerCase()),
    [expected.wrapper.toLowerCase(), expected.tUSDC.toLowerCase()]);
  assert.equal(review.maximumDesired, "0.1 QMS · 100 tUSDC");
  assert.equal(review.expectedConsumed, "0.1 QMS · 100 tUSDC");
  assert.equal(review.minimumAccepted, "0.0995 QMS · 99.5 tUSDC");
  assert.equal(review.recipient.toLowerCase(), expected.account.toLowerCase(),
    "Review recipient differs from the disposable wallet.");
  assert(BigInt(review.minimumQms) > 0n && BigInt(review.minimumTUSDC) > 0n,
    "Reviewed liquidity minima must both be nonzero.");
  assert(/^\d+$/.test(review.quoteBlock) && /^\d+$/.test(review.currentBlock), "Review quote block is missing.");
  assert(BigInt(review.quoteBlock) <= BigInt(review.currentBlock));
  assert(BigInt(review.currentBlock) - BigInt(review.quoteBlock) <= 1n, "Review quote block is stale.");
  assert(review.quoteExpires && review.transactionDeadline, "Quote expiry or transaction deadline is missing.");
  const seconds = (value) => {
    const match = value.match(/^(\d{1,2}):(\d{2}):(\d{2})\s?(AM|PM)$/i);
    assert(match, `Invalid review clock value: ${value}`);
    const hour = Number(match[1]) % 12 + (match[4].toUpperCase() === "PM" ? 12 : 0);
    return hour * 3600 + Number(match[2]) * 60 + Number(match[3]);
  };
  const forward = (target, base) => (target - base + 86_400) % 86_400;
  const nowText = new Date(review.validatedAt).toLocaleTimeString("en-US", { timeZone: "UTC" });
  const quoteRemaining = forward(seconds(review.quoteExpires), seconds(nowText));
  const deadlineRemaining = forward(seconds(review.transactionDeadline), seconds(nowText));
  assert(quoteRemaining > 0 && quoteRemaining <= 60, "Review quote is expired or has an invalid expiry.");
  assert(deadlineRemaining >= 19 * 60 && deadlineRemaining <= 20 * 60, "Review deadline is invalid or stale.");
  assert.equal(forward(seconds(review.transactionDeadline), seconds(review.quoteExpires)), 19 * 60);
  assert.equal(review.handler.phase, "ready", "Review dialog was not created by a successful current quote.");
  assert(Number(review.handler.attempts) > 0, "Review handler was not reached.");
}

async function safeCaptureFailure(actions, stage, error) {
  const evidence = { stage, error: error instanceof Error ? error.message : String(error), diagnostics: {} };
  for (const [name, read] of Object.entries(actions.failureReads ?? {})) {
    try {
      evidence.diagnostics[name] = await read();
    } catch (diagnosticError) {
      evidence.diagnostics[name] = {
        unavailable: diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError),
      };
    }
  }
  try {
    await actions.writeEvidence("review-failure.json", evidence);
  } catch (writeError) {
    evidence.evidenceWriteError = writeError instanceof Error ? writeError.message : String(writeError);
  }
  return evidence;
}

async function runReviewSequence(actions, expected) {
  const requiredActions = [
    "connect", "claim", "verifyClaim", "waitForCoordinator", "waitForBalance", "navigate",
    "selectPair", "selectAddMode", "enterAmounts", "captureBefore", "clickReview",
    "captureAfterClick", "waitForReview", "readReview", "screenshot", "transactionInventory",
    "cancelReview", "waitForReviewClosed", "writeEvidence",
  ];
  for (const name of requiredActions) {
    assert.equal(typeof actions[name], "function", `Review runner action is undefined: ${name}`);
  }
  let stage = "connect";
  try {
    await actions.connect();
    stage = "claim faucet";
    const claim = await actions.claim();
    stage = "verify canonical faucet receipt";
    await actions.verifyClaim(claim);
    stage = "wait for coordinator completion";
    await actions.waitForCoordinator();
    stage = "activate Liquidity";
    await actions.navigate();
    stage = "select Add mode and canonical pair";
    await actions.selectAddMode();
    await actions.selectPair();
    stage = "wait for confirmed frontend balance";
    await actions.waitForBalance();
    stage = "enter amounts";
    await actions.enterAmounts();
    stage = "capture review eligibility";
    const before = await actions.captureBefore();
    assertReviewEligibility(before);
    await actions.writeEvidence("review-before-click.json", before);
    stage = "click actual Review control";
    await actions.clickReview();
    const afterClick = await actions.captureAfterClick();
    await actions.writeEvidence("review-after-click.json", afterClick);
    stage = "wait for review dialog";
    await actions.waitForReview();
    stage = "validate review";
    const reviewed = await actions.readReview();
    validateReview(reviewed, expected);
    await actions.screenshot();
    await actions.writeEvidence("review-opened.json", reviewed);
    const inventoryBeforeCancel = await actions.transactionInventory();
    stage = "cancel review";
    await actions.cancelReview();
    await actions.waitForReviewClosed();
    const inventoryAfterCancel = await actions.transactionInventory();
    assert.deepEqual(inventoryAfterCancel, inventoryBeforeCancel, "Review cancellation dispatched an application transaction.");
    assert.equal(inventoryAfterCancel.length, 1, "The Faucet claim must be the sole application transaction.");
    await actions.writeEvidence("review-cancelled.json", {
      cancelled: true,
      inventoryBeforeCancel,
      inventoryAfterCancel,
    });
    return { before, reviewed, cancelled: true, transactionInventory: inventoryAfterCancel };
  } catch (error) {
    await safeCaptureFailure(actions, stage, error);
    throw error;
  }
}

async function verifyLocalRelease(record, rpc, runtimeHash = keccak256) {
  assert.equal(record.environment, "local");
  assert.equal(record.network.chainId, CHAIN_ID);
  assert.equal(record.status, "verified");
  verifyRecordDigest(record);
  assert.equal(await rpc("eth_chainId"), "0x7a69", "RPC is not chain 31337.");
  const genesis = await rpc("eth_getBlockByNumber", ["0x0", false]);
  assert.equal(genesis?.hash, record.network.genesisHash, "Local genesis does not match the record.");
  const confirmationTag = "0x" + BigInt(record.confirmation.blockNumber).toString(16);
  const confirmation = await rpc("eth_getBlockByNumber", [confirmationTag, false]);
  assert.equal(confirmation?.hash, record.confirmation.blockHash, "Deployment confirmation block is not canonical.");
  for (const contract of record.contracts) {
    const code = await rpc("eth_getCode", [contract.address, "latest"]);
    assert.equal(runtimeHash(code), contract.expectedRuntimeHash, `Runtime hash mismatch for ${contract.role}.`);
  }
  assert((await rpc("eth_accounts")).some((address) => address.toLowerCase() === ACCOUNT),
    "Disposable wallet is not available on the isolated node.");
  return { chainId: CHAIN_ID, rpcUrl: localRpcUrl, genesisHash: genesis.hash, confirmation };
}

async function balanceOf(rpc, address, account, blockTag) {
  const data = tokenInterface.encodeFunctionData("balanceOf", [account]);
  const raw = await rpc("eth_call", [{ to: address, data }, blockTag]);
  return BigInt(tokenInterface.decodeFunctionResult("balanceOf", raw)[0]);
}

function installInjectedWallet(page, request) {
  return page.exposeBinding("fluxLocalRequest", async ({ frame }, payload) => {
    assert.equal(new URL(frame.url()).origin, frontendOrigin, "Wallet requested from an unexpected origin.");
    return request(payload);
  }).then(() => page.addInitScript(({ account }) => {
    const listeners = new Map();
    const provider = {
      isMetaMask: true,
      selectedAddress: account,
      chainId: "0x7a69",
      request: (payload) => window.fluxLocalRequest(payload),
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
  }, { account: ACCOUNT }));
}

function writeEvidence(output, name, value) {
  fs.writeFileSync(path.join(output, name), JSON.stringify(value, (_key, item) =>
    typeof item === "bigint" ? item.toString() : item, 2));
}

async function main() {
  const recordPath = process.env.FLUXDEX_RECORD_FILE;
  const output = process.env.FLUXDEX_ACCEPTANCE_OUTPUT;
  const playwrightPath = process.env.FLUXDEX_PLAYWRIGHT;
  const hardhatPid = Number(process.env.FLUXDEX_HARDHAT_PID);
  assert(recordPath && output && playwrightPath && Number.isSafeInteger(hardhatPid) && hardhatPid > 0,
    "Set FLUXDEX_RECORD_FILE, FLUXDEX_ACCEPTANCE_OUTPUT, FLUXDEX_PLAYWRIGHT and FLUXDEX_HARDHAT_PID.");
  assert(os.freemem() >= 2 * 1024 ** 3, "At least 2 GiB physical memory must be available.");
  const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  const roles = Object.fromEntries(record.contracts.map(({ role, address }) => [role, address]));
  assert(roles.TestUSDC && roles.WQMS && roles.DEXFactory, "The verified release is missing required token roles.");
  fs.mkdirSync(output, { recursive: true });

  const browserErrors = [];
  const applicationTransactions = [];
  const rejectedWriteAttempts = [];
  const startedAt = new Date().toISOString();
  const resourceSnapshot = () => ({
    capturedAt: new Date().toISOString(),
    totalMemoryBytes: os.totalmem(),
    freeMemoryBytes: os.freemem(),
    process: process.memoryUsage(),
  });
  writeEvidence(output, "resources-start.json", resourceSnapshot());
  let checkpoint = "verify local deployment";
  let nonce;
  const nodeStatus = () => {
    try { process.kill(hardhatPid, 0); return { pid: hardhatPid, alive: true }; }
    catch { return { pid: hardhatPid, alive: false }; }
  };
  assert(nodeStatus().alive, "The owned local Hardhat process is unavailable.");
  const recovery = createLocalAcceptanceRpc({
    url: localRpcUrl,
    checkpoint: () => checkpoint,
    nodeStatus,
    diagnostics: (entry) => fs.appendFileSync(path.join(output, "rpc-diagnostics.jsonl"), JSON.stringify(entry) + "\n"),
    recover: (read, hashes) => verifyRecoveryIdentity(read, {
      record, account: ACCOUNT, nonce, hashes, runtimeHash: keccak256,
    }),
  });
  const rpc = recovery.rpc;
  fs.writeFileSync(path.join(output, "rpc-diagnostics.jsonl"), "", { flag: "wx" });
  process.once("exit", () => writeEvidence(output, "rpc-stats.json", recovery.stats()));
  const release = await verifyLocalRelease(record, rpc);
  nonce = BigInt(await rpc("eth_getTransactionCount", [ACCOUNT, "latest"]));
  const faucetGuard = createFaucetOnlyWriteGuard({
    account: ACCOUNT, chainId: CHAIN_ID, faucetAddress: roles.TestUSDC,
  });
  const writeOperation = beginTransactionOperation({
    transactions: applicationTransactions,
    account: ACCOUNT,
    chainId: CHAIN_ID,
    deploymentId: record.deploymentId,
    id: `tusdc-claim-${Date.now()}`,
    approval: undefined,
    routerTransaction: {
      to: roles.TestUSDC,
      data: faucetSelector,
      value: "0",
    },
  });

  let browser;
  try {
    await waitForFrontend();
    const { chromium } = require(playwrightPath);
    browser = await chromium.launch({ channel: "msedge", headless: true, args: ["--disable-extensions"] });
    const context = await browser.newContext({
      viewport: { width: 1600, height: 900 }, locale: "en-US", timezoneId: "UTC",
      serviceWorkers: "block", reducedMotion: "no-preference",
    });
    await context.route("**/*", createBrowserRpcRoute({
      frontendOrigin, localRpcUrl, rpcReads, faucetGuard, rejectedWriteAttempts,
      writeEvidence: (name, value) => writeEvidence(output, name, value),
    }));
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.on("pageerror", (error) => browserErrors.push({ type: "pageerror", message: error.message }));
    page.on("console", (message) => {
      if (message.type() === "error") browserErrors.push({ type: "console", message: message.text() });
    });
    page.on("requestfailed", (request) => browserErrors.push({
      type: "requestfailed",
      url: new URL(request.url()).origin + new URL(request.url()).pathname,
      message: request.failure()?.errorText,
    }));
    await installInjectedWallet(page, async ({ method, params = [] }) => {
    if (method === "eth_requestAccounts" || method === "eth_accounts") return [ACCOUNT];
    if (method === "wallet_switchEthereumChain") {
      assert.deepEqual(params, [{ chainId: "0x7a69" }]);
      assert.equal(await rpc("eth_chainId"), "0x7a69");
      return null;
    }
    if (method === "eth_estimateGas") {
      assert.equal(params.length, 1);
      faucetGuard.validateEstimate(params[0]);
      return rpc(method, params);
    }
    if (method === "eth_sendTransaction") {
      assert.equal(params.length, 1);
      const transaction = params[0];
      observeTransactionRequest(writeOperation, {
        from: transaction.from,
        chainId: transaction.chainId,
        to: transaction.to,
        data: transaction.data ?? transaction.input,
        value: transaction.value,
      });
      return faucetGuard.dispatch(transaction, async (allowed) => {
        const hash = await rpc("eth_sendTransaction", [allowed]);
        applicationTransactions.push({
          hash, from: allowed.from.toLowerCase(), chainId: CHAIN_ID,
          to: allowed.to.toLowerCase(), data: (allowed.data ?? allowed.input).toLowerCase(),
          value: BigInt(allowed.value ?? 0).toString(),
        });
        writeEvidence(output, "application-transactions.json", {
          allowed: "one tUSDC faucet claim",
          transactions: applicationTransactions,
          guard: faucetGuard.inventory(),
        });
        return hash;
      });
    }
    assert(rpcReads.has(method), `Wallet RPC method is outside the read-only allowlist: ${method}`);
    return rpc(method, params);
    });
    const faucetAddress = roles.TestUSDC;
    let claim;
    let claimStartedAt;
    let panel;
    let selectPair;

    const beforeClickAndReview = async () => {
      const activePanel = activeLiquidityPanel(page);
      const add = reviewButton(activePanel);
      const addCount = await add.count();
      const blockNumber = await rpc("eth_blockNumber");
      const blockTag = "0x" + BigInt(blockNumber).toString(16);
        const [nativeBalance, tUSDCBalance] = await Promise.all([
          rpc("eth_getBalance", [ACCOUNT, blockTag]).then(BigInt),
          balanceOf(rpc, faucetAddress, ACCOUNT, blockTag),
        ]);
      const actualQms = (await activePanel.getByLabel("Token A amount").inputValue()).trim();
      const actualUsdc = (await activePanel.getByLabel("Token B amount").inputValue()).trim();
      const rows = await activePanel.locator(".amount-top").evaluateAll((elements) =>
        elements.map((element) => ({
          text: element.innerText,
          rawBalance: element.dataset.balanceRaw,
          status: element.dataset.balanceStatus,
          updatedAt: Number(element.dataset.balanceUpdatedAt),
          fetching: element.dataset.balanceFetching === "true",
        })));
      const strip = page.locator(".network-strip");
      const status = await page.getByRole("status").allTextContents();
      const poolAddressRaw = await rpc("eth_call", [{
        to: roles.DEXFactory,
        data: factoryInterface.encodeFunctionData("getPair", [roles.WQMS, faucetAddress]),
      }, blockTag]);
      const pairAddress = factoryInterface.decodeFunctionResult("getPair", poolAddressRaw)[0];
      const pool = pairAddress.toLowerCase() === ZeroAddress.toLowerCase() ? {
        exists: false, address: pairAddress, reserves: null,
      } : {
        exists: true,
        address: pairAddress,
        token0: pairInterface.decodeFunctionResult("token0", await rpc("eth_call", [{
          to: pairAddress, data: pairInterface.encodeFunctionData("token0"),
        }, blockTag]))[0],
        token1: pairInterface.decodeFunctionResult("token1", await rpc("eth_call", [{
          to: pairAddress, data: pairInterface.encodeFunctionData("token1"),
        }, blockTag]))[0],
        reserves: pairInterface.decodeFunctionResult("getReserves", await rpc("eth_call", [{
          to: pairAddress, data: pairInterface.encodeFunctionData("getReserves"),
        }, blockTag])).slice(0, 2),
      };
      const nativeMax = await activePanel.getAttribute("data-native-max");
      const buttonText = await add.innerText();
      const buttonDisabled = await add.isDisabled();
      const nativeFrontend = rows[0]?.rawBalance === undefined ? undefined : BigInt(rows[0].rawBalance);
      const tokenFrontend = rows[1]?.rawBalance === undefined ? undefined : BigInt(rows[1].rawBalance);
      const deploymentData = await strip.evaluate((element) => ({ ...element.dataset }));
      const selectedWallet = await page.evaluate(() => window.ethereum?.selectedAddress);
      const coordinatorElement = page.locator('[role="status"][data-operation-phase]').last();
      const coordinator = await coordinatorElement.count() ? {
        type: await coordinatorElement.getAttribute("data-operation-type"),
        phase: await coordinatorElement.getAttribute("data-operation-phase"),
        busy: await coordinatorElement.getAttribute("data-operation-busy"),
        chain: await coordinatorElement.getAttribute("data-operation-chain"),
        account: await coordinatorElement.getAttribute("data-operation-account"),
        text: await coordinatorElement.innerText(),
      } : { phase: "idle", busy: "false" };
      const diagnostic = {
        capturedAt: new Date().toISOString(),
        activePanel: await page.locator("#liquidity").getAttribute("aria-hidden") === "false",
        mode: await activePanel.locator(".segmented button[aria-pressed='true']").allTextContents(),
        tokens: [
          { symbol: "QMS", poolAsset: roles.WQMS, native: true },
          { symbol: "tUSDC", address: faucetAddress, native: false },
        ],
        inputs: {
          tokenA: actualQms, tokenB: actualUsdc,
          parsedTokenA: parseEther(actualQms), parsedTokenB: parseEther(actualUsdc),
        },
        balances: {
          block: BigInt(blockNumber), actualQms: nativeBalance, actualTUSDC: tUSDCBalance,
          frontend: rows, nativeMax: nativeMax === null ? undefined : BigInt(nativeMax),
          frontendRawQms: nativeFrontend, frontendRawTUSDC: tokenFrontend,
        },
        readiness: {
          balanceAStatus: rows[0]?.status, balanceBStatus: rows[1]?.status,
          balanceAUpdatedAt: rows[0]?.updatedAt, balanceBUpdatedAt: rows[1]?.updatedAt,
          balanceAFetching: rows[0]?.fetching, balanceBFetching: rows[1]?.fetching,
          quotePhase: await activePanel.getAttribute("data-review-phase"),
          quoteAttempts: await activePanel.getAttribute("data-review-attempts"),
          quoteBlock: null,
          quoteStatus: "not generated before click; prepareAdd runs in the Review handler",
          pool,
        },
        deployment: {
          text: await strip.innerText(),
          blocks: deploymentData,
        },
        coordinator: { ...coordinator, statusMessages: status },
        wallet: { selected: selectedWallet, expected: ACCOUNT },
        button: {
          text: buttonText, disabled: buttonDisabled,
          ariaDisabled: await add.getAttribute("aria-disabled"), locatorCount: addCount,
          trialActionable: false,
        },
        visibleMessages: await page.locator(".inline-error, .toast-error, [role='alert']").allTextContents(),
        eligibility: {
          activePanel: await page.locator("#liquidity").getAttribute("aria-hidden") === "false",
          addMode: (await activePanel.locator(".segmented button[aria-pressed='true']").innerText()).trim() === "Add",
          canonicalPair: (await activePanel.locator("button.token-select").allTextContents())
            .some((text) => text.includes("QMS")) &&
            (await activePanel.locator("button.token-select").allTextContents()).some((text) => text.includes("tUSDC")),
          positiveAmounts: parseEther(actualQms) > 0n && parseEther(actualUsdc) > 0n,
          nativeBalanceWithGasReserve: nativeMax !== null && nativeFrontend !== undefined &&
            nativeFrontend >= parseEther(actualQms) && parseEther(actualQms) <= BigInt(nativeMax),
          sufficientCounterpartBalance: tokenFrontend !== undefined &&
            tokenFrontend >= parseEther(actualUsdc) && tUSDCBalance >= parseEther(actualUsdc),
          balancesReady: rows.length === 2 && rows.every((row) =>
            row.status === "success" && !row.fetching && Number.isFinite(row.updatedAt) && row.updatedAt > 0),
          balanceFreshAfterClaim: rows.length === 2 && rows.every((row) => row.updatedAt > claimStartedAt),
          deploymentVerified: deploymentData.deploymentStatus === "ready" &&
            deploymentData.deploymentReady === "true" && deploymentData.deploymentCanWrite === "true" &&
            Boolean(deploymentData.verifiedBlock),
          walletIdentityMatches: typeof selectedWallet === "string" &&
            selectedWallet.toLowerCase() === ACCOUNT.toLowerCase(),
          coordinatorAvailable: coordinator.busy !== "true" && !buttonText.includes("Another wallet operation") && !buttonDisabled,
          poolIsInitial: !pool.exists,
          actionable: false,
        },
        locator: { count: addCount, disabled: buttonDisabled, text: buttonText },
      };
      await add.click({ trial: true });
      diagnostic.button.trialActionable = true;
      diagnostic.eligibility.actionable = true;
      diagnostic.readiness.quoteStatus += "; Review button passed Playwright trial click actionability";
      writeEvidence(output, "review-eligibility-before-click.json", diagnostic);
      return diagnostic;
    };

    const getReview = async () => {
      const dialog = reviewDialog(activeLiquidityPanel(page));
      const row = async (label) => dialog.locator(".review-rows > div")
        .filter({ has: page.getByText(label, { exact: true }) }).locator("strong").innerText();
      const [pool, maximumDesired, expectedConsumed, minimumAccepted, recipient, quoteExpires, transactionDeadline] =
        await Promise.all([
          row("Pool"), row("Maximum desired"), row("Expected consumed"), row("Minimum accepted"),
          row("Recipient"), row("Quote expires"), row("Transaction deadline"),
        ]);
      const minimumAmounts = minimumAccepted.match(/^([\d.]+) QMS · ([\d.]+) tUSDC$/);
      assert(minimumAmounts, `Unexpected minimum accepted display: ${minimumAccepted}`);
      const [minimumQms, minimumTUSDC] = minimumAmounts.slice(1).map((amount) => parseEther(amount));
      const validatedAt = Date.now();
      return {
        pool,
        tokenAddresses: [roles.WQMS, faucetAddress],
        maximumDesired, expectedConsumed, minimumAccepted, recipient,
        minimumQms: minimumQms.toString(),
        minimumTUSDC: minimumTUSDC.toString(),
        quoteExpires, transactionDeadline,
        quoteBlock: (await dialog.getByText(/^Quoted at block \d+$/).innerText()).match(/\d+$/)[0],
        currentBlock: BigInt(await rpc("eth_blockNumber")).toString(),
        validatedAt,
        handler: {
          phase: await activeLiquidityPanel(page).getAttribute("data-review-phase"),
          attempts: await activeLiquidityPanel(page).getAttribute("data-review-attempts"),
        },
      };
    };
    const clickState = { attempted: false, completed: false, error: undefined };
    let claimBefore;
    const reviewActions = {
      async connect() {
        checkpoint = "connect disposable wallet";
        await page.goto(frontendOrigin, { waitUntil: "domcontentloaded" });
        await page.getByRole("button", { name: "Connect Wallet" }).click();
        const option = page.getByRole("dialog").getByText(/Injected|MetaMask|Browser Wallet/i).first();
        await option.click({ timeout: 5_000 });
        await page.locator(".wallet-pill").getByText(/0x3C.*93BC/i).waitFor();
        assert.deepEqual(await page.evaluate(() => window.ethereum.request({ method: "eth_accounts" })), [ACCOUNT]);
        await page.locator(".network-strip").getByText("31337", { exact: true }).waitFor();
        await page.locator(".network-strip").getByText("Contracts verified", { exact: true }).waitFor();
        writeEvidence(output, "release-verification.json", {
          ...release, deploymentId: record.deploymentId, confirmation: record.confirmation,
          contracts: record.contracts.map(({ role, address, expectedRuntimeHash }) => ({ role, address, expectedRuntimeHash })),
          wallet: ACCOUNT,
        });
      },
      async claim() {
        checkpoint = "claim tUSDC via Faucet";
        claimBefore = await balanceOf(rpc, faucetAddress, ACCOUNT, "latest");
        const faucetPanel = await activateTaskPanel(page, "faucet");
        const faucetRow = faucetPanel.locator(".faucet-row").filter({ hasText: "tUSDC" });
        claimStartedAt = Date.now();
        await faucetRow.getByRole("button", { name: "Claim 10000", exact: true }).click();
        await page.getByRole("dialog", { name: "Review test token claim", exact: true }).waitFor();
        await page.getByRole("dialog", { name: "Review test token claim", exact: true })
          .getByRole("button", { name: "Confirm claim", exact: true }).click();
        const [settledClaim] = await settleOperationReceipts({
          operation: writeOperation, transactions: applicationTransactions, rpc,
        });
        assert(settledClaim);
        claim = settledClaim;
        return claim;
      },
      async verifyClaim(result) {
        assert.equal(result.hash, claim.hash);
        const canonicalBlock = await rpc("eth_getBlockByNumber", [claim.receipt.blockNumber, false]);
        assert.equal(canonicalBlock?.hash, claim.receipt.blockHash);
        assert.equal(claim.transaction.to.toLowerCase(), faucetAddress.toLowerCase());
        assert.equal(claim.transaction.input.toLowerCase(), faucetSelector);
        assert.equal(BigInt(claim.transaction.value ?? 0), 0n);
        const transfer = claim.receipt.logs.map((log) => {
          if (log.address.toLowerCase() !== faucetAddress.toLowerCase()) return undefined;
          try { return tokenInterface.parseLog(log); } catch { return undefined; }
        }).find((event) => event?.name === "Transfer" &&
          event.args.from === ZeroAddress && event.args.to.toLowerCase() === ACCOUNT);
        assert(transfer, "Canonical faucet receipt has no transfer to the disposable wallet.");
        assert.equal(transfer.args.value, parseEther("10000"));
        assert.equal(await balanceOf(rpc, faucetAddress, ACCOUNT, claim.receipt.blockNumber),
          claimBefore + parseEther("10000"));
        writeEvidence(output, "faucet-receipt.json", {
          hash: claim.hash, receipt: claim.receipt, transaction: claim.transaction,
          canonicalBlock, amount: transfer.args.value, sender: ACCOUNT, token: faucetAddress,
        });
      },
      async waitForCoordinator() {
        await page.getByRole("status").filter({ hasText: "The latest transaction was confirmed." }).waitFor();
        await page.getByRole("status").filter({ hasText: "TestUSDC delivered to your wallet." }).waitFor();
      },
      async waitForBalance() {
        checkpoint = "wait for frontend balance synchronization";
        await page.waitForFunction(({ claimStartedAt, account, address }) => {
          const panel = document.querySelector('#liquidity[aria-hidden="false"]:not([inert])');
          const row = panel?.querySelectorAll(".amount-top")[1];
          return row?.dataset.balanceStatus === "success" &&
            row.dataset.balanceFetching === "false" &&
            Number(row.dataset.balanceUpdatedAt) > claimStartedAt &&
            row.dataset.balanceRaw === "10000000000000000000000" &&
            window.ethereum?.selectedAddress?.toLowerCase() === account.toLowerCase() &&
            Boolean(address);
        }, { claimStartedAt, account: ACCOUNT, address: faucetAddress });
      },
      async navigate() {
        panel = await activateTaskPanel(page, "liquidity");
        const catalog = selectionCatalog(roles, record.network, record.deploymentId);
        selectPair = createPairSelector(page, {
          catalog, network: record.network, wrapper: roles.WQMS,
        });
      },
      async selectPair() {
        await selectPair("liquidity", "QMS", "tUSDC");
      },
      async selectAddMode() {
        await panel.getByRole("button", { name: "Add", exact: true }).click();
      },
      async enterAmounts() {
        await selectPair("liquidity", "QMS", "tUSDC");
        await panel.getByLabel("Token A amount").fill("0.1");
        await panel.getByLabel("Token B amount").fill("100");
      },
      captureBefore: beforeClickAndReview,
      async clickReview() {
        const activePanel = activeLiquidityPanel(page);
        const add = reviewButton(activePanel);
        assert.equal(await add.count(), 1);
        clickState.attempted = true;
        try {
          await add.click();
          clickState.completed = true;
        } catch (error) {
          clickState.error = error instanceof Error ? error.message : String(error);
          throw error;
        }
      },
      async captureAfterClick() {
        const activePanel = activeLiquidityPanel(page);
        const dialog = reviewDialog(activePanel);
        return {
          capturedAt: new Date().toISOString(),
          click: { ...clickState },
          handler: {
            phase: await activePanel.getAttribute("data-review-phase"),
            attempts: await activePanel.getAttribute("data-review-attempts"),
          },
          dialogVisible: await dialog.isVisible(),
          validationMessages: await page.locator(".inline-error, .toast-error, [role='alert']").allTextContents(),
          coordinator: await page.getByRole("status").allTextContents(),
          browserErrors,
          transactionInventory: [...applicationTransactions],
        };
      },
      async waitForReview() {
        await reviewDialog(activeLiquidityPanel(page)).waitFor({ state: "visible" });
      },
      readReview: getReview,
      async screenshot() {
        await page.screenshot({ path: path.join(output, "liquidity-review.png") });
      },
      transactionInventory: async () => applicationTransactions.map((transaction) => transaction.hash),
      async cancelReview() {
        await reviewDialog(activeLiquidityPanel(page))
          .getByRole("button", { name: "Cancel review", exact: true }).click();
      },
      async waitForReviewClosed() {
        await reviewDialog(activeLiquidityPanel(page)).waitFor({ state: "hidden" });
      },
      failureReads: {
        async activePanel() { return page.locator("#liquidity").getAttribute("aria-hidden"); },
        async reviewPhase() { return panel.getAttribute("data-review-phase"); },
        async validationMessages() { return page.locator(".inline-error, .toast-error, [role='alert']").allTextContents(); },
        async dialogs() { return page.locator("dialog[open]").allTextContents(); },
        async transactions() { return applicationTransactions; },
        async browserErrors() { return browserErrors; },
        async click() { return { ...clickState }; },
        async dialogVisible() { return reviewDialog(activeLiquidityPanel(page)).isVisible(); },
      },
      async writeEvidence(name, data) { writeEvidence(output, name, data); },
    };
    checkpoint = "open and cancel liquidity review";
    const result = await runReviewSequence(reviewActions, {
      account: ACCOUNT, wrapper: roles.WQMS, tUSDC: faucetAddress,
    });
    assert.equal(applicationTransactions.length, 1);
    assert.equal(faucetGuard.inventory().dispatchCount, 1);
    writeEvidence(output, "application-transactions.json", {
      allowed: "one tUSDC faucet claim",
      transactions: applicationTransactions,
      guard: faucetGuard.inventory(),
      result: { reviewOpened: true, cancelled: result.cancelled },
    });
    writeEvidence(output, "browser-diagnostics.json", {
      checkpoint, browserErrors, rejectedWriteAttempts, rpc: recovery.stats(), applicationTransactions,
    });
    console.log("Liquidity review opened, validated and cancelled. Faucet was the sole application transaction.");
  } catch (error) {
    writeEvidence(output, "browser-failure.json", {
      checkpoint, error: error.message, browserErrors, rejectedWriteAttempts, applicationTransactions,
      faucetGuard: faucetGuard.inventory(), rpc: recovery.stats(),
    });
    throw error;
  } finally {
    if (browser) await browser.close();
    writeEvidence(output, "resources-end.json", resourceSnapshot());
    writeEvidence(output, "run-summary.json", {
      startedAt, finishedAt: new Date().toISOString(), checkpoint,
      faucetGuard: faucetGuard.inventory(), applicationTransactions, rejectedWriteAttempts,
    });
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = {
  createFaucetOnlyWriteGuard,
  createBrowserRpcRoute,
  rpcReads,
  activeLiquidityPanel,
  reviewButton,
  reviewDialog,
  assertReviewEligibility,
  validateReview,
  safeCaptureFailure,
  runReviewSequence,
  verifyLocalRelease,
};
