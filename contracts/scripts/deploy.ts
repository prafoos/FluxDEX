import { existsSync, openSync, closeSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { ethers } from "hardhat";
import { keccak256, type Hash } from "viem";
import {
  assertLocalNode, atomicJson, buildProvenance, constructorArguments, localEndpoint, localOnly,
  readClient, reproduceRuntime, sealRecord, verifyContract, verifyDeployment,
} from "./deploymentOps";
import { deploymentOnlyPolicy, isDeploymentOnlyPolicy, hash, jsonDigest, roles, sourceNames, type ContractRecord, type Role } from "../../frontend/src/lib/deploymentRecord";

export async function generateLocalRecord(output?: string, rpc?: string, policy: unknown = deploymentOnlyPolicy) {
  localOnly(); // Before any signer or network write can be obtained.
  if (!isDeploymentOnlyPolicy(policy)) throw new Error("Protocol liquidity seeding is disabled.");
  if (!output || path.extname(output) !== ".json") throw new Error("Set FLUXDEX_RECORD_FILE to a new .json record path.");
  const endpoint = rpc ? localEndpoint(rpc) : undefined;
  const file = path.resolve(output);
  const journalFile = `${file}.journal`;
  const lockFile = `${file}.lock`;
  const lock = openSync(lockFile, "wx", 0o600);
  try {
    if (existsSync(file)) throw new Error("Deployment records cannot be overwritten.");
    const client = readClient(endpoint);
    const identity = await assertLocalNode(client);
    const build = await buildProvenance();
    const provider = endpoint ? new ethers.JsonRpcProvider(endpoint) : ethers.provider;
    const signer = endpoint ? await providerSigner(endpoint) : (await ethers.getSigners())[0];
    const deployer = ethersHex(await signer.getAddress());
    const initial = await client.getTransactionCount({ address: deployer, blockTag: "pending" });
    const journalIdentity = jsonDigest({
      identity, deployer, policy, compiler: build.compiler, input: build.compilerInputHash, lock: build.lockfileHash,
    });
    const journal: { identity: string; initial: number; contracts: ContractRecord[];
      submitted?: { role: Role; nonce: number; transactionHash: Hash } } = existsSync(journalFile)
      ? JSON.parse(readFileSync(journalFile, "utf8"))
      : { identity: journalIdentity, initial, contracts: [] };
    // The nonce detects a broadcast that happened before the submitted hash was journaled.
    if (journal.identity !== journalIdentity || !Number.isSafeInteger(journal.initial) || journal.initial < 0 ||
        !Array.isArray(journal.contracts) || journal.contracts.length > roles.length ||
        journal.contracts.some((entry, index) => entry.role !== roles[index] || entry.deployer !== deployer) ||
        (journal.submitted && (journal.submitted.role !== roles[journal.contracts.length] ||
          journal.submitted.nonce !== journal.initial + journal.contracts.length || !hash(journal.submitted.transactionHash))) ||
        initial !== journal.initial + journal.contracts.length + (journal.submitted ? 1 : 0)) {
      throw new Error("Journal identity or signer nonce changed. Reconcile before resuming.");
    }
    if (!existsSync(journalFile)) atomicJson(journalFile, journal);
    for (const entry of journal.contracts) {
      if (jsonDigest(entry.constructorArguments) !== jsonDigest(constructorArguments(entry.role, journal.contracts))) {
        throw new Error("Journal constructor arguments differ from the deployment plan.");
      }
      await verifyContract(client, entry);
    }

    for (const role of roles.slice(journal.contracts.length)) {
      const args = constructorArguments(role, journal.contracts);
      const { data, evidence } = await reproduceRuntime(role, args, deployer);
      if (!journal.submitted) {
        const nonce = journal.initial + journal.contracts.length;
        const gasLimit = await signer.estimateGas({ data, value: 0n });
        const { maxFeePerGas, gasPrice } = await provider.getFeeData();
        const fee = maxFeePerGas ?? gasPrice;
        if (fee === null || await provider.getBalance(deployer) < gasLimit * fee) {
          throw new Error("Local deployer has insufficient funds for estimated deployment gas.");
        }
        const current = await assertLocalNode(client);
        if (current.genesisHash !== identity.genesisHash ||
            await client.getTransactionCount({ address: deployer, blockTag: "pending" }) !== nonce) {
          throw new Error("Local network or signer nonce changed during deployment.");
        }
        const tx = await signer.sendTransaction({ chainId: identity.chainId, data, nonce, gasLimit, value: 0n });
        journal.submitted = { role, nonce, transactionHash: ethersHex(tx.hash) };
        atomicJson(journalFile, journal, true);
      }
      const submitted = journal.submitted;
      const receipt = await client.waitForTransactionReceipt({
        hash: submitted.transactionHash, timeout: 20_000, pollingInterval: 250, checkReplacement: false,
      });
      if (receipt.status !== "success" || receipt.transactionHash !== submitted.transactionHash || !receipt.contractAddress) {
        throw new Error(`${role}: local creation did not succeed.`);
      }
      const address = ethersHex(receipt.contractAddress);
      const code = await client.getCode({ address, blockNumber: receipt.blockNumber });
      const entry: ContractRecord = {
        role, address, sourceName: sourceNames[role], constructorArguments: args, deployer,
        transactionHash: receipt.transactionHash, blockNumber: receipt.blockNumber.toString(), blockHash: receipt.blockHash,
        ...evidence, observedRuntimeHash: keccak256(code ?? "0x"), verification: "matched",
      };
      await verifyContract(client, entry);
      delete journal.submitted;
      journal.contracts.push(entry);
      atomicJson(journalFile, journal, true);
    }
    const [wrapper, factory, , testUSDC, testUSDT] = journal.contracts;
    const last = journal.contracts.at(-1);
    if (!last) throw new Error("No local deployment receipts.");
    const record = sealRecord({
      schemaVersion: 1, liquidityPolicy: policy, deploymentId: `local-${last.transactionHash.slice(2)}`, environment: "local", status: "verified",
      network: { ...identity, name: "Hardhat", genesisSource: "isolated Hardhat genesis block", release: "local-fixture" },
      build, contracts: journal.contracts,
      relationships: { factory: factory.address, wrapper: wrapper.address, testUSDC: testUSDC.address, testUSDT: testUSDT.address },
      confirmation: { kind: "local-confirmed", blockNumber: last.blockNumber, blockHash: last.blockHash },
    });
    await verifyDeployment(record, client);
    atomicJson(file, record);
    return record;
  } finally {
    closeSync(lock);
    unlinkSync(lockFile);
  }
}

function ethersHex(value: string): `0x${string}` {
  if (!/^0x(?:[a-f0-9]{2})+$/i.test(value)) throw new Error("Malformed hexadecimal evidence.");
  return `0x${value.slice(2).toLowerCase()}`;
}

async function providerSigner(endpoint: string) {
  return new ethers.JsonRpcProvider(endpoint).getSigner(0);
}

if (require.main === module) generateLocalRecord(process.env.FLUXDEX_RECORD_FILE, process.env.FLUXDEX_RECORD_RPC)
  .then((record) => console.log(`Verified ${record.deploymentId}. Active configuration was not changed.`))
  .catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Local deployment failed.");
  process.exitCode = 1;
});
