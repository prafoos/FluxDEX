const assert = require("node:assert/strict");
const path = require("node:path");
const { Interface, formatUnits, parseUnits, ZeroAddress, keccak256 } = require("ethers");

const lower = (address) => address.toLowerCase();

async function runLiquidityExit({ page, read, rpc, pair, token, router, roles, pool, account, record,
  transactions, selectPair, screenshot, confirm, waitFor, capture, writeEvidence, setPending, setCheckpoint }) {
  const panel = page.locator("#liquidity");
  const dialog = page.getByRole("dialog", { name: "Review liquidity", exact: true });
  const allowanceAbi = new Interface(["function allowance(address,address) view returns (uint256)"]);
  const decimalsAbi = new Interface(["function decimals() view returns (uint8)"]);
  const events = new Interface([
    "event Transfer(address indexed from,address indexed to,uint256 value)",
    "event Approval(address indexed owner,address indexed spender,uint256 value)",
    "event Burn(address indexed sender,uint256 amount0,uint256 amount1,address indexed to)",
    "event Sync(uint256 reserve0,uint256 reserve1)",
  ]);

  await selectPair("liquidity", "tUSDC", "tUSDT");
  await page.getByRole("button", { name: "Remove", exact: true }).click();

  const initialLp = (await read(pool, token, "balanceOf", [account]))[0];
  const initialSupply = (await read(pool, token, "totalSupply"))[0];
  const token0 = lower((await read(pool, pair, "token0"))[0]);
  const token1 = lower((await read(pool, pair, "token1"))[0]);
  const reserves0 = (await read(pool, pair, "reserve0"))[0];
  const reserves1 = (await read(pool, pair, "reserve1"))[0];
  const pairToken0 = (await read(token0, token, "balanceOf", [pool]))[0];
  const pairToken1 = (await read(token1, token, "balanceOf", [pool]))[0];
  const walletUsdc = (await read(roles.TestUSDC, token, "balanceOf", [account]))[0];
  const walletUsdt = (await read(roles.TestUSDT, token, "balanceOf", [account]))[0];
  const lpAllowance = (await read(pool, allowanceAbi, "allowance", [account, roles.DEXRouter]))[0];
  assert.equal(initialSupply, BigInt(initialLp) + 1000n);
  assert.equal(pairToken0, reserves0);
  assert.equal(pairToken1, reserves1);
  assert(initialLp > 0n);

  writeEvidence("initial-lp-position.json", {
    chainId: 31337,
    account,
    deploymentId: record.deploymentId,
    factory: roles.DEXFactory,
    router: roles.DEXRouter,
    pair: pool,
    token0,
    token1,
    decimals: [18, 18],
    lpDecimals: 18,
    walletUsdc: walletUsdc.toString(),
    walletUsdt: walletUsdt.toString(),
    walletLp: initialLp.toString(),
    lpAllowance: lpAllowance.toString(),
    lpTotalSupply: initialSupply.toString(),
    lockedMinimumLiquidity: "1000",
    pairToken0: pairToken0.toString(),
    pairToken1: pairToken1.toString(),
    reserves0: reserves0.toString(),
    reserves1: reserves1.toString(),
  });

  const results = [];
  let lastReceiptBlock;

  async function snapshot(block) {
    const tag = block ?? await rpc("eth_blockNumber");
    const [lp, supply, reserve0, reserve1, balance0, balance1, walletUsdc, walletUsdt, allowance] =
      await Promise.all([
        read(pool, token, "balanceOf", [account], tag).then(([value]) => value),
        read(pool, token, "totalSupply", [], tag).then(([value]) => value),
        read(pool, pair, "reserve0", [], tag).then(([value]) => value),
        read(pool, pair, "reserve1", [], tag).then(([value]) => value),
        read(token0, token, "balanceOf", [pool], tag).then(([value]) => value),
        read(token1, token, "balanceOf", [pool], tag).then(([value]) => value),
        read(roles.TestUSDC, token, "balanceOf", [account], tag).then(([value]) => value),
        read(roles.TestUSDT, token, "balanceOf", [account], tag).then(([value]) => value),
        read(pool, allowanceAbi, "allowance", [account, roles.DEXRouter], tag).then(([value]) => value),
      ]);
    const walletA = walletUsdc;
    const walletB = walletUsdt;
    const balanceA = token0 === lower(roles.TestUSDC) ? balance0 : balance1;
    const balanceB = token0 === lower(roles.TestUSDT) ? balance0 : balance1;
    const reserveA = token0 === lower(roles.TestUSDC) ? reserve0 : reserve1;
    const reserveB = token0 === lower(roles.TestUSDT) ? reserve0 : reserve1;
    return { block: tag, lp, supply, reserve0, reserve1, balance0, balance1,
      walletA, walletB, balanceA, balanceB, reserveA, reserveB, allowance };
  }

  for (const [index, percent] of [50, 100].entries()) {
    const label = index === 0 ? "partial" : "full";
    setCheckpoint(`${label}: prepare and review liquidity withdrawal`);
    await page.getByRole("button", { name: String(percent) + "%", exact: true }).click();

    const pre = await snapshot();
    const preLp = pre.lp;
    const burn = percent === 50 ? preLp * 50n / 100n : preLp;
    assert(burn > 0n && burn <= preLp);
    const expectedA = burn * pre.balanceA / pre.supply;
    const expectedB = burn * pre.balanceB / pre.supply;
    assert(expectedA > 0n && expectedB > 0n);
    const minimumA = expectedA * 995n / 1000n;
    const minimumB = expectedB * 995n / 1000n;
    assert(minimumA > 0n && minimumB > 0n);

    await panel.getByRole("button", { name: `Remove ${percent}% liquidity`, exact: true }).click();
    await dialog.waitFor({ state: "visible" });
    await screenshot(`${label}-liquidity-withdrawal-review`);

    const quoteBlockText = await dialog.getByText(/^Quoted at block \d+$/).innerText();
    const quoteBlock = BigInt(quoteBlockText.match(/\d+$/)[0]);
    if (lastReceiptBlock !== undefined) assert(quoteBlock >= lastReceiptBlock, "Withdrawal quote predates the partial receipt.");
    if (index === 1) assert(quoteBlock >= lastReceiptBlock, "Full withdrawal quote did not use fresh post-partial state.");

    const field = (name) => dialog.locator(".review-rows > div")
      .filter({ has: page.getByText(name, { exact: true }) }).locator("strong").innerText();
    const lpRedeemed = await field("LP redeemed");
    const expectedOutput = await field("Expected outputs");
    const minimumOutput = await field("Minimum outputs");
    const recipient = await field("Recipient");
    const slippage = await field("Slippage");
    const quoteExpires = await field("Quote expires");
    const transactionDeadline = await field("Transaction deadline");
    const approval = await field("Approval");

    assert(lpRedeemed.startsWith(formatUnits(burn, 18)));
    assert(expectedOutput.includes(formatUnits(expectedA, 18)) || expectedOutput.includes(formatUnits(expectedA, 18)));
    assert(expectedOutput.includes(formatUnits(expectedB, 18)));
    assert(minimumOutput.includes(formatUnits(minimumA, 18)));
    assert(minimumOutput.includes(formatUnits(minimumB, 18)));
    assert.equal(lower(recipient), account);
    assert.equal(slippage, "0.5%");

    const normalizeTime = (value) => value.replace(/\s+/g, "").toLowerCase();
    const renderedTime = (seconds) => normalizeTime(new Date(seconds * 1000).toLocaleTimeString("en-US", { timeZone: "UTC" }));
    const reviewStarted = Math.floor(Date.now() / 1000);
    const times = Array.from({ length: 30 }, (_, i) => reviewStarted - i);
    const quoteTime = times.find((seconds) => renderedTime(seconds + 1200) === normalizeTime(transactionDeadline));
    assert(quoteTime !== undefined && renderedTime(quoteTime + 60) === normalizeTime(quoteExpires),
      "Withdrawal expiry and deadline did not match the quote creation window.");
    const deadline = BigInt(quoteTime + 1200);
    assert(Date.now() < (quoteTime + 60) * 1000, "The reviewed withdrawal quote expired.");

    const deadlineTag = "0x" + quoteBlock.toString(16);
    const quote = await snapshot(deadlineTag);
    const quoteExpectedA = burn * quote.balanceA / quote.supply;
    const quoteExpectedB = burn * quote.balanceB / quote.supply;
    assert.equal(quoteExpectedA, expectedA);
    assert.equal(quoteExpectedB, expectedB);

    const approvalRequired = pre.allowance < burn;
    assert.equal(approval, approvalRequired ? "LP approval required" : "Not required");
    const calldata = router.encodeFunctionData("removeLiquidity",
      [roles.TestUSDC, roles.TestUSDT, burn, minimumA, minimumB, account, deadline]);
    const evidence = {
      direction: `${percent}% liquidity withdrawal`,
      chainId: 31337,
      account,
      deploymentId: record.deploymentId,
      pair: pool,
      router: roles.DEXRouter,
      token0,
      token1,
      decimals: [18, 18],
      lpDecimals: 18,
      percent,
      lpBefore: preLp.toString(),
      lpSupplyBefore: pre.supply.toString(),
      lpBurn: burn.toString(),
      expectedA: expectedA.toString(),
      expectedB: expectedB.toString(),
      minimumA: minimumA.toString(),
      minimumB: minimumB.toString(),
      slippageBps: "50",
      quoteBlock: quoteBlock.toString(),
      quoteBlockHash: (await rpc("eth_getBlockByNumber", [deadlineTag, false])).hash,
      deadline: deadline.toString(),
      quoteExpiresAt: new Date((quoteTime + 60) * 1000).toISOString(),
      recipient: account,
      pre,
      calldata,
      approvalRequired,
    };
    writeEvidence(`${label}-liquidity-withdrawal.json`, evidence);

    const start = transactions.length;
    const approvalRequest = approvalRequired ? {
      to: pool,
      data: token.encodeFunctionData("approve", [roles.DEXRouter, burn]),
    } : undefined;
    setPending({ start, approval: approvalRequest, remove: { to: roles.DEXRouter, data: calldata } });
    setCheckpoint(`${label}: confirm withdrawal and reconcile canonical receipt`);
    await confirm();
    await waitFor("Liquidity removed.");
    const captured = await capture(`${label} liquidity withdrawal`, start, approvalRequired ? 2 : 1);
    setPending(undefined);
    const sent = captured.at(-1);
    const receipt = sent.receipt;
    evidence.hash = sent.hash;
    evidence.receipt = receipt;
    evidence.approval = captured.length > 1 ? captured[0] : undefined;
    writeEvidence(`${label}-liquidity-withdrawal.json`, evidence);

    assert.equal(sent.to, roles.DEXRouter);
    assert.equal(sent.data, calldata);
    assert.equal(sent.receipt.status, "0x1");
    const tx = await rpc("eth_getTransactionByHash", [sent.hash]);
    assert.equal(tx.from, account);
    assert.equal(tx.to, roles.DEXRouter);

    const block = await rpc("eth_getBlockByNumber", [receipt.blockNumber, false]);
    assert(block.transactions.includes(sent.hash));
    assert(BigInt(block.timestamp) <= deadline);
    const post = await snapshot(receipt.blockNumber);
    const actualA = post.walletA - pre.walletA;
    const actualB = post.walletB - pre.walletB;
    assert.equal(pre.lp - post.lp, burn);
    assert.equal(pre.supply - post.supply, burn);
    assert.equal(actualA, expectedA);
    assert.equal(actualB, expectedB);
    assert(actualA >= minimumA && actualB >= minimumB);
    assert.equal(pre.reserveA - post.reserveA, actualA);
    assert.equal(pre.reserveB - post.reserveB, actualB);
    assert.equal(post.balance0, post.reserve0);
    assert.equal(post.balance1, post.reserve1);
    assert.equal(post.balanceA, pre.balanceA - actualA);
    assert.equal(post.balanceB, pre.balanceB - actualB);
    assert.equal(post.allowance, approvalRequired ? 0n : pre.allowance);

    const routerLp = (await read(pool, token, "balanceOf", [roles.DEXRouter], receipt.blockNumber))[0];
    const pairLp = (await read(pool, token, "balanceOf", [pool], receipt.blockNumber))[0];
    assert.equal(routerLp, 0n);
    assert.equal(pairLp, 0n);

    const logs = receipt.logs.map((log) => {
      const event = events.parseLog(log);
      return event ? { address: lower(log.address), name: event.name, args: [...event.args] } : null;
    }).filter(Boolean);
    const burn0 = token0 === lower(roles.TestUSDC) ? actualA : actualB;
    const burn1 = token0 === lower(roles.TestUSDC) ? actualB : actualA;
    assert(logs.some((entry) => entry.address === pool && entry.name === "Burn" &&
      entry.args[0].toLowerCase() === roles.DEXRouter && entry.args[1] === burn0 && entry.args[2] === burn1));
    assert(logs.some((entry) => entry.address === pool && entry.name === "Sync" &&
      entry.args[0] === post.reserve0 && entry.args[1] === post.reserve1));
    assert(logs.some((entry) => entry.address === pool && entry.name === "Transfer" &&
      lower(entry.args[0]) === account && lower(entry.args[1]) === roles.DEXRouter && entry.args[2] === burn));
    assert(logs.some((entry) => entry.address === pool && entry.name === "Transfer" &&
      lower(entry.args[0]) === roles.DEXRouter && lower(entry.args[1]) === ZeroAddress && entry.args[2] === burn));

    if (approvalRequired) {
      const approved = captured[0];
      assert.equal(approved.to, pool);
      assert.equal(approved.data, approvalRequest.data);
      const allowancePost = (await read(pool, allowanceAbi, "allowance",
        [account, roles.DEXRouter], approved.receipt.blockNumber))[0];
      assert.equal(allowancePost, burn);
      const approvalLog = receipt.logs.length ? null : null;
      void approvalLog;
    }

    evidence.actualA = actualA.toString();
    evidence.actualB = actualB.toString();
    evidence.post = post;
    evidence.routerLp = routerLp.toString();
    evidence.pairLp = pairLp.toString();
    evidence.lockedMinimumLiquidity = index === 0 ? "1000" : "1000";
    evidence.settlementVerified = true;
    evidence.duplicateDispatches = transactions.length - start - captured.length;
    evidence.confirmationDisabled = captured.map((entry) => entry.confirmationDisabled);
    evidence.logs = logs;
    writeEvidence(`${label}-liquidity-withdrawal.json`, evidence);
    lastReceiptBlock = BigInt(receipt.blockNumber);
    results.push(evidence);

    if (index === 0) {
      const ribbon = page.locator(".network-strip");
      const verifiedBlock = BigInt(await ribbon.getAttribute("data-verified-block") || "0");
      const lpText = await panel.getByText(/LP balance/i).locator("..").innerText().catch(() => "");
      void lpText;
      assert(verifiedBlock >= lastReceiptBlock);
      const remaining = post.lp;
      assert.equal(remaining, preLp - burn);
    }
  }

  const final = await snapshot();
  assert.equal(final.lp, 0n);
  assert.equal(final.supply, 1000n);
  assert.equal(final.balance0, final.reserve0);
  assert.equal(final.balance1, final.reserve1);

  await page.getByRole("button", { name: "Remove", exact: true }).click();
  const empty = panel.locator(".empty-position");
  await empty.waitFor({ state: "visible", timeout: 10_000 });
  await page.screenshot({ path: path.join(process.env.FLUXDEX_ACCEPTANCE_OUTPUT, "final-zero-lp-liquidity.png") });

  writeEvidence("liquidity-exit-summary.json", results.map(({ direction, hash, lpBurn, expectedA,
    expectedB, minimumA, minimumB, actualA, actualB, settlementVerified, duplicateDispatches }) =>
    ({ direction, hash, lpBurn, expectedA, expectedB, minimumA, minimumB, actualA, actualB,
      settlementVerified, duplicateDispatches })));
}

module.exports = { runLiquidityExit };
