import { closeSync, existsSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { getCreateAddress, isAddress, keccak256, parseAbi, type Address, type Hash, type Hex, type PublicClient } from "viem";
import {
  deploymentOnlyPolicy, hash, isDeploymentOnlyPolicy, jsonDigest, qmsIdentity, roles, selectActive, sourceNames,
  type BuildProvenance, type ContractRecord, type DeploymentRecord, type Role,
} from "../../frontend/src/lib/deploymentRecord";
import {
  assertBuild, assertLocalNode, atomicJson, buildProvenance, constructorArguments, estimateIsolatedRouter, networkIdentity, reproduceRuntime,
  sealRecord, sourceFingerprints, verifyContract, verifyDeployment,
} from "./deploymentOps";
import { transactionMismatchDetails } from "./transactionValidation";

type Environment = DeploymentRecord["environment"];
type Network = DeploymentRecord["network"] & { rpc: string };
type Anchor = { number: string; hash: Hash };
type Evidence = Awaited<ReturnType<typeof reproduceRuntime>>["evidence"];
type Step = {
  role: Role; address: Address; nonce: number; args: string[]; evidence: Evidence;
  estimate: string; gasLimit: string; estimateSource: "rpc" | "local-rehearsal";
};
export type Plan = {
  version: 1; id: string; environment: Environment; network: Network; anchor: Anchor;
  registryDigest: Hash; activeDeployment: string | null; build: BuildProvenance;
  sources: Record<string, Hash>; createdAt: number; expiresAt: number;
  deployer: Address | null; balanceAtAnchor: string | null; nonce: number; steps: Step[];
  feeMode: "legacy"; quotedGasPrice: string; gasPriceCap: string;
  estimatedCost: string; maxCost: string; requiredBalance: string; remainingAtMaxCost: string | null;
  policy: typeof deploymentOnlyPolicy;
  verification: "independent-runtime-and-canonical-receipts"; digest: Hash;
};
export type Context = {
  client: PublicClient; environment: Environment; rpc: string;
  registry: unknown; retired: readonly string[];
};
type RecoveryCandidateBody = {
  version: 1;
  originalPlanDigest: Hash;
  originalRequestDigest: Hash;
  network: Network;
  deployer: Address;
  nonce: number;
  transaction: {
    hash: Hash; type: "eip1559"; chainId: number; gas: string;
    maxFeePerGas: string; maxPriorityFeePerGas: string; gasPrice: string;
    inputHash: Hash;
  };
  receipt: {
    status: "success"; blockNumber: string; blockHash: Hash; gasUsed: string;
    effectiveGasPrice: string; feePaid: string; maximumFeeExposure: string;
  };
  contract: ContractRecord;
  factory?: { contract: ContractRecord; feePaid: string; maximumFeeExposure: string };
};
export type RecoveryCandidate = RecoveryCandidateBody & { digest: Hash };
export type RecoveryRecord = {
  version: 1;
  candidate: RecoveryCandidate;
  approval: { version: 1; action: "recovery"; digest: Hash };
  approvedAt: number;
  continuationPlanDigest?: Hash;
};
export type ContinuationPlan = {
  version: 1;
  kind: "eip1559-continuation";
  originalPlanDigest: Hash;
  recovery: RecoveryRecord;
  routerRecovery?: RecoveryRecord;
  environment: Environment;
  network: Network;
  anchor: Anchor;
  registryDigest: Hash;
  activeDeployment: string | null;
  build: BuildProvenance;
  sources: Record<string, Hash>;
  createdAt: number;
  expiresAt: number;
  deployer: Address;
  nonce: number;
  balanceAtAnchor: string;
  steps: Step[];
  feeMode: "eip1559";
  quotedBaseFeePerGas: string;
  quotedPriorityFeePerGas: string;
  maxFeePerGasCap: string;
  maxPriorityFeePerGasCap: string;
  estimatedCost: string;
  maxCost: string;
  requiredBalance: string;
  remainingAtMaxCost: string;
  policy: typeof deploymentOnlyPolicy;
  verification: "independent-runtime-and-canonical-receipts";
  digest: Hash;
};
export type ContinuationRequest = {
  planDigest: Hash;
  role: Role;
  from: Address;
  to: null;
  chainId: number;
  nonce: number;
  data: Hex;
  value: "0";
  type: "eip1559";
  gas: string;
  gasLimitCap: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  expectedAddress: Address;
  expiresAt: number;
};
export type Approval = { version: 1; action: "deployment" | "activation" | "recovery"; digest: Hash };
type Entry =
  | { state: "awaiting-authorization"; requestDigest: Hash }
  | { state: "submitted" | "pending" | "unknown-outcome" | "failed"; requestDigest: Hash; tx: Hash }
  | { state: "verified"; requestDigest: Hash; tx: Hash; contract: ContractRecord; gasUsed: string; feePaid: string };
type Journal = { version: 1; planDigest: Hash; entries: Entry[] };
const planningAddress: Address = "0x0000000000000000000000000000000000000100";
const ttl = 30 * 60_000;
const margin = (value: bigint) => (value * 120n + 99n) / 100n;
const uint = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9][0-9]{0,77})$/.test(value);
const readJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

function bodyDigest({ digest: _digest, ...body }: Omit<Plan, "digest"> & { digest?: Hash }) {
  return jsonDigest(body);
}

async function canonicalBlock(client: PublicClient, blockNumber?: bigint) {
  const block = await client.getBlock(blockNumber === undefined ? { blockTag: "latest" } : { blockNumber });
  if (block.number === null || !hash(block.hash) || (blockNumber !== undefined && blockNumber !== block.number)) {
    throw new Error("Canonical block is unavailable.");
  }
  return block;
}

async function inspect(context: Context) {
  const { client, environment, rpc, registry, retired } = context;
  const identity = environment === "local" ? await assertLocalNode(client) : await networkIdentity(client);
  if (environment === "qms-testnet" && (rpc !== qmsIdentity.rpc || identity.chainId !== qmsIdentity.chainId ||
      identity.genesisHash !== qmsIdentity.genesisHash)) throw new Error("QMS network identity mismatch.");
  if (environment === "local" && (!/^http:\/\/127\.0\.0\.1:\d+$/.test(rpc) || identity.chainId !== 31337)) {
    throw new Error("Local rehearsal requires loopback Hardhat.");
  }
  const network = environment === "qms-testnet" ? qmsIdentity : {
    ...identity, rpc, name: "Hardhat", genesisSource: "isolated Hardhat genesis block", release: "local-fixture",
  };
  const latest = await canonicalBlock(client);
  const pinned = await canonicalBlock(client, latest.number);
  if (latest.hash !== pinned.hash) throw new Error("RPC returned inconsistent canonical block information.");
  const active = selectActive(registry, network, environment, retired);
  if (active) await verifyDeployment(active, client);
  return { network, latest, activeDeployment: active?.deploymentId ?? null, registryDigest: jsonDigest(registry) };
}

function stepArguments(role: Role, steps: readonly Step[]) {
  if (role !== "DEXRouter") return constructorArguments(role, []);
  return [steps[1].address, steps[0].address];
}

export async function generatePlan(context: Context, deployer?: Address): Promise<Plan> {
  if (deployer && (!isAddress(deployer) || /^0x0{38}/i.test(deployer))) throw new Error("Invalid expected deployer.");
  const { network, latest, activeDeployment, registryDigest } = await inspect(context);
  const sender = deployer?.toLowerCase() as Address | undefined;
  const from = sender ?? planningAddress;
  const { client } = context;
  const [nonce, balance, quotedGasPrice, build, sources] = await Promise.all([
    client.getTransactionCount({ address: from, blockNumber: latest.number }),
    sender ? client.getBalance({ address: from, blockNumber: latest.number }) : Promise.resolve(null),
    client.getGasPrice(), buildProvenance(), sourceFingerprints(),
  ]);
  if (!Number.isSafeInteger(nonce + roles.length) || nonce < 0 || quotedGasPrice <= 0n) throw new Error("Invalid nonce or gas price.");
  if (sender && await client.getTransactionCount({ address: from, blockTag: "pending" }) !== nonce) {
    throw new Error("Expected deployer has unconfirmed transactions.");
  }
  const gasPriceCap = margin(quotedGasPrice);
  const steps: Step[] = [];
  for (const [index, role] of roles.entries()) {
    const roleNonce = nonce + index;
    const address = getCreateAddress({ from, nonce: BigInt(roleNonce) }).toLowerCase() as Address;
    const args = stepArguments(role, steps);
    const { data, evidence } = await reproduceRuntime(role, args, from);
    const estimate = role === "DEXRouter" ? await estimateIsolatedRouter(args, data, from) : await client.estimateGas({
      data: data as Hex, ...(sender ? { account: from } : {}), value: 0n,
    });
    if (!estimate || estimate <= 0n || margin(estimate) > latest.gasLimit) throw new Error(role + ": invalid or missing gas estimate.");
    steps.push({
      role, address, nonce: roleNonce, args, evidence, estimate: String(estimate), gasLimit: String(margin(estimate)),
      estimateSource: role === "DEXRouter" ? "local-rehearsal" : "rpc",
    });
  }
  if ((await canonicalBlock(client, latest.number)).hash !== latest.hash) throw new Error("Plan anchor was reorganized.");
  const estimate = steps.reduce((sum, step) => sum + BigInt(step.estimate), 0n) * quotedGasPrice;
  const cap = steps.reduce((sum, step) => sum + BigInt(step.gasLimit), 0n) * gasPriceCap;
  const createdAt = Date.now();
  const body: Omit<Plan, "digest"> = {
    version: 1, id: randomUUID(), environment: context.environment, network,
    anchor: { number: String(latest.number), hash: latest.hash }, registryDigest, activeDeployment, build, sources,
    createdAt, expiresAt: createdAt + ttl, deployer: sender ?? null, balanceAtAnchor: balance?.toString() ?? null,
    nonce, steps, feeMode: "legacy", quotedGasPrice: String(quotedGasPrice), gasPriceCap: String(gasPriceCap),
    estimatedCost: String(estimate), maxCost: String(cap), requiredBalance: String(cap),
    remainingAtMaxCost: balance === null ? null : String(balance - cap),
    policy: deploymentOnlyPolicy, verification: "independent-runtime-and-canonical-receipts",
  };
  return { ...body, digest: bodyDigest(body) };
}

export function parsePlan(raw: unknown): Plan {
  const plan = raw as Plan;
  if (!plan || plan.version !== 1 || !hash(plan.digest) || bodyDigest(plan) !== plan.digest ||
      !isDeploymentOnlyPolicy(plan.policy) || plan.verification !== "independent-runtime-and-canonical-receipts" ||
      !Number.isSafeInteger(plan.createdAt) || plan.expiresAt !== plan.createdAt + ttl ||
      !Number.isSafeInteger(plan.nonce + roles.length) || plan.nonce < 0 ||
      !hash(plan.anchor?.hash) || !uint(plan.anchor.number) || !hash(plan.registryDigest) ||
      !["local", "qms-testnet"].includes(plan.environment) || plan.feeMode !== "legacy" ||
      !uint(plan.quotedGasPrice) || !uint(plan.gasPriceCap) || BigInt(plan.quotedGasPrice) === 0n ||
      BigInt(plan.gasPriceCap) !== margin(BigInt(plan.quotedGasPrice)) ||
      (plan.deployer !== null && (!isAddress(plan.deployer) || plan.deployer !== plan.deployer.toLowerCase() ||
        /^0x0{38}/.test(plan.deployer))) ||
      !Array.isArray(plan.steps) || plan.steps.length !== roles.length) throw new Error("Invalid deployment plan or digest.");
  let gasTotal = 0n;
  let estimates = 0n;
  for (const [index, step] of plan.steps.entries()) {
    if (step.role !== roles[index] || step.nonce !== plan.nonce + index ||
        step.address !== getCreateAddress({ from: plan.deployer ?? planningAddress, nonce: BigInt(step.nonce) }).toLowerCase() ||
        jsonDigest(step.args) !== jsonDigest(stepArguments(step.role, plan.steps)) ||
        !uint(step.estimate) || BigInt(step.estimate) === 0n || !uint(step.gasLimit) ||
        BigInt(step.gasLimit) !== margin(BigInt(step.estimate)) ||
        step.estimateSource !== (step.role === "DEXRouter" ? "local-rehearsal" : "rpc")) {
      throw new Error("Invalid deployment plan step.");
    }
    gasTotal += BigInt(step.gasLimit);
    estimates += BigInt(step.estimate);
  }
  if (plan.maxCost !== String(gasTotal * BigInt(plan.gasPriceCap)) || plan.requiredBalance !== plan.maxCost ||
      plan.estimatedCost !== String(estimates * BigInt(plan.quotedGasPrice))) throw new Error("Invalid deployment budget.");
  return plan;
}

export function requireApproval(approval: unknown, digest: Hash, action: Approval["action"]) {
  const candidate = approval as Approval;
  if (!candidate || candidate.version !== 1 || candidate.action !== action || candidate.digest !== digest) {
    throw new Error("Explicit " + action + " approval for this digest is required.");
  }
}

function loadJournal(file: string, plan: Plan | ContinuationPlan): Journal {
  if (!existsSync(file)) return { version: 1, planDigest: plan.digest, entries: [] };
  const journal = readJson(file) as Journal;
  if (journal?.version !== 1 || journal.planDigest !== plan.digest || !Array.isArray(journal.entries) ||
      journal.entries.length > plan.steps.length || journal.entries.some((entry, index) =>
        !entry || !hash(entry.requestDigest) || !["awaiting-authorization", "submitted", "pending", "unknown-outcome", "failed", "verified"].includes(entry.state) ||
        (entry.state !== "awaiting-authorization" && !hash(entry.tx)) ||
        (entry.state === "verified" && (!entry.contract || entry.contract.role !== plan.steps[index].role ||
          entry.contract.transactionHash !== entry.tx || !uint(entry.gasUsed) || !uint(entry.feePaid))) ||
        (index < journal.entries.length - 1 && entry.state !== "verified"))) throw new Error("Invalid deployment journal.");
  return journal;
}

function withJournal<T>(file: string, task: () => Promise<T>) {
  const lock = file + ".lock";
  const fd = openSync(lock, "wx", 0o600);
  return task().finally(() => { closeSync(fd); unlinkSync(lock); });
}

async function bindPlan(context: Context, plan: Plan) {
  const current = await inspect(context);
  if (context.environment !== plan.environment || jsonDigest(current.network) !== jsonDigest(plan.network) ||
      current.registryDigest !== plan.registryDigest || current.activeDeployment !== plan.activeDeployment ||
      (await canonicalBlock(context.client, BigInt(plan.anchor.number))).hash !== plan.anchor.hash) {
    throw new Error("Deployment plan network, registry or canonical anchor changed.");
  }
  assertBuild(plan.build, await buildProvenance());
  if (jsonDigest(plan.sources) !== jsonDigest(await sourceFingerprints())) throw new Error("Source fingerprints changed.");
  return current.latest;
}

async function buildRequest(plan: Plan, step: Step) {
  if (!plan.deployer) throw new Error("Indicative plans require a new review with an explicit deployer.");
  const { data, evidence } = await reproduceRuntime(step.role, step.args, plan.deployer);
  if (jsonDigest(evidence) !== jsonDigest(step.evidence)) throw new Error("Reviewed constructor or runtime evidence differs.");
  return {
    planDigest: plan.digest, role: step.role, from: plan.deployer, to: null, chainId: plan.network.chainId,
    nonce: step.nonce, data: data as Hex, value: "0", type: "legacy" as const, gas: step.gasLimit, gasPrice: plan.gasPriceCap,
    expectedAddress: step.address, expiresAt: plan.expiresAt,
  };
}

type Request = Awaited<ReturnType<typeof buildRequest>> | ContinuationRequest;
const walletGasCap = (gas: bigint, tokenContinuation = false) =>
  (gas * (tokenContinuation ? 150n : 125n) + 99n) / 100n;
function releasePlan(raw: unknown) {
  return (raw as Partial<ContinuationPlan> | null)?.kind === "eip1559-continuation"
    ? parseContinuationPlan(raw) : parsePlan(raw);
}
function releaseRequest(plan: Plan | ContinuationPlan, step: Step) {
  return plan.feeMode === "eip1559" ? buildContinuationRequest(plan, step) : buildRequest(plan, step);
}
function bindReleasePlan(context: Context, plan: Plan | ContinuationPlan) {
  return plan.feeMode === "eip1559" ? bindContinuationPlan(context, plan) : bindPlan(context, plan);
}

async function checkedTransaction(client: PublicClient, request: Request, tx: Hash) {
  const transaction = await client.getTransaction({ hash: tx });
  const mismatches = transactionMismatchDetails(tx, request, transaction);
  if (request.type === "eip1559" && transaction.type === "eip1559") {
    const fee = transaction.maxFeePerGas;
    const tip = transaction.maxPriorityFeePerGas;
    const allowed = new Set<string>();
    if (transaction.gas >= BigInt(request.gas) && transaction.gas <= BigInt(request.gasLimitCap)) allowed.add("gas limit");
    if (fee !== undefined && tip !== undefined && fee > 0n && tip >= 0n && tip <= fee) {
      if (fee <= BigInt(request.maxFeePerGas)) allowed.add("maximum fee per gas");
      if (tip <= BigInt(request.maxPriorityFeePerGas)) allowed.add("priority fee per gas");
    }
    const outsideBounds = mismatches.filter((item) => !allowed.has(item.split(":")[0]));
    if (outsideBounds.length) throw new Error("Submitted transaction requires recovery: " + outsideBounds.join("; ") + ".");
    return transaction;
  }
  if (mismatches.length) {
    throw new Error("Submitted transaction differs from the approved request: " + mismatches.join("; ") + ".");
  }
  return transaction;
}

function checkedFee(request: Request, receipt: Awaited<ReturnType<PublicClient["getTransactionReceipt"]>>, transaction: Awaited<ReturnType<PublicClient["getTransaction"]>>) {
  if (receipt.gasUsed > transaction.gas || (request.type === "legacy" ? receipt.effectiveGasPrice !== BigInt(request.gasPrice) : transaction.maxFeePerGas === undefined || receipt.effectiveGasPrice > transaction.maxFeePerGas)) {
    throw new Error("Receipt fee differs from the authorized bounds.");
  }
  return receipt.gasUsed * receipt.effectiveGasPrice;
}

function recoveryDigest({ digest: _digest, ...body }: RecoveryCandidate) {
  return jsonDigest(body);
}

export async function inspectWqmsRecovery(context: Context, rawPlan: unknown, journalFile: string): Promise<RecoveryCandidate> {
  const plan = parsePlan(rawPlan);
  if (context.environment !== "qms-testnet" || plan.environment !== "qms-testnet" ||
      plan.steps[0]?.role !== "WQMS" || !plan.deployer) {
    throw new Error("Only the named QMS WQMS deployment can enter recovery review.");
  }
  const journal = loadJournal(journalFile, plan);
  const entry = journal.entries[0];
  if (!entry || entry.state !== "unknown-outcome" || !entry.tx) {
    throw new Error("The original WQMS journal entry is not an unresolved submitted transaction.");
  }
  const step = plan.steps[0];
  const request = await buildRequest(plan, step);
  if (entry.requestDigest !== jsonDigest(request)) throw new Error("Original approval digest or request journal does not match.");
  await bindPlan(context, plan);

  const { client } = context;
  const [transaction, receipt] = await Promise.all([
    client.getTransaction({ hash: entry.tx }),
    client.getTransactionReceipt({ hash: entry.tx }),
  ]);
  const mismatches = transactionMismatchDetails(entry.tx, request, transaction);
  const mismatchFields = mismatches.map((item) => item.split(":")[0]);
  if (transaction.type !== "eip1559" ||
      mismatchFields.length !== 2 ||
      !mismatchFields.includes("type") ||
      !mismatchFields.includes("gas limit") ||
      transaction.chainId !== plan.network.chainId ||
      !transaction.maxFeePerGas || !transaction.maxPriorityFeePerGas ||
      transaction.maxFeePerGas > BigInt(plan.gasPriceCap) ||
      transaction.maxPriorityFeePerGas > transaction.maxFeePerGas ||
      transaction.gas <= BigInt(step.gasLimit) ||
      transaction.gas * transaction.maxFeePerGas > BigInt(plan.maxCost)) {
    throw new Error("The original transaction has mismatches outside the reviewed EIP-1559 type and gas-limit changes.");
  }
  if (receipt.transactionHash !== entry.tx || receipt.status !== "success" ||
      receipt.contractAddress?.toLowerCase() !== step.address.toLowerCase() ||
      receipt.gasUsed > BigInt(step.gasLimit) ||
      receipt.effectiveGasPrice > transaction.maxFeePerGas ||
      await canonicalBlock(client, receipt.blockNumber).then((block) => block.hash !== receipt.blockHash)) {
    throw new Error("The original WQMS receipt is not successful, canonical, or within the approved execution/fee bounds.");
  }
  const [code, latestCode] = await Promise.all([
    client.getCode({ address: step.address, blockNumber: receipt.blockNumber }),
    client.getCode({ address: step.address }),
  ]);
  if (!code || code !== latestCode || keccak256(code) !== step.evidence.expectedRuntimeHash) {
    throw new Error("The deployed WQMS runtime does not match the reviewed artifact at receipt and latest state.");
  }
  const contract: ContractRecord = {
    role: "WQMS", sourceName: sourceNames.WQMS, address: step.address, deployer: request.from,
    transactionHash: entry.tx, blockNumber: String(receipt.blockNumber), blockHash: receipt.blockHash,
    constructorArguments: step.args, ...step.evidence, observedRuntimeHash: keccak256(code), verification: "matched",
  };
  await verifyContract(client, contract);

  const body: RecoveryCandidateBody = {
    version: 1, originalPlanDigest: plan.digest, originalRequestDigest: entry.requestDigest,
    network: plan.network, deployer: plan.deployer, nonce: step.nonce,
    transaction: {
      hash: entry.tx, type: "eip1559", chainId: transaction.chainId, gas: String(transaction.gas),
      maxFeePerGas: String(transaction.maxFeePerGas), maxPriorityFeePerGas: String(transaction.maxPriorityFeePerGas),
      gasPrice: String(transaction.gasPrice ?? receipt.effectiveGasPrice),
      inputHash: keccak256(transaction.input),
    },
    receipt: {
      status: "success", blockNumber: String(receipt.blockNumber), blockHash: receipt.blockHash,
      gasUsed: String(receipt.gasUsed), effectiveGasPrice: String(receipt.effectiveGasPrice),
      feePaid: String(receipt.gasUsed * receipt.effectiveGasPrice),
      maximumFeeExposure: String(transaction.gas * transaction.maxFeePerGas),
    },
    contract,
  };
  return { ...body, digest: jsonDigest(body) };
}

export async function inspectRouterRecovery(context: Context, raw: unknown, journalFile: string): Promise<RecoveryCandidate> {
  const plan = parseContinuationPlan(raw);
  if (plan.routerRecovery || context.environment !== "qms-testnet") throw new Error("Expected the original Router deployment plan.");
  const journal = loadJournal(journalFile, plan);
  const [factory, entry] = journal.entries;
  if (journal.entries.length !== 2 || factory?.state !== "verified" || !entry ||
      !("tx" in entry) || !["submitted", "pending", "unknown-outcome"].includes(entry.state)) {
    throw new Error("Expected a verified Factory and an unresolved submitted Router hash.");
  }
  const step = plan.steps[1];
  await bindContinuationPlan(context, plan);
  await verifyPrefix(context, plan, journal);
  const request = await buildContinuationRequest(plan, step);
  if (entry.requestDigest !== jsonDigest(request)) throw new Error("The original Router request digest differs from the journal.");
  const { client } = context;
  const [transaction, receipt, factoryTx, runtime] = await Promise.all([
    client.getTransaction({ hash: entry.tx }), client.getTransactionReceipt({ hash: entry.tx }),
    client.getTransaction({ hash: factory.tx }),
    client.getCode({ address: step.address }),
  ]);
  const mismatches = transactionMismatchDetails(entry.tx, request, transaction);
  if (mismatches.length !== 1 || !mismatches[0].startsWith("gas limit:") ||
      transaction.type !== "eip1559" || transaction.gas <= BigInt(request.gasLimitCap) ||
      transaction.maxFeePerGas === undefined || transaction.maxPriorityFeePerGas === undefined ||
      transaction.maxPriorityFeePerGas > transaction.maxFeePerGas || factoryTx.maxFeePerGas === undefined ||
      receipt.gasUsed > BigInt(request.gas) || !runtime ||
      receipt.effectiveGasPrice > transaction.maxFeePerGas ||
      transaction.gas * transaction.maxFeePerGas > BigInt(plan.requiredBalance)) {
    throw new Error("Router transaction differs from the approved request beyond the recoverable gas-limit overage: " + mismatches.join("; "));
  }
  const contract: ContractRecord = {
    role: "DEXRouter", sourceName: sourceNames.DEXRouter, address: step.address, deployer: request.from,
    transactionHash: entry.tx, blockNumber: String(receipt.blockNumber), blockHash: receipt.blockHash,
    constructorArguments: step.args, ...step.evidence, observedRuntimeHash: keccak256(runtime),
    verification: "matched",
  };
  await verifyContract(client, contract);
  await verifyRouterRelationships(client, contract, factory.contract, plan.recovery.candidate.contract);
  const body: RecoveryCandidateBody = {
    version: 1, originalPlanDigest: plan.digest, originalRequestDigest: entry.requestDigest,
    network: plan.network, deployer: request.from, nonce: request.nonce, contract,
    factory: { contract: factory.contract, feePaid: factory.feePaid, maximumFeeExposure: String(factoryTx.gas * factoryTx.maxFeePerGas) },
    transaction: {
      hash: entry.tx, type: "eip1559", chainId: request.chainId, gas: String(transaction.gas),
      maxFeePerGas: String(transaction.maxFeePerGas), maxPriorityFeePerGas: String(transaction.maxPriorityFeePerGas),
      gasPrice: String(transaction.gasPrice ?? receipt.effectiveGasPrice), inputHash: keccak256(transaction.input),
    },
    receipt: {
      status: "success", blockNumber: String(receipt.blockNumber), blockHash: receipt.blockHash,
      gasUsed: String(receipt.gasUsed), effectiveGasPrice: String(receipt.effectiveGasPrice),
      feePaid: String(receipt.gasUsed * receipt.effectiveGasPrice),
      maximumFeeExposure: String(transaction.gas * transaction.maxFeePerGas),
    },
  };
  return { ...body, digest: jsonDigest(body) };
}

async function verifyRouterRelationships(client: PublicClient, router: ContractRecord, factory: ContractRecord, wrapper: ContractRecord) {
  const abi = parseAbi(["function factory() view returns (address)", "function WQMS() view returns (address)"]);
  const [actualFactory, actualWrapper, ...codes] = await Promise.all([
    client.readContract({ address: router.address, abi, functionName: "factory" }),
    client.readContract({ address: router.address, abi, functionName: "WQMS" }),
    ...[router, factory, wrapper].map((contract) => client.getCode({ address: contract.address })),
  ]);
  if (actualFactory.toLowerCase() !== factory.address || actualWrapper.toLowerCase() !== wrapper.address ||
      jsonDigest(router.constructorArguments) !== jsonDigest([factory.address, wrapper.address]) ||
      [router, factory, wrapper].some((contract, index) => !codes[index] || keccak256(codes[index]!) !== contract.expectedRuntimeHash)) {
    throw new Error("Router relationships or current dependency runtime differ from the verified deployment.");
  }
}

export async function approveWqmsRecovery(
  context: Context,
  rawPlan: unknown,
  journalFile: string,
  expectedDigest: Hash,
  approval: unknown,
  recoveryFile: string,
  router = false,
): Promise<RecoveryRecord> {
  const candidate = await (router ? inspectRouterRecovery : inspectWqmsRecovery)(context, rawPlan, journalFile);
  if (candidate.digest !== expectedDigest) throw new Error("The recovery candidate changed; review its new digest.");
  requireApproval(approval, candidate.digest, "recovery");
  if (existsSync(recoveryFile)) throw new Error("A recovery record already exists; resume it rather than replacing it.");
  const recovery: RecoveryRecord = {
    version: 1, candidate, approval: approval as RecoveryRecord["approval"], approvedAt: Date.now(),
  };
  atomicJson(recoveryFile, recovery);
  return recovery;
}

async function verifyRecovery(context: Context, recovery: RecoveryRecord) {
  const { candidate } = recovery;
  if (recovery.version !== 1 || recovery.approval?.version !== 1 || recovery.approval.action !== "recovery" ||
      recovery.approval.digest !== candidate.digest || recoveryDigest(candidate) !== candidate.digest ||
      candidate.version !== 1 || candidate.network.chainId !== qmsIdentity.chainId ||
      candidate.network.genesisHash !== qmsIdentity.genesisHash) {
    throw new Error("The separate recovery approval is invalid or does not bind this candidate.");
  }
  const [transaction, receipt, block, code] = await Promise.all([
    context.client.getTransaction({ hash: candidate.transaction.hash }),
    context.client.getTransactionReceipt({ hash: candidate.transaction.hash }),
    canonicalBlock(context.client, BigInt(candidate.receipt.blockNumber)),
    context.client.getCode({ address: candidate.contract.address, blockNumber: BigInt(candidate.receipt.blockNumber) }),
  ]);
  if (transaction.type !== "eip1559" || transaction.chainId !== candidate.transaction.chainId ||
      transaction.from.toLowerCase() !== candidate.deployer.toLowerCase() || transaction.nonce !== candidate.nonce ||
      transaction.to !== null || transaction.value !== 0n || transaction.gas !== BigInt(candidate.transaction.gas) ||
      transaction.maxFeePerGas !== BigInt(candidate.transaction.maxFeePerGas) ||
      transaction.maxPriorityFeePerGas !== BigInt(candidate.transaction.maxPriorityFeePerGas) ||
      keccak256(transaction.input) !== candidate.transaction.inputHash ||
      receipt.status !== "success" || receipt.blockHash !== candidate.receipt.blockHash ||
      block.hash !== receipt.blockHash || receipt.gasUsed.toString() !== candidate.receipt.gasUsed ||
      receipt.effectiveGasPrice.toString() !== candidate.receipt.effectiveGasPrice ||
      receipt.contractAddress?.toLowerCase() !== candidate.contract.address.toLowerCase() ||
      !code || keccak256(code) !== candidate.contract.expectedRuntimeHash) {
    throw new Error("The recovered transaction, canonical receipt, or runtime changed.");
  }
  await verifyContract(context.client, candidate.contract);
}

function continuationPlanDigest({ digest: _digest, ...body }: ContinuationPlan) {
  return jsonDigest(body);
}

export async function generateContinuationPlan(
  context: Context,
  recovery: RecoveryRecord,
  routerRecovery?: RecoveryRecord,
): Promise<ContinuationPlan> {
  await verifyRecovery(context, recovery);
  const { candidate } = recovery;
  if (routerRecovery) await verifyRouterRecovery(context, recovery, routerRecovery);
  const quote = await quoteContinuation(context, candidate, routerRecovery?.candidate);
  const body: Omit<ContinuationPlan, "digest"> = {
    ...quote,
    version: 1, kind: "eip1559-continuation", originalPlanDigest: routerRecovery?.candidate.originalPlanDigest ?? candidate.originalPlanDigest,
    recovery, ...(routerRecovery ? { routerRecovery } : {}),
    build: await buildProvenance(), sources: await sourceFingerprints(),
    feeMode: "eip1559", policy: deploymentOnlyPolicy,
    verification: "independent-runtime-and-canonical-receipts",
  };
  return { ...body, digest: jsonDigest(body) };
}

async function verifyRouterRecovery(context: Context, wrapper: RecoveryRecord, router: RecoveryRecord) {
  const factory = router.candidate.factory;
  if (!factory || router.candidate.contract.role !== "DEXRouter" || factory.contract.role !== "DEXFactory" ||
      router.candidate.deployer !== wrapper.candidate.deployer || factory.contract.deployer !== wrapper.candidate.deployer ||
      !uint(factory.feePaid) || !uint(factory.maximumFeeExposure)) throw new Error("Invalid Router recovery prefix.");
  await verifyRecovery(context, router);
  await verifyContract(context.client, factory.contract);
  await verifyRouterRelationships(context.client, router.candidate.contract, factory.contract, wrapper.candidate.contract);
}

function recoveredCost(wrapper: RecoveryCandidate, router: RecoveryCandidate | undefined, kind: "feePaid" | "maximumFeeExposure") {
  return BigInt(wrapper.receipt[kind]) + (router?.factory
    ? BigInt(router.receipt[kind]) + BigInt(router.factory[kind]) : 0n);
}

export async function quoteContinuation(context: Context, candidate: RecoveryCandidate, router?: RecoveryCandidate) {
  const inspected = await inspect(context);
  const { client } = context;
  const [nonce, pendingNonce, balance, rawPriority] = await Promise.all([
    client.getTransactionCount({ address: candidate.deployer, blockNumber: inspected.latest.number }),
    client.getTransactionCount({ address: candidate.deployer, blockTag: "pending" }),
    client.getBalance({ address: candidate.deployer, blockNumber: inspected.latest.number }),
    client.request({ method: "eth_maxPriorityFeePerGas" }, { retryCount: 0, dedupe: false }),
  ]);
  if (typeof rawPriority !== "string" || !/^0x[1-9a-f][0-9a-f]*$/i.test(rawPriority)) {
    throw new Error("QMS RPC did not return a valid EIP-1559 priority fee quote.");
  }
  const quotedPriorityFeePerGas = BigInt(rawPriority);
  const quotedBaseFeePerGas = inspected.latest.baseFeePerGas;
  if (quotedBaseFeePerGas === null || quotedPriorityFeePerGas <= 0n ||
      nonce !== pendingNonce || nonce !== (router ?? candidate).nonce + 1) {
    throw new Error("A stable EIP-1559 fee quote or the expected remaining deployment nonce is unavailable.");
  }
  const maxPriorityFeePerGasCap = margin(quotedPriorityFeePerGas);
  const maxFeePerGasCap = [margin(quotedBaseFeePerGas + quotedPriorityFeePerGas),
    quotedBaseFeePerGas + maxPriorityFeePerGasCap].reduce((a, b) => a > b ? a : b);
  const planNonce = nonce;
  const stepRoles = roles.slice(router ? 3 : 1);
  const steps: Step[] = [];
  for (const [index, role] of stepRoles.entries()) {
    const stepNonce = planNonce + index;
    const address = getCreateAddress({ from: candidate.deployer, nonce: BigInt(stepNonce) }).toLowerCase() as Address;
    const args = role === "DEXRouter"
      ? [steps[0].address, candidate.contract.address]
      : constructorArguments(role, []);
    const { data, evidence } = await reproduceRuntime(role, args, candidate.deployer);
    const estimate = role === "DEXRouter"
      ? await estimateIsolatedRouter(args, data, candidate.deployer)
      : await client.estimateGas({ account: candidate.deployer, data: data as Hex, value: 0n });
    const existing = await client.getCode({ address });
    if (!estimate || estimate <= 0n || walletGasCap(margin(estimate), Boolean(router)) > inspected.latest.gasLimit ||
        (existing && existing !== "0x")) throw new Error(`${role}: invalid gas estimate or occupied CREATE address.`);
    steps.push({
      role, address, nonce: stepNonce, args, evidence, estimate: String(estimate),
      gasLimit: String(margin(estimate)), estimateSource: role === "DEXRouter" ? "local-rehearsal" : "rpc",
    });
  }
  const remainingCap = steps.reduce((sum, step) => sum + walletGasCap(BigInt(step.gasLimit), Boolean(router)), 0n) * maxFeePerGasCap;
  const maxCost = recoveredCost(candidate, router, "maximumFeeExposure") + remainingCap;
  if (balance < remainingCap) throw new Error("The deployer balance cannot cover the remaining EIP-1559 fee cap.");
  const quotedExecutionPrice = quotedBaseFeePerGas + quotedPriorityFeePerGas;
  const estimatedCost = recoveredCost(candidate, router, "feePaid") +
    steps.reduce((sum, step) => sum + BigInt(step.estimate), 0n) * quotedExecutionPrice;
  if ((await canonicalBlock(client, inspected.latest.number)).hash !== inspected.latest.hash) {
    throw new Error("Continuation plan anchor was reorganized.");
  }
  const createdAt = Date.now();
  return {
    environment: context.environment, network: inspected.network,
    anchor: { number: String(inspected.latest.number), hash: inspected.latest.hash },
    registryDigest: inspected.registryDigest, activeDeployment: inspected.activeDeployment,
    createdAt, expiresAt: createdAt + ttl,
    deployer: candidate.deployer, nonce: planNonce, balanceAtAnchor: String(balance), steps,
    quotedBaseFeePerGas: String(quotedBaseFeePerGas), quotedPriorityFeePerGas: String(quotedPriorityFeePerGas),
    maxFeePerGasCap: String(maxFeePerGasCap), maxPriorityFeePerGasCap: String(maxPriorityFeePerGasCap),
    estimatedCost: String(estimatedCost), maxCost: String(maxCost), requiredBalance: String(remainingCap),
    remainingAtMaxCost: String(balance - remainingCap),
  };
}

export function parseContinuationPlan(raw: unknown): ContinuationPlan {
  const plan = raw as ContinuationPlan;
  if (!plan || plan.version !== 1 || plan.kind !== "eip1559-continuation" || !hash(plan.digest) ||
      continuationPlanDigest(plan) !== plan.digest || !hash(plan.originalPlanDigest) ||
      plan.environment !== "qms-testnet" || plan.network.chainId !== qmsIdentity.chainId ||
      plan.network.genesisHash !== qmsIdentity.genesisHash || !hash(plan.anchor.hash) ||
      !uint(plan.anchor.number) || !hash(plan.registryDigest) || !isAddress(plan.deployer) ||
      !plan.recovery || plan.recovery.approval?.action !== "recovery" ||
      plan.recovery.candidate.digest !== plan.recovery.approval.digest ||
      (plan.routerRecovery?.candidate.originalPlanDigest ?? plan.recovery.candidate.originalPlanDigest) !== plan.originalPlanDigest ||
      (plan.routerRecovery && (!plan.routerRecovery.candidate.factory || plan.routerRecovery.candidate.digest !== plan.routerRecovery.approval?.digest)) ||
      plan.recovery.candidate.deployer !== plan.deployer ||
      !Number.isSafeInteger(plan.createdAt) || plan.expiresAt !== plan.createdAt + ttl ||
      !Number.isSafeInteger(plan.nonce) || plan.nonce < 0 ||
      !uint(plan.balanceAtAnchor) || !uint(plan.quotedBaseFeePerGas) || !uint(plan.quotedPriorityFeePerGas) ||
      !uint(plan.maxFeePerGasCap) || !uint(plan.maxPriorityFeePerGasCap) ||
      BigInt(plan.maxPriorityFeePerGasCap) > BigInt(plan.maxFeePerGasCap) ||
      !uint(plan.estimatedCost) || !uint(plan.maxCost) || !uint(plan.requiredBalance) ||
      !uint(plan.remainingAtMaxCost) || plan.feeMode !== "eip1559" ||
      !isDeploymentOnlyPolicy(plan.policy) ||
      !Array.isArray(plan.steps) || plan.steps.length !== roles.length - (plan.routerRecovery ? 3 : 1)) {
    throw new Error("Invalid EIP-1559 continuation plan or recovery approval.");
  }
  let remainingGasCap = 0n;
  let estimates = 0n;
  for (const [index, step] of plan.steps.entries()) {
    const role = roles[index + (plan.routerRecovery ? 3 : 1)];
    const args = role === "DEXRouter"
      ? [plan.steps[0].address, plan.recovery.candidate.contract.address]
      : constructorArguments(role, []);
    if (step.role !== role || step.nonce !== plan.nonce + index ||
        step.address !== getCreateAddress({ from: plan.deployer, nonce: BigInt(step.nonce) }).toLowerCase() ||
        jsonDigest(step.args) !== jsonDigest(args) || !uint(step.estimate) || BigInt(step.estimate) === 0n ||
        !uint(step.gasLimit) || BigInt(step.gasLimit) !== margin(BigInt(step.estimate)) ||
        step.estimateSource !== (role === "DEXRouter" ? "local-rehearsal" : "rpc") ||
        !hash(step.evidence.initCodeHash) || !hash(step.evidence.expectedRuntimeHash)) {
      throw new Error("Invalid EIP-1559 continuation step.");
    }
    remainingGasCap += walletGasCap(BigInt(step.gasLimit), Boolean(plan.routerRecovery)) * BigInt(plan.maxFeePerGasCap);
    estimates += BigInt(step.estimate);
  }
  const expectedMaxCost = recoveredCost(plan.recovery.candidate, plan.routerRecovery?.candidate, "maximumFeeExposure") + remainingGasCap;
  const expectedEstimatedCost = recoveredCost(plan.recovery.candidate, plan.routerRecovery?.candidate, "feePaid") +
    estimates * (BigInt(plan.quotedBaseFeePerGas) + BigInt(plan.quotedPriorityFeePerGas));
  if (plan.requiredBalance !== String(remainingGasCap) ||
      plan.maxCost !== String(expectedMaxCost) || plan.estimatedCost !== String(expectedEstimatedCost) ||
      plan.remainingAtMaxCost !== String(BigInt(plan.balanceAtAnchor) - remainingGasCap)) {
    throw new Error("Continuation plan fee accounting is inconsistent.");
  }
  return plan;
}

async function buildContinuationRequest(plan: ContinuationPlan, step: Step): Promise<ContinuationRequest> {
  const { data, evidence } = await reproduceRuntime(step.role, step.args, plan.deployer);
  if (jsonDigest(evidence) !== jsonDigest(step.evidence)) throw new Error("Continuation constructor/runtime evidence changed.");
  return {
    planDigest: plan.digest, role: step.role, from: plan.deployer, to: null,
    chainId: plan.network.chainId, nonce: step.nonce, data: data as Hex, value: "0",
    type: "eip1559", gas: step.gasLimit, gasLimitCap: String(walletGasCap(BigInt(step.gasLimit), Boolean(plan.routerRecovery))), maxFeePerGas: plan.maxFeePerGasCap,
    maxPriorityFeePerGas: plan.maxPriorityFeePerGasCap, expectedAddress: step.address, expiresAt: plan.expiresAt,
  };
}

async function bindContinuationPlan(context: Context, plan: ContinuationPlan) {
  const current = await inspect(context);
  if (current.network.chainId !== plan.network.chainId ||
      current.network.genesisHash !== plan.network.genesisHash ||
      current.registryDigest !== plan.registryDigest || current.activeDeployment !== plan.activeDeployment ||
      (await canonicalBlock(context.client, BigInt(plan.anchor.number))).hash !== plan.anchor.hash) {
    throw new Error("Continuation plan network, registry or canonical anchor changed.");
  }
  assertBuild(plan.build, await buildProvenance());
  if (jsonDigest(plan.sources) !== jsonDigest(await sourceFingerprints())) {
    throw new Error("Continuation plan source fingerprints changed.");
  }
  await verifyRecovery(context, plan.recovery);
  if (plan.routerRecovery) await verifyRouterRecovery(context, plan.recovery, plan.routerRecovery);
  return current.latest;
}

async function verifyPrefix(context: Context, plan: Plan | ContinuationPlan, journal: Journal) {
  for (const [index, entry] of journal.entries.entries()) {
    if (entry.state !== "verified") break;
    const step = plan.steps[index];
    const request = await releaseRequest(plan, step);
    if (entry.requestDigest !== jsonDigest(request) || entry.contract.address !== step.address ||
        entry.contract.deployer !== plan.deployer || jsonDigest(entry.contract.constructorArguments) !== jsonDigest(step.args)) {
      throw new Error("Journal dependency differs from the approved plan.");
    }
    await verifyContract(context.client, entry.contract);
    const [transaction, receipt, code] = await Promise.all([
      checkedTransaction(context.client, request, entry.tx),
      context.client.getTransactionReceipt({ hash: entry.tx }),
      context.client.getCode({ address: step.address }),
    ]);
    if (receipt.blockHash !== entry.contract.blockHash || String(checkedFee(request, receipt, transaction)) !== entry.feePaid ||
        String(receipt.gasUsed) !== entry.gasUsed) throw new Error("Verified receipt accounting changed.");
    if (!code || keccak256(code) !== step.evidence.expectedRuntimeHash) throw new Error("Verified dependency runtime changed.");
  }
}

export async function prepareRequest(context: Context, raw: unknown, approval: unknown, file: string, signer: Address) {
  const plan = releasePlan(raw);
  requireApproval(approval, plan.digest, "deployment");
  if (Date.now() < plan.createdAt || Date.now() >= plan.expiresAt) throw new Error("Deployment plan expired or is not yet valid.");
  if (!plan.deployer || signer?.toLowerCase() !== plan.deployer) throw new Error("Unexpected signer or indicative plan.");
  return withJournal(file, async () => {
    const journal = loadJournal(file, plan);
    if (journal.entries.some((entry) => entry.state !== "verified")) throw new Error("Unresolved deployment request. Reconcile before proceeding.");
    const index = journal.entries.length;
    const step = plan.steps[index];
    if (!step) throw new Error("All deployment roles are already verified.");
    const latest = await bindReleasePlan(context, plan);
    await verifyPrefix(context, plan, journal);
    const request = await releaseRequest(plan, step);
    const { client } = context;
    const [nonce, confirmedNonce, balance, price, estimate, existing] = await Promise.all([
      client.getTransactionCount({ address: signer, blockTag: "pending" }),
      client.getTransactionCount({ address: signer, blockTag: "latest" }),
      client.getBalance({ address: signer }), client.getGasPrice(),
      client.estimateGas({ account: signer, data: request.data, value: 0n }),
      client.getCode({ address: step.address }),
    ]);
    if (nonce !== step.nonce || confirmedNonce !== step.nonce || (existing && existing !== "0x")) throw new Error("Creation nonce or address changed.");
    const feeCap = BigInt(request.type === "eip1559" ? request.maxFeePerGas : request.gasPrice);
    const currentMinimum = request.type === "eip1559"
      ? (latest.baseFeePerGas ?? feeCap) + BigInt(request.maxPriorityFeePerGas) : price;
    if (currentMinimum > feeCap || estimate > BigInt(request.gas) ||
        BigInt(request.type === "eip1559" ? request.gasLimitCap : request.gas) > latest.gasLimit ||
        (latest.baseFeePerGas ?? 0n) > feeCap) {
      throw new Error("Current transaction exceeds an approved gas or fee cap.");
    }
    const remainingCap = plan.steps.slice(index).reduce((sum, item) => sum + (request.type === "eip1559" ? walletGasCap(BigInt(item.gasLimit), plan.feeMode === "eip1559" && Boolean(plan.routerRecovery)) : BigInt(item.gasLimit)), 0n) * feeCap;
    if (balance < remainingCap) throw new Error("Insufficient expected-deployer balance for the remaining cap.");
    if (Date.now() >= plan.expiresAt) throw new Error("Deployment plan expired during revalidation.");
    journal.entries.push({ state: "awaiting-authorization", requestDigest: jsonDigest(request) });
    atomicJson(file, journal, existsSync(file));
    return request;
  });
}

export async function cancelUnsubmittedRequest(
  context: Context,
  raw: unknown,
  approval: unknown,
  file: string,
  signer: Address,
) {
  const plan = releasePlan(raw);
  requireApproval(approval, plan.digest, "deployment");
  if (!plan.deployer || signer?.toLowerCase() !== plan.deployer) throw new Error("Unexpected signer or indicative plan.");
  return withJournal(file, async () => {
    const journal = loadJournal(file, plan);
    const index = journal.entries.length - 1;
    const entry = journal.entries[index];
    if (!entry || entry.state !== "awaiting-authorization") {
      throw new Error("Only an unsubmitted wallet authorization can be cancelled.");
    }
    await bindReleasePlan(context, plan);
    await verifyPrefix(context, plan, journal);
    const step = plan.steps[index];
    const [pendingNonce, confirmedNonce, existing] = await Promise.all([
      context.client.getTransactionCount({ address: signer, blockTag: "pending" }),
      context.client.getTransactionCount({ address: signer, blockTag: "latest" }),
      context.client.getCode({ address: step.address }),
    ]);
    if (pendingNonce !== step.nonce || confirmedNonce !== step.nonce ||
        (existing && existing !== "0x")) {
      throw new Error("The unsubmitted request can no longer be safely cancelled; reconcile the original transaction.");
    }
    journal.entries.pop();
    atomicJson(file, journal, true);
    return { cancelled: true, role: step.role };
  });
}

export async function reconcile(context: Context, raw: unknown, file: string, txHash?: Hash, persistOnly = false) {
  const plan = releasePlan(raw);
  return withJournal(file, async () => {
    const journal = loadJournal(file, plan);
    const index = journal.entries.length - 1;
    const entry = journal.entries[index];
    const step = plan.steps[index];
    if (!entry || entry.state === "failed" || entry.state === "verified") throw new Error("No unresolved deployment request.");
    const tx = entry.state === "awaiting-authorization" ? txHash : entry.tx;
    if (!hash(tx) || (txHash && tx !== txHash)) throw new Error("Supply the original submitted hash; replacements require manual review.");
    const update = <T extends Entry>(replacement: T) => {
      journal.entries[index] = replacement;
      atomicJson(file, journal, true);
      return replacement;
    };
    const trace = { tx, requestDigest: entry.requestDigest };
    update({ ...trace, state: "submitted" });
    if (persistOnly) return journal.entries[index];
    try {
      await bindReleasePlan(context, plan);
      await verifyPrefix(context, plan, journal);
      const request = await releaseRequest(plan, step);
      if (entry.requestDigest !== jsonDigest(request)) throw new Error("Deployment request does not match the journal.");
      const { client } = context;
      const transaction = await checkedTransaction(client, request, tx);
      if (transaction.blockNumber === null) return update({ ...trace, state: "pending" });
      const receipt = await client.getTransactionReceipt({ hash: tx });
      if ((await canonicalBlock(client, receipt.blockNumber)).hash !== receipt.blockHash || receipt.transactionHash !== tx ||
          receipt.blockHash !== transaction.blockHash) throw new Error("Deployment receipt is noncanonical.");
      if (receipt.status !== "success") return update({ ...trace, state: "failed" });
      if (receipt.contractAddress?.toLowerCase() !== step.address.toLowerCase()) {
        throw new Error("Receipt contract address differs from the approved CREATE address.");
      }
      const feePaid = checkedFee(request, receipt, transaction);
      const code = await client.getCode({ address: step.address, blockNumber: receipt.blockNumber });
      if (!code) throw new Error("Creation runtime missing.");
      const contract: ContractRecord = {
        role: step.role, sourceName: sourceNames[step.role], address: step.address, deployer: request.from,
        constructorArguments: step.args, transactionHash: tx, blockNumber: String(receipt.blockNumber), blockHash: receipt.blockHash,
        ...step.evidence, observedRuntimeHash: keccak256(code), verification: "matched",
      };
      await verifyContract(client, contract);
      return update({ ...trace, state: "verified", contract, gasUsed: String(receipt.gasUsed), feePaid: String(feePaid) });
    } catch (error) {
      update({ ...trace, state: "unknown-outcome" });
      throw error;
    }
  });
}

export async function reconcileRelease(context: Context, raw: unknown, file: string) {
  const plan = releasePlan(raw);
  return withJournal(file, async () => {
    const journal = loadJournal(file, plan);
    await bindReleasePlan(context, plan);
    if (journal.entries.length !== plan.steps.length || !journal.entries.every((entry) => entry.state === "verified")) {
      throw new Error("All five creation transactions must be verified.");
    }
    await verifyPrefix(context, plan, journal);
    const contracts = journal.entries.map((entry) => entry.contract);
    if (plan.feeMode === "eip1559") {
      if (plan.routerRecovery) contracts.unshift(plan.routerRecovery.candidate.factory!.contract, plan.routerRecovery.candidate.contract);
      contracts.unshift(plan.recovery.candidate.contract);
    }
    const [wrapper, factory, , testUSDC, testUSDT] = contracts;
    const local = context.environment === "local";
    const finalized = await context.client.getBlock({ blockTag: local ? "latest" : "finalized" });
    const lastDeploymentBlock = contracts.reduce((latest, entry) => {
      const number = BigInt(entry.blockNumber);
      return number > latest ? number : latest;
    }, 0n);
    if (finalized.number === null || finalized.number < lastDeploymentBlock || !hash(finalized.hash)) {
      throw new Error("Deployment finality is incomplete. Recheck the record after the last creation block finalizes.");
    }
    const confirmation = await canonicalBlock(context.client, lastDeploymentBlock);
    const record = sealRecord({
      schemaVersion: 1, environment: context.environment, status: "verified", liquidityPolicy: deploymentOnlyPolicy,
      deploymentId: (local ? "local-" : "testnet-") + plan.digest.slice(2),
      network: plan.network, build: plan.build, contracts,
      relationships: { wrapper: wrapper.address, factory: factory.address, testUSDC: testUSDC.address, testUSDT: testUSDT.address },
      confirmation: { kind: local ? "local-confirmed" : "finalized", blockNumber: String(confirmation.number), blockHash: confirmation.hash },
    });
    return verifyDeployment(record, context.client);
  });
}

export async function prepareActivation(context: Context, record: DeploymentRecord, approval: unknown) {
  if (context.environment === "qms-testnet") {
    throw new Error("Use scripts/activation.ts for QMS Testnet 2. That path verifies finalized wallet evidence and binds the production review to explicit activation approval.");
  }
  requireApproval(approval, record.digest, "activation");
  if (record.status !== "verified" || record.environment !== context.environment) throw new Error("Ineligible activation record.");
  const { network } = await inspect(context);
  const registry = context.registry as { schemaVersion: 1; records: unknown[]; active: {chainId: number; genesisHash: string; deploymentId: string}[]; historical: string[] };
  const verified = await verifyDeployment(record, context.client);
  if (registry.records.some((item) => (item as DeploymentRecord).deploymentId === verified.deploymentId)) {
    throw new Error("Deployment identifier already exists.");
  }
  const candidate = {
    ...registry, records: [...registry.records, verified],
    active: [...registry.active.filter((pointer) => pointer.chainId !== network.chainId || pointer.genesisHash !== network.genesisHash),
      { chainId: network.chainId, genesisHash: network.genesisHash, deploymentId: verified.deploymentId }],
  };
  selectActive(candidate, network, context.environment, context.retired);
  return candidate;
}
