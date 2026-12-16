import assert from "node:assert/strict";
import { ethers, network } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { createPublicClient, custom, encodeEventTopics, parseAbi, zeroAddress, type Address, type Hash } from "viem";
import { pairAbi } from "../../frontend/src/constants/abis";
import { assertRouterSettlement, assertSubmittedIntent } from "../../frontend/src/lib/routerReceipt";
import { createWalletOperationManager } from "../../frontend/src/lib/walletOperation";

const unit = ethers.parseEther("1");
const withdrawal = parseAbi(["event Withdrawal(address indexed account, uint256 amount)"]);
const swapTopic = encodeEventTopics({ abi: pairAbi, eventName: "Swap" })[0];
const withdrawalTopic = encodeEventTopics({ abi: withdrawal })[0];

async function fixture() {
  assert.equal(network.name, "hardhat");
  const [signer, other] = await ethers.getSigners();
  const account = signer.address as Address;
  const wrapper = await ethers.deployContract("WQMS");
  const factory = await ethers.deployContract("DEXFactory");
  const wqms = await wrapper.getAddress() as Address;
  const router = await ethers.deployContract("DEXRouter", [await factory.getAddress(), wqms]);
  const target = await router.getAddress() as Address;
  const tokenA = await ethers.deployContract("MockERC20", ["Audit A", "A", 1000n * unit, 900n * unit, unit]);
  const tokenB = await ethers.deployContract("MockERC20", ["Audit B", "B", 1000n * unit, 900n * unit, unit]);
  const a = await tokenA.getAddress() as Address;
  const b = await tokenB.getAddress() as Address;
  const deadline = (await ethers.provider.getBlock("latest"))!.timestamp + 600;
  await tokenA.approve(target, ethers.MaxUint256);
  await tokenB.approve(target, ethers.MaxUint256);
  await router.addLiquidityQMS(a, 20n * unit, 0, 0, account, deadline, { value: 10n * unit });
  await router.addLiquidity(a, b, 20n * unit, 20n * unit, 0, 0, account, deadline);
  const client = createPublicClient({ transport: custom({
    request: ({ method, params }) => network.provider.send(method, [...(params ?? [])]),
  }) });

  async function evidence(pair: Address, hash: Hash, functionName: string, args: readonly unknown[], value = 0n) {
    const data = router.interface.encodeFunctionData(functionName, args) as Hash;
    const [receipt, transaction] = await Promise.all([
      client.getTransactionReceipt({ hash }), client.getTransaction({ hash }),
    ]);
    assert.equal(receipt.blockHash, (await client.getBlock({ blockNumber: receipt.blockNumber })).hash);
    return { receipt, transaction, intent: { pair, account, recipient: account, router: target, wrapper: wqms, data, value } };
  }

  async function swap(kind: "native-out" | "native-in" | "erc20" | "wrapped-out" | "native-in-multi") {
    const path = kind === "native-in" ? [wqms, a]
      : kind === "native-in-multi" ? [wqms, a, b]
      : [a, kind === "erc20" ? b : wqms];
    const amounts = await router.getAmountsOut(unit, path);
    const min = amounts[amounts.length - 1];
    const nativeIn = kind === "native-in";
    const name = nativeIn || kind === "native-in-multi"
      ? "swapExactQMSForTokens"
      : kind === "native-out" ? "swapExactTokensForQMS" : "swapExactTokensForTokens";
    const args = nativeIn || kind === "native-in-multi"
      ? [min, path, account, deadline]
      : [unit, min, path, account, deadline];
    const value = nativeIn || kind === "native-in-multi" ? unit : 0n;
    const tx = await router.getFunction(name)(...args, { value });
    const pairs = kind === "native-in-multi"
      ? [await factory.getPair(wqms, a), await factory.getPair(a, b)]
      : [await factory.getPair(...path)];
    const result = await evidence(pairs[0], tx.hash, name, args, value);
    return {
      ...result,
      intent: {
        ...result.intent,
        route: path,
        pairs,
        intermediateOutputs: kind === "native-in-multi" ? [amounts[1]] : [],
      },
    };
  }

  async function remove(native: boolean, full: boolean) {
    const pair = await factory.getPair(a, native ? wqms : b) as Address;
    const lp = await ethers.getContractAt("DEXPair", pair);
    const balance = await lp.balanceOf(account);
    const amount = full ? balance : balance / 3n;
    const name = native ? "removeLiquidityQMS" : "removeLiquidity";
    const args = native ? [a, amount, 1n, 1n, account, deadline] : [a, b, amount, 1n, 1n, account, deadline];
    await lp.approve(target, amount);
    const tx = await router.getFunction(name)(...args);
    assert.equal(await lp.balanceOf(account), balance - amount);
    return evidence(pair, tx.hash, name, args);
  }

  return { account, other: other.address as Address, swap, remove };
}

describe("Reviewed router receipt settlement", function () {
  it("accepts a mined two-hop native-in route with ordered pair recipients", async function () {
    const { swap } = await loadFixture(fixture);
    const { receipt, intent, transaction } = await swap("native-in-multi");
    assertSubmittedIntent(transaction, { ...intent, to: intent.router });
    assertRouterSettlement(receipt, intent);
  });

  it("rejects wrong, missing or duplicate intermediate pair evidence for a multi-hop route", async function () {
    const { swap, other } = await loadFixture(fixture);
    const { receipt, intent } = await swap("native-in-multi");
    const pairLogs = receipt.logs.filter((log) => log.topics[0] === swapTopic);
    assert.equal(pairLogs.length, 2);
    assert.throws(() => assertRouterSettlement({ ...receipt, logs: receipt.logs.filter((log) => log !== pairLogs[0]) }, intent),
      /reviewed router settlement/);
    assert.throws(() => assertRouterSettlement({ ...receipt, logs: [...receipt.logs, pairLogs[0]] }, intent),
      /reviewed router settlement/);
    const wrongRecipient = {
      ...pairLogs[0],
      topics: [
        swapTopic,
        pairLogs[0].topics[1]!,
        ethers.zeroPadValue(other, 32),
      ] as [Hash, Hash, Hash],
    };
    assert.throws(() => assertRouterSettlement({
      ...receipt,
      logs: receipt.logs.map((log) => log === pairLogs[0] ? wrongRecipient : log),
    }, intent), /reviewed router settlement/);
  });

  for (const kind of ["native-out", "native-in", "erc20", "wrapped-out"] as const) {
    it(`accepts a mined ${kind} swap with the authorized recipient and slippage minimum`, async function () {
      const { swap } = await loadFixture(fixture);
      const { receipt, intent, transaction } = await swap(kind);
      assertSubmittedIntent(transaction, { ...intent, to: intent.router });
      assertRouterSettlement(receipt, intent);
      assert.equal(receipt.logs.some((log) => log.topics[0] === withdrawalTopic), kind === "native-out");
    });
  }

  for (const [native, full] of [[true, false], [true, true], [false, true]] as const) {
    it(`accepts ${full ? "full" : "partial"} ${native ? "native" : "ERC20"} liquidity removal`, async function () {
      const { remove } = await loadFixture(fixture);
      const { receipt, intent, transaction } = await remove(native, full);
      assertSubmittedIntent(transaction, { ...intent, to: intent.router });
      assertRouterSettlement(receipt, intent);
    });
  }

  it("rejects a router-directed ERC20 receipt and a contradictory pair direction", async function () {
    const { swap } = await loadFixture(fixture);
    const { receipt, intent } = await swap("wrapped-out");
    const review = receipt.logs.find((log) => log.topics[0] === swapTopic)!;
    const routerTopic = ethers.zeroPadValue(intent.router, 32) as Hash;
    const logs = receipt.logs.map((log) => log === review
      ? { ...log, topics: [swapTopic, log.topics[1], routerTopic] as typeof log.topics }
      : log);
    assert.throws(() => assertRouterSettlement({ ...receipt, logs }, intent), /reviewed router settlement/);
    const [i0, i1, o0, o1] = ethers.AbiCoder.defaultAbiCoder().decode(["uint256", "uint256", "uint256", "uint256"], review.data);
    const wrongDirection = { ...review, data: ethers.AbiCoder.defaultAbiCoder().encode(
      ["uint256", "uint256", "uint256", "uint256"], [i1, i0, o1, o0],
    ) as Hash };
    assert.throws(() => assertRouterSettlement({ ...receipt, logs: [wrongDirection] }, intent), /reviewed router settlement/);
  });

  it("rejects missing, duplicate or unrelated pair and withdrawal evidence", async function () {
    const { swap, other } = await loadFixture(fixture);
    const { receipt, intent } = await swap("native-out");
    const pairLog = receipt.logs.find((log) => log.topics[0] === swapTopic)!;
    const unwrap = receipt.logs.find((log) => log.topics[0] === withdrawalTopic)!;
    const wrongAmount = { ...unwrap, data: ethers.toBeHex(1, 32) as Hash };
    for (const logs of [
      receipt.logs.filter((log) => log !== pairLog),
      [...receipt.logs, pairLog],
      [...receipt.logs.filter((log) => log !== pairLog), { ...pairLog, address: other }],
      receipt.logs.filter((log) => log !== unwrap),
      [...receipt.logs, unwrap],
      [...receipt.logs.filter((log) => log !== unwrap), { ...unwrap, address: other }],
      [...receipt.logs.filter((log) => log !== unwrap), wrongAmount],
    ]) {
      assert.throws(() => assertRouterSettlement({ ...receipt, logs }, intent), /reviewed router settlement/);
    }
    assert.throws(() => assertRouterSettlement(receipt, { ...intent, pair: other }), /reviewed router settlement/);
  });

  it("rejects a mismatched sender, target, calldata, native value or final recipient", async function () {
    const { swap, other } = await loadFixture(fixture);
    const { receipt, transaction, intent } = await swap("native-out");
    const expected = { ...intent, to: intent.router };
    for (const mismatch of [{ from: other }, { to: other }, { input: "0x" as const }, { value: 1n }]) {
      assert.throws(() => assertSubmittedIntent({ ...transaction, ...mismatch }, expected), /authorized account and intent/);
    }
    assert.throws(() => assertRouterSettlement(receipt, { ...intent, account: other }), /reviewed router settlement/);
    assert.throws(() => assertRouterSettlement(receipt, { ...intent, recipient: other }), /reviewed router settlement/);
    assert.throws(() => assertRouterSettlement({ ...receipt, status: "reverted" }, intent), /reviewed router settlement/);
  });

  it("requires the LP transfer and burn plus the underlying native-removal token payout", async function () {
    const { remove } = await loadFixture(fixture);
    const { receipt, intent } = await remove(true, false);
    const transferTopic = ethers.id("Transfer(address,address,uint256)");
    const routerTopic = ethers.zeroPadValue(intent.router, 32).toLowerCase();
    const accountTopic = ethers.zeroPadValue(intent.account, 32).toLowerCase();
    const zeroTopic = ethers.zeroPadValue(zeroAddress, 32);
    const logs = receipt.logs.filter((log) => log.topics[0] === transferTopic && log.topics[1]?.toLowerCase() === routerTopic &&
      [accountTopic, zeroTopic].includes(log.topics[2]?.toLowerCase() ?? ""));
    assert.equal(logs.length, 3);
    for (const omitted of logs) {
      assert.throws(() => assertRouterSettlement({ ...receipt, logs: receipt.logs.filter((log) => log !== omitted) }, intent),
        /reviewed router settlement/);
    }
  });

  it("reconciles the previously rejected original hash and executes a second operation", async function () {
    const { account, swap } = await loadFixture(fixture);
    const identity = {
      account, chainId: 31337, connector: {}, connectorId: "hardhat",
      connectionGeneration: 0, deploymentIdentity: "hardhat", deploymentGeneration: 0,
    };
    const manager = createWalletOperationManager(() => identity, async () => {});
    const first = manager.begin("swap", {});
    first.markDispatched("transaction");
    const { receipt, intent, transaction } = await swap("native-out");
    first.recordHash(receipt.transactionHash, "transaction");
    const finalPair = receipt.logs.find((log) => log.topics[0] === swapTopic)!;
    assert.notEqual(finalPair.topics[2]?.toLowerCase(), ethers.zeroPadValue(account, 32).toLowerCase());
    first.markReceiptUnknown(new Error("Old validator required the wallet as the event recipient."));
    assert.throws(() => manager.begin("swap", {}), /Another wallet operation/);
    assert.throws(() => assertRouterSettlement({ ...receipt, logs: [] }, intent));
    assert.equal(manager.isBusy(), true);
    assertSubmittedIntent(transaction, { ...intent, to: intent.router });
    assertRouterSettlement(receipt, intent);
    first.recordReceipt(receipt.transactionHash, "success");
    assert.equal(first.getState()?.phase, "confirmed");
    assert.equal(manager.isBusy(), false);
    const second = manager.begin("swap", {});
    assert.notEqual(second.id, first.id);
    second.markDispatched("transaction");
    const next = await swap("native-in");
    assert.notEqual(next.receipt.transactionHash, receipt.transactionHash);
    second.recordHash(next.receipt.transactionHash, "transaction");
    assertRouterSettlement(next.receipt, next.intent);
    second.recordReceipt(next.receipt.transactionHash, "success");
    second.complete();
    assert.equal(manager.isBusy(), false);
  });
});
