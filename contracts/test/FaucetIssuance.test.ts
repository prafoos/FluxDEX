import { expect } from "chai";
import { ethers, network } from "hardhat";
import { createPublicClient, custom, getAddress } from "viem";
import { confirmFaucetClaim } from "../../frontend/src/lib/faucetClaim";
import {
  buildFaucetClaimQuote,
  faucetWalletProjectId,
  validateFaucetClaimQuote,
} from "../../frontend/src/lib/faucetClaim";

const unit = ethers.parseEther("1");

describe("Step 2.4 fixed issuance and faucet", function () {
  before(function () {
    if (network.name !== "hardhat") throw new Error("Faucet tests require isolated Hardhat.");
  });

  it("validates constructor allocations and exposes no alternate issuance selector", async function () {
    for (const terms of [[0n, 0n, 0n], [5n, 8n, 2n], [5n, 5n, 2n], [5n, 5n, 0n], [5n, 2n, 3n]]) {
      await expect(ethers.deployContract("MockERC20", ["Test USDC", "tUSDC", ...terms]))
        .to.be.revertedWith("MockERC20: invalid faucet terms");
    }
    const [owner, other] = await ethers.getSigners();
    const token = await ethers.deployContract("MockERC20", ["Test USDC", "tUSDC", 10n, 6n, 2n]);
    expect(await token.faucetState()).to.deep.equal([10n, 6n, 2n, 6n]);
    expect(await token.balanceOf(owner)).to.equal(4n);
    for (const signer of [owner, other]) {
      for (const signature of ["function mint(address,uint256)", "function mintBatch(address[],uint256[])", "function burn(uint256)", "function faucet(address)"]) {
        const abi = new ethers.Interface([signature]);
        const name = signature.slice(9, signature.indexOf("("));
        const args = name === "mint" ? [other.address, 1n] : name === "mintBatch" ? [[other.address], [1n]] :
          name === "burn" ? [1n] : [other.address];
        await expect(signer.sendTransaction({ to: token.target, data: abi.encodeFunctionData(name, args) })).to.be.reverted;
      }
    }
    await expect(token.transfer(ethers.ZeroAddress, 1n)).to.be.revertedWith("MockERC20: zero recipient");
    expect(await token.faucetState()).to.deep.equal([10n, 6n, 2n, 6n]);
  });

  it("bounds repeat and competing claims across wallets and supports a contract claimant", async function () {
    const [, alice, bob, carol] = await ethers.getSigners();
    const old = await ethers.deployContract("WithdrawalToken", [18]);
    const token = await ethers.deployContract("MockERC20", ["Test USDC", "tUSDC", 4n * unit, 4n * unit, unit]);
    for (let i = 0; i < 2; i++) {
      // The isolated fixture models the old balance increase per unrestricted call.
      await old.mint(alice, unit);
      await token.connect(alice).getFunction("faucet")();
    }
    const receiver = await ethers.deployContract("RouterBoundaryReceiver", [token.target]);
    await receiver.execute(token.interface.encodeFunctionData("faucet"));
    expect(await token.balanceOf(receiver)).to.equal(unit);
    const competing = await Promise.allSettled([bob, carol].map(async (wallet) => {
      const transaction = await token.connect(wallet).getFunction("faucet")({ gasLimit: 150_000 });
      await transaction.wait();
    }));
    expect(competing.filter(({ status }) => status === "fulfilled")).to.have.length(1);
    expect(await token.balanceOf(bob) + await token.balanceOf(carol)).to.equal(unit);
    for (let i = 0; i < 3; i++) await old.mint(alice, unit);
    expect(await old.balanceOf(alice)).to.equal(5n * unit);
    expect(await token.balanceOf(alice)).to.equal(2n * unit);
    expect(await token.faucetState()).to.deep.equal([4n * unit, 4n * unit, unit, 0n]);
    await token.connect(alice).getFunction("transfer")(token.target, unit);
    await expect(token.connect(alice).getFunction("faucet")()).to.be.revertedWith("MockERC20: faucet exhausted");
    expect(await token.balanceOf(token.target)).to.equal(unit);
    expect(await token.totalSupply()).to.equal(4n * unit);
    expect(await token.remainingFaucetInventory()).to.equal(0n);
  });

  it("verifies an actual receipt before frontend confirmation and rejects false success", async function () {
    const [signer, other] = await ethers.getSigners();
    const token = await ethers.deployContract("MockERC20", ["Test USDC", "tUSDC", 2n, 2n, 1n]);
    const tx = await token.faucet();
    const client = createPublicClient({ transport: custom({ request: ({ method, params }) => network.provider.request({ method, params: [...params ?? []] }) }) });
    const receipt = await client.getTransactionReceipt({ hash: tx.hash as `0x${string}` });
    const address = getAddress(await token.getAddress());
    expect(() => confirmFaucetClaim(receipt, address, getAddress(signer.address), 1n)).not.to.throw();
    expect(() => confirmFaucetClaim(receipt, address, getAddress(other.address), 1n)).to.throw();
    expect(() => confirmFaucetClaim(receipt, address, getAddress(signer.address), 2n)).to.throw();
    expect(() => confirmFaucetClaim({ ...receipt, logs: [] }, address, getAddress(signer.address), 1n)).to.throw();
    expect(() => confirmFaucetClaim({ ...receipt, status: "reverted" }, address, getAddress(signer.address), 1n)).to.throw();
  });

  it("binds an immutable faucet claim and rejects stale or mismatched reviews", function () {
    const account = getAddress(`0x${"1".repeat(40)}`);
    const other = getAddress(`0x${"2".repeat(40)}`);
    const token = getAddress(`0x${"3".repeat(40)}`);
    const quote = buildFaucetClaimQuote({
      id: "faucet-1",
      chainId: 19480,
      genesisIdentity: `0x${"a".repeat(64)}`,
      deploymentIdentity: "deployment-1",
      token,
      tokenRole: "TestUSDC",
      claimAmount: 10n,
      remainingInventory: 20n,
      faucetSupply: 100n,
      faucetAllocation: 100n,
      recipient: account,
      blockNumber: 10n,
      blockHash: `0x${"b".repeat(64)}`,
      now: 1_700_000_000_000,
    });
    const current = {
      chainId: 19480,
      genesisIdentity: `0x${"a".repeat(64)}`,
      deploymentIdentity: "deployment-1",
      account,
      now: 1_700_000_001_000,
    };
    expect(Object.isFrozen(quote)).to.equal(true);
    expect(() => validateFaucetClaimQuote(quote, current)).not.to.throw();
    expect(() => validateFaucetClaimQuote(quote, { ...current, account: other })).to.throw(/recipient/);
    expect(() => validateFaucetClaimQuote(quote, { ...current, chainId: 1 })).to.throw(/chain/);
    expect(() => validateFaucetClaimQuote(quote, { ...current, now: quote.expiresAt })).to.throw(/expired/);
  });

  it("requires an operator-supplied WalletConnect project ID and rejects placeholder values", function () {
    expect(faucetWalletProjectId(undefined)).to.equal("");
    expect(faucetWalletProjectId("")).to.equal("");
    expect(faucetWalletProjectId("YOUR_PROJECT_ID")).to.equal("");
    expect(faucetWalletProjectId("  real-project-id  ")).to.equal("real-project-id");
  });
});
