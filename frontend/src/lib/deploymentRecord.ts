import { isAddress, keccak256, toHex, type Address, type Hash } from "viem";
import { parseExternalAdmission, type ExternalAdmission } from "./externalAssets";

export const roles = ["WQMS", "DEXFactory", "DEXRouter", "TestUSDC", "TestUSDT"] as const;
export type Role = typeof roles[number];
export const sourceNames: Record<Role, string> = {
  WQMS: "contracts/WQMS.sol:WQMS",
  DEXFactory: "contracts/DEXFactory.sol:DEXFactory",
  DEXRouter: "contracts/DEXRouter.sol:DEXRouter",
  TestUSDC: "contracts/MockERC20.sol:MockERC20",
  TestUSDT: "contracts/MockERC20.sol:MockERC20",
};

export const qmsIdentity = {
  chainId: 19480,
  name: "QMS Testnet 2",
  genesisHash: "0xd6cc3645464c52b28689279443579352b41211474f0ed14b1fb9115b341cc8dc",
  genesisSource: "https://raw.githubusercontent.com/qmsfinance/qms-testnet/main/metadata/el_genesis_block_hash.txt",
  release: "QMS Testnet 2",
  rpc: "https://rpc.testnet.qms.finance",
} as const;

export type BuildProvenance = {
  sourceRevision: string;
  dirty: boolean;
  compilerInputHash: Hash;
  lockfileHash: Hash;
  compiler: {
    buildId: string;
    version: string;
    longVersion: string;
    optimizerEnabled: boolean;
    optimizerRuns: number;
    evmVersion: string;
    metadata: Record<string, unknown>;
  };
  toolchain: { node: string; hardhat: string; ethers: string; viem: string };
};

export type ContractRecord = {
  role: Role;
  sourceName: string;
  address: Address;
  transactionHash: Hash;
  blockNumber: string;
  blockHash: Hash;
  deployer: Address;
  constructorArguments: string[];
  abiHash: Hash;
  creationHash: Hash;
  initCodeHash: Hash;
  runtimeTemplateHash: Hash;
  expectedRuntimeHash: Hash;
  observedRuntimeHash: Hash;
  verification: "matched";
  linkedLibraries: Record<string, Address>;
  immutables: { id: string; offset: number; length: number; bytes: string }[];
};

export const deploymentOnlyPolicy = { seeding: "disabled", nativeBudget: "0" } as const;

export function isDeploymentOnlyPolicy(value: unknown): value is typeof deploymentOnlyPolicy {
  return object(value) && Object.keys(value).length === 2 &&
    value.seeding === deploymentOnlyPolicy.seeding && value.nativeBudget === deploymentOnlyPolicy.nativeBudget;
}

export type DeploymentRecord = {
  schemaVersion: 1;
  externalAdmission?: ExternalAdmission;
  liquidityPolicy?: typeof deploymentOnlyPolicy;
  deploymentId: string;
  environment: "local" | "qms-testnet";
  status: "historical" | "candidate" | "verified";
  network: { name: string; chainId: number; genesisHash: Hash; genesisSource: string; release: string };
  build: BuildProvenance;
  contracts: ContractRecord[];
  relationships: { factory: Address; wrapper: Address; testUSDC: Address; testUSDT: Address };
  confirmation: { kind: "local-confirmed" | "included" | "finalized"; blockNumber: string; blockHash: Hash };
  digest: Hash;
};

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  if (value === null || typeof value === "boolean" || typeof value === "string" ||
      (typeof value === "number" && Number.isSafeInteger(value))) return JSON.stringify(value);
  throw new Error("Invalid canonical JSON value. Encode large integers as decimal strings.");
}

export const jsonDigest = (value: unknown) => keccak256(toHex(canonicalJson(value)));
export function recordDigest({ digest: _digest, ...record }: Omit<DeploymentRecord, "digest"> & { digest?: Hash }): Hash {
  return jsonDigest(record);
}

const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const nonempty = (v: unknown): v is string => typeof v === "string" && v.trim() === v && v.length > 0;
const uint = (v: unknown): v is string => typeof v === "string" && /^(?:0|[1-9][0-9]{0,77})$/.test(v) && BigInt(v) < 2n ** 256n;
const number = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
export const hash = (v: unknown): v is Hash => typeof v === "string" && /^0x[0-9a-f]{64}$/.test(v) && !/^0x0+$/.test(v);
const address = (v: unknown): v is Address => typeof v === "string" && v === v.toLowerCase() && isAddress(v) &&
  !/^0x(?:0{38}[0-9a-f]{2}|([0-9a-f])\1{39})$/.test(v);

function isBuild(v: unknown): v is BuildProvenance {
  if (!object(v) || typeof v.sourceRevision !== "string" || !/^[0-9a-f]{40,64}$/.test(v.sourceRevision) ||
      typeof v.dirty !== "boolean" || !hash(v.compilerInputHash) || !hash(v.lockfileHash) ||
      !object(v.compiler) || !object(v.toolchain)) return false;
  const c = v.compiler;
  return nonempty(c.buildId) && nonempty(c.version) && nonempty(c.longVersion) && nonempty(c.evmVersion) &&
    typeof c.optimizerEnabled === "boolean" && number(c.optimizerRuns) && object(c.metadata) &&
    ["node", "hardhat", "ethers", "viem"].every((key) => nonempty((v.toolchain as Record<string, unknown>)[key]));
}

function isContract(v: unknown): v is ContractRecord {
  if (!object(v) || !roles.some((role) => role === v.role && sourceNames[role] === v.sourceName)) return false;
  return address(v.address) && address(v.deployer) && hash(v.transactionHash) && hash(v.blockHash) && uint(v.blockNumber) &&
    BigInt(v.blockNumber) > 0n && Array.isArray(v.constructorArguments) && v.constructorArguments.every(nonempty) &&
    hash(v.abiHash) && hash(v.creationHash) && hash(v.initCodeHash) && hash(v.runtimeTemplateHash) &&
    hash(v.expectedRuntimeHash) && v.expectedRuntimeHash === v.observedRuntimeHash && v.verification === "matched" &&
    object(v.linkedLibraries) && Object.keys(v.linkedLibraries).length === 0 &&
    Array.isArray(v.immutables) && v.immutables.every((m) => object(m) && uint(m.id) && number(m.offset) &&
      number(m.length) && m.length > 0 && typeof m.bytes === "string" && /^0x(?:[a-f0-9]{2})+$/.test(m.bytes) && m.bytes.length === 2 + m.length * 2);
}

export function parseDeploymentRecord(value: unknown): DeploymentRecord {
  if (!object(value) || value.schemaVersion !== 1 ||
      !nonempty(value.deploymentId) || !/^[a-z0-9-]+$/.test(value.deploymentId) ||
      (value.environment !== "local" && value.environment !== "qms-testnet") ||
      (value.status !== "historical" && value.status !== "candidate" && value.status !== "verified") ||
      !object(value.network) || !number(value.network.chainId) || value.network.chainId === 0 ||
      !hash(value.network.genesisHash) || !nonempty(value.network.genesisSource) ||
      !nonempty(value.network.name) || !nonempty(value.network.release) || !isBuild(value.build) ||
      !Array.isArray(value.contracts) || value.contracts.length !== roles.length ||
      !value.contracts.every(isContract) || !object(value.relationships) || !object(value.confirmation) ||
      !hash(value.digest)) throw new Error("Malformed or unsupported deployment record.");
  const { network, confirmation, relationships, contracts } = value;
  const boundedIssuance = isDeploymentOnlyPolicy(value.liquidityPolicy);
  // Preserve parsing of old records for history. Selection requires the new policy.
  if (value.liquidityPolicy !== undefined && !boundedIssuance) throw new Error("Unsupported deployment liquidity policy.");
  if (!uint(confirmation.blockNumber) || !hash(confirmation.blockHash) ||
      (value.environment === "local" && (network.chainId !== 31337 || confirmation.kind !== "local-confirmed")) ||
      (value.environment === "qms-testnet" && (network.chainId === 31337 ||
        (confirmation.kind !== "included" && confirmation.kind !== "finalized") ||
        (value.status === "verified" && confirmation.kind !== "finalized")))) throw new Error("Invalid deployment confirmation.");
  if ([new Set(contracts.map((c) => c.role)), new Set(contracts.map((c) => c.address)),
    new Set(contracts.map((c) => c.transactionHash))].some((values) => values.size !== roles.length) ||
      contracts.some((c) => BigInt(c.blockNumber) > BigInt(String(confirmation.blockNumber)))) {
    throw new Error("Invalid or duplicate contract identities.");
  }
  const find = (role: Role) => contracts.find((c) => c.role === role);
  const router = find("DEXRouter");
  if (!router || router.constructorArguments.length !== 2 ||
      relationships.factory !== find("DEXFactory")?.address || relationships.wrapper !== find("WQMS")?.address ||
      relationships.testUSDC !== find("TestUSDC")?.address || relationships.testUSDT !== find("TestUSDT")?.address ||
      router.constructorArguments[0] !== relationships.factory || router.constructorArguments[1] !== relationships.wrapper ||
      contracts.some(({ role, constructorArguments: args }) => {
        if (role === "DEXRouter") return false;
        if (role === "WQMS" || role === "DEXFactory") return args.length !== 0;
        const symbol = role === "TestUSDC" ? "tUSDC" : "tUSDT";
        if (args[0] !== `Test ${symbol.slice(1)}` || args[1] !== symbol) return true;
        if (!boundedIssuance) return args.length !== 4 || !uint(args[2]) || !uint(args[3]) || args[3] === "0";
        return args.length !== 5 || !uint(args[2]) || !uint(args[3]) || !uint(args[4]) ||
          args[2] !== args[3] || args[4] === "0" ||
          BigInt(args[3]) < BigInt(args[4]) || BigInt(args[3]) % BigInt(args[4]) !== 0n;
      })) throw new Error("Constructor arguments or relationships do not match the deployment.");
  const record = value as DeploymentRecord;
  if (record.externalAdmission !== undefined) {
    if (record.environment !== "qms-testnet" || network.chainId !== qmsIdentity.chainId || network.genesisHash !== qmsIdentity.genesisHash) {
      throw new Error("External admission belongs to a different network.");
    }
    parseExternalAdmission(record.externalAdmission, contracts.map(({ address }) => address));
  }
  if (record.digest !== recordDigest(record)) throw new Error("Deployment record digest mismatch.");
  return record;
}

export function selectActive(
  registry: unknown, network: { chainId: number; genesisHash: string }, environment: DeploymentRecord["environment"],
  historicalAddresses: readonly string[] = [],
) {
  if (!object(registry) || registry.schemaVersion !== 1 || !Array.isArray(registry.records) ||
      !Array.isArray(registry.active) || !Array.isArray(registry.historical) ||
      !registry.historical.every(nonempty)) throw new Error("Malformed deployment registry.");
  const records = registry.records.map(parseDeploymentRecord);
  if (new Set(records.map((record) => record.deploymentId)).size !== records.length) throw new Error("Duplicate deployment identifier.");
  const selections = new Set<string>();
  let selected: DeploymentRecord | undefined;
  for (const pointer of registry.active) {
    if (!object(pointer) || !number(pointer.chainId) || !hash(pointer.genesisHash) ||
        !nonempty(pointer.deploymentId)) throw new Error("Malformed active deployment selection.");
    const key = `${pointer.chainId}/${pointer.genesisHash}`;
    if (selections.has(key)) throw new Error("Ambiguous active deployment selection.");
    selections.add(key);
    const record = records.find((item) => item.deploymentId === pointer.deploymentId);
    if (!record || record.status !== "verified" || !record.liquidityPolicy || record.network.chainId !== pointer.chainId ||
        record.network.genesisHash !== pointer.genesisHash) throw new Error("Active deployment is missing, unverified or bound to a different network.");
    if (pointer.chainId === network.chainId && pointer.genesisHash === network.genesisHash) {
      if (record.environment !== environment) throw new Error("Active deployment environment mismatch.");
      if (environment === "qms-testnet" && (record.network.genesisSource !== qmsIdentity.genesisSource ||
          record.network.release !== qmsIdentity.release)) throw new Error("Untrusted QMS deployment provenance.");
      if (record.contracts.some((contract) => historicalAddresses.some((old) => old.toLowerCase() === contract.address))) {
        throw new Error("Active deployment reuses a retired contract address.");
      }
      selected = record;
    }
  }
  return selected;
}
