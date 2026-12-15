import { expect } from "chai";
import { ethers, network } from "hardhat";
import { loadFixture, setBalance, time } from "@nomicfoundation/hardhat-network-helpers";

const unit = ethers.parseEther("1");

async function fixture() {
  if (network.name !== "hardhat") throw new Error("Router boundary tests require isolated Hardhat");
  const [owner, outsider, recipient] = await ethers.getSigners();
  const factory = await ethers.deployContract("DEXFactory");
  const wrapped = await ethers.deployContract("WQMS");
  const router = await ethers.deployContract("DEXRouter", [factory.target, wrapped.target]);
  const a = await ethers.deployContract("WithdrawalToken", [18]);
  const b = await ethers.deployContract("WithdrawalToken", [18]);
  const c = await ethers.deployContract("WithdrawalToken", [18]);
  const receiver = await ethers.deployContract("RouterBoundaryReceiver", [router.target]);
  for (const token of [a, b, c]) {
    await token.mint(owner.address, 10_000n * unit);
    await token.approve(router.target, 9_000n * unit);
    await token.mint(receiver.target, 10_000n * unit);
    await receiver.approve(token.target, 9_000n * unit);
  }

  const deadline = (await time.latest()) + 3600;
  await router.addLiquidity(a.target, b.target, 1000n * unit, 1000n * unit, 0, 0, owner.address, deadline);
  await router.addLiquidity(b.target, c.target, 1000n * unit, 1000n * unit, 0, 0, owner.address, deadline);
  await router.addLiquidityQMS(a.target, 1000n * unit, 0, 0, owner.address, deadline, { value: 10n * unit });
  const ab = await ethers.getContractAt("DEXPair", await factory.getPair(a.target, b.target));
  const bc = await ethers.getContractAt("DEXPair", await factory.getPair(b.target, c.target));
  const aq = await ethers.getContractAt("DEXPair", await factory.getPair(a.target, wrapped.target));

  for (const pair of [ab, bc, aq]) await pair.approve(router.target, 500n * unit);
  await a.mint(router.target, 7n * unit);
  await wrapped.deposit({ value: 8n * unit });
  await wrapped.transfer(router.target, 8n * unit);
  await wrapped.approve(router.target, 500n * unit);
  await setBalance(await router.getAddress(), 9n * unit);

  return { owner, outsider, recipient, factory, wrapped, router, a, b, c, ab, bc, aq, receiver, deadline };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function state(f: Fixture) {
  const tokens = [f.a, f.b, f.c, f.wrapped];
  const addresses = [f.owner.address, f.outsider.address, f.recipient.address, f.router.target,
    f.receiver.target, f.ab.target, f.bc.target, f.aq.target];
  return Promise.all([
    ...tokens.flatMap((token) => addresses.map((address) => token.balanceOf(address))),
    ...tokens.flatMap((token) => [token.allowance(f.owner.address, f.router.target), token.allowance(f.receiver.target, f.router.target)]),
    ...[f.ab, f.bc, f.aq].flatMap((pair) => [
      pair.reserve0(), pair.reserve1(), pair.totalSupply(), pair.balanceOf(f.owner.address),
      pair.balanceOf(f.router.target), pair.balanceOf(f.recipient.address), pair.allowance(f.owner.address, f.router.target),
    ]),
    ethers.provider.getBalance(f.router.target), ethers.provider.getBalance(f.receiver.target),
    ethers.provider.getBalance(f.recipient.address), ethers.provider.getBalance(f.wrapped.target),
    f.wrapped.totalSupply(), f.factory.allPairsLength(), f.receiver.received(), f.receiver.calls(),
  ]);
}

describe("Router transaction boundaries", function () {
  it("rejects code-free and inconsistent dependencies and pair mappings", async function () {
    const f = await loadFixture(fixture);
    for (const [factory, wrapper] of [[ethers.ZeroAddress, f.wrapped.target],
      [f.outsider.address, f.wrapped.target], [f.factory.target, f.outsider.address],
      [f.factory.target, f.factory.target]]) {
      await expect(ethers.deployContract("DEXRouter", [factory, wrapper])).to.be.revertedWith("Router: invalid dependency");
    }
    await expect(ethers.deployContract("DEXRouter", [f.wrapped.target, f.factory.target])).to.be.reverted;
    const badFactory = await ethers.deployContract("RouterBoundaryFactory");
    const router = await ethers.deployContract("DEXRouter", [badFactory.target, f.wrapped.target]);
    await badFactory.configure(f.ab.target, f.a.target);
    await expect(router.getAmountsOut(unit, [f.a.target, f.b.target])).to.be.revertedWith("Router: invalid pair");
    await badFactory.configure(f.ab.target, ethers.ZeroAddress);
    await expect(router.getAmountsOut(unit, [f.a.target, f.b.target])).to.be.revertedWith("Router: invalid pair");
  });

  it("rejects invalid assets, recipients and zero value or liquidity before custody changes", async function () {
    const f = await loadFixture(fixture);
    const before = await state(f);
    for (const token of [ethers.ZeroAddress, f.a.target, f.outsider.address]) {
      await expect(f.router.addLiquidity(f.a.target, token, unit, unit, 0, 0, f.owner.address, f.deadline))
        .to.be.revertedWith("Router: invalid assets");
    }
    for (const to of [ethers.ZeroAddress, f.router.target, f.ab.target, f.b.target]) {
      await expect(f.router.swapExactTokensForTokens(unit, 0, [f.a.target, f.b.target], to, f.deadline))
        .to.be.revertedWith("Router: invalid recipient");
    }
    await expect(f.router.removeLiquidity(f.a.target, f.b.target, 0, 0, 0, f.recipient.address, f.deadline))
      .to.be.revertedWith("Pair: invalid LP amount");
    await expect(f.router.addLiquidity(f.a.target, f.b.target, unit, 0, 0, 0, f.owner.address, f.deadline))
      .to.be.revertedWith("Router: zero amount");
    await expect(f.router.addLiquidityQMS(f.a.target, unit, 0, 0, f.owner.address, f.deadline))
      .to.be.revertedWith("Router: zero amount");
    await expect(f.router.swapExactQMSForTokens(0, [f.wrapped.target, f.a.target], f.recipient.address, f.deadline))
      .to.be.revertedWith("Router: zero amount");
    expect(await state(f)).to.deep.equal(before);
  });

  it("requires existing pools for removal and every quoted hop", async function () {
    const f = await loadFixture(fixture);
    const before = await state(f);
    await expect(f.router.removeLiquidity(f.a.target, f.c.target, unit, 0, 0, f.recipient.address, f.deadline))
      .to.be.revertedWith("Router: pair missing");
    await expect(f.router.removeLiquidityQMS(f.b.target, unit, 0, 0, f.recipient.address, f.deadline))
      .to.be.revertedWith("Router: pair missing");
    await expect(f.router.swapExactTokensForTokens(unit, 0, [f.b.target, f.a.target, f.c.target], f.recipient.address, f.deadline))
      .to.be.revertedWith("Router: pair missing");
    expect(await f.factory.getPair(f.a.target, f.c.target)).to.equal(ethers.ZeroAddress);
    expect(await state(f)).to.deep.equal(before);
  });

  it("rejects malformed, repeated-pair and wrong-wrapper routes without taking inputs", async function () {
    const f = await loadFixture(fixture);
    const before = await state(f);
    for (const [path, reason] of [
      [[], "invalid path"], [[f.a.target], "invalid path"], [[f.a.target, ethers.ZeroAddress], "invalid assets"],
      [[f.a.target, f.a.target], "invalid assets"], [[f.a.target, f.b.target, f.a.target], "repeated pair"],
    ] as const) {
      await expect(f.router.swapExactTokensForTokens(unit, 0, path, f.recipient.address, f.deadline))
        .to.be.revertedWith(`Router: ${reason}`);
      await expect(f.router.getAmountsOut(unit, path)).to.be.revertedWith(`Router: ${reason}`);
    }
    await expect(f.router.swapExactTokensForTokens(0, 0, [f.a.target, f.b.target], f.recipient.address, f.deadline))
      .to.be.revertedWith("Router: zero amount");
    await expect(f.router.swapExactQMSForTokens(0, [f.a.target, f.b.target], f.recipient.address, f.deadline, { value: unit }))
      .to.be.revertedWith("Router: invalid QMS path");
    await expect(f.router.swapExactTokensForQMS(unit, 0, [f.a.target, f.b.target], f.recipient.address, f.deadline))
      .to.be.revertedWith("Router: invalid QMS path");
    expect(await state(f)).to.deep.equal(before);
  });

  it("quotes and executes both direct ERC-20 directions and existing distinct-pool multi-hop routes", async function () {
    const f = await loadFixture(fixture);
    for (const tokens of [[f.a, f.b], [f.b, f.a], [f.a, f.b, f.c], [f.c, f.b, f.a]]) {
      const input = tokens[0];
      const output = tokens[tokens.length - 1];
      const path = tokens.map((token) => token.target);
      const quote = await f.router.getAmountsOut(unit, path);
      const [payer, receiver] = await Promise.all([input.balanceOf(f.owner.address), output.balanceOf(f.recipient.address)]);
      await f.router.swapExactTokensForTokens(unit, quote[quote.length - 1], path, f.recipient.address, f.deadline);
      expect(await input.balanceOf(f.owner.address)).to.equal(payer - unit);
      expect(await output.balanceOf(f.recipient.address)).to.equal(receiver + quote[quote.length - 1]);
    }
    expect(await f.a.balanceOf(f.router.target)).to.equal(7n * unit);
    expect(await f.wrapped.balanceOf(f.router.target)).to.equal(8n * unit);
  });

  it("enforces both initialization minima for new and empty pools before value moves", async function () {
    const f = await loadFixture(fixture);
    for (const empty of [false, true]) {
      if (empty) {
        await f.factory.createPair(f.a.target, f.c.target);
        await f.factory.createPair(f.c.target, f.wrapped.target);
      }
      const before = await state(f);
      const currentPair = await f.factory.getPair(f.a.target, f.c.target);
      const currentNativePair = await f.factory.getPair(f.c.target, f.wrapped.target);
      for (const [minA, minC] of [[unit + 1n, 0n], [0n, unit + 1n]]) {
        await expect(f.router.addLiquidity(f.a.target, f.c.target, unit, unit, minA, minC, f.owner.address, f.deadline))
          .to.be.revertedWith("Router: insufficient optimal amount");
      }
      await expect(f.router.addLiquidityQMS(f.c.target, unit, 0, unit + 1n, f.owner.address, f.deadline, { value: unit }))
        .to.be.revertedWith("Router: insufficient optimal amount");
      await expect(f.router.addLiquidityQMS(f.c.target, unit, unit + 1n, 0, f.owner.address, f.deadline, { value: unit }))
        .to.be.revertedWith("Router: insufficient optimal amount");
      expect(await f.factory.getPair(f.a.target, f.c.target)).to.equal(currentPair);
      expect(await f.factory.getPair(f.c.target, f.wrapped.target)).to.equal(currentNativePair);
      if (empty) {
        const pair = await ethers.getContractAt("DEXPair", currentPair);
        expect(await pair.totalSupply()).to.equal(0);
        expect(await f.a.balanceOf(currentPair)).to.equal(0);
        expect(await f.c.balanceOf(currentPair)).to.equal(0);
        expect(await f.c.balanceOf(currentNativePair)).to.equal(0);
        expect(await f.wrapped.balanceOf(currentNativePair)).to.equal(0);
      }
      expect(await state(f)).to.deep.equal(before);
    }
    await f.router.addLiquidity(f.a.target, f.c.target, unit, unit, unit, unit, f.owner.address, f.deadline);
    await f.router.addLiquidityQMS(f.c.target, unit, unit, unit, f.owner.address, f.deadline, { value: unit });
    expect(await f.factory.allPairsLength()).to.equal(5);
  });

  it("enforces the computed minima in either optimal-liquidity branch", async function () {
    const f = await loadFixture(fixture);
    const before = await state(f);
    await expect(f.router.addLiquidity(f.a.target, f.b.target, unit, 2n * unit, unit, unit + 1n, f.owner.address, f.deadline))
      .to.be.revertedWith("Router: insufficient optimal amount");
    await expect(f.router.addLiquidity(f.a.target, f.b.target, 2n * unit, unit, unit + 1n, unit, f.owner.address, f.deadline))
      .to.be.revertedWith("Router: insufficient optimal amount");
    await expect(f.router.addLiquidityQMS(f.a.target, 100n * unit, 0, unit + 1n, f.owner.address, f.deadline, { value: 2n * unit }))
      .to.be.revertedWith("Router: insufficient optimal amount");
    expect(await state(f)).to.deep.equal(before);

    for (const [a, b] of [[unit, 2n * unit], [2n * unit, unit]]) {
      const actualA = await f.a.balanceOf(f.ab.target);
      const actualB = await f.b.balanceOf(f.ab.target);
      await f.router.addLiquidity(f.a.target, f.b.target, a, b, unit, unit, f.owner.address, f.deadline);
      expect(await f.a.balanceOf(f.ab.target)).to.equal(actualA + unit);
      expect(await f.b.balanceOf(f.ab.target)).to.equal(actualB + unit);
    }
  });

  it("enforces swap output and withdrawal minima and accepts the exact deadline", async function () {
    const f = await loadFixture(fixture);
    const quote = (await f.router.getAmountsOut(unit, [f.a.target, f.b.target]))[1];
    const before = await state(f);
    await expect(f.router.swapExactTokensForTokens(unit, quote + 1n, [f.a.target, f.b.target], f.recipient.address, f.deadline))
      .to.be.revertedWith("Router: insufficient output");
    await expect(f.router.removeLiquidity(f.a.target, f.b.target, unit, 0, 10_000n * unit, f.recipient.address, f.deadline))
      .to.be.revertedWith("Router: insufficient liquidity amount");
    await expect(f.router.removeLiquidityQMS(f.a.target, unit, 0, 100n * unit, f.recipient.address, f.deadline))
      .to.be.revertedWith("Router: insufficient liquidity amount");
    expect(await state(f)).to.deep.equal(before);

    await time.setNextBlockTimestamp(f.deadline);
    await f.router.swapExactTokensForTokens(unit, quote, [f.a.target, f.b.target], f.recipient.address, f.deadline);
    expect(await f.b.balanceOf(f.recipient.address)).to.equal(quote);
    const expired = await state(f);
    await expect(f.router.swapExactTokensForTokens(unit, 0, [f.a.target, f.b.target], f.recipient.address, f.deadline))
      .to.be.revertedWith("Router: expired");
    await expect(f.router.addLiquidityQMS(f.a.target, unit, 0, 0, f.owner.address, f.deadline, { value: unit }))
      .to.be.revertedWith("Router: expired");
    expect(await state(f)).to.deep.equal(expired);
  });

  it("wraps exact native input and pays exact native output to a storage-writing contract", async function () {
    const f = await loadFixture(fixture);
    const [tokenIn, nativeIn] = [10n * unit, unit];
    const buy = [f.wrapped.target, f.a.target];
    const sell = [f.a.target, f.wrapped.target];
    const bought = (await f.router.getAmountsOut(nativeIn, buy))[1];
    const poolBefore = await f.wrapped.balanceOf(f.aq.target);
    const backing = await f.wrapped.totalSupply();
    await f.router.swapExactQMSForTokens(bought, buy, f.recipient.address, f.deadline, { value: nativeIn });
    expect(await f.a.balanceOf(f.recipient.address)).to.equal(bought);
    expect(await f.wrapped.balanceOf(f.aq.target)).to.equal(poolBefore + nativeIn);
    expect(await f.wrapped.totalSupply()).to.equal(backing + nativeIn);
    const sold = (await f.router.getAmountsOut(tokenIn, sell))[1];
    const payer = await f.a.balanceOf(f.owner.address);
    await f.router.swapExactTokensForQMS(tokenIn, sold, sell, f.receiver.target, f.deadline);
    expect(await f.a.balanceOf(f.owner.address)).to.equal(payer - tokenIn);
    expect(await f.receiver.received()).to.equal(sold);
    expect(await f.receiver.calls()).to.equal(1);
    expect(await f.wrapped.totalSupply()).to.equal(backing + nativeIn - sold);
    expect(await ethers.provider.getBalance(f.router.target)).to.equal(9n * unit);
    expect(await f.wrapped.balanceOf(f.router.target)).to.equal(8n * unit);
    expect(await f.a.balanceOf(f.router.target)).to.equal(7n * unit);

    const multiBuy = [f.wrapped.target, f.a.target, f.b.target];
    const multiSell = [f.b.target, f.a.target, f.wrapped.target];
    const multiBought = (await f.router.getAmountsOut(nativeIn, multiBuy))[2];
    await f.router.swapExactQMSForTokens(multiBought, multiBuy, f.recipient.address, f.deadline, { value: nativeIn });
    expect(await f.b.balanceOf(f.recipient.address)).to.equal(multiBought);
    const multiSold = (await f.router.getAmountsOut(unit, multiSell))[2];
    await f.router.swapExactTokensForQMS(unit, multiSold, multiSell, f.receiver.target, f.deadline);
    expect(await f.receiver.received()).to.equal(sold + multiSold);
    expect(await ethers.provider.getBalance(f.router.target)).to.equal(9n * unit);
    expect(await f.wrapped.balanceOf(f.router.target)).to.equal(8n * unit);
  });

  it("refunds only unused call value to the payer, guards cross-function callbacks, and sends no zero refund", async function () {
    const f = await loadFixture(fixture);
    const data = f.router.interface.encodeFunctionData("addLiquidityQMS",
      [f.a.target, 100n * unit, 100n * unit, unit, f.recipient.address, f.deadline]);
    const other = f.router.interface.encodeFunctionData("removeLiquidity",
      [f.a.target, f.b.target, unit, 0, 0, f.recipient.address, f.deadline]);
    await f.receiver.configure(false, other);
    const wrapBefore = await f.wrapped.balanceOf(f.aq.target);
    const payerBefore = await f.a.balanceOf(f.receiver.target);
    await f.receiver.execute(data, { value: 3n * unit });
    expect(await f.receiver.received()).to.equal(2n * unit);
    expect(await f.receiver.lockObserved()).to.equal(true);
    expect(await f.a.balanceOf(f.receiver.target)).to.equal(payerBefore - 100n * unit);
    expect(await f.aq.balanceOf(f.recipient.address)).to.be.greaterThan(0);
    expect(await f.wrapped.balanceOf(f.aq.target)).to.equal(wrapBefore + unit);
    expect(await ethers.provider.getBalance(f.router.target)).to.equal(9n * unit);
    expect(await f.wrapped.balanceOf(f.router.target)).to.equal(8n * unit);

    await f.receiver.configure(true, "0x");
    await f.receiver.execute(data, { value: unit });
    expect(await f.receiver.calls()).to.equal(1);
    expect(await f.wrapped.balanceOf(f.aq.target)).to.equal(wrapBefore + 2n * unit);
    expect(await ethers.provider.getBalance(f.router.target)).to.equal(9n * unit);
  });

  it("rolls back failed refunds and payouts, and blocks reentry during native payout", async function () {
    const f = await loadFixture(fixture);
    await f.receiver.configure(true, "0x");
    const before = await state(f);
    const add = f.router.interface.encodeFunctionData("addLiquidityQMS",
      [f.a.target, 100n * unit, 0, 0, f.recipient.address, f.deadline]);
    await expect(f.receiver.execute(add, { value: 2n * unit })).to.be.revertedWith("Router: QMS transfer failed");
    await expect(f.router.swapExactTokensForQMS(unit, 0, [f.a.target, f.wrapped.target], f.receiver.target, f.deadline))
      .to.be.revertedWith("Router: QMS transfer failed");
    await expect(f.owner.sendTransaction({ to: f.router.target, value: unit })).to.be.revertedWith("Router: unexpected QMS");
    expect(await state(f)).to.deep.equal(before);

    await f.receiver.configure(false, add);
    const quote = (await f.router.getAmountsOut(unit, [f.a.target, f.wrapped.target]))[1];
    await f.router.swapExactTokensForQMS(unit, quote, [f.a.target, f.wrapped.target], f.receiver.target, f.deadline);
    expect(await f.receiver.lockObserved()).to.equal(true);
    expect(await f.receiver.received()).to.equal(quote);
    expect(await ethers.provider.getBalance(f.router.target)).to.equal(9n * unit);
  });

  it("rejects failed or short token pulls and short outputs without altering balances or allowances", async function () {
    const f = await loadFixture(fixture);
    const trade = () => f.router.swapExactTokensForTokens(unit, 0, [f.a.target, f.b.target], f.recipient.address, f.deadline);
    await f.a.setRejectPullOwner(f.owner.address);
    const before = await state(f);
    await expect(trade()).to.be.revertedWith("Router: transferFrom failed");
    expect(await state(f)).to.deep.equal(before);
    await f.a.setRejectPullOwner(ethers.ZeroAddress);
    await f.a.setShortPullOwner(f.owner.address);
    await expect(trade()).to.be.revertedWith("Router: inexact token transfer");
    expect(await state(f)).to.deep.equal(before);
    await f.a.setShortPullOwner(ethers.ZeroAddress);
    await f.b.setShortPaySender(await f.ab.getAddress());
    await expect(trade()).to.be.revertedWith("Pair: inexact token transfer");
    expect(await state(f)).to.deep.equal(before);
    await expect(f.router.removeLiquidity(f.a.target, f.b.target, unit, 0, 0, f.recipient.address, f.deadline))
      .to.be.revertedWith("Pair: inexact token transfer");
    expect(await state(f)).to.deep.equal(before);
    await f.b.setShortPaySender(ethers.ZeroAddress);
    await f.b.setRejectSender(await f.ab.getAddress());
    await expect(trade()).to.be.revertedWith("Pair: transfer failed");
    expect(await state(f)).to.deep.equal(before);
  });

  it("rejects insufficient allowance or payer balance even when the router holds the token", async function () {
    const f = await loadFixture(fixture);
    const fromOther = f.router.connect(f.outsider);
    const doSwap = () => fromOther.getFunction("swapExactTokensForTokens")(unit, 0, [f.a.target, f.b.target],
      f.outsider.address, f.deadline);
    const before = await state(f);
    await expect(doSwap()).to.be.revertedWith("Router: transferFrom failed");
    expect(await state(f)).to.deep.equal(before);
    await f.a.connect(f.outsider).getFunction("approve")(f.router.target, unit);
    const approved = await state(f);
    await expect(doSwap()).to.be.revertedWith("Router: transferFrom failed");
    expect(await state(f)).to.deep.equal(approved);
  });
});
