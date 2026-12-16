import {
  encodeFunctionData, isAddress, keccak256, numberToHex, parseAbi, zeroAddress,
  type Address, type Hash, type PublicClient,
} from "viem";
import { qmsIdentity, roles, type DeploymentRecord, type Role } from "./deploymentRecord";
import { parseExternalAdmission, verifyExternalAdmission, type ExternalAdmission, type ExternalAsset } from "./externalAssets";
import { assetPolicy, assetRole, assetRoles } from "./tokenPolicy";
import { parseLocalAdmission, verifyLocalAdmission, type LocalFixture } from "./localAdmission";
type MockRole = "TestUSDC" | "TestUSDT";
type MockIssuance = readonly [supply: string, allocation: string, claim: string];
type FaucetState = { amount: bigint; remaining: bigint };
type Contracts = Record<Role, Address>;

export type DeploymentConfig = {
  deploymentId?: string;
  externalAdmission?: ExternalAdmission;
  localAdmission?: string;
  chainId?: number;
  mockIssuance?: Partial<Record<MockRole, MockIssuance>>;
  addresses?: Partial<Record<Role, string>>;
  genesisHash?: string;
  runtimeCodeHashes?: Partial<Record<Role, string>>;
  retiredAddresses?: readonly string[];
  canonicalBlocks?: { blockNumber: string; blockHash: Hash }[];
  finalizedAt?: { blockNumber: string; blockHash: Hash };
};
export function configForRecord(record: DeploymentRecord, retiredAddresses: readonly string[] = []): DeploymentConfig {
  return {
    deploymentId: record.deploymentId,
    externalAdmission: record.externalAdmission,
    chainId: record.network.chainId,
    genesisHash: record.network.genesisHash,
    addresses: Object.fromEntries(record.contracts.map((contract) => [contract.role, contract.address])),
    runtimeCodeHashes: Object.fromEntries(record.contracts.map((contract) => [contract.role, contract.expectedRuntimeHash])),
    mockIssuance: record.liquidityPolicy ? Object.fromEntries(record.contracts
      .filter(({ role }) => role === "TestUSDC" || role === "TestUSDT")
      .map(({ role, constructorArguments: [, , supply, allocation, claim] }) => [role, [supply, allocation, claim]])) : undefined,
    retiredAddresses,
    canonicalBlocks: [
      ...record.contracts.map(({ blockNumber, blockHash }) => ({ blockNumber, blockHash })),
      ...(record.confirmation.kind === "local-confirmed" ? [record.confirmation] : []),
    ],
    finalizedAt: record.confirmation.kind === "finalized" ? record.confirmation : undefined,
  };
}
export type NetworkIdentity = { chainId: number; genesisHash?: string };
export type Ready = {
  status: "ready";
  externalAssets?: readonly (ExternalAsset | (LocalFixture & { name: string; localFixture: true }))[];
  contracts: Contracts;
  deploymentId?: string;
  runtimeHashes: Readonly<Record<Role, Hash>>;
  faucets: Record<MockRole, FaucetState>;
  chainId: number;
  genesisHash: Hash;
  blockNumber: bigint;
  expiresAt: number;
  retiredAddresses: readonly string[];
};
type FailureStatus = "unconfigured" | "wrong-network" | "genesis-mismatch" |
  "missing-code" | "identity-mismatch" | "relationship-mismatch" | "rpc-unavailable";
export type Verification = Ready | { status: "checking" | "expired" } |
  { status: FailureStatus; detail: string };

const identityAbi = parseAbi([
  "function factory() view returns (address)",
  "function WQMS() view returns (address)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function faucetState() view returns (uint256 supply, uint256 allocation, uint256 claim, uint256 remaining)",
  "function getPair(address,address) view returns (address)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
]);

const freshnessMs = 30_000;
// Viem's getChainId, numbered getBlock and getCode dedupe in-flight requests.
// An invalidated attempt must never supply RPC results to its replacement.
const freshRequest = { dedupe: false, retryCount: 0 };
const validQuantity = (v: unknown): v is `0x${string}` => typeof v === "string" && /^0x(?:0|[1-9a-f][\da-f]*)$/i.test(v);
export const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const validHash = (v: unknown): v is Hash => typeof v === "string" && /^0x[\da-f]{64}$/i.test(v) && !/^0x0{64}$/i.test(v);
const validAddress = (v: unknown): v is Address => typeof v === "string" && isAddress(v) &&
  !/^0x(?:0{38}[\da-f]{2}|([\da-f])\1{39})$/i.test(v);
const validCode = (v: unknown): v is `0x${string}` => typeof v === "string" && /^0x(?:[\da-f]{2})+$/i.test(v);

function runtimeCode(client: PublicClient, address: Address, blockNumber: bigint) {
  return client.request({ method: "eth_getCode", params: [address, numberToHex(blockNumber)] }, freshRequest);
}

export async function bounded<T>(fn: () => Promise<T>, timeoutMs = 8_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Verification timed out.")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type ReceiptBlock = { blockNumber: bigint; blockHash: Hash };

async function verify(client: PublicClient, network: NetworkIdentity, manifest?: DeploymentConfig, receiptBlock?: ReceiptBlock): Promise<Verification> {
  if (!validHash(network.genesisHash) || !manifest || manifest.chainId !== network.chainId || !manifest.addresses) {
    return { status: "unconfigured", detail: "Trusted network identity or deployment configuration is missing." };
  }
  const { DEXFactory, DEXRouter, WQMS, TestUSDC, TestUSDT } = manifest.addresses;
  if (!validAddress(DEXFactory) || !validAddress(DEXRouter) || !validAddress(WQMS) ||
      !validAddress(TestUSDC) || !validAddress(TestUSDT)) {
    return { status: "unconfigured", detail: "A required contract address is missing or invalid." };
  }
  const contracts = { DEXFactory, DEXRouter, WQMS, TestUSDC, TestUSDT };
  const retiredAddresses = (manifest.retiredAddresses ?? []).map((address) => address.toLowerCase());
  if (Object.values(contracts).some((address) => retiredAddresses.includes(address.toLowerCase()))) {
    return { status: "unconfigured", detail: "A retired address cannot be used for execution." };
  }
  if (new Set(Object.values(contracts).map((address) => address.toLowerCase())).size !== roles.length) {
    return { status: "unconfigured", detail: "Deployment roles must have distinct addresses." };
  }
  const [rpcChainId, genesis] = await Promise.all([
    client.request({ method: "eth_chainId" }, freshRequest),
    client.request({ method: "eth_getBlockByNumber", params: ["0x0", false] }, freshRequest),
  ]);
  if (!validQuantity(rpcChainId) || !Number.isSafeInteger(Number(rpcChainId)) ||
      genesis?.number !== "0x0" || !validHash(genesis.hash)) {
    return { status: "rpc-unavailable", detail: "RPC returned malformed network identity." };
  }
  const chainId = Number(rpcChainId);
  if (chainId !== network.chainId) {
    return { status: "wrong-network", detail: `RPC returned chain ${chainId} instead of ${network.chainId}.` };
  }
  if (genesis.hash.toLowerCase() !== network.genesisHash.toLowerCase()) {
    return { status: "genesis-mismatch", detail: `Unexpected genesis ${genesis.hash}.` };
  }
  if (manifest.genesisHash !== undefined &&
      (!validHash(manifest.genesisHash) || manifest.genesisHash.toLowerCase() !== network.genesisHash.toLowerCase())) {
    return { status: "genesis-mismatch", detail: "Deployment manifest belongs to a different or invalid genesis." };
  }
  const head = await client.request({ method: "eth_blockNumber" }, freshRequest);
  if (!validQuantity(head)) throw new Error("Invalid block number.");
  const blockNumber = BigInt(head);
  if (receiptBlock && blockNumber < receiptBlock.blockNumber) {
    return { status: "rpc-unavailable", detail: "The RPC head predates the confirmed transaction block." };
  }
  const code = await Promise.all(roles.map((role) =>
    runtimeCode(client, contracts[role], blockNumber),
  ));
  const malformed = roles.filter((_, index) => code[index] !== undefined && code[index] !== "0x" && !validCode(code[index]));
  if (malformed.length) return { status: "rpc-unavailable", detail: `Malformed runtime code: ${malformed.join(", ")}.` };
  const missing = roles.filter((_, index) => !validCode(code[index]));
  if (missing.length) return { status: "missing-code", detail: `Missing runtime code: ${missing.join(", ")}.` };

  // Historical addresses can be diagnosed, but never promoted without release evidence.
  const hashes = manifest.runtimeCodeHashes;
  if (!validHash(manifest.genesisHash) || !hashes || roles.some((role) => !validHash(hashes[role]))) {
    return { status: "unconfigured", detail: "This deployment has no trusted genesis and runtime hash record." };
  }
  const verifiedHashes = {} as Record<Role, Hash>;
  for (const [index, role] of roles.entries()) {
    const runtime = code[index];
    const runtimeHash = validCode(runtime) ? keccak256(runtime) : undefined;
    if (!runtimeHash || runtimeHash !== hashes[role]?.toLowerCase()) {
      return { status: "identity-mismatch", detail: `Runtime hash does not match the release record for ${role}.` };
    }
    verifiedHashes[role] = runtimeHash;
  }

  const canonical = [...manifest.canonicalBlocks ?? []];
  if (receiptBlock) canonical.push({ blockNumber: receiptBlock.blockNumber.toString(), blockHash: receiptBlock.blockHash });
  if (manifest.finalizedAt) canonical.push(manifest.finalizedAt);
  if (canonical.length) {
    const blocks = await Promise.all(canonical.map(async ({ blockNumber, blockHash }) => {
      const number = BigInt(blockNumber);
      const block = await client.request({ method: "eth_getBlockByNumber", params: [numberToHex(number), false] }, freshRequest);
      return block?.hash?.toLowerCase() === blockHash && block.number === numberToHex(number);
    }));
    if (blocks.some((match) => !match)) return { status: "identity-mismatch", detail: "A recorded deployment block is no longer canonical." };
  }
  if (manifest.finalizedAt) {
    const finalized = await client.request({ method: "eth_getBlockByNumber", params: ["finalized", false] }, freshRequest);
    if (!validHash(finalized?.hash) || !validQuantity(finalized.number) || BigInt(finalized.number) < BigInt(manifest.finalizedAt.blockNumber)) {
      return { status: "identity-mismatch", detail: "Deployment is not covered by the finalized chain." };
    }
    const finalizedCanonical = await client.request({ method: "eth_getBlockByNumber", params: [finalized.number, false] }, freshRequest);
    if (finalizedCanonical?.hash !== finalized.hash) {
      return { status: "identity-mismatch", detail: "The finalized block is not canonical." };
    }
  }

  const faucets: Partial<Record<MockRole, FaucetState>> = {};
  const routerRead = { address: DEXRouter, abi: identityAbi, blockNumber };
  const [factory, wrapper, ...tokens] = await Promise.all([
    client.readContract({ ...routerRead, functionName: "factory" }),
    client.readContract({ ...routerRead, functionName: "WQMS" }),
    ...assetRoles.map(async (role) => {
      const address = contracts[role];
      const read = { address, abi: identityAbi, blockNumber };
      const [symbol, decimals, faucet] = await Promise.all([
        client.readContract({ ...read, functionName: "symbol" }),
        client.request({ method: "eth_call", params: [{
          to: address, data: encodeFunctionData({ abi: identityAbi, functionName: "decimals" }),
        }, numberToHex(blockNumber)] }, freshRequest),
        role === "WQMS" ? undefined : client.readContract({ ...read, functionName: "faucetState" }),
      ]);
      if (role !== "WQMS") {
        const expected = manifest.mockIssuance?.[role];
        if (!expected || !faucet) return false;
        const [supply, allocation, amount, remaining] = faucet;
        if (supply.toString() !== expected[0] || allocation.toString() !== expected[1] ||
            amount.toString() !== expected[2] || allocation > supply ||
            amount === 0n || allocation < amount || allocation % amount !== 0n ||
            remaining > allocation || remaining % amount !== 0n) return false;
        faucets[role] = { amount, remaining };
      }
      return symbol === assetPolicy[role].symbol && typeof decimals === "string" &&
        /^0x[\da-f]{64}$/i.test(decimals) && BigInt(decimals) === BigInt(assetPolicy[role].decimals);
    }),
  ]);
  if (!sameAddress(factory, DEXFactory) || !sameAddress(wrapper, WQMS) || tokens.some((matches) => !matches)) {
    return { status: "relationship-mismatch", detail: "Router references or required token roles do not match the release." };
  }
  const { TestUSDC: usdcFaucet, TestUSDT: usdtFaucet } = faucets;
  if (!usdcFaucet || !usdtFaucet) return { status: "relationship-mismatch", detail: "Faucet terms could not be verified." };
  let externalAssets: Ready["externalAssets"] = [];
  if (manifest.externalAdmission !== undefined) {
    try {
      if (chainId !== qmsIdentity.chainId || genesis.hash !== qmsIdentity.genesisHash) throw targetError();
      const admission = parseExternalAdmission(manifest.externalAdmission, [...Object.values(contracts), ...retiredAddresses]);
      externalAssets = await verifyExternalAdmission(client, admission, blockNumber);
    } catch {
      return { status: "identity-mismatch", detail: "The external admission record or current asset identity failed verification." };
    }
  }
  if (manifest.localAdmission !== undefined) {
    try {
      if (process.env.NODE_ENV === "production" || manifest.externalAdmission !== undefined) throw targetError();
      const admission = parseLocalAdmission(JSON.parse(manifest.localAdmission), {
        chainId, genesisHash: genesis.hash, deploymentId: manifest.deploymentId,
      }, [...Object.values(contracts), ...retiredAddresses]);
      externalAssets = await verifyLocalAdmission(client, admission, blockNumber);
    } catch {
      return { status: "identity-mismatch", detail: "The local admission or fixture identity failed verification." };
    }
  }
  return { status: "ready", contracts, externalAssets, deploymentId: manifest.deploymentId, runtimeHashes: verifiedHashes, faucets: { TestUSDC: usdcFaucet, TestUSDT: usdtFaucet }, chainId, genesisHash: genesis.hash, blockNumber, retiredAddresses, expiresAt: Date.now() + freshnessMs };
}

export function createDeploymentVerifier(client: PublicClient | undefined, network: NetworkIdentity, manifest?: DeploymentConfig, timeoutMs?: number) {
  let state: Verification = { status: "checking" };
  let lastVerified: Ready | undefined;
  let revision = 0;
  let authorizationEpoch = 0;
  let pending: Promise<Verification> | undefined;
  let receiptFloor: ReceiptBlock | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  function publish(next: Verification) {
    clearTimeout(expiry);
    state = next;
    if (next.status === "ready") {
      lastVerified = next;
      expiry = setTimeout(() => publish({ status: "expired" }), Math.max(0, next.expiresAt - Date.now()));
    }
    listeners.forEach((listener) => listener());
  }
  function invalidate(next: Verification = { status: "checking" }) {
    revision++;
    authorizationEpoch++;
    pending = undefined;
    publish(next);
  }
  function check(receiptBlock?: ReceiptBlock): Promise<Verification> {
    const advancesFloor = receiptBlock && (!receiptFloor || receiptBlock.blockNumber > receiptFloor.blockNumber ||
      (receiptBlock.blockNumber === receiptFloor.blockNumber && receiptBlock.blockHash !== receiptFloor.blockHash));
    if (advancesFloor) receiptFloor = receiptBlock;
    if (pending && !advancesFloor) return pending;
    const current = ++revision;
    const floor = receiptFloor;
    const request = bounded<Verification>(async () => client
      ? verify(client, network, manifest, floor)
      : { status: "rpc-unavailable", detail: "No public RPC client is available." }, timeoutMs)
      .catch((): Verification => ({ status: "rpc-unavailable", detail: "RPC returned an error or verification timed out." }))
      .then((result): Verification => {
        if (revision !== current) return { status: "expired" };
        pending = undefined;
        if (result.status !== "ready") authorizationEpoch++;
        publish(result);
        return result;
      });
    pending = request;
    if (advancesFloor || state.status !== "ready" || !isCurrent(state)) publish({ status: "checking" });
    return request;
  }
  function isCurrent(ticket: Ready) {
    return state === ticket && Date.now() < ticket.expiresAt;
  }
  return {
    check, invalidate,
    replaceManifest(next: DeploymentConfig | undefined) {
      manifest = next;
      receiptFloor = undefined;
      lastVerified = undefined;
      invalidate();
    },
    epoch: () => authorizationEpoch,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => state,
    lastVerified: () => lastVerified,
    current: isCurrent,
  };
}

export type TradeTarget = {
  tokens: readonly [Address, Address];
  mode: "swap" | "add" | "remove";
  pair?: Address;
  pairs?: readonly Address[];
  route?: readonly Address[];
};
export type WriteTarget = { address: Address; functionName: string; args?: readonly unknown[] };
export type WriteScope = TradeTarget | { mode: "faucet"; token: Address };

const routerFunctions = {
  swap: ["swapExactTokensForTokens", "swapExactQMSForTokens", "swapExactTokensForQMS"],
  add: ["addLiquidity", "addLiquidityQMS"],
  remove: ["removeLiquidity", "removeLiquidityQMS"],
};
const targetError = () => new Error("The transaction target could not be verified.");

export function eligibleAsset(deployment: Ready, address: string) {
  return Boolean(assetRole(deployment.contracts, address) ||
    deployment.externalAssets?.some((token) => sameAddress(token.address, address)));
}

async function verifyTrade(client: PublicClient, deployment: Ready, scope: TradeTarget, request: WriteTarget) {
  const { tokens: [a, b], mode } = scope;
  if (!validAddress(a) || !validAddress(b) || sameAddress(a, b) ||
      [a, b].some((token) => !eligibleAsset(deployment, token))) throw targetError();
  const { DEXFactory, DEXRouter } = deployment.contracts;
  const blockNumber = deployment.blockNumber;
  const factoryRead = { address: DEXFactory, abi: identityAbi, functionName: "getPair", blockNumber } as const;
  const multiHopSwap = mode === "swap" && scope.route?.length === 3;
  const [pair, reversed, codeA, codeB] = await Promise.all([
    multiHopSwap ? Promise.resolve(zeroAddress) : client.readContract({ ...factoryRead, args: [a, b] }),
    multiHopSwap ? Promise.resolve(zeroAddress) : client.readContract({ ...factoryRead, args: [b, a] }),
    runtimeCode(client, a, blockNumber),
    runtimeCode(client, b, blockNumber),
  ]);
  if (!validCode(codeA) || !validCode(codeB)) throw targetError();
  if (multiHopSwap) {
    const route = scope.route!;
    if (!scope.pair || !scope.pairs || scope.pairs.length !== 2 ||
        !sameAddress(scope.pair, scope.pairs[1]) ||
        !sameAddress(route[0], a) || !sameAddress(route[2], b) ||
        new Set(route.map((address) => address.toLowerCase())).size !== route.length) throw targetError();
    for (let index = 0; index < 2; index++) {
      const [hopPair, reversePair] = await Promise.all([
        client.readContract({ ...factoryRead, args: [route[index], route[index + 1]] }),
        client.readContract({ ...factoryRead, args: [route[index + 1], route[index]] }),
      ]);
      if (!validAddress(hopPair) || sameAddress(hopPair, zeroAddress) ||
          !sameAddress(hopPair, reversePair) ||
          !sameAddress(hopPair, scope.pairs[index]) ||
          deployment.retiredAddresses.includes(hopPair.toLowerCase())) throw targetError();
      const read = { address: hopPair, abi: identityAbi, blockNumber };
      const [code, factory, token0, token1] = await Promise.all([
        runtimeCode(client, hopPair, blockNumber),
        client.readContract({ ...read, functionName: "factory" }),
        client.readContract({ ...read, functionName: "token0" }),
        client.readContract({ ...read, functionName: "token1" }),
      ]);
      const ordered = [route[index].toLowerCase(), route[index + 1].toLowerCase()].sort();
      if (!validCode(code) || !sameAddress(factory, DEXFactory) ||
          token0.toLowerCase() !== ordered[0] || token1.toLowerCase() !== ordered[1]) throw targetError();
    }
  } else {
    if (!sameAddress(pair, reversed)) throw targetError();
    if (sameAddress(pair, zeroAddress)) {
      if (mode !== "add" || scope.pair) throw targetError();
    } else {
      if (!validAddress(pair) || deployment.retiredAddresses.includes(pair.toLowerCase()) ||
          (scope.pair && !sameAddress(pair, scope.pair))) throw targetError();
      const read = { address: pair, abi: identityAbi, blockNumber };
      const [code, factory, token0, token1] = await Promise.all([
        runtimeCode(client, pair, blockNumber),
        client.readContract({ ...read, functionName: "factory" }),
        client.readContract({ ...read, functionName: "token0" }),
        client.readContract({ ...read, functionName: "token1" }),
      ]);
      const ordered = [a.toLowerCase(), b.toLowerCase()].sort();
      if (!validCode(code) || !sameAddress(factory, DEXFactory) ||
          token0.toLowerCase() !== ordered[0] || token1.toLowerCase() !== ordered[1]) throw targetError();
    }
  }
  if (request.functionName === "approve") {
    const spender = request.args?.[0];
    const supported = mode === "remove"
      ? !sameAddress(pair, zeroAddress) && sameAddress(request.address, pair)
      : sameAddress(request.address, a) || (mode === "add" && sameAddress(request.address, b));
    if (!supported || typeof spender !== "string" || !sameAddress(spender, DEXRouter)) throw targetError();
    return;
  }
  if (!sameAddress(request.address, DEXRouter) || !routerFunctions[mode].includes(request.functionName)) throw targetError();
  const args = request.args ?? [];
  const wrapper = deployment.contracts.WQMS;
  let actual: readonly unknown[];
  if (request.functionName === "swapExactQMSForTokens") {
    if (!sameAddress(a, wrapper)) throw targetError();
    actual = Array.isArray(args[1]) ? args[1] : [];
  } else if (mode === "swap") {
    if (request.functionName === "swapExactTokensForQMS" && !sameAddress(b, wrapper)) throw targetError();
    actual = Array.isArray(args[2]) ? args[2] : [];
  } else if (request.functionName.endsWith("QMS")) {
    if (sameAddress(a, wrapper)) actual = [wrapper, args[0]];
    else if (sameAddress(b, wrapper)) actual = [args[0], wrapper];
    else throw targetError();
  } else {
    actual = args.slice(0, 2);
  }
  if (mode === "swap" && actual.length >= 2 &&
      typeof actual[0] === "string" && typeof actual[actual.length - 1] === "string") {
    if (!sameAddress(actual[0] as string, a) ||
        !sameAddress(String(actual[actual.length - 1]) as Address, b)) throw targetError();
    if (actual.length > 3) throw targetError();
    if (scope.route && (scope.route.length !== actual.length ||
        scope.route.some((address, index) => typeof actual[index] !== "string" ||
          !sameAddress(address, String(actual[index]) as Address)))) throw targetError();
    if (actual.length === 3) {
      const route = actual as readonly Address[];
      if (!scope.pairs || scope.pairs.length !== 2) throw targetError();
      for (let index = 0; index < 2; index++) {
        const pair = await client.readContract({
          ...factoryRead, args: [route[index], route[index + 1]],
        });
        if (!validAddress(pair) || !sameAddress(pair, scope.pairs[index])) throw targetError();
        const reversed = await client.readContract({
          ...factoryRead, args: [route[index + 1], route[index]],
        });
        if (!sameAddress(pair, reversed)) throw targetError();
        const [code, factory, token0, token1] = await Promise.all([
          runtimeCode(client, pair, blockNumber),
          client.readContract({ address: pair, abi: identityAbi, functionName: "factory", blockNumber }),
          client.readContract({ address: pair, abi: identityAbi, functionName: "token0", blockNumber }),
          client.readContract({ address: pair, abi: identityAbi, functionName: "token1", blockNumber }),
        ]);
        const ordered = [route[index].toLowerCase(), route[index + 1].toLowerCase()].sort();
        if (!validCode(code) || !sameAddress(factory, DEXFactory) ||
            token0.toLowerCase() !== ordered[0] || token1.toLowerCase() !== ordered[1]) throw targetError();
      }
      return;
    }
  }
  if (actual.length !== 2 || typeof actual[0] !== "string" || typeof actual[1] !== "string" ||
      !sameAddress(actual[0], a) || !sameAddress(actual[1], b)) throw targetError();
}

export function createWriteGuard<Context>(
  verifier: ReturnType<typeof createDeploymentVerifier>,
  client: PublicClient | undefined,
  assertContext: (context: Context, chainId: number) => Promise<void>,
) {
  return function bindWrite(context: Context, scope: WriteScope) {
    const epoch = verifier.epoch();
    return async function guardedWrite<Request extends WriteTarget, Result>(
      request: Request, write: (request: Request) => Promise<Result>,
    ) {
      const previous = verifier.snapshot();
      if (previous.status !== "ready" || !verifier.current(previous) || epoch !== verifier.epoch() || !client) {
        throw new Error("FluxDEX deployment verification is required before sending transactions.");
      }
      await bounded(() => assertContext(context, previous.chainId));
      const deployment = await verifier.check();
      if (deployment.status !== "ready" || !verifier.current(deployment) || epoch !== verifier.epoch()) {
        throw new Error("FluxDEX deployment could not be verified. Recheck before continuing.");
      }
      if (scope.mode === "faucet") {
        const role = assetRole(deployment.contracts, request.address);
        if (request.functionName !== "faucet" || !sameAddress(request.address, scope.token) ||
            !role || role === "WQMS" || (request.args?.length ?? 0) !== 0) throw targetError();
        const faucet = deployment.faucets[role];
        if (faucet.remaining < faucet.amount) throw new Error("This test token faucet is exhausted.");
      } else {
        await bounded(() => verifyTrade(client, deployment, scope, request));
      }
      await bounded(() => assertContext(context, deployment.chainId));
      if (!verifier.current(deployment) || epoch !== verifier.epoch()) throw targetError();
      return write(request);
    };
  };
}

export function verificationLabel(state: Verification): string {
  switch (state.status) {
    case "ready": return "Contracts verified";
    case "unconfigured": return "Deployment pending";
    case "checking": return "Checking…";
    case "expired": return "Verifying contracts?";
    case "rpc-unavailable": return "Network unavailable";
    case "wrong-network": return "Wrong network";
    default: return "Verification failed";
  }
}

export function verificationMessage(state: Verification): string {
  switch (state.status) {
    case "ready": return "";
    case "unconfigured": return "FluxDEX transactions are disabled until an active deployment is verified.";
    case "checking": return "Checking FluxDEX deployment…";
    case "wrong-network": return state.detail;
    case "genesis-mismatch": return "QMS network identity does not match the trusted genesis. Transactions are disabled.";
    case "rpc-unavailable": return "Could not verify FluxDEX through the QMS RPC. Transactions are disabled.";
    case "expired": return "Verifying contracts?";
    default: return "FluxDEX contracts are unavailable on the current QMS Testnet 2. Transactions are disabled.";
  }
}
