import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ethers, network } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import type { Address, Hash } from "viem";
import { readClient } from "../scripts/deploymentOps";
import {
  cancelUnsubmittedRequest, generatePlan, parsePlan, prepareActivation, prepareRequest, reconcile, reconcileRelease,
  type Context, type Plan,
} from "../scripts/guardedRelease";
import { jsonDigest, qmsIdentity, selectActive } from "../../frontend/src/lib/deploymentRecord";
import { configForRecord, createDeploymentVerifier } from "../../frontend/src/lib/deployment";
import { acquisitionDirectory, assetIdentity, canPair, deploymentTokens, externalAssets } from "../../frontend/src/lib/assetRegistry";
import { readCuratedPools } from "../../frontend/src/lib/poolDirectory";
import { parseTokenAmount } from "../../frontend/src/lib/tokenPolicy";

const emptyRegistry = { schemaVersion: 1, records: [], active: [], historical: [] };

async function fixture() {
  const [signer, wrong] = await ethers.getSigners();
  const client = readClient();
  const context: Context = { client, environment: "local", rpc: "http://127.0.0.1:18742", registry: emptyRegistry, retired: [] };
  const deployer = signer.address as Address;
  const plan = await generatePlan(context, deployer);
  const approval = { version: 1, action: "deployment", digest: plan.digest };
  return { signer, wrong, deployer, plan, approval, context };
}

const journalFile = () => path.join(mkdtempSync(path.join(tmpdir(), "fluxdex-release-test-")), "journal.json");

function reseal(plan: Plan, fields: Partial<Plan>) {
  const { digest: _digest, ...body } = { ...plan, ...fields };
  return { ...body, digest: jsonDigest(body) };
}

type Request = Awaited<ReturnType<typeof prepareRequest>>;
function transaction(request: Request) {
  if (request.type === "legacy") {
    return { type: 0, chainId: request.chainId, nonce: request.nonce, data: request.data,
      gasLimit: BigInt(request.gas), gasPrice: BigInt(request.gasPrice), value: 0n };
  }
  return { type: 2, chainId: request.chainId, nonce: request.nonce, data: request.data,
    gasLimit: BigInt(request.gas), maxFeePerGas: BigInt(request.maxFeePerGas),
    maxPriorityFeePerGas: BigInt(request.maxPriorityFeePerGas), value: 0n };
}

describe("Guarded release preparation", function () {
  this.timeout(90_000);

  it("binds deterministic dependencies, reviewed economics, and the aggregate fee cap", async function () {
    const { plan, context } = await loadFixture(fixture);
    assert.equal(parsePlan(plan), plan);
    assert.deepEqual(plan.steps.map(({ role }) => role), ["WQMS", "DEXFactory", "DEXRouter", "TestUSDC", "TestUSDT"]);
    assert.deepEqual(plan.steps[2].args, [plan.steps[1].address, plan.steps[0].address]);
    assert.equal(plan.steps[2].estimateSource, "local-rehearsal");
    assert.equal(plan.policy.nativeBudget, "0");
    assert.equal(BigInt(plan.maxCost), plan.steps.reduce((sum, step) => sum + BigInt(step.gasLimit), 0n) * BigInt(plan.gasPriceCap));
    assert.equal(await context.client.getTransactionCount({ address: plan.deployer! }), plan.nonce);
  });

  it("rejects modified or expired plans, mismatched signer, missing scope, and incorrect Router input", async function () {
    const { plan, context, approval, deployer, wrong } = await loadFixture(fixture);
    const file = journalFile();
    await assert.rejects(prepareRequest(context, { ...plan, maxCost: "0" }, approval, file, deployer), /digest/i);
    await assert.rejects(prepareRequest(context, plan, undefined, file, deployer), /approval/);
    await assert.rejects(prepareRequest(context, plan, { ...approval, action: "activation" }, file, deployer), /approval/);
    await assert.rejects(prepareRequest(context, plan, approval, file, wrong.address as Address), /signer/);
    const expired = reseal(plan, { createdAt: 1, expiresAt: 30 * 60_000 + 1 });
    await assert.rejects(prepareRequest(context, expired, { ...approval, digest: expired.digest }, file, deployer), /expired/);
    const steps = plan.steps.map((step) => step.role === "DEXRouter" ? { ...step, args: [...step.args].reverse() } : step);
    assert.throws(() => parsePlan(reseal(plan, { steps })), /step/);
  });

  it("rejects wrong RPC identity, stale genesis, insufficient funds, and a gas cap overrun", async function () {
    const { plan, context, approval, deployer } = await loadFixture(fixture);
    const file = journalFile();
    await assert.rejects(generatePlan({ ...context, environment: "qms-testnet", rpc: qmsIdentity.rpc }), /network identity/);
    const replaced = reseal(plan, { network: { ...plan.network, genesisHash: qmsIdentity.genesisHash } });
    await assert.rejects(prepareRequest(context, replaced, { ...approval, digest: replaced.digest }, file, deployer), /anchor changed/);
    await assert.rejects(prepareRequest({ ...context, client: { ...context.client, getBalance: async () => 0n } },
      plan, approval, file, deployer), /balance/);
    await assert.rejects(prepareRequest({ ...context, client: { ...context.client, estimateGas: async () => 30_000_000n } },
      plan, approval, file, deployer), /cap/);
  });

  it("journals before handoff and blocks duplicate or unknown-outcome requests", async function () {
    const { context, plan, approval, deployer } = await loadFixture(fixture);
    const file = journalFile();
    await prepareRequest(context, plan, approval, file, deployer);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).entries[0].state, "awaiting-authorization");
    await assert.rejects(prepareRequest(context, plan, approval, file, deployer), /Unresolved deployment request/);
    const absent = jsonDigest("absent creation");
    await assert.rejects(reconcile(context, plan, file, absent));
    assert.equal(JSON.parse(readFileSync(file, "utf8")).entries[0].state, "unknown-outcome");
    await assert.rejects(reconcile(context, plan, file, jsonDigest("different hash")), /original submitted hash/);
    await assert.rejects(prepareRequest(context, plan, approval, file, deployer), /Unresolved deployment request/);
    assert.equal(await context.client.getTransactionCount({ address: deployer }), plan.nonce);
  });

  it("releases only an unsubmitted wallet rejection while the original nonce and address remain unused", async function () {
    const { context, plan, approval, deployer } = await loadFixture(fixture);
    const file = journalFile();
    await prepareRequest(context, plan, approval, file, deployer);
    assert.deepEqual(await cancelUnsubmittedRequest(context, plan, approval, file, deployer), {
      cancelled: true, role: "WQMS",
    });
    const retry = await prepareRequest(context, plan, approval, file, deployer);
    assert.equal(retry.nonce, plan.nonce);
    const changed = {
      ...context,
      client: {
        ...context.client,
        getTransactionCount: async ({ blockTag }: { blockTag?: string }) =>
          blockTag === "latest" ? plan.nonce : plan.nonce + 1,
      },
    };
    await assert.rejects(cancelUnsubmittedRequest(changed, plan, approval, file, deployer), /safely cancelled/);
  });

  it("stops on a mismatched broadcast and never emits the dependent request", async function () {
    const { context, plan, approval, deployer, signer } = await loadFixture(fixture);
    const file = journalFile();
    const request = await prepareRequest(context, plan, approval, file, deployer);
    const invalid = await signer.sendTransaction({ ...transaction(request), to: signer.address, data: "0x" });
    await assert.rejects(reconcile(context, plan, file, invalid.hash as Hash), /differs/);
    await assert.rejects(prepareRequest(context, plan, approval, file, deployer), /Unresolved deployment request/);
  });

  it("recovers a submitted hash after a missing receipt and records a reported revert without retrying", async function () {
    const { context, plan, approval, deployer, signer } = await loadFixture(fixture);
    const file = journalFile();
    const request = await prepareRequest(context, plan, approval, file, deployer);
    const sent = await signer.sendTransaction(transaction(request));
    const hash = sent.hash as Hash;
    const missing = { ...context.client, getTransactionReceipt: async () => { throw new Error("Receipt unavailable"); } };
    await assert.rejects(reconcile({ ...context, client: missing }, plan, file, hash), /Receipt unavailable/);
    const reverted = { ...context.client, getTransactionReceipt: async () => ({
      ...await context.client.getTransactionReceipt({ hash }), status: "reverted" as const,
    }) };
    assert.equal((await reconcile({ ...context, client: reverted }, plan, file)).state, "failed");
    await assert.rejects(prepareRequest(context, plan, approval, file, deployer), /Unresolved deployment request/);
  });

  it("recovers a mined hash, verifies all roles, and separately prepares a local activation candidate", async function () {
    const { context, plan, approval, deployer, signer } = await loadFixture(fixture);
    const file = journalFile();
    for (const step of plan.steps) {
      const request = await prepareRequest(context, plan, approval, file, deployer);
      const sent = await signer.sendTransaction(transaction(request));
      const result = await reconcile(context, plan, file, sent.hash as Hash);
      assert.equal(result.state, "verified");
      assert.equal(result.contract.address, step.address);
    }
    const record = await reconcileRelease(context, plan, file);
    assert.deepEqual(record.contracts.map(({ address }) => address), plan.steps.map(({ address }) => address));
    await assert.rejects(prepareActivation(context, record, approval), /activation approval/);
    const activation = { version: 1, action: "activation", digest: record.digest };
    await assert.rejects(prepareActivation({ ...context, environment: "qms-testnet" }, record, activation),
      /ineligible|scripts\/activation\.ts/i);
    const candidate = await prepareActivation(context, record, activation);
    assert.equal(selectActive(candidate, plan.network, "local")?.deploymentId, record.deploymentId);
    assert.equal(emptyRegistry.active.length, 0);
    const verifier = createDeploymentVerifier(context.client, plan.network, configForRecord(record));
    try {
      const state = await verifier.check();
      assert.equal(state.status, "ready");
      const [native, wrapped, usdc, usdt] = deploymentTokens(state.contracts);
      assert(!canPair(native, wrapped, state.contracts.WQMS));
      assert(canPair(usdc, usdt, state.contracts.WQMS));
      const directory = acquisitionDirectory(state);
      assert(directory.some((row) => row.identity === assetIdentity(usdc, state) && row.method === "claim"));
      const [first, second] = await Promise.all([usdc, usdt].map((token) => ethers.getContractAt("MockERC20", token.address!, signer)));
      const factory = await ethers.getContractAt("DEXFactory", state.contracts.DEXFactory, signer);
      const router = await ethers.getContractAt("DEXRouter", state.contracts.DEXRouter, signer);
      const wrapper = await ethers.getContractAt("WQMS", state.contracts.WQMS, signer);
      const pay = ethers.parseEther("100");
      const claim = ethers.parseEther("10000");
      const deadline = (await ethers.provider.getBlock("latest"))!.timestamp + 600;
      async function confirm(transaction: Promise<{ wait(): Promise<{ status: number | null } | null> }>) {
        assert.equal((await (await transaction).wait())?.status, 1);
      }
      for (const mock of [first, second]) {
        await confirm(mock.getFunction("faucet")());
        assert.equal(await mock.getFunction("balanceOf")(signer.address), claim);
        await confirm(mock.getFunction("approve")(state.contracts.DEXRouter, claim));
      }
      await confirm(wrapper.getFunction("deposit")({ value: 99n }));
      assert.equal(await wrapper.getFunction("balanceOf")(signer.address), 99n);
      await confirm(wrapper.getFunction("withdraw")(99n));
      assert.equal(await wrapper.getFunction("balanceOf")(signer.address), 0n);
      await confirm(router.getFunction("addLiquidity")(usdc.address, usdt.address, pay, pay, pay, pay, signer.address, deadline));
      const fundedState = await verifier.check();
      assert.equal(fundedState.status, "ready");
      assert((await readCuratedPools(context.client, fundedState)).some((pool) => pool.status === "funded"));
      for (const [input, output] of [[first, second], [second, first]]) {
        const route = [await input.getAddress(), await output.getAddress()];
        const before = await output.getFunction("balanceOf")(signer.address);
        const amount = ethers.parseEther("1");
        const [, expected] = await router.getFunction("getAmountsOut")(amount, route);
        await confirm(router.getFunction("swapExactTokensForTokens")(amount, expected, route, signer.address, deadline));
        assert.equal(await output.getFunction("balanceOf")(signer.address), before + expected);
      }
      const pair = await ethers.getContractAt("DEXPair", await factory.getFunction("getPair")(usdc.address, usdt.address), signer);
      const lp = await pair.getFunction("balanceOf")(signer.address);
      await confirm(pair.getFunction("approve")(state.contracts.DEXRouter, lp));
      for (const amount of [lp / 2n, lp - lp / 2n]) {
        await confirm(router.getFunction("removeLiquidity")(usdc.address, usdt.address, amount, 1n, 1n, signer.address, deadline));
      }
      assert.equal(await pair.getFunction("balanceOf")(signer.address), 0n);
    } finally {
      verifier.invalidate();
    }
    await network.provider.send("hardhat_setCode", [plan.steps[0].address, "0x"]);
    await assert.rejects(reconcileRelease(context, plan, file), /runtime changed/);
  });

  it("keeps observed external contracts acquisition-only and preserves exact decimal scaling", function () {
    const rows = acquisitionDirectory().filter((row) => row.method === "external");
    assert.equal(new Set(rows.map((row) => row.identity)).size, externalAssets.length);
    assert(rows.every((row) => !row.eligible && row.network.genesisHash === qmsIdentity.genesisHash));
    for (const decimals of [6, 8, 18]) {
      assert.equal(parseTokenAmount("1.000001", decimals), 10n ** BigInt(decimals) + 10n ** BigInt(decimals - 6));
      assert.throws(() => parseTokenAmount("0." + "0".repeat(decimals) + "1", decimals), /precision/);
    }
  });
});
