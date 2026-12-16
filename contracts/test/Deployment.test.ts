import assert from "node:assert/strict";
import { ethers, network } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { createPublicClient, custom, getAddress, keccak256, toFunctionSelector, zeroAddress } from "viem";
import {
  createDeploymentVerifier, createWriteGuard,
  type DeploymentConfig, type NetworkIdentity, type WriteScope, type WriteTarget,
} from "../../frontend/src/lib/deployment";
import { errorToastMessage } from "../../frontend/src/lib/errors";

type Rpc = { method: string; params?: readonly unknown[] };

function clientWith(override?: (request: Rpc) => unknown) {
  return createPublicClient({
    transport: custom({
      async request(request: Rpc) {
        const response = override?.(request);
        return response === undefined
          ? network.provider.request({ method: request.method, params: [...request.params ?? []] })
          : response;
      },
    }, { retryCount: 0 }),
  });
}

function deferred() {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>((done) => { resolve = done; });
  return { promise, resolve };
}

async function fixture() {
  assert.equal(network.name, "hardhat");
  const [signer] = await ethers.getSigners();
  const factory = await ethers.deployContract("DEXFactory");
  const wrapper = await ethers.deployContract("WQMS");
  const router = await ethers.deployContract("DEXRouter", [await factory.getAddress(), await wrapper.getAddress()]);
  const unit = ethers.parseEther("1");
  const mockA = await ethers.deployContract("MockERC20", ["Test USDC", "tUSDC", 1001n * unit, unit, unit]);
  const mockB = await ethers.deployContract("MockERC20", ["Test USDT", "tUSDT", 1001n * unit, unit, unit]);
  const addresses = {
    DEXFactory: await factory.getAddress(), DEXRouter: await router.getAddress(),
    WQMS: await wrapper.getAddress(), TestUSDC: await mockA.getAddress(), TestUSDT: await mockB.getAddress(),
  };
  const genesis = await ethers.provider.getBlock(0);
  assert.ok(genesis?.hash);
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const manifest = {
    chainId, genesisHash: genesis.hash, addresses,
    mockIssuance: {
      TestUSDC: ["1001000000000000000000", "1000000000000000000", "1000000000000000000"] as const,
      TestUSDT: ["1001000000000000000000", "1000000000000000000", "1000000000000000000"] as const,
    },
    runtimeCodeHashes: {
      DEXFactory: ethers.keccak256(await ethers.provider.getCode(addresses.DEXFactory)),
      DEXRouter: ethers.keccak256(await ethers.provider.getCode(addresses.DEXRouter)),
      WQMS: ethers.keccak256(await ethers.provider.getCode(addresses.WQMS)),
      TestUSDC: ethers.keccak256(await ethers.provider.getCode(addresses.TestUSDC)),
      TestUSDT: ethers.keccak256(await ethers.provider.getCode(addresses.TestUSDT)),
    },
  };
  const head = await ethers.provider.getBlock("latest");
  assert.ok(head);
  const deadline = BigInt(head.timestamp + 600);
  await mockA.getFunction("approve")(addresses.DEXRouter, 500n * unit);
  await mockB.getFunction("approve")(addresses.DEXRouter, 500n * unit);
  await router.getFunction("addLiquidity")(addresses.TestUSDC, addresses.TestUSDT, 100n * unit, 100n * unit, 1n, 1n, signer.address, deadline);
  const pair: unknown = await factory.getFunction("getPair")(addresses.TestUSDC, addresses.TestUSDT);
  const tokenA = getAddress(addresses.TestUSDC);
  const tokenB = getAddress(addresses.TestUSDT);
  const routerAddress = getAddress(addresses.DEXRouter);
  assert.ok(typeof pair === "string");
  const pairAddress = getAddress(pair);
  const tokens = [tokenA, tokenB] as const;
  const actions = {
    approval: { address: tokenA, functionName: "approve", args: [routerAddress, unit] },
    lpApproval: { address: pairAddress, functionName: "approve", args: [routerAddress, unit] },
    swap: { address: routerAddress, functionName: "swapExactTokensForTokens", args: [unit, 1n, tokens, signer.address, deadline] },
    add: { address: routerAddress, functionName: "addLiquidity", args: [...tokens, unit, unit, 1n, 1n, signer.address, deadline] },
    remove: { address: routerAddress, functionName: "removeLiquidity", args: [...tokens, unit, 1n, 1n, signer.address, deadline] },
    faucet: { address: tokenA, functionName: "faucet", args: [] },
  } satisfies Record<string, WriteTarget>;
  return { manifest, addresses, tokens, actions, pairAddress, mockA, router, signer, unit };
}

const differentGenesis = keccak256("0x01");
const emptyCode = (address: string) => (request: Rpc) =>
  request.method === "eth_getCode" && String(request.params?.[0]).toLowerCase() === address.toLowerCase()
    ? "0x" : undefined;

describe("FluxDEX deployment write safety", function () {
  let local: Awaited<ReturnType<typeof fixture>>;
  const cleanups: (() => void)[] = [];

  beforeEach(async function () { local = await loadFixture(fixture); });
  afterEach(function () { cleanups.splice(0).forEach((dispose) => dispose()); });

  function setup({
    client = clientWith(), manifest = local.manifest,
    identity = local.manifest, timeoutMs,
  }: { client?: ReturnType<typeof clientWith>; manifest?: DeploymentConfig | null; identity?: NetworkIdentity; timeoutMs?: number } = {}) {
    const verifier = createDeploymentVerifier(client, identity, manifest ?? undefined, timeoutMs);
    cleanups.push(() => verifier.invalidate());
    return { verifier, client };
  }

  function scope(mode: "swap" | "add" | "remove"): WriteScope {
    return { mode, tokens: local.tokens, pair: local.pairAddress };
  }

  function spy() {
    let calls = 0;
    return { write: async () => { calls++; }, count: () => calls };
  }

  it("authenticates the local deployment and its genesis", async function () {
    const { verifier } = setup();
    const result = await verifier.check();
    assert.equal(result.status, "ready");
    assert.equal(result.genesisHash, local.manifest.genesisHash);
    assert.deepEqual(result.contracts, local.addresses);
  });

  it("rejects the wrong RPC chain", async function () {
    const { verifier } = setup({ client: clientWith((r) => r.method === "eth_chainId" ? "0x4c18" : undefined) });
    assert.equal((await verifier.check()).status, "wrong-network");
  });

  it("rejects a same-chain reset", async function () {
    const { verifier } = setup({ identity: { ...local.manifest, genesisHash: differentGenesis } });
    assert.equal((await verifier.check()).status, "genesis-mismatch");
  });

  it("rejects missing trusted genesis", async function () {
    const { verifier } = setup({ identity: { chainId: local.manifest.chainId } });
    assert.equal((await verifier.check()).status, "unconfigured");
  });

  it("rejects a missing deployment record", async function () {
    const { verifier } = setup({ manifest: null });
    assert.equal((await verifier.check()).status, "unconfigured");
  });

  it("rejects a release associated with another genesis", async function () {
    const { verifier } = setup({ manifest: { ...local.manifest, genesisHash: differentGenesis } });
    assert.equal((await verifier.check()).status, "genesis-mismatch");
  });

  for (const DEXRouter of ["invalid", zeroAddress, "0x1111111111111111111111111111111111111111"]) {
    it(`rejects invalid, zero or placeholder router address ${DEXRouter}`, async function () {
      const { verifier } = setup({ manifest: { ...local.manifest, addresses: { ...local.addresses, DEXRouter } } });
      assert.equal((await verifier.check()).status, "unconfigured");
    });
  }

  for (const role of ["DEXFactory", "DEXRouter", "WQMS", "TestUSDC", "TestUSDT"] as const) {
    it(`rejects missing runtime for ${role}`, async function () {
      const { verifier } = setup({ client: clientWith(emptyCode(local.addresses[role])) });
      const result = await verifier.check();
      assert.equal(result.status, "missing-code");
      assert.match(result.detail, new RegExp(role));
    });
  }

  it("does not accept standalone mock token bytecode as deployment health", async function () {
    const { verifier } = setup({ client: clientWith(emptyCode(local.addresses.DEXRouter)) });
    assert.equal((await verifier.check()).status, "missing-code");
  });

  it("rejects code without trusted release hashes", async function () {
    const { verifier } = setup({ manifest: { ...local.manifest, runtimeCodeHashes: undefined } });
    assert.equal((await verifier.check()).status, "unconfigured");
  });

  it("detects a runtime hash mismatch", async function () {
    const { verifier } = setup({ manifest: {
      ...local.manifest,
      runtimeCodeHashes: { ...local.manifest.runtimeCodeHashes, DEXRouter: keccak256("0x60") },
    } });
    assert.equal((await verifier.check()).status, "identity-mismatch");
  });

  for (const role of ["factory", "WQMS"] as const) {
    it(`rejects an inconsistent router ${role} getter`, async function () {
      const selector = toFunctionSelector(`${role}()`);
      const { verifier } = setup({ client: clientWith((request) => {
        const call = request.params?.[0];
        return request.method === "eth_call" && typeof call === "object" && call !== null &&
          "data" in call && call.data === selector
          ? ethers.AbiCoder.defaultAbiCoder().encode(["address"], [zeroAddress]) : undefined;
      }) });
      assert.equal((await verifier.check()).status, "relationship-mismatch");
    });
  }

  it("rejects malformed runtime RPC output", async function () {
    const { verifier } = setup({ client: clientWith((r) => r.method === "eth_getCode" ? "0xabc" : undefined) });
    assert.equal((await verifier.check()).status, "rpc-unavailable");
  });

  it("bounds an unresolved RPC call", async function () {
    const waiting = deferred();
    const { verifier } = setup({ client: clientWith((r) => r.method === "eth_chainId" ? waiting.promise : undefined), timeoutMs: 10 });
    assert.equal((await verifier.check()).status, "rpc-unavailable");
    waiting.resolve("0x7a69");
  });

  it("recovers through a fresh check after RPC failure", async function () {
    let broken = true;
    const { verifier } = setup({ client: clientWith((r) => {
      if (broken && r.method === "eth_chainId") throw new Error("fixture RPC unavailable");
    }) });
    assert.equal((await verifier.check()).status, "rpc-unavailable");
    broken = false;
    assert.equal((await verifier.check()).status, "ready");
  });

  it("shares concurrent verification requests", async function () {
    const { verifier } = setup();
    const first = verifier.check();
    assert.equal(first, verifier.check());
    assert.equal((await first).status, "ready");
  });

  it("requires a canonical receipt block and rejects later snapshots behind it", async function () {
    const block = await ethers.provider.getBlock("latest");
    assert(block?.hash);
    const blockNumber = BigInt(block.number);
    let head = blockNumber - 1n;
    const { verifier } = setup({ client: clientWith((r) => {
      if (r.method === "eth_blockNumber") return ethers.toQuantity(head);
    }) });
    const receipt = { blockNumber, blockHash: block.hash as `0x${string}` };
    assert.equal((await verifier.check(receipt)).status, "rpc-unavailable");
    head = blockNumber;
    const verified = await verifier.check();
    assert.equal(verified.status, "ready");
    assert.equal(verified.blockNumber, blockNumber);
    assert.equal((await verifier.check({ ...receipt, blockHash: differentGenesis })).status, "identity-mismatch");
  });

  it("supersedes an in-flight pre-receipt snapshot when the receipt advances the verified floor", async function () {
    const block = await ethers.provider.getBlock("latest");
    assert(block?.hash);
    const firstHead = deferred();
    const started = deferred();
    let reads = 0;
    const { verifier } = setup({ client: clientWith((r) => {
      if (r.method === "eth_blockNumber" && ++reads === 1) {
        started.resolve("started");
        return firstHead.promise;
      }
    }) });
    const stale = verifier.check();
    await started.promise;
    const fresh = await verifier.check({ blockNumber: BigInt(block.number), blockHash: block.hash as `0x${string}` });
    firstHead.resolve(ethers.toQuantity(block.number - 1));
    assert.equal(fresh.status, "ready");
    assert.equal((await stale).status, "expired");
    assert.equal(verifier.snapshot(), fresh);
  });

  it("does not let an older success overwrite a newer failure", async function () {
    const waiting = deferred();
    let chainReads = 0;
    const { verifier } = setup({ client: clientWith((r) => {
      if (r.method === "eth_chainId") return ++chainReads === 1 ? waiting.promise : "0x4c18";
    }) });
    const stale = verifier.check();
    verifier.invalidate();
    assert.equal((await verifier.check()).status, "wrong-network");
    waiting.resolve(ethers.toQuantity(local.manifest.chainId));
    assert.equal((await stale).status, "expired");
    assert.equal(verifier.snapshot().status, "wrong-network");
  });

  it("denies an expired result even before an expiry timer runs", async function () {
    const { verifier, client } = setup();
    const ready = await verifier.check();
    assert.equal(ready.status, "ready");
    const writer = spy();
    const send = createWriteGuard(verifier, client, async () => {})(null, scope("swap"));
    const now = Date.now;
    Date.now = () => ready.expiresAt + 1;
    try {
      await assert.rejects(send(local.actions.swap, writer.write));
      assert.equal(writer.count(), 0);
    } finally {
      Date.now = now;
    }
  });

  it("authorizes a two-hop swap against its hop pairs instead of the direct endpoint pair", async function () {
    const wrapper = await ethers.getContractAt("WQMS", local.addresses.WQMS);
    const factory = await ethers.getContractAt("DEXFactory", local.addresses.DEXFactory);
    const head = await ethers.provider.getBlock("latest");
    assert.ok(head);
    const deadline = BigInt(head.timestamp + 600);
    await local.router.getFunction("addLiquidityQMS")(
      local.tokens[0], local.unit, 1n, 1n, local.signer.address, deadline, { value: local.unit },
    );
    await local.router.getFunction("addLiquidityQMS")(
      local.tokens[1], local.unit, 1n, 1n, local.signer.address, deadline, { value: local.unit },
    );
    const wrapperAddress = getAddress(await wrapper.getAddress());
    const firstPair = getAddress(await factory.getFunction("getPair")(local.tokens[0], wrapperAddress));
    const secondPair = getAddress(await factory.getFunction("getPair")(wrapperAddress, local.tokens[1]));
    const route = [local.tokens[0], wrapperAddress, local.tokens[1]] as const;
    const scope: WriteScope = {
      mode: "swap",
      tokens: local.tokens,
      pair: secondPair,
      pairs: [firstPair, secondPair],
      route,
    };
    const multiHopSwap: WriteTarget = {
      ...local.actions.swap,
      args: [local.unit, 1n, route, local.signer.address, deadline],
    };
    const { verifier, client } = setup();
    assert.equal((await verifier.check()).status, "ready");
    const writer = spy();
    const wrongPairsScope: WriteScope = { ...scope, pairs: [firstPair, local.pairAddress] };
    const wrongPairsSend = createWriteGuard(verifier, client, async () => {})(null, wrongPairsScope);
    await assert.rejects(wrongPairsSend(multiHopSwap, writer.write), /transaction target could not be verified/);
    assert.equal(errorToastMessage("The transaction target could not be verified."), "The transaction target could not be verified.");

    const send = createWriteGuard(verifier, client, async () => {})(null, scope);
    await send(local.actions.approval, writer.write);
    await send(multiHopSwap, writer.write);
    assert.equal(writer.count(), 2);
  });

  for (const action of ["approval", "lpApproval", "swap", "add", "remove", "faucet"] as const) {
    it(`blocks direct ${action} invocation without verification`, async function () {
      const { verifier, client } = setup({ client: clientWith(emptyCode(local.addresses.DEXRouter)) });
      const intent = action === "faucet" ? { mode: "faucet", token: local.tokens[0] } as const
        : scope(action === "approval" ? "swap" : action === "lpApproval" ? "remove" : action);
      const send = createWriteGuard(verifier, client, async () => {})(null, intent);
      const writer = spy();
      await assert.rejects(send(local.actions[action], writer.write));
      assert.equal((await verifier.check()).status, "missing-code");
      await assert.rejects(send(local.actions[action], writer.write));
      assert.equal(writer.count(), 0);
    });
  }

  for (const [label, response] of [
    ["missing", "0x"], ["short", "0x12"], ["noncanonical", ethers.toBeHex(274, 32)],
    ["unexpected scale", ethers.toBeHex(6, 32)],
  ]) {
    it(`rejects ${label} decimals for a verified token address`, async function () {
      const { verifier } = setup({ client: clientWith((request) => {
        const call = request.params?.[0];
        if (request.method === "eth_call" && typeof call === "object" && call !== null &&
            "to" in call && "data" in call && typeof call.to === "string" &&
            call.to.toLowerCase() === local.tokens[0].toLowerCase() &&
            call.data === toFunctionSelector("decimals()")) return response;
      }) });
      assert.equal((await verifier.check()).status, "relationship-mismatch");
    });
  }

  it("rejects an unverified contract as an approval or liquidity asset", async function () {
    const { verifier, client } = setup();
    assert.equal((await verifier.check()).status, "ready");
    const writer = spy();
    const unknown = local.addresses.DEXFactory as `0x${string}`;
    const tokens = [unknown, local.tokens[1]] as const;
    const send = createWriteGuard(verifier, client, async () => {})(null, { mode: "add", tokens });
    await assert.rejects(send({ ...local.actions.approval, address: unknown }, writer.write));
    await assert.rejects(send(local.actions.add, writer.write));
    assert.equal(writer.count(), 0);
  });

  it("rejects a pool that reports the wrong factory or asset pair", async function () {
    const { verifier, client } = setup({ client: clientWith((request) => {
      const call = request.params?.[0];
      if (request.method !== "eth_call" || typeof call !== "object" || call === null ||
          !("to" in call) || !("data" in call) || typeof call.to !== "string" ||
          call.to.toLowerCase() !== local.pairAddress.toLowerCase()) return;
      if (call.data === toFunctionSelector("factory()") || call.data === toFunctionSelector("token0()")) {
        return ethers.AbiCoder.defaultAbiCoder().encode(["address"], [zeroAddress]);
      }
    }) });
    assert.equal((await verifier.check()).status, "ready");
    const writer = spy();
    const send = createWriteGuard(verifier, client, async () => {})(null, scope("remove"));
    await assert.rejects(send(local.actions.lpApproval, writer.write));
    assert.equal(writer.count(), 0);
  });

  it("blocks a faucet transaction targeting a token outside the verified mock roles", async function () {
    const { verifier, client } = setup();
    await verifier.check();
    const writer = spy();
    const router = local.actions.swap.address;
    const send = createWriteGuard(verifier, client, async () => {})(null, { mode: "faucet", token: router });
    await assert.rejects(send({ ...local.actions.faucet, address: router }, writer.write));
    assert.equal(writer.count(), 0);
  });

  it("checks faucet terms and exhaustion before dispatch", async function () {
    const mismatched = setup({ manifest: { ...local.manifest, mockIssuance: { ...local.manifest.mockIssuance,
      TestUSDC: ["1", "1", "1"],
    } } });
    assert.equal((await mismatched.verifier.check()).status, "relationship-mismatch");
    const { verifier, client } = setup();
    assert.equal((await verifier.check()).status, "ready");
    const send = createWriteGuard(verifier, client, async () => {})(null, { mode: "faucet", token: local.tokens[0] });
    const writer = spy();
    await assert.rejects(send({ ...local.actions.faucet, args: [local.tokens[1]] }, writer.write), /target/);
    await local.mockA.faucet();
    await assert.rejects(send(local.actions.faucet, writer.write), /exhausted/);
    assert.equal(writer.count(), 0);
  });

  it("blocks a native swap whose calldata uses the wrong wrapper", async function () {
    const { verifier, client } = setup();
    await verifier.check();
    const writer = spy();
    const send = createWriteGuard(verifier, client, async () => {})(null, scope("swap"));
    await assert.rejects(send({
      address: local.actions.swap.address,
      functionName: "swapExactQMSForTokens",
      args: [1n, local.tokens, local.signer.address, local.actions.swap.args[4]],
    }, writer.write));
    assert.equal(writer.count(), 0);
  });

  it("rejects an unexpected approval spender and an unverified LP target", async function () {
    const { verifier, client } = setup();
    await verifier.check();
    const bind = createWriteGuard(verifier, client, async () => {});
    const writer = spy();
    await assert.rejects(bind(null, scope("swap"))({ ...local.actions.approval, args: [zeroAddress, 1n] }, writer.write));
    await assert.rejects(bind(null, scope("remove"))({ ...local.actions.lpApproval, address: local.tokens[1] }, writer.write));
    assert.equal(writer.count(), 0);
  });

  it("blocks approval when the intended pool lacks runtime code", async function () {
    const { verifier, client } = setup({ client: clientWith(emptyCode(local.pairAddress)) });
    assert.equal((await verifier.check()).status, "ready");
    const writer = spy();
    await assert.rejects(createWriteGuard(verifier, client, async () => {})(null, scope("swap"))(local.actions.approval, writer.write));
    assert.equal(writer.count(), 0);
  });

  for (const key of ["account", "chain"] as const) {
    it(`aborts when the wallet ${key} changes before dispatch`, async function () {
      const original = { account: local.signer.address, chain: local.manifest.chainId };
      let changed = false;
      const { verifier, client } = setup({ client: clientWith((r) => {
        if (r.method === "eth_getCode") changed = true;
      }) });
      await verifier.check();
      changed = false;
      const writer = spy();
      const bind = createWriteGuard(verifier, client, async (expected: typeof original) => {
        const current = changed ? { ...original, [key]: key === "chain" ? 1 : zeroAddress } : original;
        assert.equal(current[key], expected[key]);
      });
      await assert.rejects(bind(original, scope("swap"))(local.actions.swap, writer.write));
      assert.equal(writer.count(), 0);
    });
  }

  it("detects missing router code after approval before invoking swap", async function () {
    let missing = false;
    const absence = emptyCode(local.addresses.DEXRouter);
    const { verifier, client } = setup({ client: clientWith((request) => missing ? absence(request) : undefined) });
    await verifier.check();
    const send = createWriteGuard(verifier, client, async () => {})(null, scope("swap"));
    const approval = await send(local.actions.approval, (req) =>
      local.mockA.getFunction(req.functionName)(...req.args));
    assert.equal((await approval.wait())?.status, 1);
    missing = true;
    const writer = spy();
    await assert.rejects(send(local.actions.swap, writer.write));
    assert.equal(verifier.snapshot().status, "missing-code");
    assert.equal(writer.count(), 0);
  });

  it("stops a sequence after invalidation between approval and swap even if verification recovers", async function () {
    const { verifier, client } = setup();
    await verifier.check();
    const send = createWriteGuard(verifier, client, async () => {})(null, scope("swap"));
    const writer = spy();
    await send(local.actions.approval, writer.write);
    verifier.invalidate();
    await verifier.check();
    await assert.rejects(send(local.actions.swap, writer.write));
    assert.equal(writer.count(), 1);
  });

  it("dispatches a correctly bound local approval and executes a guarded local swap", async function () {
    const { verifier, client } = setup();
    await verifier.check();
    const send = createWriteGuard(verifier, client, async () => {})(null, scope("swap"));
    const approval = await send(local.actions.approval, (req) =>
      local.mockA.getFunction(req.functionName)(...req.args));
    assert.equal((await approval.wait())?.status, 1);
    const swap = await send(local.actions.swap, (req) =>
      local.router.getFunction(req.functionName)(...req.args));
    assert.equal((await swap.wait())?.status, 1);
  });

  it("executes guarded local native liquidity creation, both native swap directions and an LP exit", async function () {
    const { verifier, client } = setup();
    assert.equal((await verifier.check()).status, "ready");
    const bind = createWriteGuard(verifier, client, async () => {});
    const token = local.tokens[0];
    const wrapper = getAddress(local.addresses.WQMS);
    const router = local.actions.swap.address;
    const deadline = local.actions.swap.args[4];
    const value = local.unit;
    const add = bind(null, { mode: "add", tokens: [wrapper, token] });
    const tokenApproval = await add({ ...local.actions.approval, args: [router, value * 10n] }, (req) =>
      local.mockA.getFunction(req.functionName)(...req.args));
    assert.equal((await tokenApproval.wait())?.status, 1);
    const deposited = await add({
      address: router, functionName: "addLiquidityQMS",
      args: [token, value * 10n, 1n, 1n, local.signer.address, deadline],
    }, (req) => local.router.getFunction(req.functionName)(...req.args, { value }));
    assert.equal((await deposited.wait())?.status, 1);

    const nativeIn = await bind(null, { mode: "swap", tokens: [wrapper, token] })({
      address: router, functionName: "swapExactQMSForTokens",
      args: [1n, [wrapper, token], local.signer.address, deadline],
    }, (req) => local.router.getFunction(req.functionName)(...req.args, { value: value / 10n }));
    assert.equal((await nativeIn.wait())?.status, 1);

    const nativeOut = bind(null, { mode: "swap", tokens: [token, wrapper] });
    const swapApproval = await nativeOut(local.actions.approval, (req) =>
      local.mockA.getFunction(req.functionName)(...req.args));
    assert.equal((await swapApproval.wait())?.status, 1);
    const sold = await nativeOut({
      address: router, functionName: "swapExactTokensForQMS",
      args: [value / 10n, 1n, [token, wrapper], local.signer.address, deadline],
    }, (req) => local.router.getFunction(req.functionName)(...req.args));
    assert.equal((await sold.wait())?.status, 1);

    const factory = await ethers.getContractAt("DEXFactory", local.addresses.DEXFactory);
    const pair = getAddress(await factory.getPair(wrapper, token));
    const lp = await ethers.getContractAt("DEXPair", pair);
    const remove = bind(null, { mode: "remove", tokens: [wrapper, token], pair });
    const lpApproval = await remove({ ...local.actions.lpApproval, address: pair }, (req) =>
      lp.getFunction(req.functionName)(...req.args));
    assert.equal((await lpApproval.wait())?.status, 1);
    const removed = await remove({
      address: router, functionName: "removeLiquidityQMS",
      args: [token, value, 1n, 1n, local.signer.address, deadline],
    }, (req) => local.router.getFunction(req.functionName)(...req.args));
    assert.equal((await removed.wait())?.status, 1);
  });

  it("executes a guarded local mock claim and verifies the balance increase", async function () {
    const { verifier, client } = setup();
    await verifier.check();
    const before = await local.mockA.getFunction("balanceOf")(local.signer.address);
    const token = local.tokens[0];
    const tx = await createWriteGuard(verifier, client, async () => {})(null, { mode: "faucet", token })(
      local.actions.faucet, (request) => local.mockA.getFunction(request.functionName)(),
    );
    assert.equal((await tx.wait())?.status, 1);
    assert.equal(await local.mockA.getFunction("balanceOf")(local.signer.address), before + local.unit);
  });
});
