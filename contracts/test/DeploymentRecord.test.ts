import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ethers, network } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { createPublicClient, custom, keccak256, type PublicClient } from "viem";
import {
  canonicalJson, parseDeploymentRecord, qmsIdentity, recordDigest, roles, selectActive,
  type DeploymentRecord,
} from "../../frontend/src/lib/deploymentRecord";
import { configForRecord, createDeploymentVerifier, createWriteGuard, type WriteScope } from "../../frontend/src/lib/deployment";
import { generateLocalRecord } from "../scripts/deploy";
import {
  atomicJson, localEndpoint, localOnly, preflight, readClient, reproduceRuntime, verifyDeployment,
} from "../scripts/deploymentOps";

type RpcRequest = { method: string; params?: readonly unknown[] };
function intercept(override: (request: RpcRequest) => Promise<unknown> | unknown): PublicClient {
  return createPublicClient({ transport: custom({
    async request(request: RpcRequest) {
      const replacement = await override(request);
      return replacement ?? network.provider.request({ method: request.method, params: [...request.params ?? []] });
    },
  }, { retryCount: 0 }) });
}
const wrongHash = keccak256("0xdead");
function reseal(value: DeploymentRecord) {
  value.digest = recordDigest(value);
  return value;
}

describe("FluxDEX deployment records", function () {
  let dir: string;
  let record: DeploymentRecord;
  const file = () => path.join(dir, "fixture.json");

  before(function () { dir = mkdtempSync(path.join(os.tmpdir(), "fluxdex-record-test-")); });
  after(function () {
    for (const item of readdirSync(dir)) unlinkSync(path.join(dir, item));
    rmdirSync(dir);
  });

  async function fixture() {
    const result = await generateLocalRecord(file());
    return { result };
  }
  beforeEach(async function () { record = (await loadFixture(fixture)).result; });

  function registry(value = record, selected = true) {
    const pointer = { chainId: value.network.chainId, genesisHash: value.network.genesisHash, deploymentId: value.deploymentId };
    return { schemaVersion: 1, historical: ["contracts.json"], records: [value], active: selected ? [pointer] : [] };
  }

  it("generates and independently verifies complete local deployment records", async function () {
    const disk = JSON.parse(readFileSync(file(), "utf8"));
    const verified = await verifyDeployment(disk, readClient());
    assert.deepEqual(verified.contracts.map((entry) => entry.role), roles);
    assert.equal(verified.confirmation.kind, "local-confirmed");
    assert.equal(verified.network.chainId, 31337);
    assert.equal(verified.build.compiler.evmVersion, "paris");
    assert.deepEqual(selectActive(registry(), record.network, "local"), record);
  });

  const malformed = [
    ["unsupported schema", (r: DeploymentRecord) => ({ ...r, schemaVersion: 99 })],
    ["missing role", (r: DeploymentRecord) => ({ ...r, contracts: r.contracts.slice(1) })],
    ["duplicate role", (r: DeploymentRecord) => ({ ...r, contracts: [r.contracts[1], ...r.contracts.slice(1)] })],
    ["invalid address", (r: DeploymentRecord) => ({ ...r, contracts: [{ ...r.contracts[0], address: "0x0" }, ...r.contracts.slice(1)] })],
    ["invalid runtime hash", (r: DeploymentRecord) => ({ ...r, contracts: [{ ...r.contracts[0], expectedRuntimeHash: "0x0" }, ...r.contracts.slice(1)] })],
    ["missing genesis", (r: DeploymentRecord) => ({ ...r, network: { ...r.network, genesisHash: null } })],
    ["missing constructor arguments", (r: DeploymentRecord) => ({ ...r, contracts: r.contracts.map((c) =>
      c.role === "DEXRouter" ? { ...c, constructorArguments: [] } : c) })],
    ["invalid transaction identity", (r: DeploymentRecord) => ({ ...r, contracts: [{ ...r.contracts[0], transactionHash: "0x0" }, ...r.contracts.slice(1)] })],
    ["invalid block identity", (r: DeploymentRecord) => ({ ...r, contracts: [{ ...r.contracts[0], blockHash: "0x0" }, ...r.contracts.slice(1)] })],
    ["inconsistent relationships", (r: DeploymentRecord) => ({ ...r, relationships: { ...r.relationships, wrapper: r.relationships.factory } })],
  ] as const;
  for (const [name, mutate] of malformed) {
    it(`rejects ${name}`, function () {
      assert.throws(() => parseDeploymentRecord(mutate(record)), /Malformed|duplicate|relationships|Constructor/);
    });
  }

  it("records bounded distribution and rejects altered economics or legacy activation", async function () {
    assert.deepEqual(record.liquidityPolicy, { seeding: "disabled", nativeBudget: "0" });
    const factory = await ethers.getContractAt("DEXFactory", record.relationships.factory);
    assert.equal(await factory.allPairsLength(), 0n);
    for (const entry of record.contracts.filter(({ role }) => role === "TestUSDC" || role === "TestUSDT")) {
      const token = await ethers.getContractAt("MockERC20", entry.address);
      const [supply, allocation, amount, remaining] = await token.faucetState();
      assert.deepEqual([supply, allocation, amount].map(String), entry.constructorArguments.slice(2));
      assert.equal(remaining, allocation);
      assert.equal(await token.balanceOf(entry.address), allocation);
      assert.equal(await token.balanceOf(entry.deployer), 0n);
      await token.faucet();
      assert.equal(await token.remainingFaucetInventory(), remaining - amount);
    }
    await verifyDeployment(record, readClient());
    const legacy = structuredClone(record);
    delete legacy.liquidityPolicy;
    for (const entry of legacy.contracts.filter(({ role }) => role.startsWith("Test"))) entry.constructorArguments.splice(3, 1);
    assert.equal(parseDeploymentRecord(reseal(legacy)).liquidityPolicy, undefined);
    assert.throws(() => selectActive(registry(legacy), legacy.network, "local"), /unverified/);
    const unsafe = { ...record, liquidityPolicy: { seeding: "disabled", nativeBudget: "1" } };
    assert.throws(() => parseDeploymentRecord(unsafe), /liquidity policy/);
    const invalid = structuredClone(record);
    invalid.contracts[3].constructorArguments[3] = "0";
    assert.throws(() => parseDeploymentRecord(reseal(invalid)), /Constructor arguments/);
  });

  it("rejects protocol-funded seed plans before using their endpoint or opening records", async function () {
    const signer = record.contracts[0].deployer;
    const nonce = await ethers.provider.getTransactionCount(signer);
    for (const plan of [null, {}, { seeding: "enabled", nativeBudget: "0" },
      { seeding: "disabled", nativeBudget: "1" },
      { seeding: "disabled", nativeBudget: "0", path: ["tUSDC", "tUSDT", "WQMS"] }]) {
      await assert.rejects(generateLocalRecord(undefined, qmsIdentity.rpc, plan), /seeding is disabled/);
    }
    await assert.rejects(generateLocalRecord(path.join(dir, "live.json"), qmsIdentity.rpc), /127.0.0.1/);
    assert.equal(await ethers.provider.getTransactionCount(signer), nonce);
    assert.equal(readdirSync(dir).includes("live.json"), false);
  });

  it("rejects malformed JSON and inconsistent active pointers", function () {
    assert.throws(() => JSON.parse('{"schemaVersion":'));
    const data = registry();
    assert.throws(() => selectActive({ ...data, active: [...data.active, ...data.active] }, record.network, "local"), /Ambiguous/);
    assert.throws(() => selectActive({ ...data, records: [] }, record.network, "local"), /missing/);
  });

  it("rejects historical/candidate activation and never falls back to legacy or local addresses", function () {
    for (const status of ["historical", "candidate"] as const) {
      const value = reseal({ ...record, status });
      assert.throws(() => selectActive(registry(value), record.network, "local"), /unverified/);
    }
    assert.equal(selectActive(registry(record, false), record.network, "local"), undefined);
    assert.equal(selectActive(registry(), qmsIdentity, "qms-testnet"), undefined);
    assert.throws(() => selectActive(registry(), record.network, "qms-testnet"), /environment/);
    assert.throws(() => selectActive(registry(), record.network, "local", [record.contracts[0].address]), /retired/);
  });

  it("fails on a different genesis with an unchanged chain ID", async function () {
    const edited = reseal({ ...record, network: { ...record.network, genesisHash: wrongHash } });
    await assert.rejects(verifyDeployment(edited, readClient()), /network identity/);
  });

  it("canonicalizes equivalent objects and detects record tampering", function () {
    const reordered = Object.fromEntries(Object.entries(record).reverse());
    assert.equal(canonicalJson(record), canonicalJson(reordered));
    assert.equal(canonicalJson({ n: "1000000000000000000000000" }), '{"n":"1000000000000000000000000"}');
    assert.throws(() => parseDeploymentRecord({ ...record, deploymentId: "modified" }), /digest mismatch/);
  });

  it("reproduces constructor-specific runtime independently of deployment RPC code", async function () {
    const router = record.contracts.find((entry) => entry.role === "DEXRouter");
    assert.ok(router);
    const reproduced = await reproduceRuntime(router.role, router.constructorArguments, router.deployer);
    assert.equal(reproduced.evidence.expectedRuntimeHash, router.expectedRuntimeHash);
    assert.notEqual(router.runtimeTemplateHash, router.expectedRuntimeHash);
    assert.ok(router.immutables.length > 0);
    assert.deepEqual(router.linkedLibraries, {});
    const permutation = await reproduceRuntime(router.role, [...router.constructorArguments].reverse(), router.deployer);
    assert.notEqual(permutation.evidence.expectedRuntimeHash, router.expectedRuntimeHash);
  });

  it("rejects modified compiler provenance, ABI digests and constructor arguments even if resealed", async function () {
    const editedBuild = structuredClone(record);
    editedBuild.build.compilerInputHash = wrongHash;
    await assert.rejects(verifyDeployment(reseal(editedBuild), readClient()), /provenance mismatch/);
    const editedAbi = structuredClone(record);
    editedAbi.contracts[0].abiHash = wrongHash;
    await assert.rejects(verifyDeployment(reseal(editedAbi), readClient()), /abiHash mismatch/);
    const editedArgs = structuredClone(record);
    editedArgs.contracts[3].constructorArguments[4] = "1";
    await assert.rejects(verifyDeployment(reseal(editedArgs), readClient()), /initCodeHash mismatch/);
  });

  it("rejects a circular runtime expectation even if the record digest was updated", async function () {
    const edited = structuredClone(record);
    edited.contracts[0].expectedRuntimeHash = wrongHash;
    edited.contracts[0].observedRuntimeHash = wrongHash;
    await assert.rejects(verifyDeployment(reseal(edited), readClient()), /expectedRuntimeHash mismatch/);
  });

  it("rejects empty code and code from another real contract", async function () {
    const [wrapper, factory] = record.contracts;
    const otherCode = await ethers.provider.getCode(factory.address);
    for (const code of ["0x", otherCode]) {
      const client = intercept((req) => req.method === "eth_getCode" &&
        String(req.params?.[0]).toLowerCase() === wrapper.address ? code : undefined);
      await assert.rejects(verifyDeployment(record, client), /runtime mismatch/);
    }
  });

  it("rejects failed receipts and missing or noncanonical creation blocks", async function () {
    const [wrapper] = record.contracts;
    const failReceipt = intercept(async (r) => {
      if (r.method !== "eth_getTransactionReceipt" || r.params?.[0] !== wrapper.transactionHash) return;
      const receipt = await network.provider.request({ method: r.method, params: [...r.params ?? []] });
      assert.ok(receipt && typeof receipt === "object");
      return { ...receipt, status: "0x0" };
    });
    await assert.rejects(verifyDeployment(record, failReceipt), /incorrect creation receipt/);
    for (const blockHash of [wrongHash, null]) {
      const wrongBlock = intercept(async (r) => {
        if (r.method !== "eth_getBlockByNumber" || r.params?.[0] !== ethers.toQuantity(wrapper.blockNumber)) return;
        const block = await network.provider.request({ method: r.method, params: [...r.params ?? []] });
        assert.ok(block && typeof block === "object");
        return { ...block, hash: blockHash };
      });
      await assert.rejects(verifyDeployment(record, wrongBlock), /canonical block mismatch/);
    }
  });

  it("requires finality coverage and a canonical finalized header when requested", async function () {
    const config = configForRecord(record);
    const anchor = { blockNumber: record.confirmation.blockNumber, blockHash: record.confirmation.blockHash };
    const tag = ethers.toQuantity(anchor.blockNumber);
    const canonical = await network.provider.request({ method: "eth_getBlockByNumber", params: [tag, false] });
    assert.ok(canonical && typeof canonical === "object");
    for (const [result, expected] of [
      [canonical, "ready"], [{ ...canonical, number: "0x0" }, "identity-mismatch"],
      [{ ...canonical, hash: wrongHash }, "identity-mismatch"],
    ] as const) {
      const client = intercept((req) => req.method === "eth_getBlockByNumber" && req.params?.[0] === "finalized"
        ? result : undefined);
      const verifier = createDeploymentVerifier(client, record.network, { ...config, finalizedAt: anchor });
      try {
        assert.equal((await verifier.check()).status, expected);
      } finally {
        verifier.invalidate();
      }
    }
  });

  it("leaves existing and absent records untouched on atomic write failure", async function () {
    const before = readFileSync(file(), "utf8");
    await assert.rejects(generateLocalRecord(file()), /cannot be overwritten/);
    assert.throws(() => atomicJson(file(), { replaced: true }), /EEXIST/);
    assert.equal(readFileSync(file(), "utf8"), before);
    assert.throws(() => atomicJson(path.join(dir, "missing.json"), { big: 1n }), /decimal strings/);
    assert.equal(readdirSync(dir).includes("missing.json"), false);
    assert.equal(readdirSync(dir).some((name) => name.endsWith(".tmp")), false);
  });

  it("resumes a complete journal without sending additional transactions", async function () {
    const destination = path.join(dir, "resumed.json");
    const journal = JSON.parse(readFileSync(`${file()}.journal`, "utf8"));
    atomicJson(`${destination}.journal`, journal);
    const signer = record.contracts[0].deployer;
    const nonce = await ethers.provider.getTransactionCount(signer);
    const resumed = await generateLocalRecord(destination);
    assert.equal(await ethers.provider.getTransactionCount(signer), nonce);
    assert.deepEqual(resumed.contracts, record.contracts);
    const pendingPath = path.join(dir, "pending.json");
    const last = record.contracts[record.contracts.length - 1];
    atomicJson(`${pendingPath}.journal`, {
      ...journal, contracts: record.contracts.slice(0, -1),
      submitted: { role: last.role, nonce: journal.initial + record.contracts.length - 1, transactionHash: last.transactionHash },
    });
    assert.deepEqual((await generateLocalRecord(pendingPath)).contracts, record.contracts);
    assert.equal(await ethers.provider.getTransactionCount(signer), nonce);
    const invalid = path.join(dir, "reconcile.json");
    atomicJson(`${invalid}.journal`, { ...journal, initial: journal.initial - 1 });
    await assert.rejects(generateLocalRecord(invalid), /Reconcile before resuming/);
    assert.equal(readdirSync(dir).includes("reconcile.json"), false);
  });

  it("performs a read-only preflight and refuses non-Hardhat deployment contexts", async function () {
    const methods: string[] = [];
    const client = intercept(async (r) => {
      methods.push(r.method);
      if (r.method === "eth_chainId") return "0x4c18";
      const block = await network.provider.request({ method: r.method, params: [...r.params ?? []] });
      assert.ok(block && typeof block === "object");
      return { ...block, hash: qmsIdentity.genesisHash };
    });
    const [wrapper, factory] = record.contracts;
    const result = await preflight(client, { deployer: wrapper.deployer, factory: factory.address, wrapper: wrapper.address });
    assert.deepEqual(result.reproducedRoles, roles);
    assert.deepEqual(new Set(methods), new Set(["eth_chainId", "eth_getBlockByNumber"]));
    assert.throws(() => localEndpoint(qmsIdentity.rpc), /127.0.0.1/);
    assert.throws(() => localOnly("qmsTestnet"), /separate authorized phase/);
  });

  it("invalidates existing readiness and blocks every write family on manifest removal", async function () {
    const client = readClient();
    const verifier = createDeploymentVerifier(client, record.network, configForRecord(record));
    try {
      assert.equal((await verifier.check()).status, "ready");
      const [wrapper, , router, mock] = record.contracts;
      const tokens = [wrapper.address, mock.address] as const;
      const bind = createWriteGuard(verifier, client, async () => {});
      const old = bind(null, { mode: "faucet", token: mock.address });
      verifier.replaceManifest(undefined);
      assert.equal((await verifier.check()).status, "unconfigured");
      let calls = 0;
      const wallet = async () => { calls++; };
      await assert.rejects(old({ address: mock.address, functionName: "faucet" }, wallet));
      for (const [mode, functionName] of [["swap", "approve"], ["swap", "swapExactQMSForTokens"],
        ["add", "addLiquidityQMS"], ["remove", "removeLiquidityQMS"], ["faucet", "faucet"]] as const) {
        const scope: WriteScope = mode === "faucet" ? { mode, token: mock.address } : { mode, tokens };
        await assert.rejects(bind(null, scope)({ address: mode === "faucet" ? mock.address : router.address, functionName }, wallet));
      }
      assert.equal(calls, 0);
      verifier.replaceManifest(configForRecord(record));
      assert.equal((await verifier.check()).status, "ready");
      await assert.rejects(old({ address: mock.address, functionName: "faucet" }, wallet));
      assert.equal(calls, 0);
      const mockContract = await ethers.getContractAt("MockERC20", mock.address);
      const tx = await bind(null, { mode: "faucet", token: mock.address })(
        { address: mock.address, functionName: "faucet" }, () => mockContract.faucet(),
      );
      assert.equal((await tx.wait())?.status, 1);
    } finally {
      verifier.invalidate();
    }
  });
});
