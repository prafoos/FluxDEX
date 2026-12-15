const assert = require("node:assert/strict");
const { Interface, formatUnits, keccak256, parseEther, parseUnits, ZeroAddress } = require("ethers");

const events = new Interface([
  "event Transfer(address indexed from,address indexed to,uint256 value)",
  "event Approval(address indexed owner,address indexed spender,uint256 value)",
  "event PairCreated(address indexed token0,address indexed token1,address pair,uint256)",
  "event Swap(address indexed sender,uint256 amount0In,uint256 amount1In,uint256 amount0Out,uint256 amount1Out,address indexed to)",
  "event Sync(uint256 reserve0,uint256 reserve1)",
]);
const allowanceAbi = new Interface(["function allowance(address,address) view returns (uint256)"]);
const decimalsAbi = new Interface(["function decimals() view returns (uint8)"]);
const lower = (address) => address.toLowerCase();

function decodeLogs(receipt) {
  return receipt.logs.map((log) => {
    const event = events.parseLog(log);
    assert(event, `Unexpected event emitted by ${log.address}`);
    return { address: lower(log.address), name: event.name, args: [...event.args] };
  });
}

async function verifyMockPoolSetup({ read, pair, token, roles, pool, account, receipts, writeEvidence }) {
  const deposit = receipts.find(({ label, to }) => label === "add liquidity 100" && to === roles.DEXRouter);
  assert(deposit, "Missing UI setup deposit receipt.");
  const logs = deposit.receipt.logs.flatMap((log) => {
    const event = events.parseLog(log);
    return event ? [{ address: lower(log.address), name: event.name, args: [...event.args] }] : [];
  });
  const created = logs.find((log) => log.address === roles.DEXFactory && log.name === "PairCreated");
  assert(created);
  assert.deepEqual(created.args.slice(0, 2).map(lower), [roles.TestUSDC, roles.TestUSDT].sort());
  assert.equal(lower(created.args[2]), pool);
  for (const address of [roles.TestUSDC, roles.TestUSDT]) {
    assert(logs.some((log) => log.address === address && log.name === "Transfer" &&
      lower(log.args[0]) === account && lower(log.args[1]) === pool && log.args[2] === parseEther("100")));
    assert.equal((await read(address, token, "balanceOf", [pool]))[0], parseEther("100"));
  }
  const [lpBalance] = await read(pool, token, "balanceOf", [account]);
  assert.equal(lpBalance, parseEther("100") - 1000n);
  assert(logs.some((log) => log.address === pool && log.name === "Transfer" &&
    log.args[0] === ZeroAddress && lower(log.args[1]) === account && log.args[2] === lpBalance));
  assert.equal(lower((await read(pool, pair, "factory"))[0]), roles.DEXFactory);
  writeEvidence("pool-setup.json", { pair: pool, factory: roles.DEXFactory, account,
    tokens: [roles.TestUSDC, roles.TestUSDT].sort(), reserves: [parseEther("100"), parseEther("100")],
    lpBalance, deposit: deposit.hash, block: deposit.receipt.blockNumber });
}

async function runMockSwaps({ page, read, rpc, pair, token, router, roles, pool, account, assets, record,
  transactions, selectPair, screenshot, confirm, waitFor, capture, writeEvidence, setPending, setCheckpoint, deposit }) {
  const panel = page.locator("#swap");
  const dialog = page.getByRole("dialog", { name: "Review swap", exact: true });
  const inputField = panel.getByRole("textbox", { name: "Input amount", exact: true });
  const outputField = panel.getByRole("textbox", { name: "Estimated output", exact: true });
  const reviewButton = panel.getByRole("button", { name: "Review swap", exact: true });
  const token0 = lower((await read(pool, pair, "token0"))[0]);
  const results = [];
  let lastSwapBlock;

  async function synchronizedPool(transaction, input, output, eligibleAt) {
    const ribbon = page.locator(".network-strip");
    const card = panel.locator('.swap-card[data-pool-status="funded"]');
    await card.waitFor({ state: "visible", timeout: 20_000 });
    const verifiedBlock = await ribbon.getAttribute("data-verified-block");
    const queryBlock = await ribbon.getAttribute("data-pool-query-block");
    const poolBlock = await card.getAttribute("data-pool-block");
    assert(verifiedBlock && verifiedBlock === queryBlock && verifiedBlock === poolBlock);
    assert(BigInt(poolBlock) >= BigInt(transaction.receipt.blockNumber));
    const tag = "0x" + BigInt(poolBlock).toString(16);
    const factoryAbi = new Interface(["function getPair(address,address) view returns (address)"]);
    assert.equal(lower((await read(roles.DEXFactory, factoryAbi, "getPair", [input, output], tag))[0]), pool);
    const code = await rpc("eth_getCode", [pool, tag]);
    assert.notEqual(code, "0x");
    return { previousVerifiedBlock: transaction.previousVerifiedBlock, receiptBlock: transaction.receipt.blockNumber,
      receiptBlockHash: transaction.receipt.blockHash, receiptObservedAt: transaction.receiptObservedAt,
      verifiedBlock, queryBlock, poolBlock, queryStatus: await ribbon.getAttribute("data-pool-query-status"),
      poolStatus: "funded", pair: pool, runtimeHash: keccak256(code), snapshot: await snapshot(input, output, tag),
      eligibleAfterMs: eligibleAt && transaction.receiptObservedAt ? eligibleAt - transaction.receiptObservedAt : undefined };
  }

  async function snapshot(input, output, block) {
    const blockTag = block ?? await rpc("eth_blockNumber");
    const getter = (address, abi, name, args) => read(address, abi, name, args, blockTag).then(([value]) => value);
    const [walletIn, walletOut, poolIn, poolOut, reserve0, reserve1, allowance] = await Promise.all([
      getter(input, token, "balanceOf", [account]), getter(output, token, "balanceOf", [account]),
      getter(input, token, "balanceOf", [pool]), getter(output, token, "balanceOf", [pool]),
      getter(pool, pair, "reserve0"), getter(pool, pair, "reserve1"),
      getter(input, allowanceAbi, "allowance", [account, roles.DEXRouter]),
    ]);
    const [reserveIn, reserveOut] = input === token0 ? [reserve0, reserve1] : [reserve1, reserve0];
    assert.equal(poolIn, reserveIn);
    assert.equal(poolOut, reserveOut);
    return { block: blockTag, walletIn, walletOut, poolIn, poolOut, reserveIn, reserveOut, allowance };
  }

  for (const [index, [from, to]] of [["tUSDC", "tUSDT"], ["tUSDT", "tUSDC"]].entries()) {
    const label = index === 0 ? "forward" : "reverse";
    setCheckpoint(`${label}: select pair and inspect quote`);
    if (index === 1) {
      assert.equal(await dialog.count(), 0);
      assert.equal((await panel.locator(".token-select").first().innerText()).includes("tUSDC"), true);
    }
    await selectPair("swap", from, to);
    if (index === 1) {
      assert.equal(await outputField.inputValue(), "", "Old quote is still visible after reversing direction.");
      assert.equal(await dialog.count(), 0);
    }
    const route = [assets[from].address, assets[to].address];
    const [input, output] = route;
    const [decimalsIn, decimalsOut] = await Promise.all(route.map(async (address) =>
      Number((await read(address, decimalsAbi, "decimals"))[0])));
    assert.deepEqual([decimalsIn, decimalsOut], [18, 18]);
    const amount = parseUnits("1", decimalsIn);
    await inputField.fill("1");
    if (index === 0) {
      setCheckpoint("forward: observe post-deposit pool synchronization and Swap eligibility");
      await reviewButton.waitFor({ state: "visible", timeout: 20_000 });
      assert(await reviewButton.isEnabled());
      const eligibility = await synchronizedPool(deposit, input, output, Date.now());
      writeEvidence("pool-synchronization.json", eligibility);
      await page.screenshot({ path: require("node:path").join(process.env.FLUXDEX_ACCEPTANCE_OUTPUT, "pool-eligible.png") });
    }
    const reviewStarted = Math.floor(Date.now() / 1000);
    await reviewButton.click();
    await dialog.waitFor({ state: "visible" });
    const quoteBlock = BigInt((await dialog.getByText(/^Quoted at block \d+$/).innerText()).match(/\d+$/)[0]);
    const quoteTag = "0x" + quoteBlock.toString(16);
    if (lastSwapBlock !== undefined) assert(quoteBlock >= lastSwapBlock, "Reverse quote predates the forward receipt.");
    const field = (name) => dialog.locator(".review-rows > div")
      .filter({ has: page.getByText(name, { exact: true }) }).locator("strong").innerText();
    const shown = Object.fromEntries(await Promise.all([
      "You pay", "Expected receive", "Minimum receive", "Pool fee", "Slippage", "Quote expires",
      "Transaction deadline", "Route", "Recipient", "Approval",
    ].map(async (name) => [name, await field(name)])));
    await screenshot(`${label}-swap-review`);
    const normalizeTime = (value) => value.replace(/\s+/g, "").toLowerCase();
    const renderedTime = (seconds) => normalizeTime(new Date(seconds * 1000).toLocaleTimeString("en-US", { timeZone: "UTC" }));
    const reviewedAt = Math.floor(Date.now() / 1000);
    const times = Array.from({ length: reviewedAt - reviewStarted + 1 }, (_, i) => reviewStarted + i);
    const quoteTime = times.find((seconds) => renderedTime(seconds + 1200) === normalizeTime(shown["Transaction deadline"]));
    assert(quoteTime !== undefined && renderedTime(quoteTime + 60) === normalizeTime(shown["Quote expires"]),
      "Review expiry and deadline did not match the quote creation window.");
    const deadline = BigInt(quoteTime + 1200);
    const quote = await snapshot(input, output, quoteTag);
    const pre = await snapshot(input, output);
    const expected = amount * 997n * quote.reserveOut / (quote.reserveIn * 1000n + amount * 997n);
    const received = (await read(roles.DEXRouter, router, "getAmountsOut", [amount, route], quoteTag))[0][1];
    assert.equal(received, expected);
    const slippageBps = parseUnits(shown.Slippage.replace("%", ""), 2);
    const minimum = expected * (10_000n - slippageBps) / 10_000n;
    assert(minimum > 0n && pre.walletIn >= amount);
    assert.equal(parseUnits(shown["You pay"].split(" ")[0], decimalsIn), amount);
    assert.equal(parseUnits(shown["Expected receive"].split(" ")[0], decimalsOut), expected);
    assert.equal(parseUnits(shown["Minimum receive"].split(" ")[0], decimalsOut), minimum);
    assert.equal(shown["Pool fee"], "0.30%");
    assert.equal(shown.Route, `${from} → ${to}`);
    assert.equal(lower(shown.Recipient), account);
    assert.equal(parseUnits(await outputField.inputValue(), decimalsOut), expected);
    const approvalRequired = pre.allowance < amount;
    assert.equal(shown.Approval, approvalRequired ? "Required before swap" : "Not required");
    const calldata = router.encodeFunctionData("swapExactTokensForTokens", [amount, minimum, route, account, deadline]);
    const evidence = { direction: `${from} → ${to}`, chainId: 31337, account, pair: pool, router: roles.DEXRouter,
      deploymentId: record.deploymentId, route, decimals: [decimalsIn, decimalsOut], amount, expected, minimum,
      deadline, quoteExpiresAt: new Date((quoteTime + 60) * 1000).toISOString(), slippageBps, reviewed: shown,
      quoteBlockHash: (await rpc("eth_getBlockByNumber", [quoteTag, false])).hash,
      quote, pre, calldata, staleQuoteCleared: index === 1 ? true : undefined };
    writeEvidence(`${label}-swap.json`, evidence);
    assert(Date.now() < (quoteTime + 60) * 1000, "The reviewed Swap quote expired before confirmation.");
    const start = transactions.length;
    const approval = approvalRequired ? {
      to: input, data: token.encodeFunctionData("approve", [roles.DEXRouter, amount]),
    } : undefined;
    setPending({ start, approval, swap: { to: roles.DEXRouter, data: calldata } });
    setCheckpoint(`${label}: confirm reviewed intent and reconcile canonical receipt`);
    await confirm();
    await waitFor("Swap confirmed.");
    const captured = await capture(`${label} swap ${from}`, start, approvalRequired ? 2 : 1);
    setPending(undefined);
    const sent = captured.at(-1);
    const { receipt } = sent;
    Object.assign(evidence, { hash: sent.hash, receipt, approval: captured.length > 1 ? captured[0] : undefined });
    writeEvidence(`${label}-swap.json`, evidence);
    assert.equal(sent.data, calldata);
    assert.equal(sent.to, roles.DEXRouter);
    const block = await rpc("eth_getBlockByNumber", [receipt.blockNumber, false]);
    assert(block.transactions.includes(sent.hash));
    assert(BigInt(block.timestamp) <= deadline);
    const post = await snapshot(input, output, receipt.blockNumber);
    const actual = post.walletOut - pre.walletOut;
    assert.equal(pre.walletIn - post.walletIn, amount);
    assert.equal(actual, expected);
    assert(actual >= minimum);
    assert.equal(post.reserveIn - pre.reserveIn, amount);
    assert.equal(pre.reserveOut - post.reserveOut, actual);
    const invariant = (post.reserveIn * 1000n - amount * 3n) * post.reserveOut * 1000n;
    const invariantMinimum = pre.reserveIn * pre.reserveOut * 1_000_000n;
    assert(invariant >= invariantMinimum);
    const logs = decodeLogs(receipt);
    const transfer = (address, sender, recipient, value) =>
      ({ address, name: "Transfer", args: [sender, recipient, value] });
    const [zero, one] = input === token0 ? [post.reserveIn, post.reserveOut] : [post.reserveOut, post.reserveIn];
    const [in0, in1, out0, out1] = input === token0 ? [amount, 0n, 0n, actual] : [0n, amount, actual, 0n];
    assert.deepEqual(logs.map((log) => ({ ...log, args: log.args.map((arg) => typeof arg === "string" ? lower(arg) : arg) })), [
      transfer(input, account, pool, amount), transfer(output, pool, account, actual),
      { address: pool, name: "Sync", args: [zero, one] },
      { address: pool, name: "Swap", args: [roles.DEXRouter, in0, in1, out0, out1, account] },
    ]);
    if (approvalRequired) {
      const approved = captured[0];
      assert.equal(approved.data, approval.data);
      assert.equal(approved.to, input);
      assert.equal((await read(input, allowanceAbi, "allowance", [account, roles.DEXRouter], approved.receipt.blockNumber))[0], amount);
      const [event] = decodeLogs(approved.receipt);
      assert.deepEqual([event.address, event.name, lower(event.args[0]), lower(event.args[1]), event.args[2]],
        [input, "Approval", account, roles.DEXRouter, amount]);
      assert.equal(post.allowance, 0n);
    }
    Object.assign(evidence, { actual, post, logs, invariant, invariantMinimum, settlementVerified: true,
      confirmationDisabled: captured.map((tx) => tx.confirmationDisabled), duplicateDispatches: transactions.length - start - captured.length });
    writeEvidence(`${label}-swap.json`, evidence);
    evidence.synchronization = await synchronizedPool(sent, input, output);
    assert.deepEqual(evidence.synchronization.snapshot, post);
    lastSwapBlock = BigInt(receipt.blockNumber);
    setCheckpoint(`${label}: verify receipt-driven UI balances`);
    const uiBalance = (value, decimals, precision) => Number(formatUnits(value, decimals))
      .toLocaleString("en-US", { maximumFractionDigits: precision });
    const balances = [uiBalance(post.walletIn, decimalsIn, 5), uiBalance(post.walletOut, decimalsOut, 4)];
    try {
      for (const [side, balance] of balances.entries()) {
        const exactBalance = balance.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        await panel.locator(".amount-top").nth(side).filter({
          hasText: new RegExp(`Balance: ${exactBalance}(?:\\s*MAX)?$`),
        }).waitFor({ timeout: 10_000 });
      }
      evidence.uiBalancesVerified = true;
    } catch (error) {
      evidence.uiBalancesVerified = false;
      evidence.uiBalanceFailure = error.message;
    }
    results.push(evidence);
    writeEvidence(`${label}-swap.json`, evidence);
    console.log(`${label} Swap settled: ${sent.hash}, output ${actual} base units, UI balances ${evidence.uiBalancesVerified}.`);
  }
  writeEvidence("swap-summary.json", results.map(({ direction, hash, settlementVerified, uiBalancesVerified,
    confirmationDisabled, staleQuoteCleared }) => ({ direction, hash, settlementVerified, uiBalancesVerified,
    confirmationDisabled, staleQuoteCleared })));
}

module.exports = { runMockSwaps, verifyMockPoolSetup };
