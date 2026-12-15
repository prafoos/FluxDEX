import { expect } from "chai";
import { ethers, network } from "hardhat";
import { getAddress } from "viem";
import { buildLiquidityAddRequest, buildLiquidityRemoveRequest, liquidityMinimum, validateLiquidityQuote, type LiquidityQuote } from "../../frontend/src/lib/liquidityQuote";

describe("Step 4.1 liquidity transaction integration", function () {
  before(function () {
    if (network.name !== "hardhat") throw new Error("Liquidity integration requires isolated Hardhat.");
  });

  function quote(overrides: Partial<LiquidityQuote>): LiquidityQuote {
    return Object.freeze({
      id: "integration",
      operationType: overrides.operationType ?? "liquidity-add",
      chainId: 31337,
      deploymentIdentity: "local",
      factory: overrides.factory!,
      router: overrides.router!,
      pair: overrides.pair,
      tokenA: overrides.tokenA!,
      tokenB: overrides.tokenB!,
      nativeToken: overrides.nativeToken,
      recipient: overrides.recipient!,
      slippageBps: 50,
      blockNumber: 1n,
      blockHash: `0x${"1".repeat(64)}`,
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      deadline: overrides.deadline!,
      approvalRequired: [],
      desiredA: overrides.desiredA ?? 0n,
      desiredB: overrides.desiredB ?? 0n,
      expectedA: overrides.expectedA ?? overrides.desiredA ?? 0n,
      expectedB: overrides.expectedB ?? overrides.desiredB ?? 0n,
      minimumA: overrides.minimumA ?? 1n,
      minimumB: overrides.minimumB ?? 1n,
      unusedA: overrides.unusedA ?? 0n,
      unusedB: overrides.unusedB ?? 0n,
      nativeValue: overrides.nativeValue ?? 0n,
      expectedRefund: overrides.expectedRefund ?? 0n,
      liquidity: overrides.liquidity ?? 0n,
      estimatedLp: overrides.estimatedLp ?? 0n,
      expectedOutputA: overrides.expectedOutputA ?? 0n,
      expectedOutputB: overrides.expectedOutputB ?? 0n,
      poolState: overrides.poolState ?? "initial",
      reserveA: overrides.reserveA ?? 0n,
      reserveB: overrides.reserveB ?? 0n,
      balanceA: overrides.balanceA ?? 0n,
      balanceB: overrides.balanceB ?? 0n,
      totalSupply: overrides.totalSupply ?? 0n,
      lpBalance: overrides.lpBalance ?? 0n,
      currentShareBps: overrides.currentShareBps ?? 0n,
      projectedShareBps: overrides.projectedShareBps ?? 0n,
      remainingLp: overrides.remainingLp ?? 0n,
      percent: overrides.percent ?? 0,
    });
  }

  it("validates withdrawal quotes using positive output fields", function () {
    const now = Date.now();
    const removal = quote({
      operationType: "liquidity-remove",
      chainId: 31337,
      recipient: "0x0000000000000000000000000000000000000001",
      tokenA: "0x0000000000000000000000000000000000000002",
      tokenB: "0x0000000000000000000000000000000000000003",
      deadline: BigInt(Math.floor(now / 1000) + 1200),
      liquidity: 50n,
      minimumA: 40n,
      minimumB: 30n,
      expectedOutputA: 50n,
      expectedOutputB: 40n,
    });
    expect(() => validateLiquidityQuote(removal, {
      chainId: 31337,
      deploymentIdentity: "local",
      account: "0x0000000000000000000000000000000000000001",
      now,
    })).to.not.throw();
  });

  it("rejects malformed removal minimum outputs", function () {
    const now = Date.now();
    const removal = quote({
      operationType: "liquidity-remove",
      recipient: "0x0000000000000000000000000000000000000001",
      tokenA: "0x0000000000000000000000000000000000000002",
      tokenB: "0x0000000000000000000000000000000000000003",
      deadline: BigInt(Math.floor(now / 1000) + 1200),
      liquidity: 50n,
      minimumA: 0n,
      minimumB: 30n,
      expectedOutputA: 50n,
      expectedOutputB: 40n,
    });
    expect(() => validateLiquidityQuote(removal, {
      chainId: 31337,
      deploymentIdentity: "local",
      account: "0x0000000000000000000000000000000000000001",
      now,
    })).to.throw("liquidity minimum outputs");
  });

  it("uses the production ERC20 builder for initial and funded deposits and withdrawals", async function () {
    const [lp] = await ethers.getSigners();
    const factory = await ethers.deployContract("DEXFactory");
    const wrapper = await ethers.deployContract("WQMS");
    const router = await ethers.deployContract("DEXRouter", [factory.target, wrapper.target]);
    const a = await ethers.deployContract("WithdrawalToken", [6]);
    const b = await ethers.deployContract("WithdrawalToken", [18]);
    const amountA = ethers.parseUnits("1000", 6);
    const amountB = ethers.parseEther("1000");
    await a.mint(lp.address, amountA * 2n);
    await b.mint(lp.address, amountB * 2n);
    await a.approve(router.target, ethers.MaxUint256);
    await b.approve(router.target, ethers.MaxUint256);
    const deadline = (await ethers.provider.getBlock("latest"))!.timestamp + 3600;
    const add = quote({
      operationType: "liquidity-add",
      factory: getAddress(await factory.getAddress()),
      router: getAddress(await router.getAddress()),
      tokenA: getAddress(await a.getAddress()),
      tokenB: getAddress(await b.getAddress()),
      recipient: getAddress(lp.address),
      deadline: BigInt(deadline),
      desiredA: amountA,
      desiredB: amountB,
      expectedA: amountA,
      expectedB: amountB,
      minimumA: liquidityMinimum(amountA, 50),
      minimumB: liquidityMinimum(amountB, 50),
    });
    const built = buildLiquidityAddRequest(add);
    await expect(router.getFunction(built.functionName)(...built.args)).to.not.be.reverted;
    const pairAddress = await factory.getPair(a.target, b.target);
    const pair = await ethers.getContractAt("DEXPair", pairAddress);
    const lpBalance = await pair.balanceOf(lp.address);
    expect(lpBalance).to.be.gt(1000n);

    const remove = quote({
      operationType: "liquidity-remove",
      pair: getAddress(pairAddress),
      factory: getAddress(await factory.getAddress()),
      router: getAddress(await router.getAddress()),
      tokenA: getAddress(await a.getAddress()),
      tokenB: getAddress(await b.getAddress()),
      recipient: getAddress(lp.address),
      deadline: BigInt(deadline),
      liquidity: lpBalance / 2n,
      minimumA: liquidityMinimum(amountA / 2n, 50),
      minimumB: liquidityMinimum(amountB / 2n, 50),
      expectedOutputA: amountA / 2n,
      expectedOutputB: amountB / 2n,
      percent: 50,
    });
    await pair.approve(router.target, remove.liquidity);
    const removal = buildLiquidityRemoveRequest(remove);
    await expect(router.getFunction(removal.functionName)(...removal.args)).to.not.be.reverted;
  });

  it("maps native add and removal through the production builder", async function () {
    const [lp] = await ethers.getSigners();
    const factory = await ethers.deployContract("DEXFactory");
    const wrapper = await ethers.deployContract("WQMS");
    const router = await ethers.deployContract("DEXRouter", [factory.target, wrapper.target]);
    const token = await ethers.deployContract("WithdrawalToken", [18]);
    const nativeAmount = ethers.parseEther("10");
    const tokenAmount = ethers.parseEther("100");
    await token.mint(lp.address, tokenAmount);
    await token.approve(router.target, ethers.MaxUint256);
    const deadline = (await ethers.provider.getBlock("latest"))!.timestamp + 3600;
    const qms = getAddress(await wrapper.getAddress());
    const add = quote({
      nativeToken: qms,
      tokenA: qms,
      tokenB: getAddress(await token.getAddress()),
      pair: undefined,
      factory: getAddress(await factory.getAddress()),
      router: getAddress(await router.getAddress()),
      recipient: getAddress(lp.address),
      deadline: BigInt(deadline),
      desiredA: nativeAmount,
      desiredB: tokenAmount,
      expectedA: nativeAmount,
      expectedB: tokenAmount,
      minimumA: liquidityMinimum(nativeAmount, 50),
      minimumB: liquidityMinimum(tokenAmount, 50),
      nativeValue: nativeAmount,
    });
    const built = buildLiquidityAddRequest(add);
    await expect(router.getFunction(built.functionName)(...built.args, { value: built.value })).to.not.be.reverted;
    const pairAddress = await factory.getPair(wrapper.target, token.target);
    const pair = await ethers.getContractAt("DEXPair", pairAddress);
    const lpBalance = await pair.balanceOf(lp.address);
    await pair.approve(router.target, lpBalance);
    const remove = quote({
      operationType: "liquidity-remove",
      nativeToken: qms,
      tokenA: qms,
      tokenB: getAddress(await token.getAddress()),
      pair: getAddress(pairAddress),
      factory: getAddress(await factory.getAddress()),
      router: getAddress(await router.getAddress()),
      recipient: getAddress(lp.address),
      deadline: BigInt(deadline),
      liquidity: lpBalance,
      minimumA: 1n,
      minimumB: 1n,
      expectedOutputA: 1n,
      expectedOutputB: 1n,
      percent: 100,
    });
    const removal = buildLiquidityRemoveRequest(remove);
    await expect(router.getFunction(removal.functionName)(...removal.args)).to.not.be.reverted;
  });
});
