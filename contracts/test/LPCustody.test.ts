import { expect } from "chai";
import { artifacts, ethers, network } from "hardhat";
import { pairAbi, routerAbi } from "../../frontend/src/constants/abis";
import { loadFixture, setBalance, setStorageAt, time } from "@nomicfoundation/hardhat-network-helpers";

async function fixture() {
  if (network.name !== "hardhat") throw new Error("LP custody fixtures require isolated Hardhat");
  const [alice, bob, outsider, recipient] = await ethers.getSigners();
  const factory = await ethers.deployContract("DEXFactory");
  const wrapped = await ethers.deployContract("WQMS");
  const router = await ethers.deployContract("DEXRouter", [factory.target, wrapped.target]);
  const a = await ethers.deployContract("WithdrawalToken", [6]);
  const b = await ethers.deployContract("WithdrawalToken", [18]);
  const deadline = (await time.latest()) + 3600;
  const amountA = ethers.parseUnits("1000", 6);
  const amountB = ethers.parseEther("1000");
  for (const lp of [alice, bob]) {
    await a.mint(lp.address, amountA * 4n);
    await b.mint(lp.address, amountB * 4n);
    await a.connect(lp).getFunction("approve")(router.target, ethers.MaxUint256);
    await b.connect(lp).getFunction("approve")(router.target, ethers.MaxUint256);
    await router.connect(lp).getFunction("addLiquidity")(a.target, b.target, amountA, amountB, 0, 0, lp.address, deadline);
  }
  const pair = await ethers.getContractAt("DEXPair", await factory.getPair(a.target, b.target));
  const routerAddress = await router.getAddress();
  const pairAddress = await pair.getAddress();
  const liquidity = (await pair.balanceOf(alice.address)) / 3n;
  const rejectQMS = await ethers.deployContract("RejectQMS");
  return { alice, bob, outsider, recipient, factory, wrapped, router, a, b, pair, deadline, amountA, amountB,
    routerAddress, pairAddress, liquidity, rejectQMS };
}

async function nativeFixture() {
  const f = await fixture();
  await f.router.connect(f.alice).getFunction("addLiquidityQMS")(f.a.target, f.amountA, 0, 0, f.alice.address, f.deadline,
    { value: ethers.parseEther("10") });
  const nativePair = await ethers.getContractAt("DEXPair", await f.factory.getPair(f.a.target, f.wrapped.target));
  const amount = (await nativePair.balanceOf(f.alice.address)) / 3n;
  return { ...f, nativePair, amount };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function state(f: Fixture) {
  return Promise.all([
    f.pair.balanceOf(f.alice.address), f.pair.balanceOf(f.bob.address), f.pair.balanceOf(f.pairAddress),
    f.pair.balanceOf(f.routerAddress), f.pair.allowance(f.alice.address, f.routerAddress), f.pair.totalSupply(),
    f.pair.reserve0(), f.pair.reserve1(), f.a.balanceOf(f.pairAddress), f.b.balanceOf(f.pairAddress),
    f.a.balanceOf(f.recipient.address), f.b.balanceOf(f.recipient.address),
  ]);
}

function remove(f: Fixture, amount = f.liquidity, minA = 0n, deadline = f.deadline) {
  return f.router.connect(f.alice).getFunction("removeLiquidity")(f.a.target, f.b.target, amount, minA, 0, f.recipient.address, deadline);
}

describe("LP custody and exact redemption", function () {
  it("keeps frontend ABI functions compatible and removes the legacy burn selector", async function () {
    for (const [name, abi] of [["DEXPair", pairAbi], ["DEXRouter", routerAbi]] as const) {
      const compiled = new ethers.Interface((await artifacts.readArtifact(name)).abi);
      const client = new ethers.Interface(abi);
      client.forEachFunction((fn) => {
        const actual = compiled.getFunction(fn.selector);
        expect(actual?.format("sighash")).to.equal(fn.format("sighash"));
        expect(actual?.outputs.map((output) => output.type)).to.deep.equal(fn.outputs.map((output) => output.type));
        expect(compiled.getFunction(fn.selector)?.stateMutability).to.equal(fn.stateMutability);
      });
    }
    const pair = new ethers.Interface((await artifacts.readArtifact("DEXPair")).abi);
    expect(pair.hasFunction("burn(uint256,address)")).to.equal(true);
    expect(pair.hasFunction("burn(address)")).to.equal(false);
  });

  it("burns only a direct owner's explicit LP amount and pays the designated recipient", async function () {
    const f = await loadFixture(fixture);
    const supply = await f.pair.totalSupply();
    const owner = await f.pair.balanceOf(f.alice.address);
    const other = await f.pair.balanceOf(f.bob.address);
    const expectedA = await f.a.balanceOf(f.pairAddress) * f.liquidity / supply;
    const expectedB = await f.b.balanceOf(f.pairAddress) * f.liquidity / supply;
    await f.pair.connect(f.alice).getFunction("burn")(f.liquidity, f.recipient.address);
    expect(await f.a.balanceOf(f.recipient.address)).to.equal(expectedA);
    expect(await f.b.balanceOf(f.recipient.address)).to.equal(expectedB);
    expect(await f.pair.balanceOf(f.alice.address)).to.equal(owner - f.liquidity);
    expect(await f.pair.balanceOf(f.bob.address)).to.equal(other);
    expect(await f.pair.totalSupply()).to.equal(supply - f.liquidity);
  });

  it("rejects unauthorized direct and router redemptions and recipient substitution", async function () {
    const f = await loadFixture(fixture);
    await f.pair.connect(f.alice).getFunction("approve")(f.routerAddress, f.liquidity);
    const before = await state(f);
    await expect(f.pair.connect(f.outsider).getFunction("burn")(f.liquidity, f.outsider.address)).to.be.revertedWith("Pair: invalid LP amount");
    await expect(f.router.connect(f.outsider).getFunction("removeLiquidity")(f.a.target, f.b.target, f.liquidity, 0, 0,
      f.outsider.address, f.deadline)).to.be.revertedWith("Pair: insufficient allowance");
    expect(f.pair.interface.hasFunction("burn(address,address,uint256)")).to.equal(false);
    expect(f.pair.interface.hasFunction("burn(address)")).to.equal(false);
    const legacy = new ethers.Interface(["function burn(address to)"]);
    await expect(f.outsider.sendTransaction({
      to: f.pairAddress, data: legacy.encodeFunctionData("burn", [f.outsider.address]),
    })).to.be.reverted;
    expect(await state(f)).to.deep.equal(before);
  });

  it("enforces amount, recipient and allowance checks without changing custody", async function () {
    const f = await loadFixture(fixture);
    await f.pair.connect(f.alice).getFunction("approve")(f.routerAddress, f.liquidity - 1n);
    const before = await state(f);
    await expect(remove(f)).to.be.revertedWith("Pair: insufficient allowance");
    await expect(remove(f, 0n)).to.be.revertedWith("Pair: invalid LP amount");
    await expect(f.pair.connect(f.alice).getFunction("burn")(0, f.recipient.address)).to.be.revertedWith("Pair: invalid LP amount");
    await expect(f.pair.connect(f.alice).getFunction("burn")((await f.pair.balanceOf(f.alice.address)) + 1n, f.recipient.address))
      .to.be.revertedWith("Pair: invalid LP amount");
    for (const to of [ethers.ZeroAddress, f.pairAddress, await f.a.getAddress(), await f.b.getAddress()]) {
      await expect(f.pair.connect(f.alice).getFunction("burn")(f.liquidity, to)).to.be.revertedWith("Pair: invalid recipient");
    }
    expect(await state(f)).to.deep.equal(before);
  });

  it("prevents unsupported pair self-custody and preserves ordinary LP transfers", async function () {
    const f = await loadFixture(fixture);
    await f.pair.connect(f.alice).getFunction("approve")(f.outsider.address, 11);
    await expect(f.pair.connect(f.alice).getFunction("transfer")(f.pairAddress, 11)).to.be.revertedWith("Pair: invalid LP recipient");
    await expect(f.pair.connect(f.outsider).getFunction("transferFrom")(f.alice.address, f.pairAddress, 11))
      .to.be.revertedWith("Pair: invalid LP recipient");
    expect(await f.pair.allowance(f.alice.address, f.outsider.address)).to.equal(11);
    await expect(f.pair.mint(f.pairAddress)).to.be.revertedWith("Pair: invalid LP recipient");
    await expect(f.pair.mint(ethers.ZeroAddress)).to.be.revertedWith("Pair: invalid LP recipient");
    await expect(f.router.connect(f.alice).getFunction("addLiquidity")(f.a.target, f.b.target, f.amountA, f.amountB, 0, 0,
      f.routerAddress, f.deadline)).to.be.revertedWith("Router: invalid LP recipient");
    await f.pair.connect(f.alice).getFunction("transfer")(f.bob.address, 17);
    await f.pair.connect(f.outsider).getFunction("transferFrom")(f.alice.address, f.recipient.address, 11);
    expect(await f.pair.balanceOf(f.pairAddress)).to.equal(0);
    expect(await f.pair.balanceOf(f.recipient.address)).to.equal(11);
    expect(await f.pair.allowance(f.alice.address, f.outsider.address)).to.equal(0);
  });

  it("does not spend pre-existing pair or router LP balances", async function () {
    const f = await loadFixture(fixture);
    const unrelated = f.liquidity / 2n;
    await f.pair.connect(f.bob).getFunction("transfer")(f.routerAddress, unrelated);
    // Seed an otherwise unreachable pair-held balance without changing total LP supply.
    const slot = (owner: string) => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [owner, 4]));
    await setStorageAt(f.pairAddress, slot(f.bob.address), (await f.pair.balanceOf(f.bob.address)) - unrelated);
    await setStorageAt(f.pairAddress, slot(f.pairAddress), unrelated);
    expect(await f.pair.balanceOf(f.pairAddress)).to.equal(unrelated);
    const bobBefore = await f.pair.balanceOf(f.bob.address);
    const supply = await f.pair.totalSupply();
    const expected = await f.a.balanceOf(f.pairAddress) * f.liquidity / supply;
    await f.pair.connect(f.alice).getFunction("approve")(f.routerAddress, f.liquidity);
    await remove(f);
    expect(await f.pair.allowance(f.alice.address, f.routerAddress)).to.equal(0);
    expect(await f.a.balanceOf(f.recipient.address)).to.equal(expected);
    expect(await f.pair.totalSupply()).to.equal(supply - f.liquidity);
    expect(await f.pair.balanceOf(f.pairAddress)).to.equal(unrelated);
    expect(await f.pair.balanceOf(f.routerAddress)).to.equal(unrelated);
    expect(await f.pair.balanceOf(f.bob.address)).to.equal(bobBefore);
    await expect(remove(f)).to.be.revertedWith("Pair: insufficient allowance");
  });

  it("preserves exact proportional accounting across providers, decimal scales, orders, and full exits", async function () {
    const f = await loadFixture(fixture);
    for (const owner of [f.alice, f.bob]) await f.pair.connect(owner).getFunction("approve")(f.routerAddress, ethers.MaxUint256);
    const cases = [
      { owner: f.alice, other: f.bob, divisor: 7n, reverse: false },
      { owner: f.bob, other: f.alice, divisor: 3n, reverse: true },
      { owner: f.bob, other: f.alice, divisor: 1n, reverse: false },
      { owner: f.alice, other: f.bob, divisor: 1n, reverse: true },
    ];
    for (const { owner, other, divisor, reverse } of cases) {
      const [supply, balance, unrelated, a, b, recipientA, recipientB] = await Promise.all([
        f.pair.totalSupply(), f.pair.balanceOf(owner.address), f.pair.balanceOf(other.address),
        f.a.balanceOf(f.pairAddress), f.b.balanceOf(f.pairAddress),
        f.a.balanceOf(f.recipient.address), f.b.balanceOf(f.recipient.address),
      ]);
      const amount = balance / divisor;
      const minA = a * amount / supply;
      const minB = b * amount / supply;
      await f.router.connect(owner).getFunction("removeLiquidity")(
        reverse ? f.b.target : f.a.target, reverse ? f.a.target : f.b.target,
        amount, reverse ? minB : minA, reverse ? minA : minB, f.recipient.address, f.deadline,
      );
      expect(await f.a.balanceOf(f.recipient.address)).to.equal(recipientA + minA);
      expect(await f.b.balanceOf(f.recipient.address)).to.equal(recipientB + minB);
      expect(await f.pair.balanceOf(owner.address)).to.equal(balance - amount);
      expect(await f.pair.balanceOf(other.address)).to.equal(unrelated);
      expect(await f.pair.totalSupply()).to.equal(supply - amount);
      expect(await f.pair.allowance(owner.address, f.routerAddress)).to.equal(ethers.MaxUint256);
      const token0IsA = (await f.pair.token0()) === await f.a.getAddress();
      expect(await f.pair.reserve0()).to.equal(token0IsA ? a - minA : b - minB);
      expect(await f.pair.reserve1()).to.equal(token0IsA ? b - minB : a - minA);
    }
    expect(await f.pair.totalSupply()).to.equal(1000);
    expect(await f.pair.balanceOf(ethers.ZeroAddress)).to.equal(1000);
    await expect(f.pair.connect(f.alice).getFunction("burn")(1, f.recipient.address)).to.be.revertedWith("Pair: invalid LP amount");
  });

  it("rolls back rounded-to-zero outputs, transfer failure, minimum checks and expired deadlines", async function () {
    const f = await loadFixture(fixture);
    await f.pair.connect(f.alice).getFunction("approve")(f.routerAddress, f.liquidity);
    const before = await state(f);
    await expect(remove(f, 1n)).to.be.revertedWith("Pair: insufficient liquidity burned");
    await expect(remove(f, f.liquidity, f.amountA * 3n)).to.be.revertedWith("Router: insufficient liquidity amount");
    await expect(remove(f, f.liquidity, 0n, (await time.latest()) - 1)).to.be.revertedWith("Router: expired");
    await f.b.setRejectSender(f.pairAddress);
    await expect(remove(f)).to.be.revertedWith("Pair: transfer failed");
    expect(await state(f)).to.deep.equal(before);
  });

  it("retains the pair redemption lock, accepts later deposits and preserves 997/1000 swaps", async function () {
    const f = await loadFixture(fixture);
    await f.a.setCallbackPair(f.pairAddress);
    await f.pair.connect(f.alice).getFunction("approve")(f.routerAddress, f.liquidity);
    await remove(f);
    expect(await f.a.lockObserved()).to.equal(true);
    await f.a.setCallbackPair(ethers.ZeroAddress);
    const amountBefore = await f.pair.balanceOf(f.alice.address);
    await f.router.connect(f.alice).getFunction("addLiquidity")(f.a.target, f.b.target, f.amountA, f.amountB, 0, 0, f.alice.address, f.deadline);
    expect(await f.pair.balanceOf(f.alice.address)).to.be.greaterThan(amountBefore);
    const amountIn = ethers.parseUnits("10", 6);
    const reserveIn = await f.a.balanceOf(f.pairAddress);
    const reserveOut = await f.b.balanceOf(f.pairAddress);
    const quote = amountIn * 997n * reserveOut / (reserveIn * 1000n + amountIn * 997n);
    const before = await f.b.balanceOf(f.recipient.address);
    await f.router.connect(f.alice).getFunction("swapExactTokensForTokens")(amountIn, quote, [f.a.target, f.b.target], f.recipient.address, f.deadline);
    expect(await f.b.balanceOf(f.recipient.address)).to.equal(before + quote);
  });

  it("pays exact native and token proceeds while leaving unrelated router balances untouched", async function () {
    const f = await loadFixture(nativeFixture);
    await f.a.mint(f.routerAddress, 99);
    await f.wrapped.connect(f.bob).getFunction("deposit")({ value: 777 });
    await f.wrapped.connect(f.bob).getFunction("transfer")(f.routerAddress, 777);
    await setBalance(f.routerAddress, 12345);
    await f.nativePair.connect(f.alice).getFunction("transfer")(f.routerAddress, 555);
    await f.nativePair.connect(f.alice).getFunction("approve")(f.routerAddress, f.amount);
    const pool = await f.nativePair.getAddress();
    const supply = await f.nativePair.totalSupply();
    const expectedToken = await f.a.balanceOf(pool) * f.amount / supply;
    const expectedQMS = await f.wrapped.balanceOf(pool) * f.amount / supply;
    const nativeBefore = await ethers.provider.getBalance(f.recipient.address);
    const backingBefore = await f.wrapped.totalSupply();
    await f.router.connect(f.alice).getFunction("removeLiquidityQMS")(f.a.target, f.amount, expectedToken, expectedQMS, f.recipient.address, f.deadline);
    expect(await ethers.provider.getBalance(f.recipient.address)).to.equal(nativeBefore + expectedQMS);
    expect(await f.a.balanceOf(f.recipient.address)).to.equal(expectedToken);
    expect(await f.wrapped.totalSupply()).to.equal(backingBefore - expectedQMS);
    expect(await f.a.balanceOf(f.routerAddress)).to.equal(99);
    expect(await f.wrapped.balanceOf(f.routerAddress)).to.equal(777);
    expect(await ethers.provider.getBalance(f.routerAddress)).to.equal(12345);
    expect(await f.nativePair.balanceOf(f.routerAddress)).to.equal(555);
    expect(await f.nativePair.allowance(f.alice.address, f.routerAddress)).to.equal(0);
    const remaining = await f.nativePair.balanceOf(f.alice.address);
    await f.nativePair.connect(f.alice).getFunction("approve")(f.routerAddress, remaining);
    await f.router.connect(f.alice).getFunction("removeLiquidityQMS")(f.a.target, remaining, 0, 0, f.recipient.address, f.deadline);
    expect(await f.nativePair.balanceOf(f.alice.address)).to.equal(0);
    expect(await f.nativePair.balanceOf(f.routerAddress)).to.equal(555);
  });

  it("rolls back native payout failures and rejects under-delivery before using router inventory", async function () {
    const f = await loadFixture(nativeFixture);
    await f.a.mint(f.routerAddress, 999);
    await f.nativePair.connect(f.alice).getFunction("approve")(f.routerAddress, f.amount);
    const pool = await f.nativePair.getAddress();
    const snapshot = () => Promise.all([
      f.nativePair.balanceOf(f.alice.address), f.nativePair.balanceOf(f.routerAddress),
      f.nativePair.allowance(f.alice.address, f.routerAddress), f.nativePair.totalSupply(),
      f.nativePair.reserve0(), f.nativePair.reserve1(), f.wrapped.totalSupply(),
      f.a.balanceOf(f.routerAddress), f.wrapped.balanceOf(f.routerAddress), ethers.provider.getBalance(f.routerAddress),
      f.a.balanceOf(pool), f.wrapped.balanceOf(pool), f.a.balanceOf(f.recipient.address),
    ]);
    const before = await snapshot();
    for (const to of [ethers.ZeroAddress, f.routerAddress, await f.a.getAddress(), await f.wrapped.getAddress()]) {
      await expect(f.router.connect(f.alice).getFunction("removeLiquidityQMS")(f.a.target, f.amount, 0, 0, to, f.deadline))
        .to.be.revertedWith("Router: invalid recipient");
    }
    await expect(f.router.connect(f.alice).getFunction("removeLiquidityQMS")(f.a.target, f.amount, 0, 0, f.rejectQMS.target, f.deadline))
      .to.be.revertedWith("Router: QMS transfer failed");
    expect(await snapshot()).to.deep.equal(before);
    await f.a.setShortPaySender(pool);
    await expect(f.router.connect(f.alice).getFunction("removeLiquidityQMS")(f.a.target, f.amount, 0, 0, f.recipient.address, f.deadline))
      .to.be.revertedWith("Pair: inexact token transfer");
    expect(await snapshot()).to.deep.equal(before);
  });
});
