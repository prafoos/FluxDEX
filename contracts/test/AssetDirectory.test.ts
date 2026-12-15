import assert from "node:assert/strict";
import { ethers, network } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { createPublicClient, custom, getAddress, keccak256 } from "viem";
import {
  acquisitionDirectory, assetIdentity, canPair, chooseCounterpart, deploymentTokens, externalAssets, nativeFaucetUrl,
} from "../../frontend/src/lib/assetRegistry";
import {
  buildExternalAdmissionCandidates, parseExternalAdmissionCandidate,
} from "../../frontend/src/lib/externalAssets";
import { createDeploymentVerifier } from "../../frontend/src/lib/deployment";
import { fundedCounterparts, readCuratedPools, readPool } from "../../frontend/src/lib/poolDirectory";

const client = createPublicClient({ transport: custom({ request: (request) =>
  network.provider.request({ method: request.method, params: [...(request.params ?? [])] }),
}, { retryCount: 0 }) });

async function fixture() {
  assert.equal(network.name, "hardhat");
  const [user] = await ethers.getSigners();
  const wrapper = await ethers.deployContract("WQMS");
  const factory = await ethers.deployContract("DEXFactory");
  const router = await ethers.deployContract("DEXRouter", [await factory.getAddress(), await wrapper.getAddress()]);
  const unit = ethers.parseEther("1");
  const usdc = await ethers.deployContract("MockERC20", ["Test USDC", "tUSDC", 101n * unit, unit, unit]);
  const usdt = await ethers.deployContract("MockERC20", ["Test USDT", "tUSDT", 101n * unit, unit, unit]);
  const addresses = {
    WQMS: getAddress(await wrapper.getAddress()),
    DEXFactory: getAddress(await factory.getAddress()),
    DEXRouter: getAddress(await router.getAddress()),
    TestUSDC: getAddress(await usdc.getAddress()),
    TestUSDT: getAddress(await usdt.getAddress()),
  };
  const genesis = await client.getBlock({ blockNumber: 0n });
  const identity = { chainId: await client.getChainId(), genesisHash: genesis.hash };
  const runtimeCodeHashes = Object.fromEntries(await Promise.all(Object.entries(addresses).map(async ([role, address]) =>
    [role, ethers.keccak256(await ethers.provider.getCode(address))])));
  const terms = [String(101n * unit), String(unit), String(unit)] as const;
  const manifest = { ...identity, addresses, runtimeCodeHashes, mockIssuance: { TestUSDC: terms, TestUSDT: terms } };
  async function verify() {
    const verifier = createDeploymentVerifier(client, identity, manifest);
    try {
      const state = await verifier.check();
      assert.equal(state.status, "ready");
      return state;
    } finally { verifier.invalidate(); }
  }
  return { addresses, identity, manifest, verify, user, factory, router, usdc, usdt, unit };
}

describe("Step 8.1 asset and pool directories", function () {
  it("shares the asset catalog with acquisition and keeps external contracts outside the executable registry", async function () {
    const { verify } = await loadFixture(fixture);
    const verified = await verify();
    const assets = deploymentTokens(verified.contracts);
    const directory = acquisitionDirectory(verified);
    assert.equal(new Set(directory.map(({ id }) => id)).size, directory.length);
    assert.equal(directory[0].method, "native");
    if (directory[0].method === "native") assert.equal(directory[0].href, nativeFaucetUrl);
    for (const token of assets) {
      const row = directory.find((entry) => entry.identity === assetIdentity(token, verified));
      assert(row?.eligible);
      if (row.method === "wrapper" || row.method === "claim") assert.equal(row.runtimeHash, verified.runtimeHashes[row.id]);
    }
    for (const external of externalAssets) {
      assert(!assets.some((asset) => asset.address?.toLowerCase() === external.address));
      assert(directory.some((row) => row.method === "external" && row.address === external.address && !row.eligible));
    }
    assert.deepEqual(directory.filter((row) => row.method === "claim").map((row) => row.symbol), ["tUSDC", "tUSDT"]);
  });

  it("leaves a missing counterpart unset and excludes identical and native-wrapper pairs", async function () {
    const { addresses } = await loadFixture(fixture);
    const [native, wrapped, usdc, usdt] = deploymentTokens(addresses);
    assert.equal(chooseCounterpart(deploymentTokens(), native), undefined);
    assert.equal(canPair(native, native, addresses.WQMS), false);
    assert.equal(canPair(native, wrapped, addresses.WQMS), false);
    assert.equal(canPair(usdc, { ...usdc, name: "Alias" }, addresses.WQMS), false);
    assert.equal(canPair(native, usdc, addresses.WQMS), true);
    assert.equal(chooseCounterpart([wrapped, usdc, usdt], native, addresses.WQMS, [addresses.TestUSDT]), usdt);
    assert.notEqual(assetIdentity(native), assetIdentity(wrapped));
    assert.notEqual(assetIdentity(wrapped), assetIdentity(wrapped, { chainId: 19480, genesisHash: keccak256("0x01") }));
  });

  it("discovers absent, empty and funded pairs and pins reserves and identity", async function () {
    const { addresses, verify, factory, router, usdc, usdt, unit, user } = await loadFixture(fixture);
    const beforeDeposit = await verify();
    assert.deepEqual((await readCuratedPools(client, beforeDeposit)).map((pool) => pool.status), ["not-created", "not-created", "not-created"]);
    await factory.getFunction("createPair")(addresses.WQMS, addresses.TestUSDC);
    await usdc.getFunction("approve")(addresses.DEXRouter, unit * 20n);
    await usdt.getFunction("approve")(addresses.DEXRouter, unit * 20n);
    const block = await ethers.provider.getBlock("latest");
    assert(block);
    await router.getFunction("addLiquidity")(addresses.TestUSDC, addresses.TestUSDT, unit * 20n, unit * 10n, 1n, 1n, user.address, block.timestamp + 600);
    assert.equal((await readCuratedPools(client, beforeDeposit))[2].status, "not-created");
    const afterDeposit = await verify();
    assert(afterDeposit.blockNumber > beforeDeposit.blockNumber);
    const pools = await readCuratedPools(client, afterDeposit);
    assert.deepEqual(pools.map((pool) => pool.status), ["empty", "not-created", "funded"]);
    const funded = pools[2];
    assert.equal(funded.status, "funded");
    const code = await client.getCode({ address: funded.address, blockNumber: funded.blockNumber });
    assert(code);
    assert.equal(funded.runtimeHash, keccak256(code));
    assert.equal(funded.feeBps, 30);
    assert(funded.totalSupply > 0n);
    assert.deepEqual(fundedCounterparts(pools, addresses.TestUSDC), [funded.token0.toLowerCase() === addresses.TestUSDC.toLowerCase() ? funded.token1 : funded.token0]);
  });

  it("honors an eligible selection and drops duplicate or retired selections", async function () {
    const { addresses } = await loadFixture(fixture);
    const assets = deploymentTokens(addresses);
    const [native, wrapped, usdc, usdt] = assets;
    const funded = [addresses.TestUSDT];
    assert.equal(chooseCounterpart(assets, native, addresses.WQMS, funded, usdc), usdc);
    assert.equal(chooseCounterpart(assets, native, addresses.WQMS, funded, wrapped), usdt);
    assert.equal(chooseCounterpart(assets.filter((asset) => asset !== usdc), native, addresses.WQMS, funded, usdc), usdt);
    assert.equal(chooseCounterpart(deploymentTokens(), native, undefined, [], usdc), undefined);
  });

  it("rejects foreign or identical asset identities before discovering a pool", async function () {
    const { addresses, verify } = await loadFixture(fixture);
    const verified = await verify();
    assert.equal((await readPool(client, verified, [addresses.WQMS, addresses.WQMS])).status, "unverified");
    assert.equal((await readPool(client, verified, [addresses.WQMS, getAddress(externalAssets[0].address)])).status, "unverified");
  });

  it("keeps stale deployment assets unavailable when the genesis changes", async function () {
    const { identity, manifest } = await loadFixture(fixture);
    const changed = { ...identity, genesisHash: keccak256("0x01") };
    const verifier = createDeploymentVerifier(client, changed, { ...manifest, ...changed });
    try {
      assert.equal((await verifier.check()).status, "genesis-mismatch");
      assert.deepEqual(deploymentTokens().map(({ symbol }) => symbol), ["QMS"]);
      assert(acquisitionDirectory().every((row) => row.method !== "claim" || !row.address));
    } finally { verifier.invalidate(); }
  });

  it("records explicit external trust statuses and preserves 6/8/18 decimal identities", function () {
    assert.deepEqual(externalAssets.slice(0, 4).map(({ decimals }) => decimals), [6, 6, 18, 8]);
    assert(externalAssets.slice(0, 4).every((asset) =>
      asset.admissionStatus === "compatibility-verified" &&
      asset.swapEligible && asset.liquidityEligible &&
      asset.issuance === "owner-mintable"));
    const wqms = externalAssets.find((asset) => asset.symbol === "WQMS");
    assert(wqms);
    assert.equal(wqms.admissionStatus, "admission-rejected");
    assert.equal(wqms.swapEligible, false);
    assert.equal(wqms.liquidityEligible, false);
  });

  it("rejects repeated external symbols and wrapper identity collisions", function () {
    assert.equal(new Set(externalAssets.map((asset) => asset.address.toLowerCase())).size, externalAssets.length);
    assert.equal(new Set(externalAssets.map((asset) => asset.symbol)).size, externalAssets.length);
    const qwapWqms = externalAssets.find((asset) => asset.symbol === "WQMS");
    assert(qwapWqms);
    assert.notEqual(assetIdentity({ name: "Wrapped QMS", symbol: "WQMS", decimals: 18, native: true }), `${19480}:native`);
  });

  it("prepares four separate candidate records and binds them to an unapproved digest", function () {
    const candidates = buildExternalAdmissionCandidates();
    assert.equal(candidates.length, 4);
    assert.equal(new Set(candidates.map((candidate) => candidate.assets[0].address)).size, 4);
    for (const candidate of candidates) {
      assert.equal(candidate.approvalStatus, "candidate-not-approved");
      assert.equal(candidate.chainId, 19480);
      assert(/^0x[0-9a-f]{64}$/.test(candidate.digest));
      assert.deepEqual(parseExternalAdmissionCandidate(candidate), candidate);
      const tampered = structuredClone(candidate);
      tampered.assets[0].decimals = tampered.assets[0].decimals === 6 ? 18 : 6;
      assert.throws(() => parseExternalAdmissionCandidate(tampered), /outside the reviewed trust policy/);
    }
  });

  it("rejects compatibility-only and digest-tampered admission candidates", function () {
    const candidate = buildExternalAdmissionCandidates()[0];
    const wrongNetwork = { ...candidate, chainId: 31337 };
    assert.throws(() => parseExternalAdmissionCandidate(wrongNetwork), /Invalid external admission candidate/);
    const wrongDigest = { ...candidate, digest: `0x${"0".repeat(64)}` };
    assert.throws(() => parseExternalAdmissionCandidate(wrongDigest), /digest mismatch/);
  });
});
