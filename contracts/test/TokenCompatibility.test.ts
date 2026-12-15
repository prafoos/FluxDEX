import { expect } from "chai";
import { ethers, network } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";
import { formatUnits, maxUint256 } from "viem";
import { acceptDecimalInput, assetAddress, assetRole, nativeQms, parseTokenAmount, sameToken, validateDecimalInput } from "../../frontend/src/lib/tokenPolicy";

const Mode = { exact: 0, noReturn: 1, falseReturn: 2, malformed: 3, noMovement: 4, revert: 5, short: 6, extra: 7 } as const;
const scales = [6, 8, 18];
const unit = (scale: number) => 10n ** BigInt(scale);

async function fixture() {
  if (network.name !== "hardhat") throw new Error("Compatibility tests require isolated Hardhat.");
  const [owner, trader] = await ethers.getSigners();
  const factory = await ethers.deployContract("DEXFactory");
  const wrapper = await ethers.deployContract("WQMS");
  const router = await ethers.deployContract("DEXRouter", [factory.target, wrapper.target]);
  const [a, b, c] = await Promise.all(scales.map((scale) => ethers.deployContract("CompatibilityToken", [scale])));
  for (const [index, token] of [a, b, c].entries()) {
    for (const signer of [owner, trader]) {
      await token.mint(signer.address, 10_000n * unit(scales[index]));
      await token.connect(signer).getFunction("approve")(router.target, ethers.MaxUint256);
    }
  }
  const deadline = (await time.latest()) + 3600;
  const add = (left: typeof a, right: typeof a, amountA: bigint, amountB: bigint) =>
    router.addLiquidity(left.target, right.target, amountA, amountB, 0, 0, owner.address, deadline);
  await add(a, b, 1000n * unit(6), 1000n * unit(8));
  await add(b, c, 1000n * unit(8), 1000n * unit(18));
  const pair = await ethers.getContractAt("DEXPair", await factory.getPair(a.target, b.target));
  const next = await ethers.getContractAt("DEXPair", await factory.getPair(b.target, c.target));
  await pair.approve(router.target, ethers.MaxUint256);
  await a.mint(router.target, unit(6));
  const swap = (path: string[] = [a.target as string, b.target as string], amount = unit(6)) =>
    router.connect(trader).getFunction("swapExactTokensForTokens")(amount, 0, path, trader.address, deadline);
  const state = () => Promise.all([
    ...[a, b, c].flatMap((token) => [owner.address, trader.address, router.target, pair.target, next.target]
      .map((account) => token.balanceOf(account))),
    ...[a, b, c].map((token) => token.allowance(trader.address, router.target)),
    pair.reserve0(), pair.reserve1(), next.reserve0(), next.reserve1(), pair.totalSupply(),
    pair.balanceOf(owner.address), pair.balanceOf(router.target), pair.allowance(owner.address, router.target),
  ]);
  return { a, b, c, owner, trader, factory, wrapper, router, pair, deadline, add, swap, state };
}

describe("Step 2.3 token compatibility", function () {
  it("keeps the factory permissionless for contracts and rejects code-free assets", async function () {
    const { a, c, trader, factory, wrapper, router, deadline } = await loadFixture(fixture);
    await expect(factory.connect(trader).getFunction("createPair")(a.target, trader.address)).to.be.revertedWith("Factory: token has no code");
    await expect(factory.connect(trader).getFunction("createPair")(a.target, c.target)).to.emit(factory, "PairCreated");
    expect(await a.symbol()).to.equal(await wrapper.symbol());
    await expect(router.swapExactQMSForTokens(0, [a.target, c.target], trader.address, deadline, { value: 1 }))
      .to.be.revertedWith("Router: invalid QMS path");
  });

  it("uses verified role addresses and preserves exact parsing and formatting across decimal scales", async function () {
    const { a, wrapper } = await loadFixture(fixture);
    const wrapperAddress = await wrapper.getAddress() as `0x${string}`;
    const roles = { WQMS: wrapperAddress };
    expect(assetRole(roles, await a.getAddress())).to.equal(undefined);
    expect(assetRole(roles, wrapperAddress.toLowerCase())).to.equal("WQMS");
    expect(assetAddress(ethers.ZeroAddress)).to.equal(undefined);
    expect(assetAddress("WQMS")).to.equal(undefined);
    expect(sameToken(nativeQms, { name: "QMS", symbol: "QMS", decimals: 18, address: wrapperAddress })).to.equal(false);
    for (const scale of scales) {
      const value = "9007199254740993." + "0".repeat(scale - 1) + "1";
      expect(formatUnits(parseTokenAmount(value, scale), scale)).to.equal(value);
      expect(() => parseTokenAmount(value, scale - 1)).to.throw("precision");
    }
    for (const invalid of [NaN, -1, 256, 0.5]) expect(() => parseTokenAmount("1", invalid)).to.throw();
    expect(() => parseTokenAmount(String(maxUint256 + 1n), 0)).to.throw("uint256");
  });

  it("validates decimal editing, paste and token precision without floating-point conversion", function () {
    for (const value of ["", "0.", "0.000001", "0.00000001", "1.2"]) {
      expect(validateDecimalInput(value, 18).status).not.to.equal("invalid");
    }
    for (const value of ["0.....", "1.2.3", "-1", "1e3", "abc", "1,000", "1.0000000000000000001"]) {
      expect(validateDecimalInput(value, 18).status).to.equal("invalid");
    }
    expect(validateDecimalInput("0.000001", 6).status).to.equal("valid");
    expect(validateDecimalInput("0.0000001", 6).status).to.equal("invalid");
    expect(validateDecimalInput("0.00000001", 8).amount).to.equal(1n);
    expect(validateDecimalInput("0.", 18).status).to.equal("intermediate");
    expect(validateDecimalInput("", 18).status).to.equal("empty");
    expect(acceptDecimalInput("1.", "1.2.3", 18)).to.equal("1.");
    expect(acceptDecimalInput("1.", "1.2", 18)).to.equal("1.2");
  });

  it("settles optional no-return pulls and outputs exactly and retains the fee across both directions", async function () {
    const { a, b, trader, factory, router, swap } = await loadFixture(fixture);
    const pool = await factory.getPair(a.target, b.target);
    for (const token of [a, b]) await token.configure(Mode.noReturn, Mode.noReturn, 0);
    for (const [input, output, scale] of [[a, b, 6], [b, a, 8], [a, b, 6]] as const) {
      const path = [await input.getAddress(), await output.getAddress()];
      for (const multiple of [1n, 3n, 13n]) {
        const amount = multiple * unit(scale);
        const [reserveIn, reserveOut, debit, credit] = await Promise.all([
          input.balanceOf(pool), output.balanceOf(pool), input.balanceOf(trader.address), output.balanceOf(trader.address),
        ]);
        const expected = amount * 997n * reserveOut / (reserveIn * 1000n + amount * 997n);
        expect((await router.getAmountsOut(amount, path))[1]).to.equal(expected);
        await swap(path, amount);
        expect(await input.balanceOf(trader.address)).to.equal(debit - amount);
        expect(await output.balanceOf(trader.address)).to.equal(credit + expected);
        expect(await input.balanceOf(pool) * await output.balanceOf(pool)).to.be.gte(reserveIn * reserveOut);
      }
    }
  });

  for (const [label, behavior] of Object.entries(Mode).filter(([, mode]) => mode >= Mode.falseReturn)) {
    it(`rolls back ${label} in pulls, payouts, deposits, exits and intermediate hops`, async function () {
      const { a, b, c, owner, pair, router, deadline, add, swap, state } = await loadFixture(fixture);
      const before = await state();
      await a.configure(behavior, Mode.exact, 0);
      await expect(swap()).to.be.reverted;
      await expect(add(a, b, unit(6), unit(8))).to.be.reverted;
      expect(await state()).to.deep.equal(before);
      await a.configure(Mode.exact, Mode.exact, 0);
      await b.configure(Mode.exact, behavior, 0);
      await expect(swap()).to.be.reverted;
      await expect(swap([await a.getAddress(), await b.getAddress(), await c.getAddress()])).to.be.reverted;
      await expect(pair.burn(unit(6), owner.address)).to.be.reverted;
      await expect(router.removeLiquidity(a.target, b.target, unit(6), 0, 0, owner.address, deadline)).to.be.reverted;
      expect(await state()).to.deep.equal(before);
    });
  }

  it("blocks cross-function callbacks during add, swap and removal while valid transfers settle", async function () {
    const { a, b, owner, router, deadline, add, swap } = await loadFixture(fixture);
    await a.configureCallback(router.target);
    await add(a, b, unit(6), unit(8));
    await swap();
    await router.removeLiquidity(a.target, b.target, unit(6), 0, 0, owner.address, deadline);
    expect(await a.callbacks()).to.equal(3);
  });

  it("rejects reverting, malformed and observably inconsistent balance reads atomically", async function () {
    const { a, swap, state } = await loadFixture(fixture);
    const before = await state();
    for (const mode of [1, 2, 3]) {
      await a.configure(Mode.exact, Mode.exact, mode);
      await expect(swap()).to.be.revertedWith(mode === 3 ? "Router: inexact token transfer" : "Token: invalid balance");
      await a.configure(Mode.exact, Mode.exact, 0);
      expect(await state()).to.deep.equal(before);
    }
  });

  it("keeps malformed metadata outside the supported boundary and reverts overflowing quotes", async function () {
    const { a, b, router, state } = await loadFixture(fixture);
    expect(await a.decimals()).to.equal(6);
    await a.configureMalformedDecimals(true);
    const result = await ethers.provider.call({ to: a.target, data: a.interface.encodeFunctionData("decimals") });
    expect(ethers.dataLength(result)).to.equal(1);
    const before = await state();
    await expect(router.getAmountsOut(ethers.MaxUint256, [a.target, b.target])).to.be.revertedWithPanic(0x11);
    expect(await state()).to.deep.equal(before);
  });

  it("preserves donation and reserve accounting and protects the swap invariant after a deficit", async function () {
    const { a, owner, pair, swap, state } = await loadFixture(fixture);
    const reserve = () => pair.token0().then((first) => first === a.target ? pair.reserve0() : pair.reserve1());
    const initial = await reserve();
    await a.transfer(pair.target, unit(6));
    await a.mint(pair.target, unit(6));
    expect(await reserve()).to.equal(initial);
    expect(await a.balanceOf(pair.target)).to.equal(initial + 2n * unit(6));
    await swap();
    expect(await reserve()).to.equal(await a.balanceOf(pair.target));
    await a.burn(pair.target, 2n * unit(6));
    const deficit = await state();
    await expect(swap()).to.be.revertedWith("Pair: insufficient input");
    expect(await state()).to.deep.equal(deficit);
    expect(pair.interface.hasFunction("sync")).to.equal(false);
    expect(pair.interface.hasFunction("skim")).to.equal(false);
    await pair.burn(unit(6), owner.address);
    expect(await reserve()).to.equal(await a.balanceOf(pair.target));
  });
});
