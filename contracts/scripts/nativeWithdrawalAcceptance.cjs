const assert = require("node:assert/strict");
const path = require("node:path");
const { Interface, ZeroAddress, formatUnits, parseEther, toQuantity } = require("ethers");
const { createPublicClient, custom, http } = require("viem");
const { hardhat } = require("viem/chains");
const { activateTaskPanel } = require("./taskNavigation.cjs");
const { localRpcUrl } = require("./frontendReadiness.cjs");

async function runNativeWithdrawal({
  page, read, rpc, roles, pair, router, token, pool, deposit, account, transactions, output,
  selectPair, screenshot, confirm, capture, writeEvidence, setPending, setCheckpoint, retryRpc,
}) {
  const wrapper = roles.WQMS;
  const stable = roles.TestUSDC;
  const target = roles.DEXRouter;
  const erc = new Interface(["function allowance(address,address) view returns (uint256)"]);
  const logs = new Interface([
    "event Approval(address indexed owner,address indexed spender,uint256 value)",
    "event Transfer(address indexed from,address indexed to,uint256 value)",
    "event Burn(address indexed sender,uint256 amount0,uint256 amount1,address indexed to)",
    "event Sync(uint256 reserve0,uint256 reserve1)",
    "event Withdrawal(address indexed account,uint256 amount)",
  ]);
  const transport = retryRpc ? custom({ request: ({ method, params }) => rpc(method, params) }, { retryCount: 0 }) :
    http(localRpcUrl, { retryCount: 0 });
  const client = createPublicClient({ chain: hardhat, transport });
  const lower = (s) => s.toLowerCase();
  const native = (address, block) => rpc("eth_getBalance", [address, block]).then(BigInt);
  const single = (address, abi, method, args, block) => read(address, abi, method, args, block).then(([x]) => x);
  const balance = (address, owner, block) => single(address, token, "balanceOf", [owner], block);
  setCheckpoint("fixture settled: read pair token0 and token1");
  const token0 = lower(await single(pool, pair, "token0"));
  const token1 = lower(await single(pool, pair, "token1"));
  const ids = [token0, token1];
  assert.deepEqual(ids, [wrapper, stable].sort());
  const qmsSide = ids.indexOf(wrapper);
  const stableSide = ids.indexOf(stable);
  const panel = page.locator("#liquidity");
  const dialog = page.getByRole("dialog", { name: "Review liquidity", exact: true });
  const shot = (name) => page.screenshot({ path: path.join(output, name + ".png") });
  const field = (review, name) => review.locator(".review-rows > div")
    .filter({ has: page.getByText(name, { exact: true }) }).locator("strong").innerText();
  const unit = (value, symbol) => {
    const [amount, actualSymbol] = value.trim().split(/\s+/, 2);
    assert.equal(actualSymbol, symbol);
    return parseEther(amount);
  };
  const tuple = (value) => value.split(/\s+\u00b7\s+/).map((entry, i) => unit(entry, ["QMS", "tUSDC"][i]));
  const ordered = (qms, usdc) => ids.map((asset) => asset === wrapper ? qms : usdc);
  const feeOf = ({ receipt }) => BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
  const displayUnits = (value) => formatUnits(value, 18).replace(/\.0$/, "");
  const amountIn = async (input, expected) => {
    await page.waitForFunction(({ label, expected }) =>
      document.querySelector('input[aria-label="' + label + '"]')?.value === expected,
    { label: await input.getAttribute("aria-label"), expected: displayUnits(expected) });
    return parseEther(await input.inputValue());
  };

  async function snapshot(block) {
    const tag = block ?? await rpc("eth_blockNumber");
    const requests = {
      lp: balance(pool, account, tag),
      locked: balance(pool, ZeroAddress, tag),
      lpSupply: single(pool, token, "totalSupply", [], tag),
      native: native(account, tag),
      stable: balance(stable, account, tag),
      wrapped: balance(wrapper, account, tag),
      wrapperSupply: single(wrapper, token, "totalSupply", [], tag),
      backing: native(wrapper, tag),
      allowance: single(pool, erc, "allowance", [account, target], tag),
      reserves: Promise.all(["reserve0", "reserve1"].map((name) => single(pool, pair, name, [], tag))),
      balances: Promise.all(ids.map((asset) => balance(asset, pool, tag))),
      custody: Promise.all([native(target, tag), ...[stable, wrapper, pool].map((asset) => balance(asset, target, tag)),
        balance(pool, pool, tag)]),
    };
    const values = await Promise.all(Object.entries(requests).map(async ([key, value]) => [key, await value]));
    const state = { block: tag, ...Object.fromEntries(values) };
    assert.deepEqual(state.custody, [0n, 0n, 0n, 0n, 0n]);
    assert.deepEqual(state.reserves, state.balances);
    assert.equal(state.wrapperSupply, state.backing);
    assert.equal(state.lpSupply, state.lp + state.locked);
    assert.equal(state.locked, 1000n);
    return state;
  }

  async function synchronized(receipt, message) {
    const hash = receipt.transactionHash;
    await page.getByRole("status").filter({ hasText: "The latest transaction was confirmed." })
      .filter({ has: page.locator('a[href$="/' + hash + '"]') }).waitFor();
    await page.getByRole("status").filter({ hasText: message })
      .filter({ has: page.locator('a[href$="/' + hash + '"]') }).waitFor();
    const handle = await page.waitForFunction((block) => {
      const ribbon = document.querySelector(".network-strip")?.dataset;
      const blocks = [ribbon?.verifiedBlock, ribbon?.poolQueryBlock];
      return ribbon?.poolQueryStatus === "success" &&
        blocks.every((value) => value && BigInt(value) >= BigInt(block)) ? blocks : false;
    }, receipt.blockNumber);
    const [verifiedBlock, poolQueryBlock] = await handle.jsonValue();
    await handle.dispose();
    return { receiptBlock: BigInt(receipt.blockNumber), verifiedBlock, poolQueryBlock };
  }

  async function maxEvidence(gas) {
    const block = await rpc("eth_blockNumber");
    const [wallet, estimate] = await Promise.all([native(account, block), client.estimateFeesPerGas()]);
    const feePerGas = estimate.maxFeePerGas ?? estimate.gasPrice;
    assert(feePerGas > 0n);
    const reserve = feePerGas * gas;
    assert(wallet > reserve);
    return { block, wallet, estimate, feePerGas, gas, reserve, maximum: wallet - reserve };
  }

  setCheckpoint("initial liquidity receipt and UI synchronization");
  const initial = await snapshot(deposit.receipt.blockNumber);
  assert.deepEqual(initial.reserves, ordered(parseEther("0.1"), parseEther("100")));
  assert.equal(initial.stable, parseEther("9900"));
  assert.equal(initial.backing, parseEther("0.1"));
  assert.equal(initial.wrapped, 0n);
  const depositSync = await synchronized(deposit.receipt, "Liquidity added.");
  writeEvidence("initial-position.json", { pool, ids, initial, synchronization: depositSync });

  const setupCursor = transactions.length;
  if (retryRpc) {
    setCheckpoint("native Swap MAX without a usable fee estimate");
    const unavailable = new Set();
    const feeMethods = new Set(["eth_maxPriorityFeePerGas", "eth_gasPrice"]);
    const routeFees = async (route) => {
      const payload = route.request().postDataJSON();
      const requests = Array.isArray(payload) ? payload : [payload];
      const failed = requests.filter((request) => feeMethods.has(request?.method));
      if (!failed.length) return route.fallback();
      const forwarded = requests.filter((request) => !feeMethods.has(request?.method));
      const response = forwarded.length ? await route.fetch({
        postData: JSON.stringify(Array.isArray(payload) ? forwarded : forwarded[0]),
        maxRedirects: 0, maxRetries: 0,
      }) : undefined;
      const successes = response ? [].concat(await response.json()) : [];
      const results = requests.map((request) => feeMethods.has(request.method)
        ? { jsonrpc: "2.0", id: request.id, error: { code: -32602, message: "Acceptance fee estimate unavailable" } }
        : successes.find(({ id }) => id === request.id));
      await route.fulfill({ json: Array.isArray(payload) ? results : results[0] });
      failed.forEach(({ method }) => unavailable.add(method));
    };
    await page.route(localRpcUrl + "/", routeFees);
    try {
      const unavailablePanel = await activateTaskPanel(page, "swap");
      await selectPair("swap", "QMS", "tUSDC");
      const unavailableInput = unavailablePanel.getByRole("textbox", { name: "Input amount" });
      const until = Date.now() + 15000;
      while (!unavailable.has("eth_gasPrice") && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert(unavailable.has("eth_maxPriorityFeePerGas") && unavailable.has("eth_gasPrice"),
        "Browser did not exercise both fee-estimate methods.");
      assert(await unavailablePanel.getByRole("button", { name: "MAX", exact: true }).isDisabled());
      assert.equal(await unavailableInput.inputValue(), "");
      assert.equal(transactions.length, setupCursor);
      await shot("swap-max-unavailable-fees");
      writeEvidence("swap-max-unavailable-fees.json", { mockedBrowserMethods: [...unavailable], disabled: true, dispatches: 0 });
      await activateTaskPanel(page, "liquidity");
    } finally {
      await page.unroute(localRpcUrl + "/", routeFees);
    }
  }
  setCheckpoint("native Swap MAX");
  const swap = await activateTaskPanel(page, "swap");
  await selectPair("swap", "QMS", "tUSDC");
  const swapInput = swap.getByRole("textbox", { name: "Input amount" });
  const swapMax = await maxEvidence(200_000n);
  await swap.getByRole("button", { name: "MAX", exact: true }).click();
  assert.equal(await amountIn(swapInput, swapMax.maximum), swapMax.maximum);
  const swapReview = page.getByRole("dialog", { name: "Review swap" });
  await swap.getByRole("button", { name: "Review swap", exact: true }).click();
  await swapReview.waitFor();
  const [amounts] = await read(target, router, "getAmountsOut", [swapMax.maximum, [wrapper, stable]], swapMax.block);
  const swapMinimum = unit(await field(swapReview, "Minimum receive"), "tUSDC");
  assert.equal(unit(await field(swapReview, "You pay"), "QMS"), swapMax.maximum);
  assert.equal(unit(await field(swapReview, "Expected receive"), "tUSDC"), amounts[1]);
  assert.equal(swapMinimum, amounts[1] * 995n / 1000n);
  const swapDeadline = deadlineFrom(await field(swapReview, "Transaction deadline"), await field(swapReview, "Quote expires"));
  await screenshot("swap-max-review");
  const simulated = { from: account, to: target, value: toQuantity(swapMax.maximum),
    data: router.encodeFunctionData("swapExactQMSForTokens", [swapMinimum, [wrapper, stable], account, swapDeadline]),
    gas: toQuantity(swapMax.gas), maxFeePerGas: toQuantity(swapMax.feePerGas),
    maxPriorityFeePerGas: toQuantity(swapMax.estimate.maxPriorityFeePerGas ?? 0n) };
  const simulation = await rpc("eth_call", [simulated, swapMax.block]);
  const [simulatedOutputs] = new Interface([
    "function swapExactQMSForTokens(uint256,address[],address,uint256) returns (uint256[])",
  ]).decodeFunctionResult("swapExactQMSForTokens", simulation);
  assert.deepEqual([...simulatedOutputs], [...amounts]);
  const gasEstimate = BigInt(await rpc("eth_estimateGas", [simulated]));
  assert(gasEstimate > 0n && gasEstimate * swapMax.feePerGas <= swapMax.reserve);
  await swapReview.getByRole("button", { name: "Cancel review", exact: true }).click();
  await swapInput.fill("");
  assert.equal(transactions.length, setupCursor);
  writeEvidence("swap-max.json", { ...swapMax, selected: swapMax.maximum, remainder: swapMax.reserve,
    expected: amounts[1], minimum: swapMinimum, simulated, simulatedOutputs: [...simulatedOutputs],
    gasEstimate, estimatedFee: gasEstimate * swapMax.feePerGas, dispatches: 0 });

  setCheckpoint("native Liquidity MAX");
  await activateTaskPanel(page, "liquidity");
  await selectPair("liquidity", "QMS", "tUSDC");
  const inputA = panel.getByRole("textbox", { name: "Token A amount" });
  const inputB = panel.getByRole("textbox", { name: "Token B amount" });
  const liquidityMax = await maxEvidence(250_000n);
  await panel.getByRole("button", { name: "MAX", exact: true }).click();
  assert.equal(await amountIn(inputA, liquidityMax.maximum), liquidityMax.maximum);
  const counterpart = liquidityMax.maximum * initial.reserves[stableSide] / initial.reserves[qmsSide];
  assert.equal(await amountIn(inputB, counterpart), counterpart);
  assert(counterpart > initial.stable);
  const add = panel.getByRole("button", { name: "Add liquidity", exact: true });
  await add.click();
  await page.getByRole("status").filter({ hasText: "Insufficient token balance." }).waitFor();
  assert.equal(await dialog.count(), 0);
  await shot("liquidity-max-insufficient-counterpart");
  await inputA.fill("0.001");
  await amountIn(inputB, parseEther("1"));
  await add.click();
  await dialog.waitFor();
  assert.deepEqual(tuple(await field(dialog, "Maximum desired")), [parseEther("0.001"), parseEther("1")]);
  await dialog.getByRole("button", { name: "Cancel review", exact: true }).click();
  await inputA.fill("");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await inputA.inputValue(), "");
  assert.equal(transactions.length, setupCursor);
  writeEvidence("liquidity-max.json", { ...liquidityMax, selected: liquidityMax.maximum, remainder: liquidityMax.reserve,
    counterpart, availableCounterpart: initial.stable, invalidReviewBlocked: true, staleReviewAbsent: true, dispatches: 0 });

  await panel.getByRole("button", { name: "Remove", exact: true }).click();
  let previousBlock = BigInt(deposit.receipt.blockNumber);
  for (const [label, percent] of [["partial", 50], ["full", 100]]) {
    setCheckpoint(label + " native withdrawal review");
    await panel.getByRole("button", { name: percent + "%", exact: true }).click();
    await panel.getByRole("button", { name: "Remove " + percent + "% liquidity", exact: true }).click();
    await dialog.waitFor();
    const quoteBlock = BigInt((await dialog.getByText(/^Quoted at block \d+$/).innerText()).match(/\d+$/)[0]);
    assert(quoteBlock >= previousBlock);
    const before = await snapshot(toQuantity(quoteBlock));
    const burn = before.lp * BigInt(percent) / 100n;
    const amounts = before.balances.map((value) => burn * value / before.lpSupply);
    const [expectedNative, expectedStable] = [amounts[qmsSide], amounts[stableSide]];
    const minima = [expectedNative, expectedStable].map((value) => value * 995n / 1000n);
    assert(minima.every((amount) => amount > 0n));
    assert.equal(unit(await field(dialog, "LP redeemed"), "LP"), burn);
    assert.equal(unit(await field(dialog, "Remaining LP"), "LP"), before.lp - burn);
    assert.deepEqual(tuple(await field(dialog, "Expected outputs")), [expectedNative, expectedStable]);
    assert.deepEqual(tuple(await field(dialog, "Minimum outputs")), minima);
    assert.equal(lower(await field(dialog, "Recipient")), account);
    const deadline = deadlineFrom(await field(dialog, "Transaction deadline"), await field(dialog, "Quote expires"));
    const approval = before.allowance < burn ? {
      to: pool, data: token.encodeFunctionData("approve", [target, burn]), value: 0n,
    } : undefined;
    assert.equal(await field(dialog, "Approval"), approval ? "LP approval required" : "Not required");
    const intent = { to: target, value: 0n, data: router.encodeFunctionData("removeLiquidityQMS",
      [stable, burn, minima[1], minima[0], account, deadline]) };
    await screenshot(label + "-native-withdrawal-review");
    const start = transactions.length;
    const evidence = { pool, ids, quoteBlock, deadline, account, percent, before, burn, expectedNative, expectedStable,
      minimumNative: minima[0], minimumStable: minima[1], intent, approvalIntent: approval, cursor: start };
    writeEvidence(label + "-native-withdrawal.json", evidence);
    setCheckpoint(label + " native withdrawal dispatch and settlement");
    setPending({ id: label + "-native-withdrawal", start, approval, transaction: intent });
    await confirm();
    const captured = await capture(label + " native withdrawal", start, approval ? 2 : 1);
    const sent = captured.at(-1);
    for (const [index, entry] of captured.entries()) {
      const expected = (approval ? [approval, intent] : [intent])[index];
      const tx = await rpc("eth_getTransactionByHash", [entry.hash]);
      assert.equal(tx.input, expected.data);
      assert.equal(tx.to, expected.to);
      assert.equal(BigInt(tx.value), 0n);
    }
    if (approval) {
      assert(captured[0].receipt.logs.some((log) => {
        const event = lower(log.address) === pool && logs.parseLog(log);
        return event && event.name === "Approval" && lower(event.args[0]) === account &&
          lower(event.args[1]) === target && event.args[2] === burn;
      }), "Missing exact LP approval event.");
    }
    const effects = sent.receipt.logs.flatMap((log) => {
      const decoded = logs.parseLog(log);
      return decoded ? [{ address: lower(log.address), name: decoded.name, args: [...decoded.args] }] : [];
    });
    const event = (address, name, expected) => {
      assert(effects.some((log) => log.address === address && log.name === name &&
        expected.every((arg, i) => arg === (typeof log.args[i] === "string" ? lower(log.args[i]) : log.args[i]))),
      "Missing exact " + name + " event on " + address);
    };
    const after = await snapshot(sent.receipt.blockNumber);
    const fees = captured.map(feeOf);
    const totalFees = fees.reduce((a, b) => a + b, 0n);
    const nativeReceived = after.native - before.native + totalFees;
    const stableReceived = after.stable - before.stable;
    assert.equal(nativeReceived, expectedNative);
    assert.equal(stableReceived, expectedStable);
    assert(nativeReceived >= minima[0] && stableReceived >= minima[1]);
    assert.equal(before.lp - after.lp, burn);
    assert.equal(before.lpSupply - after.lpSupply, burn);
    assert.equal(after.wrapped, before.wrapped);
    assert.equal(before.wrapperSupply - after.wrapperSupply, nativeReceived);
    assert.equal(before.backing - after.backing, nativeReceived);
    assert.equal(after.allowance, approval ? 0n : before.allowance - burn);
    assert.deepEqual(after.reserves, before.reserves.map((amount, i) => amount - amounts[i]));
    event(pool, "Transfer", [account, target, burn]);
    event(pool, "Transfer", [target, ZeroAddress, burn]);
    event(pool, "Burn", [target, ...amounts, target]);
    event(pool, "Sync", after.reserves);
    event(wrapper, "Withdrawal", [target, nativeReceived]);
    event(wrapper, "Transfer", [target, ZeroAddress, nativeReceived]);
    event(stable, "Transfer", [target, account, stableReceived]);
    Object.assign(evidence, { transaction: sent, approval: approval ? captured[0] : undefined, after,
      fees, totalFees, nativeReceived, stableReceived, events: effects });
    writeEvidence(label + "-native-withdrawal.json", evidence);
    const synchronization = await synchronized(sent.receipt, "Liquidity removed.");
    await dialog.waitFor({ state: "hidden" });
    const displayedLp = Number(formatUnits(after.lp, 18)).toLocaleString("en-US", { maximumFractionDigits: 6 });
    await page.waitForFunction((value) => document.querySelector("#liquidity .position-stats strong")?.textContent === value, displayedLp);
    if (percent === 100) {
      assert.equal(after.lp, 0n);
      assert.equal(after.lpSupply, 1000n);
      await panel.getByText("No active LP position found for this pair.", { exact: true }).waitFor();
      await shot("final-zero-lp");
    }
    await panel.getByRole("button", { name: "Pools", exact: true }).click();
    const directory = page.getByRole("dialog", { name: "FluxDEX pool directory" });
    const poolRow = directory.locator(".review-rows > div").filter({ has: page.getByText("WQMS / tUSDC", { exact: true }) });
    const poolDetails = ids.map((address, i) => displayUnits(after.reserves[i]) + (address === wrapper ? " WQMS" : " tUSDC"));
    await poolRow.getByText(poolDetails.join(" \u00b7 "), { exact: true }).waitFor();
    await directory.getByRole("button", { name: "Close pool directory" }).click();
    await panel.getByRole("button", { name: "Add", exact: true }).click();
    const walletDisplay = (value) => "Balance " + Number(formatUnits(value, 18)).toLocaleString("en-US", { maximumFractionDigits: 4 });
    await panel.locator(".amount-top").nth(0).getByText(walletDisplay(after.native), { exact: false }).waitFor();
    await panel.locator(".amount-top").nth(1).getByText(walletDisplay(after.stable), { exact: false }).waitFor();
    await panel.getByRole("button", { name: "Remove", exact: true }).click();
    assert.deepEqual(transactions.slice(start).map(({ hash }) => hash), captured.map(({ hash }) => hash));
    setPending(undefined);
    previousBlock = BigInt(sent.receipt.blockNumber);
    writeEvidence(label + "-native-withdrawal.json", { ...evidence, synchronization, displayedLp, poolDetails,
      displayedNative: walletDisplay(after.native), displayedStable: walletDisplay(after.stable), dispatchCount: captured.length });
  }
  assert.equal(new Set(transactions.map(({ hash }) => hash)).size, transactions.length);
  setCheckpoint("native MAX and both withdrawals reconciled");
}

function deadlineFrom(deadline, expires) {
  const normalize = (value) => value.replace(/\s+/g, "").toLowerCase();
  const time = (seconds) => normalize(new Date(seconds * 1000).toLocaleTimeString("en-US", { timeZone: "UTC" }));
  const now = Math.floor(Date.now() / 1000);
  const quotedAt = Array.from({ length: 45 }, (_, i) => now - i)
    .find((seconds) => time(seconds + 1200) === normalize(deadline));
  assert(quotedAt !== undefined && time(quotedAt + 60) === normalize(expires), "Invalid review deadline or expiry.");
  return BigInt(quotedAt + 1200);
}

module.exports = { runNativeWithdrawal };
