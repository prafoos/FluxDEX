import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { artifacts, ethers, network } from "hardhat";
import { createPublicClient, custom, getCreateAddress, http, keccak256, numberToHex, parseAbi, type PublicClient } from "viem";
import { configForRecord, createDeploymentVerifier } from "../../frontend/src/lib/deployment";
import {
  canonicalJson, hash, jsonDigest, parseDeploymentRecord, qmsIdentity, recordDigest, roles, sourceNames,
  type BuildProvenance, type ContractRecord, type DeploymentRecord, type Role,
} from "../../frontend/src/lib/deploymentRecord";

const root = path.resolve(__dirname, "../..");
const mockSupply = "1000000000000000000000000";
const mockFaucetAmount = "10000000000000000000000";
const codePattern = /^0x(?:[a-f0-9]{2})+$/i;
const rpcOptions = { dedupe: false, retryCount: 0 };

export function localOnly(name = network.name) {
  if (name !== "hardhat") throw new Error("Only the isolated Hardhat runner is supported. Live deployment requires a separate authorized phase.");
}

export function localEndpoint(value: string) {
  const url = new URL(value);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("Local record RPC must be an explicit http://127.0.0.1 port.");
  }
  return url.origin;
}

export function readClient(url?: string): PublicClient {
  return createPublicClient({
    transport: url ? http(url, { retryCount: 0, timeout: 8_000 }) : custom({
      request: ({ method, params }) => network.provider.request({ method, params }),
    }, { retryCount: 0 }),
  });
}

export async function networkIdentity(client: PublicClient) {
  const [rawChainId, genesis] = await Promise.all([
    client.request({ method: "eth_chainId" }, rpcOptions),
    client.request({ method: "eth_getBlockByNumber", params: ["0x0", false] }, rpcOptions),
  ]);
  if (typeof rawChainId !== "string" || !/^0x[1-9a-f][a-f0-9]*$/i.test(rawChainId) ||
      !Number.isSafeInteger(Number(rawChainId)) || genesis?.number !== "0x0" || !hash(genesis.hash)) {
    throw new Error("Invalid RPC chain identity.");
  }
  return { chainId: Number(rawChainId), genesisHash: genesis.hash };
}

export async function assertLocalNode(client: PublicClient) {
  const identity = await networkIdentity(client);
  const version = await client.request({ method: "web3_clientVersion" }, rpcOptions);
  if (identity.chainId !== 31337 || typeof version !== "string" || !/^HardhatNetwork\//i.test(version)) {
    throw new Error("The local destination must be an isolated Hardhat network (31337).");
  }
  return identity;
}

export function constructorArguments(role: Role, earlier: readonly ContractRecord[]): string[] {
  if (role === "DEXRouter") {
    const factory = earlier.find((entry) => entry.role === "DEXFactory");
    const wrapper = earlier.find((entry) => entry.role === "WQMS");
    if (!factory || !wrapper) throw new Error("Router dependencies are missing.");
    return [factory.address, wrapper.address];
  }
  if (role === "TestUSDC") return ["Test USDC", "tUSDC", mockSupply, mockSupply, mockFaucetAmount];
  if (role === "TestUSDT") return ["Test USDT", "tUSDT", mockSupply, mockSupply, mockFaucetAmount];
  return [];
}

async function contractBuild(role: Role) {
  const fqn = sourceNames[role];
  const [artifact, build] = await Promise.all([artifacts.readArtifact(fqn), artifacts.getBuildInfo(fqn)]);
  const output = build?.output.contracts[artifact.sourceName]?.[artifact.contractName];
  if (!build || !output) throw new Error(`No compiler build information for ${fqn}.`);
  const { bytecode, deployedBytecode } = output.evm;
  if (Object.keys(bytecode.linkReferences).length || Object.keys(deployedBytecode.linkReferences).length) {
    throw new Error(`Unverified linked libraries in ${fqn}. Schema v1 requires reviewed independent library records before linking.`);
  }
  if (!codePattern.test(artifact.bytecode) || !codePattern.test(artifact.deployedBytecode) ||
      artifact.bytecode !== `0x${bytecode.object}` || artifact.deployedBytecode !== `0x${deployedBytecode.object}` ||
      jsonDigest(artifact.abi) !== jsonDigest(output.abi)) throw new Error(`Compiler output disagrees with the artifact for ${fqn}.`);
  return { artifact, build, immutableReferences: deployedBytecode.immutableReferences ?? {} };
}

export async function buildProvenance(): Promise<BuildProvenance> {
  const contracts = await Promise.all(roles.map(contractBuild));
  const build = contracts[0].build;
  if (contracts.some((item) => item.build.id !== build.id || jsonDigest(item.build.input) !== jsonDigest(build.input))) {
    throw new Error("Required contracts do not share one reproducible compiler invocation.");
  }
  const settings = build.input.settings;
  if (!settings.evmVersion) throw new Error("The compiler build does not specify an EVM target.");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const lockBytes = readFileSync(path.join(root, "package-lock.json"));
  const lock: { packages: Record<string, { version?: string }> } = JSON.parse(lockBytes.toString("utf8"));
  const version = (name: string) => {
    const found = require(`${name}/package.json`).version;
    if (typeof found !== "string" || found !== lock.packages[`node_modules/${name}`]?.version) {
      throw new Error(`Installed ${name} does not match the dependency lockfile.`);
    }
    return found;
  };
  if (ethers.version !== lock.packages["node_modules/ethers"]?.version) throw new Error("Installed ethers does not match the lockfile.");
  return {
    sourceRevision: git("rev-parse", "HEAD"),
    dirty: Boolean(git("status", "--porcelain", "--untracked-files=normal")),
    compilerInputHash: jsonDigest(build.input),
    lockfileHash: keccak256(lockBytes),
    compiler: {
      buildId: build.id, version: build.solcVersion, longVersion: build.solcLongVersion,
      optimizerEnabled: settings.optimizer?.enabled === true, optimizerRuns: settings.optimizer?.runs ?? 200,
      evmVersion: settings.evmVersion,
      metadata: { bytecodeHash: "ipfs", appendCBOR: true, useLiteralContent: false, ...settings.metadata },
    },
    toolchain: { node: process.version, hardhat: version("hardhat"), ethers: ethers.version, viem: version("viem") },
  };
}

export async function sourceFingerprints() {
  const { build } = await contractBuild("WQMS");
  return Object.fromEntries(Object.entries(build.input.sources).map(([name, source]) =>
    [name, keccak256(ethers.toUtf8Bytes(source.content))]));
}

export function assertBuild(expected: BuildProvenance, actual: BuildProvenance) {
  if (expected.compilerInputHash !== actual.compilerInputHash || expected.lockfileHash !== actual.lockfileHash ||
      jsonDigest(expected.compiler) !== jsonDigest(actual.compiler) ||
      expected.toolchain.hardhat !== actual.toolchain.hardhat || expected.toolchain.ethers !== actual.toolchain.ethers ||
      expected.toolchain.viem !== actual.toolchain.viem) throw new Error("Compiler input, build settings or toolchain provenance mismatch.");
}

async function emulateCreation<T>(role: Role, args: string[], transaction: { data: string; from: string },
  simulate: (transaction: { data: string; from: string }) => Promise<T>) {
  if (role !== "DEXRouter") return simulate(transaction);
  const dependencies = await Promise.all((["DEXFactory", "WQMS"] as const).map(async (dependency, index) => {
    const address = args[index];
    const { artifact, immutableReferences } = await contractBuild(dependency);
    if (!ethers.isAddress(address) || Object.keys(immutableReferences).length) {
      throw new Error("Router runtime reproduction requires reproducible dependency code.");
    }
    return { address, code: artifact.deployedBytecode };
  }));
  const overlays = [];
  for (const dependency of dependencies) {
    const current = await network.provider.request({ method: "eth_getCode", params: [dependency.address, "latest"] });
    if (current !== dependency.code) overlays.push(dependency);
  }
  const nonce = BigInt(await ethers.provider.getTransactionCount(transaction.from));
  let simulationNonce = nonce;
  // An in-process deployer can be at nonce zero even when the recorded router
  // followed its dependencies. Prevent the simulated CREATE from colliding.
  while (dependencies.some(({ address }) => address.toLowerCase() ===
      ethers.getCreateAddress({ from: transaction.from, nonce: simulationNonce }).toLowerCase())) {
    simulationNonce++;
  }
  if (!overlays.length && simulationNonce === nonce) return simulate(transaction);

  // Only this process's isolated Hardhat VM is touched. The canonical dependency
  // deployments are independently checked against their receipts and runtime hashes.
  const snapshot = await network.provider.request({ method: "evm_snapshot" });
  try {
    if (simulationNonce !== nonce) {
      await network.provider.request({ method: "hardhat_setNonce", params: [transaction.from, numberToHex(simulationNonce)] });
    }
    for (const dep of overlays) {
      await network.provider.request({ method: "hardhat_setCode", params: [dep.address, dep.code] });
    }
    return await simulate(transaction);
  } finally {
    if (!await network.provider.request({ method: "evm_revert", params: [snapshot] })) {
      throw new Error("Could not restore the isolated runtime reproduction VM.");
    }
  }
}

export function estimateIsolatedRouter(args: string[], data: string, from: string) {
  localOnly();
  return emulateCreation("DEXRouter", args, { data, from }, (transaction) => ethers.provider.estimateGas(transaction));
}

export async function reproduceRuntime(role: Role, args: string[], deployer: string) {
  localOnly();
  const { artifact, immutableReferences } = await contractBuild(role);
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode);
  const transaction = await factory.getDeployTransaction(...args);
  if (!transaction.data || !codePattern.test(transaction.data)) throw new Error(`Invalid creation data for ${role}.`);
  const data = transaction.data;
  // Execute the trusted creation bytecode in the separate in-process EVM. No broadcast or target-code read.
  const runtime = await emulateCreation(role, args, { data, from: deployer }, (request) => ethers.provider.call(request));
  if (!codePattern.test(runtime) || runtime.length !== artifact.deployedBytecode.length) {
    throw new Error(`Constructor did not reproduce a complete runtime for ${role}.`);
  }
  const template = ethers.getBytes(artifact.deployedBytecode);
  const resolved = ethers.getBytes(runtime);
  const immutables = Object.entries(immutableReferences).flatMap(([id, refs]) => refs.map(({ start, length }) => {
    if (start < 0 || length <= 0 || start + length > template.length) throw new Error("Invalid compiler immutable range.");
    const bytes = resolved.slice(start, start + length);
    template.set(bytes, start);
    return { id, offset: start, length, bytes: ethers.hexlify(bytes) };
  }));
  if (ethers.hexlify(template) !== runtime.toLowerCase()) throw new Error(`Exact runtime differs outside compiler-declared immutables for ${role}.`);
  return {
    data,
    evidence: {
      abiHash: jsonDigest(artifact.abi), creationHash: keccak256(ethers.getBytes(artifact.bytecode)),
      initCodeHash: keccak256(ethers.getBytes(data)), runtimeTemplateHash: keccak256(ethers.getBytes(artifact.deployedBytecode)),
      expectedRuntimeHash: keccak256(ethers.getBytes(runtime)), linkedLibraries: {}, immutables,
    },
  };
}

export async function verifyContract(client: PublicClient, entry: ContractRecord) {
  const expected = await reproduceRuntime(entry.role, entry.constructorArguments, entry.deployer);
  for (const key of ["abiHash", "creationHash", "initCodeHash", "runtimeTemplateHash", "expectedRuntimeHash", "linkedLibraries", "immutables"] as const) {
    if (canonicalJson(entry[key]) !== canonicalJson(expected.evidence[key])) throw new Error(`${entry.role}: reproduced ${key} mismatch.`);
  }
  const receipt = await client.getTransactionReceipt({ hash: entry.transactionHash });
  if (receipt.status !== "success" || receipt.to !== null || receipt.transactionHash !== entry.transactionHash ||
      receipt.from.toLowerCase() !== entry.deployer || receipt.contractAddress?.toLowerCase() !== entry.address ||
      receipt.blockHash !== entry.blockHash || receipt.blockNumber.toString() !== entry.blockNumber) {
    throw new Error(`${entry.role}: incorrect creation receipt.`);
  }
  const [tx, block, runtime] = await Promise.all([
    client.getTransaction({ hash: entry.transactionHash }),
    client.request({ method: "eth_getBlockByNumber", params: [numberToHex(receipt.blockNumber), false] }, rpcOptions),
    client.request({ method: "eth_getCode", params: [entry.address, numberToHex(receipt.blockNumber)] }, rpcOptions),
  ]);
  if (tx.input.toLowerCase() !== expected.data.toLowerCase() || tx.blockHash !== receipt.blockHash ||
      tx.to !== null || tx.value !== 0n || tx.from.toLowerCase() !== entry.deployer ||
      getCreateAddress({ from: tx.from, nonce: BigInt(tx.nonce) }).toLowerCase() !== entry.address ||
      !block || block.hash !== receipt.blockHash || block.number !== numberToHex(receipt.blockNumber) ||
      !block.transactions.some((transaction) => transaction === entry.transactionHash)) {
    throw new Error(`${entry.role}: deployment transaction or canonical block mismatch.`);
  }
  if (!codePattern.test(runtime) || keccak256(runtime) !== entry.expectedRuntimeHash ||
      entry.observedRuntimeHash !== entry.expectedRuntimeHash) throw new Error(`${entry.role}: observed runtime mismatch.`);
}

const tokenAbi = parseAbi(["function name() view returns (string)"]);

export async function verifyDeployment(value: unknown, client: PublicClient) {
  const record = parseDeploymentRecord(value);
  if (!record.liquidityPolicy) throw new Error("Legacy deployment records lack bounded faucet issuance evidence.");
  const identity = await networkIdentity(client);
  if (identity.chainId !== record.network.chainId || identity.genesisHash !== record.network.genesisHash ||
      (record.environment === "qms-testnet" && (identity.chainId !== qmsIdentity.chainId ||
        identity.genesisHash !== qmsIdentity.genesisHash || record.network.genesisSource !== qmsIdentity.genesisSource ||
        record.network.release !== qmsIdentity.release))) throw new Error("Deployment record network identity mismatch.");
  assertBuild(record.build, await buildProvenance());
  for (const entry of record.contracts) {
    await verifyContract(client, entry);
    if (entry.role === "TestUSDC" || entry.role === "TestUSDT") {
      const read = { address: entry.address, abi: tokenAbi } as const;
      const name = await client.readContract({ ...read, functionName: "name" });
      if (name !== entry.constructorArguments[0]) {
        throw new Error(`${entry.role}: unexpected mock role values.`);
      }
    }
  }
  const confirmation = await client.request({
    method: "eth_getBlockByNumber", params: [numberToHex(BigInt(record.confirmation.blockNumber)), false],
  }, rpcOptions);
  if (confirmation?.hash !== record.confirmation.blockHash) throw new Error("Confirmation block is not canonical.");
  const verifier = createDeploymentVerifier(client, record.network, configForRecord(record));
  try {
    const status = await verifier.check();
    if (status.status !== "ready") throw new Error(`Deployment verification failed: ${status.status}.`);
    return record;
  } finally {
    verifier.invalidate();
  }
}

export async function preflight(client: PublicClient, example: { deployer: string; factory: string; wrapper: string }) {
  const identity = await networkIdentity(client);
  if (identity.chainId !== qmsIdentity.chainId || identity.genesisHash !== qmsIdentity.genesisHash) {
    throw new Error("QMS preflight network identity mismatch.");
  }
  const build = await buildProvenance();
  for (const role of roles) {
    const args = role === "DEXRouter" ? [example.factory, example.wrapper] : constructorArguments(role, []);
    await reproduceRuntime(role, args, example.deployer);
  }
  return { identity, build, reproducedRoles: roles };
}

export function sealRecord(record: Omit<DeploymentRecord, "digest">): DeploymentRecord {
  return parseDeploymentRecord({ ...record, digest: recordDigest(record) });
}

export function atomicJson(file: string, value: unknown, replace = false) {
  const serialized = canonicalJson(value) + "\n";
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, serialized);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (replace) renameSync(temporary, file);
    else linkSync(temporary, file); // Publish a complete file, atomically, without overwriting.
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
}
