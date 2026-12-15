const assert = require("node:assert/strict");
const path = require("node:path");
const { activateTaskPanel } = require("./taskNavigation.cjs");
const { Interface, parseEther, parseUnits, ZeroAddress } = require("ethers");

const lower = (address) => address.toLowerCase();
function integerSqrt(value) {
  if (value < 2n) return value;
  let low = 1n;
  let high = 1n << BigInt((value.toString(2).length + 1) >> 1);
  while (low <= high) {
    const mid = (low + high) >> 1n;
    const squared = mid * mid;
    if (squared === value) return mid;
    if (squared < value) low = mid + 1n;
    else high = mid - 1n;
  }
  return high;
}

async function runNativeQmsAcceptance({
  page, read, rpc, pair, token, router, wqms, roles, account, record, transactions,
  selectPair, screenshot, confirm, waitFor, capture, writeEvidence, setPending, setCheckpoint,
  resumeNative = false, afterInitialDeposit, reviewOnly = false,
}) {
  const wrapper = roles.WQMS;
  const usdc = roles.TestUSDC;
  const factory = roles.DEXFactory;
  const allowanceAbi = new Interface(["function allowance(address,address) view returns (uint256)"]);
  const wrapperEvents = new Interface([
    "event Deposit(address indexed account, uint256 amount)",
    "event Withdrawal(address indexed account, uint256 amount)",
    "event Transfer(address indexed from,address indexed to,uint256 value)",
  ]);
  const nativeBalance = async (block = "latest") => BigInt(await rpc("eth_getBalance", [account, block]));
  const sendInjected = (to, data, value = 0n) => page.evaluate(({ method, params }) =>
    window.ethereum.request({ method, params }), {
    method: "eth_sendTransaction",
    params: [{ from: account, to, data, value: "0x" + value.toString(16) }],
  });
  let livePair;

  if (!resumeNative) {

  if (!reviewOnly && !afterInitialDeposit) {
  setCheckpoint("canonical WQMS wrap and unwrap");
  const wrappingInitialBalance = await nativeBalance();
  const wrappingInitialSupply = (await read(wrapper, wqms, "totalSupply"))[0];
  const wrappingInitialBacking = BigInt(await rpc("eth_getBalance", [wrapper, "latest"]));
  const wrapAmount = parseEther("0.1");
  const wrapStart = transactions.length;
  setPending({ start: wrapStart, approval: undefined, transaction: {
    to: wrapper, data: wqms.encodeFunctionData("deposit"), value: wrapAmount,
  } });
  const wrapHash = await sendInjected(wrapper, wqms.encodeFunctionData("deposit"), wrapAmount);
  setPending(undefined);
  const [wrapCapture] = await capture("canonical WQMS wrap", wrapStart, 1);
  assert.equal(wrapCapture.hash, wrapHash);
  assert.equal(wrapCapture.receipt.status, "0x1");
  const wrapFee = BigInt(wrapCapture.receipt.gasUsed) * BigInt(wrapCapture.receipt.effectiveGasPrice);
  const wrappingFinalBalance = await nativeBalance(wrapCapture.receipt.blockNumber);
  const wrappedBalance = (await read(wrapper, wqms, "balanceOf", [account], wrapCapture.receipt.blockNumber))[0];
  const wrappingFinalSupply = (await read(wrapper, wqms, "totalSupply", [], wrapCapture.receipt.blockNumber))[0];
  const wrappingFinalBacking = BigInt(await rpc("eth_getBalance", [wrapper, wrapCapture.receipt.blockNumber]));
  const wrapNetSpent = wrappingInitialBalance - wrappingFinalBalance - wrapFee;
  assert.equal(wrapNetSpent, wrapAmount);
  assert.equal(wrappedBalance, wrapAmount);
  assert.equal(wrappingFinalSupply - wrappingInitialSupply, wrapAmount);
  assert.equal(wrappingFinalBacking - wrappingInitialBacking, wrapAmount);
  const wrapLogs = wrapCapture.receipt.logs.map((log) => {
    const event = wrapperEvents.parseLog(log);
    return event ? { address: lower(log.address), name: event.name, args: [...event.args] } : null;
  }).filter(Boolean);
  assert(wrapLogs.some((entry) => entry.address === wrapper && entry.name === "Deposit" &&
    lower(entry.args[0]) === account && entry.args[1] === wrapAmount));

  const unwrapAmount = parseEther("0.05");
  const unwrapInitialBacking = wrappingFinalBacking;
  const unwrapInitialSupply = wrappingFinalSupply;
  const unwrapBeforeNative = await nativeBalance();
  const unwrapStart = transactions.length;
  setPending({ start: unwrapStart, approval: undefined, transaction: {
    to: wrapper, data: wqms.encodeFunctionData("withdraw", [unwrapAmount]), value: 0n,
  } });
  const unwrapHash = await sendInjected(wrapper, wqms.encodeFunctionData("withdraw", [unwrapAmount]));
  setPending(undefined);
  const [unwrapCapture] = await capture("canonical WQMS unwrap", unwrapStart, 1);
  assert.equal(unwrapCapture.hash, unwrapHash);
  assert.equal(unwrapCapture.receipt.status, "0x1");
  const unwrapFee = BigInt(unwrapCapture.receipt.gasUsed) * BigInt(unwrapCapture.receipt.effectiveGasPrice);
  const unwrapAfterNative = await nativeBalance(unwrapCapture.receipt.blockNumber);
  const nativeReceived = unwrapAfterNative - unwrapBeforeNative + unwrapFee;
  assert.equal(nativeReceived, unwrapAmount);
  const retainedWqms = (await read(wrapper, wqms, "balanceOf", [account], unwrapCapture.receipt.blockNumber))[0];
  const finalSupply = (await read(wrapper, wqms, "totalSupply", [], unwrapCapture.receipt.blockNumber))[0];
  const finalBacking = BigInt(await rpc("eth_getBalance", [wrapper, unwrapCapture.receipt.blockNumber]));
  assert.equal(retainedWqms, wrapAmount - unwrapAmount);
  assert.equal(unwrapInitialSupply - finalSupply, unwrapAmount);
  assert.equal(unwrapInitialBacking - finalBacking, unwrapAmount);
  writeEvidence("wqms-wrap-unwrap.json", {
    chainId: 31337, account, deploymentId: record.deploymentId, wrapper,
    wrap: {
      amount: wrapAmount.toString(), netNativeSpent: wrapNetSpent.toString(), fee: wrapFee.toString(),
      walletWqmsBefore: "0", walletWqmsAfter: wrappedBalance.toString(),
      supplyBefore: wrappingInitialSupply.toString(), supplyAfter: wrappingFinalSupply.toString(),
      backingBefore: wrappingInitialBacking.toString(), backingAfter: wrappingFinalBacking.toString(),
      hash: wrapCapture.hash, receipt: wrapCapture.receipt, logs: wrapLogs,
    },
    unwrap: {
      amount: unwrapAmount.toString(), nativeReceived: nativeReceived.toString(), fee: unwrapFee.toString(),
      walletWqmsAfter: retainedWqms.toString(), supplyBefore: unwrapInitialSupply.toString(),
      supplyAfter: finalSupply.toString(), backingBefore: unwrapInitialBacking.toString(),
      backingAfter: finalBacking.toString(), hash: unwrapCapture.hash, receipt: unwrapCapture.receipt,
    },
  });

  }

  const panel = page.locator("#liquidity");
  await panel.waitFor({ state: "visible" });
  await selectPair("liquidity", "QMS", "tUSDC");
  const pairLookup = new Interface(["function getPair(address,address) view returns (address)"]);
  const pairAddressBefore = lower((await read(roles.DEXFactory, pairLookup,
    "getPair", [wrapper, usdc]))[0]);
  assert.equal(pairAddressBefore, lower(ZeroAddress));

  setCheckpoint("initial native WQMS/tUSDC liquidity deposit");
  await page.getByLabel("Token A amount").fill("0.1");
  await page.getByLabel("Token B amount").fill("100");
  const addButton = panel.getByRole("button", { name: "Add liquidity", exact: true });
  const review = page.getByRole("dialog", { name: "Review liquidity", exact: true });
  const inputA = page.getByLabel("Token A amount");
  const inputB = page.getByLabel("Token B amount");
  const block = await rpc("eth_blockNumber");
  const pairAddress = lower((await read(roles.DEXFactory, new Interface([
    "function getPair(address,address) view returns (address)",
  ]), "getPair", [wrapper, stable], block))[0]);
  const [nativeAvailable, stableAvailable] = await Promise.all([
    rpc("eth_getBalance", [account, block]).then(BigInt),
    balance(stable, account, block),
  ]);
  const beforeClick = {
    capturedAt: new Date().toISOString(),
    activePanel: await page.locator("#liquidity").getAttribute("aria-hidden") === "false",
    mode: await panel.locator(".segmented button[aria-pressed='true']").allTextContents(),
    selectedTokens: await panel.locator("button.token-select").allTextContents(),
    enteredAmounts: { tokenA: await inputA.inputValue(), tokenB: await inputB.inputValue() },
    parsedAmounts: { tokenA: parseEther(await inputA.inputValue()), tokenB: parseEther(await inputB.inputValue()) },
    actualBalances: { nativeQms: nativeAvailable, tUSDC: stableAvailable },
    frontendBalances: await panel.locator(".amount-top").allTextContents(),
    balanceReadBlock: BigInt(block),
    pool: pairAddress === lower(ZeroAddress) ? { exists: false } : {
      exists: true,
      token0: (await read(pairAddress, pair, "token0", [], block))[0],
      token1: (await read(pairAddress, pair, "token1", [], block))[0],
      reserves: [
        (await read(pairAddress, pair, "reserve0", [], block))[0],
        (await read(pairAddress, pair, "reserve1", [], block))[0],
      ],
    },
    deployment: await page.locator(".network-strip").evaluate((element) => ({ ...element.dataset })),
    coordinator: await page.getByRole("status").allTextContents(),
    reviewEligibility: {
      pairAvailable: await addButton.isEnabled(),
      positiveInputs: parseEther(await inputA.inputValue()) > 0n && parseEther(await inputB.inputValue()) > 0n,
      sufficientNativeBalance: nativeAvailable >= parseEther("0.1"),
      sufficientCounterpartBalance: stableAvailable >= parseEther("100"),
    },
    button: {
      text: await addButton.innerText(),
      disabled: await addButton.isDisabled(),
      ariaDisabled: await addButton.getAttribute("aria-disabled"),
      locatorCount: await addButton.count(),
      trialActionable: false,
    },
    visibleErrors: await page.locator(".inline-error, .toast-error, [role='alert']").allTextContents(),
  };
  await addButton.click({ trial: true });
  beforeClick.button.trialActionable = true;
  writeEvidence("liquidity-review-before-click.json", beforeClick);
  let clickCompleted = false;
  await addButton.click();
  clickCompleted = true;
  const postClick = {
    capturedAt: new Date().toISOString(),
    clickCompleted,
  };
  try {
    await review.waitFor({ state: "visible", timeout: 20_000 });
    postClick.dialogVisible = true;
  } catch (error) {
    postClick.dialogVisible = false;
    postClick.dialogWaitError = error.message;
  }
  postClick.visibleErrors = await page.locator(".inline-error, .toast-error, [role='alert']").allTextContents();
  postClick.coordinator = await page.getByRole("status").allTextContents();
  postClick.reviewText = postClick.dialogVisible ? await review.innerText() : null;
  postClick.transactionCount = transactions.length;
  postClick.submittedCount = receipts.length;
  writeEvidence("liquidity-review-after-click.json", postClick);
  if (!postClick.dialogVisible) throw new Error("Liquidity review did not open; diagnostics preserved.");
  await screenshot("initial-native-liquidity-review");
  if (reviewOnly) {
    const reviewField = async (name) => review.locator(".review-rows > div")
      .filter({ has: page.getByText(name, { exact: true }) }).locator("strong").innerText();
    const [poolLabel, desired, expected, minimum, recipient, expiresAt, deadline] = await Promise.all([
      reviewField("Pool"),
      reviewField("Maximum desired"),
      reviewField("Expected consumed"),
      reviewField("Minimum accepted"),
      reviewField("Recipient"),
      reviewField("Quote expires"),
      reviewField("Transaction deadline"),
    ]);
    assert.equal(poolLabel, "QMS / tUSDC");
    assert.equal(desired, "0.1 QMS · 100 tUSDC");
    assert.equal(expected, "0.1 QMS · 100 tUSDC");
    assert.equal(minimum, "0.0995 QMS · 99.5 tUSDC");
    assert.equal(recipient.toLowerCase(), account);
    assert(expiresAt && deadline);
    const reviewed = {
      capturedAt: new Date().toISOString(),
      reviewText: await review.innerText(),
      tokenIdentity: { nativeQms: wrapper, counterpartTUSDC: stable, pool: poolLabel },
      exactAmounts: {
        desiredQms: parseEther("0.1"),
        desiredTUSDC: parseEther("100"),
        minimumQms: parseEther("0.0995"),
        minimumTUSDC: parseEther("99.5"),
      },
      recipient,
      expiresAt,
      deadline,
      block: await review.getByText(/^Quoted at block \d+$/).innerText(),
    };
    await review.getByRole("button", { name: "Cancel review", exact: true }).click();
    await review.waitFor({ state: "hidden" });
    reviewed.cancelled = true;
    reviewed.dispatchesAfterCancel = transactions.length;
    writeEvidence("liquidity-review-cancelled.json", reviewed);
    assert.equal(transactions.length, 1, "Review/cancel must not dispatch approval or deposit.");
    assert.equal(receipts.length, 1, "Faucet must be the only captured application transaction.");
    return;
  }
  const addDialog = review;
  await screenshot("initial-native-liquidity-review");
  const addQuoteText = await addDialog.getByText(/^Quoted at block \d+$/).innerText();
  const addQuoteBlock = BigInt(addQuoteText.match(/\d+$/)[0]);
  const addField = (name) => addDialog.locator(".review-rows > div")
    .filter({ has: page.getByText(name, { exact: true }) }).locator("strong").innerText();
  const addTransactionDeadline = await addField("Transaction deadline");
  const addQuoteExpires = await addField("Quote expires");
  const normalizeTime = (value) => value.replace(/\s+/g, "").toLowerCase();
  const renderedTime = (seconds) => normalizeTime(new Date(seconds * 1000).toLocaleTimeString("en-US", { timeZone: "UTC" }));
  const reviewedAt = Math.floor(Date.now() / 1000);
  const addQuoteTime = Array.from({ length: 30 }, (_, i) => reviewedAt - i)
    .find((seconds) => renderedTime(seconds + 1200) === normalizeTime(addTransactionDeadline));
  assert(addQuoteTime !== undefined);
  assert(renderedTime(addQuoteTime + 60) === normalizeTime(addQuoteExpires));
  const deadline = BigInt(addQuoteTime + 1200);

  const preUsdc = (await read(usdc, token, "balanceOf", [account]))[0];
  const preNative = await nativeBalance();

  const nativeAmount = parseEther("0.1");
  const usdcAmount = parseUnits("100", 18);
  const addCalldata = router.encodeFunctionData("addLiquidityQMS",
    [usdc, usdcAmount, usdcAmount * 995n / 1000n, nativeAmount * 995n / 1000n, account, deadline]);
  const addStart = transactions.length;
  setPending({ start: addStart, approval: {
    to: usdc, data: token.encodeFunctionData("approve", [roles.DEXRouter, usdcAmount]), value: 0n,
  }, transaction: { to: roles.DEXRouter, data: addCalldata, value: nativeAmount } });
  await confirm();
  const addCaptured = await capture("initial native liquidity", addStart, 2);
  setPending(undefined);
  const addReceipt = addCaptured.at(-1).receipt;
  livePair = lower((await read(roles.DEXFactory, pairLookup,
    "getPair", [wrapper, usdc], addReceipt.blockNumber))[0]);
  assert.notEqual(livePair, lower(ZeroAddress));
  const preLp = 0n;
  const addFee = addCaptured.reduce((sum, entry) =>
    sum + BigInt(entry.receipt.gasUsed) * BigInt(entry.receipt.effectiveGasPrice), 0n);
  const postNative = await nativeBalance(addReceipt.blockNumber);
  const postUsdc = (await read(usdc, token, "balanceOf", [account], addReceipt.blockNumber))[0];
  const netNativeSpent = preNative - postNative - addFee;
  assert.equal(netNativeSpent, nativeAmount);
  assert.equal(preUsdc - postUsdc, usdcAmount);
  const postLp = (await read(livePair, token, "balanceOf", [account], addReceipt.blockNumber))[0];
  assert(postLp > 0n);
  const initialLpExpected = integerSqrt(nativeAmount * usdcAmount) - 1000n;
  assert.equal(postLp, initialLpExpected);
  const postLpSupply = (await read(livePair, token, "totalSupply", [], addReceipt.blockNumber))[0];
  assert.equal(postLp + 1000n, postLpSupply);
  writeEvidence("initial-native-liquidity.json", {
    chainId: 31337, account, deploymentId: record.deploymentId, pair: livePair,
    factory, router: roles.DEXRouter, wrapper, usdc,
    nativeAmount: nativeAmount.toString(), usdcAmount: usdcAmount.toString(),
    nativeNetSpent: netNativeSpent.toString(), gasFee: addFee.toString(),
    walletUsdcBefore: preUsdc.toString(), walletUsdcAfter: postUsdc.toString(),
    walletLpBefore: preLp.toString(), walletLpAfter: postLp.toString(),
    lpMint: (postLp - preLp).toString(), receipt: addReceipt,
    approval: addCaptured[0], transaction: addCaptured[1],
  });
  await page.waitForFunction(() => {
    const text = document.body.innerText;
    return !text.includes("Another wallet operation is pending") &&
      !text.includes("Another wallet operation is pending.");
  }, null, { timeout: 20_000 });
  await page.waitForFunction((receiptBlock) => {
    const ribbon = document.querySelector(".network-strip");
    const verified = ribbon?.getAttribute("data-verified-block");
    return verified !== null && verified !== undefined && BigInt(verified) >= BigInt(receiptBlock);
  }, addReceipt.blockNumber, { timeout: 20_000 });

  if (afterInitialDeposit) return afterInitialDeposit(livePair, addCaptured.at(-1));

  setCheckpoint("additional native liquidity and refund");
  await page.getByLabel("Token A amount").fill("0.02");
  await page.getByLabel("Token B amount").fill("10");
  await page.getByRole("button", { name: "Add liquidity", exact: true }).click();
  await addDialog.waitFor({ state: "visible" });
  await screenshot("additional-native-liquidity-review");
  const additionalQuoteText = await addDialog.getByText(/^Quoted at block \d+$/).innerText();
  const additionalQuoteBlock = BigInt(additionalQuoteText.match(/\d+$/)[0]);
  const additionalField = (name) => addDialog.locator(".review-rows > div")
    .filter({ has: page.getByText(name, { exact: true }) }).locator("strong").innerText();
  const additionalTransactionDeadline = await additionalField("Transaction deadline");
  const additionalQuoteExpires = await additionalField("Quote expires");
  const reviewedMaximum = await additionalField("Maximum desired");
  const qmsMaximum = reviewedMaximum.match(/^([0-9]+(?:\.[0-9]+)?)\s+QMS/)?.[1];
  const usdcMaximum = reviewedMaximum.match(/·\s*([0-9]+(?:\.[0-9]+)?)\s+tUSDC/)?.[1];
  assert(qmsMaximum && usdcMaximum, "Additional liquidity review did not expose exact maximum desired amounts.");
  const desiredNative = parseEther(qmsMaximum);
  const desiredUsdc = parseUnits(usdcMaximum, 18);
  const normalizeAdditionalTime = (value) => value.replace(/\s+/g, "").toLowerCase();
  const renderedAdditionalTime = (seconds) =>
    normalizeAdditionalTime(new Date(seconds * 1000).toLocaleTimeString("en-US", { timeZone: "UTC" }));
  const additionalReviewedAt = Math.floor(Date.now() / 1000);
  const additionalQuoteTime = Array.from({ length: 30 }, (_, i) => additionalReviewedAt - i)
    .find((seconds) => renderedAdditionalTime(seconds + 1200) === normalizeAdditionalTime(additionalTransactionDeadline));
  assert(additionalQuoteTime !== undefined);
  assert(renderedAdditionalTime(additionalQuoteTime + 60) === normalizeAdditionalTime(additionalQuoteExpires));
  const addDeadline = BigInt(additionalQuoteTime + 1200);
  const reserve0 = (await read(livePair, pair, "reserve0"))[0];
  const reserve1 = (await read(livePair, pair, "reserve1"))[0];
  const actualToken0 = lower((await read(livePair, pair, "token0"))[0]);
  const reserveNative = actualToken0 === wrapper ? reserve0 : reserve1;
  const reserveUsdc = actualToken0 === lower(usdc) ? reserve0 : reserve1;
  const optimalNative = desiredUsdc * reserveNative / reserveUsdc;
  const expectedNative = optimalNative <= desiredNative ? optimalNative : desiredUsdc * reserveNative / reserveUsdc;
  const expectedUsdc = desiredUsdc;
  const refund = desiredNative - expectedNative;
  const supplyBeforeAdditional = (await read(livePair, token, "totalSupply"))[0];
  const lpFromNative = expectedNative * supplyBeforeAdditional / reserveNative;
  const lpFromUsdc = expectedUsdc * supplyBeforeAdditional / reserveUsdc;
  const expectedLp = lpFromNative < lpFromUsdc ? lpFromNative : lpFromUsdc;
  const additionalCalldata = router.encodeFunctionData("addLiquidityQMS",
    [usdc, desiredUsdc, expectedUsdc * 995n / 1000n,
      expectedNative * 995n / 1000n, account, addDeadline]);
  const additionalStart = transactions.length;
  const lpBeforeAdditional = (await read(livePair, token, "balanceOf", [account]))[0];
  const usdcBeforeAdditional = (await read(usdc, token, "balanceOf", [account]))[0];
  const nativeBeforeAdditional = await nativeBalance();
  const additionalOperationId = `native-liquidity-additional-${additionalQuoteBlock}-${Date.now()}`;
  setPending({ id: additionalOperationId, start: additionalStart, approval: {
    to: usdc, data: token.encodeFunctionData("approve", [roles.DEXRouter, desiredUsdc]), value: 0n,
  }, transaction: { to: roles.DEXRouter, data: additionalCalldata, value: desiredNative } });
  await confirm();
  setPending(undefined);
  const additionalCaptured = await capture("additional native liquidity", additionalStart, 2);
  const additionalReceipt = additionalCaptured.at(-1).receipt;
  const additionalFee = additionalCaptured.reduce((sum, entry) =>
    sum + BigInt(entry.receipt.gasUsed) * BigInt(entry.receipt.effectiveGasPrice), 0n);
  const nativeAfterAdditional = await nativeBalance(additionalReceipt.blockNumber);
  const usdcAfterAdditional = (await read(usdc, token, "balanceOf", [account], additionalReceipt.blockNumber))[0];
  const lpAfterAdditional = (await read(livePair, token, "balanceOf", [account], additionalReceipt.blockNumber))[0];
  const actualLp = lpAfterAdditional - lpBeforeAdditional;
  const actualNativeSpent = nativeBeforeAdditional - nativeAfterAdditional - additionalFee;
  assert.equal(actualNativeSpent, expectedNative);
  assert.equal(usdcBeforeAdditional - usdcAfterAdditional, desiredUsdc);
  assert(expectedLp > 0n);
  assert.equal(actualLp, expectedLp);
  writeEvidence("additional-native-liquidity.json", {
    chainId: 31337, account, pair: livePair, router: roles.DEXRouter,
    operationId: additionalOperationId,
    transactionCaptureCursor: additionalStart,
    existingTransactionHashes: transactions.slice(0, additionalStart).map((entry) => entry.hash),
    quoteBlock: additionalQuoteBlock.toString(),
    reserveNativeBefore: reserveNative.toString(), reserveUsdcBefore: reserveUsdc.toString(),
    desiredNative: desiredNative.toString(), desiredUsdc: desiredUsdc.toString(),
    expectedNative: expectedNative.toString(), expectedUsdc: expectedUsdc.toString(),
    refund: refund.toString(), actualNativeSpent: actualNativeSpent.toString(),
    gasFee: additionalFee.toString(), lpMint: actualLp.toString(), expectedLp: expectedLp.toString(),
    receipt: additionalReceipt,
  });
  await page.waitForFunction((receiptBlock) => {
    const ribbon = document.querySelector(".network-strip");
    const verified = ribbon?.getAttribute("data-verified-block");
    const poolBlock = ribbon?.getAttribute("data-pool-query-block");
    return verified !== null && verified !== undefined &&
      poolBlock !== null && poolBlock !== undefined &&
      BigInt(verified) >= BigInt(receiptBlock) &&
      BigInt(poolBlock) >= BigInt(receiptBlock) && ribbon.dataset.poolQueryStatus === "success";
  }, BigInt(additionalReceipt.blockNumber).toString(), { timeout: 20_000 });
  const finalRibbon = page.locator(".network-strip");
  const finalVerifiedBlock = BigInt(await finalRibbon.getAttribute("data-verified-block") || "0");
  const finalPoolQueryBlock = BigInt(await finalRibbon.getAttribute("data-pool-query-block") || "0");
  assert(finalVerifiedBlock >= BigInt(additionalReceipt.blockNumber));
  assert(finalPoolQueryBlock >= BigInt(additionalReceipt.blockNumber));
  writeEvidence("additional-native-liquidity-sync.json", { receiptBlock: BigInt(additionalReceipt.blockNumber),
    verifiedBlock: finalVerifiedBlock, poolQueryBlock: finalPoolQueryBlock });
  await page.screenshot({ path: path.join(process.env.FLUXDEX_ACCEPTANCE_OUTPUT,
    "additional-native-liquidity-final.png") });
  }


  setCheckpoint("activate Swap after Liquidity");
  await activateTaskPanel(page, "swap");
  const pairLookup = new Interface(["function getPair(address,address) view returns (address)"]);
  const lookup = async (a, b) => lower((await read(factory, pairLookup, "getPair", [a, b]))[0]);
  livePair ??= await lookup(wrapper, usdc);
  assert.notEqual(livePair, ZeroAddress);
  assert.equal(await lookup(wrapper, usdc), livePair);
  assert.equal(await lookup(usdc, wrapper), livePair);
  assert.equal(await lookup(wrapper, wrapper), ZeroAddress);
  assert.equal(lower((await read(livePair, pair, "factory"))[0]), factory);
  const token0 = lower((await read(livePair, pair, "token0"))[0]);
  const token1 = lower((await read(livePair, pair, "token1"))[0]);
  assert.deepEqual([token0, token1], [wrapper, usdc].sort());
  const routerAddress = roles.DEXRouter;
  const balance = async (asset, owner, block) => (await read(asset, token, "balanceOf", [owner], block))[0];
  const nativeAt = async (owner, block) => BigInt(await rpc("eth_getBalance", [owner, block]));
  const snapshot = async (block) => ({
    native: await nativeAt(account, block),
    wqms: await balance(wrapper, account, block),
    usdc: await balance(usdc, account, block),
    reserves: [(await read(livePair, pair, "reserve0", [], block))[0],
      (await read(livePair, pair, "reserve1", [], block))[0]],
    poolBalances: [await balance(token0, livePair, block), await balance(token1, livePair, block)],
    supply: (await read(wrapper, wqms, "totalSupply", [], block))[0],
    backing: await nativeAt(wrapper, block),
    router: [await nativeAt(routerAddress, block), await balance(wrapper, routerAddress, block),
      await balance(usdc, routerAddress, block), await balance(livePair, routerAddress, block)],
  });
  const time = (seconds) => new Date(seconds * 1000)
    .toLocaleTimeString("en-US", { timeZone: "UTC" }).replace(/\s+/g, "").toLowerCase();
  const swapResults = [];
  let lastSwapBlock = 0n;
  for (const [direction, input, output, amountText] of [
    ["native-usdc", "QMS", "tUSDC", "0.001"],
    ["usdc-native", "tUSDC", "QMS", "1"],
    ["wqms-usdc", "WQMS", "tUSDC", "0.001"],
    ["usdc-wqms", "tUSDC", "WQMS", "1"],
  ]) {
    setCheckpoint(direction + ": prepare Swap review");
    const panel = await activateTaskPanel(page, "swap");
    await selectPair("swap", input, output);
    await panel.getByLabel("Input amount").fill(amountText);
    await panel.getByRole("button", { name: "Review swap", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Review swap", exact: true });
    await dialog.waitFor({ state: "visible" });
    const quoteBlock = BigInt((await dialog.getByText(/^Quoted at block \d+$/).innerText()).match(/\d+$/)[0]);
    const field = (name) => dialog.locator(".review-rows > div")
      .filter({ has: page.getByText(name, { exact: true }) }).locator("strong").innerText();
    const reviewed = {};
    for (const name of ["You pay", "Expected receive", "Minimum receive", "Recipient", "Route",
      "Transaction deadline", "Quote expires", "Approval"]) reviewed[name] = await field(name);
    const normalize = (value) => value.replace(/\s+/g, "").toLowerCase();
    const now = Math.floor(Date.now() / 1000);
    const quotedAt = Array.from({ length: 30 }, (_, i) => now - i)
      .find((seconds) => time(seconds + 1200) === normalize(reviewed["Transaction deadline"]));
    assert(quotedAt !== undefined, "Review deadline does not match a fresh quote.");
    assert.equal(time(quotedAt + 60), normalize(reviewed["Quote expires"]));
    const deadline = BigInt(quotedAt + 1200);
    assert(quoteBlock >= lastSwapBlock);
    const inputNative = input === "QMS";
    const outputNative = output === "QMS";
    const inputAddress = input === "tUSDC" ? usdc : wrapper;
    const outputAddress = output === "tUSDC" ? usdc : wrapper;
    const route = [inputAddress, outputAddress];
    const amountIn = parseEther(amountText);
    const quoteTag = "0x" + quoteBlock.toString(16);
    const [amounts] = await read(routerAddress, router, "getAmountsOut", [amountIn, route], quoteTag);
    const expected = amounts[1];
    const minimum = expected * 995n / 1000n;
    const reviewedAmount = (name, symbol) => {
      assert(reviewed[name].endsWith(" " + symbol), "Unexpected token in " + name);
      return parseEther(reviewed[name].slice(0, -(symbol.length + 1)));
    };
    assert.equal(reviewedAmount("You pay", input), amountIn);
    assert.equal(reviewedAmount("Expected receive", output), expected);
    assert.equal(reviewedAmount("Minimum receive", output), minimum);
    assert.equal(lower(reviewed.Recipient), account);
    assert.deepEqual(reviewed.Route.split(/\s+[^\s]+\s+/), [input, output]);
    const approvalNeeded = !inputNative &&
      (await read(inputAddress, allowanceAbi, "allowance", [account, routerAddress], quoteTag))[0] < amountIn;
    assert.equal(reviewed.Approval, approvalNeeded ? "Required before swap" : "Not required");
    const functionName = inputNative ? "swapExactQMSForTokens" :
      outputNative ? "swapExactTokensForQMS" : "swapExactTokensForTokens";
    const transaction = {
      to: routerAddress, value: inputNative ? amountIn : 0n,
      data: router.encodeFunctionData(functionName, inputNative ?
        [minimum, route, account, deadline] : [amountIn, minimum, route, account, deadline]),
    };
    const approval = approvalNeeded ? {
      to: inputAddress, data: token.encodeFunctionData("approve", [routerAddress, amountIn]), value: 0n,
    } : undefined;
    const before = await snapshot(quoteTag);
    assert(before.reserves.every((reserve) => reserve > 0n));
    assert.deepEqual(before.reserves, before.poolBalances);
    assert.deepEqual(before.router, [0n, 0n, 0n, 0n]);
    assert.equal(before.supply, before.backing);
    await screenshot(direction + "-swap-review");
    const start = transactions.length;
    const id = direction + "-" + quoteBlock + "-" + quotedAt;
    setCheckpoint(direction + ": dispatch and reconcile Swap");
    setPending({ id, start, approval, transaction });
    await confirm();
    const intents = approval ? [approval, transaction] : [transaction];
    const captured = await capture(direction + " Swap", start, intents.length);
    const sent = captured.at(-1);
    for (const [index, entry] of captured.entries()) {
      const canonical = await rpc("eth_getTransactionByHash", [entry.hash]);
      assert.equal(canonical.input, intents[index].data);
      assert.equal(canonical.to, intents[index].to);
      assert.equal(BigInt(canonical.value), intents[index].value);
      assert(BigInt((await rpc("eth_getBlockByNumber", [entry.receipt.blockNumber, false])).timestamp) <= deadline);
    }
    const block = sent.receipt.blockNumber;
    const after = await snapshot(block);
    const fees = captured.map(({ receipt }) => BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice));
    const gasFee = fees.reduce((sum, fee) => sum + fee, 0n);
    const actualOutput = outputNative ? after.native - before.native + gasFee :
      output === "WQMS" ? after.wqms - before.wqms : after.usdc - before.usdc;
    assert(actualOutput >= minimum);
    assert.equal(actualOutput, expected);
    const delta = (symbol) => input === symbol ? -amountIn : output === symbol ? actualOutput : 0n;
    assert.equal(after.native - before.native, delta("QMS") - gasFee);
    assert.equal(after.wqms - before.wqms, delta("WQMS"));
    assert.equal(after.usdc - before.usdc, delta("tUSDC"));
    const wrapperDelta = inputNative ? amountIn : outputNative ? -actualOutput : 0n;
    assert.equal(after.supply - before.supply, wrapperDelta);
    assert.equal(after.backing - before.backing, wrapperDelta);
    assert.equal(after.supply, after.backing);
    assert.deepEqual(after.router, [0n, 0n, 0n, 0n]);
    assert.deepEqual(after.reserves, before.reserves.map((reserve, index) =>
      reserve + ([token0, token1][index] === inputAddress ? amountIn : -actualOutput)));
    assert.deepEqual(after.reserves, after.poolBalances);
    const result = { id, direction, input, output, pair: livePair, route, quoteBlock, deadline, reviewed,
      amountIn, minimum, expected, actualOutput, fees, gasFee, before, after, functionName,
      transaction: sent, approval: approvalNeeded ? captured[0] : undefined };
    writeEvidence(direction + "-swap.json", result);
    await waitFor("Swap confirmed.");
    const coordinator = page.getByRole("status").filter({ hasText: "The latest transaction was confirmed." })
      .filter({ has: page.locator('a[href$="/' + sent.hash + '"]') });
    await coordinator.waitFor({ state: "visible", timeout: 20_000 });
    const sync = await page.waitForFunction((receiptBlock) => {
      const ribbon = document.querySelector(".network-strip")?.dataset;
      const pool = document.querySelector("#swap .swap-card")?.dataset;
      const blocks = [ribbon?.verifiedBlock, ribbon?.poolQueryBlock, pool?.poolBlock];
      return ribbon?.poolQueryStatus === "success" && pool?.poolStatus === "funded" &&
        blocks.every((value) => value && BigInt(value) >= BigInt(receiptBlock)) ? blocks : false;
    }, block, { timeout: 20_000 });
    const [verifiedBlock, poolQueryBlock, swapPoolBlock] = await sync.jsonValue();
    await sync.dispose();
    assert.deepEqual(transactions.slice(start).map(({ hash }) => hash), captured.map(({ hash }) => hash));
    setPending(undefined);
    result.synchronization = { receiptBlock: block, verifiedBlock, poolQueryBlock, swapPoolBlock };
    result.coordinator = await coordinator.innerText();
    result.dispatchCount = captured.length;
    writeEvidence(direction + "-swap.json", result);
    swapResults.push({ direction, hash: sent.hash, amountIn, actualOutput, gasFee });
    writeEvidence("native-wrapped-swap-summary.json", swapResults);
    lastSwapBlock = BigInt(block);
  }
  await page.screenshot({ path: path.join(process.env.FLUXDEX_ACCEPTANCE_OUTPUT,
    "final-native-wrapped-swaps.png") });
}

module.exports = { runNativeQmsAcceptance };
