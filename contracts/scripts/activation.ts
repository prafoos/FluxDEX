import { readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createPublicClient, decodeFunctionData, http, keccak256, parseAbi, parseEventLogs, zeroAddress, type Address } from "viem";
import { erc20Abi, factoryAbi, pairAbi, routerAbi } from "../../frontend/src/constants/abis";
import { configForRecord, createDeploymentVerifier, sameAddress } from "../../frontend/src/lib/deployment";
import { hash, jsonDigest, parseDeploymentRecord, qmsIdentity, selectActive } from "../../frontend/src/lib/deploymentRecord";
import historical from "../../frontend/src/constants/contracts.json";

const root = path.resolve(__dirname, "../..");
const registryPath = path.join(root, "frontend/src/constants/deployment-registry.json");
const securityPath = path.join(root, "docs/audit/qms-activation-security.json");
const retired = Object.values(historical.addresses);
const client = createPublicClient({ transport: http(qmsIdentity.rpc, { retryCount: 0 }) });
const pairEvents = parseAbi([
  "event Mint(address indexed sender,uint256 amount0,uint256 amount1)",
  "event Burn(address indexed sender,uint256 amount0,uint256 amount1,address indexed to)",
  "event Swap(address indexed sender,uint256 amount0In,uint256 amount1In,uint256 amount0Out,uint256 amount1Out,address indexed to)",
]);
const requirements = [
  "tUSDC claim", "tUSDT claim", "ERC20 deposit", "Native QMS deposit",
  "tUSDC to tUSDT swap", "QMS to tUSDC swap", "tUSDC to QMS swap",
  "25 percent tUSDC/tUSDT withdrawal", "100 percent QMS/tUSDT withdrawal",
] as const;
type Requirement = typeof requirements[number];

function readJson(file: string) {
  return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

function sourceHashes(directory: string): Record<string, string> {
  return Object.assign({}, ...readdirSync(directory, { withFileTypes: true }).map((entry) => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? sourceHashes(file)
      : { [path.relative(root, file).replace(/\\/g, "/")]: keccak256(readFileSync(file)) };
  }));
}

async function main() {
  const [stage, recordFile, evidenceFile, approvalFile] = process.argv.slice(2);
  if ((stage !== "review" && stage !== "activate") || !recordFile || !evidenceFile || (stage === "activate" && !approvalFile)) {
    throw new Error("Use activation.ts review RECORD EVIDENCE, or activation.ts activate RECORD EVIDENCE APPROVAL.");
  }
  const record = parseDeploymentRecord(readJson(recordFile));
  if (record.environment !== "qms-testnet" || record.status !== "verified" || record.confirmation.kind !== "finalized" ||
      record.network.chainId !== qmsIdentity.chainId || record.network.genesisHash !== qmsIdentity.genesisHash ||
      record.externalAdmission) throw new Error("Expected the verified, finalized QMS Testnet 2 record with only built-in assets.");

  const verifier = createDeploymentVerifier(client, qmsIdentity, configForRecord(record, retired));
  const state = await verifier.check();
  verifier.invalidate();
  if (state.status !== "ready") throw new Error("Live deployment verification failed: " + state.status);
  const { DEXFactory, DEXRouter, WQMS, TestUSDC, TestUSDT } = state.contracts;
  const finalized = await client.getBlock({ blockTag: "finalized" });
  if (finalized.number === null) throw new Error("QMS finality is unavailable.");
  const finalizedHeight = finalized.number;

  async function canonicalTransaction(txHash: `0x${string}`) {
    const [tx, receipt] = await Promise.all([
      client.getTransaction({ hash: txHash }), client.getTransactionReceipt({ hash: txHash }),
    ]);
    const block = await client.getBlock({ blockNumber: receipt.blockNumber });
    if (receipt.status !== "success" || receipt.transactionHash !== txHash || receipt.blockHash !== block.hash ||
        tx.blockHash !== block.hash || !block.transactions.includes(txHash) || receipt.blockNumber > finalizedHeight) {
      throw new Error("Expected a successful finalized transaction: " + txHash);
    }
    return { tx, receipt };
  }

  for (const contract of record.contracts) {
    const { tx, receipt } = await canonicalTransaction(contract.transactionHash);
    if (tx.to !== null || tx.value !== 0n || !sameAddress(tx.from, contract.deployer) ||
        !receipt.contractAddress || !sameAddress(receipt.contractAddress, contract.address) ||
        keccak256(tx.input) !== contract.initCodeHash || receipt.blockHash !== contract.blockHash) {
      throw new Error("Creation evidence differs from the verified record for " + contract.role);
    }
  }

  const evidence = readJson(evidenceFile);
  const account = record.contracts[0].deployer;
  const hashes: unknown[] = evidence.transactions;
  if (evidence.deploymentDigest !== record.digest || evidence.account !== account || !Array.isArray(hashes) ||
      hashes.length > 32 || !hashes.every(hash) || new Set(hashes).size !== hashes.length) {
    throw new Error("Transaction evidence must bind the record and qualification wallet.");
  }

  const coverage = new Map<Requirement, string[]>();
  const addCoverage = (requirement: Requirement, txHash: string) => {
    coverage.set(requirement, [...(coverage.get(requirement) ?? []), txHash]);
  };
  for (const txHash of hashes) {
    if (!hash(txHash)) throw new Error("Invalid evidence hash.");
    const { tx, receipt } = await canonicalTransaction(txHash);
    if (!sameAddress(tx.from, account) || !tx.to || receipt.blockNumber <= BigInt(record.confirmation.blockNumber)) {
      throw new Error("The qualification wallet or deployment did not match: " + txHash);
    }
    const target = tx.to.toLowerCase();
    if (target === TestUSDC || target === TestUSDT) {
      const call = decodeFunctionData({ abi: erc20Abi, data: tx.input });
      const transfers = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs });
      if (call.functionName !== "faucet" || tx.value !== 0n || !transfers.some((log) =>
        sameAddress(log.address, target) && sameAddress(log.args.from, target) &&
        sameAddress(log.args.to, account) && log.args.value === state.faucets[target === TestUSDC ? "TestUSDC" : "TestUSDT"].amount)) {
        throw new Error("Faucet receipt does not establish the qualified claim: " + txHash);
      }
      addCoverage(target === TestUSDC ? "tUSDC claim" : "tUSDT claim", txHash);
      continue;
    }
    if (target !== DEXRouter) throw new Error("Unexpected qualification transaction target: " + txHash);
    const call = decodeFunctionData({ abi: routerAbi, data: tx.input });
    let tokens: readonly Address[], recipient: Address, need: Requirement, event: "Mint" | "Swap" | "Burn", liquidity: bigint | undefined;
    let minimums: readonly bigint[];
    switch (call.functionName) {
      case "addLiquidity":
        tokens = call.args.slice(0, 2) as Address[]; recipient = call.args[6]; need = "ERC20 deposit"; event = "Mint"; minimums = [call.args[4], call.args[5]]; break;
      case "addLiquidityQMS":
        tokens = [call.args[0], WQMS]; recipient = call.args[4]; need = "Native QMS deposit"; event = "Mint"; minimums = [call.args[2], call.args[3]]; break;
      case "swapExactTokensForTokens":
        tokens = call.args[2]; recipient = call.args[3]; event = "Swap"; minimums = [call.args[1]];
        if (sameAddress(tokens[0], TestUSDC) && sameAddress(tokens[1], TestUSDT)) need = "tUSDC to tUSDT swap";
        else throw new Error("The ERC20 swap direction is not the required tUSDC to tUSDT route."); break;
      case "swapExactTokensForQMS":
        tokens = call.args[2]; recipient = call.args[3]; event = "Swap"; minimums = [call.args[1]];
        if (sameAddress(tokens[0], TestUSDC) && sameAddress(tokens[1], WQMS)) need = "tUSDC to QMS swap";
        else throw new Error("The token-to-QMS route is not the required tUSDC to QMS route."); break;
      case "swapExactQMSForTokens":
        tokens = call.args[1]; recipient = call.args[2]; event = "Swap"; minimums = [call.args[0]];
        if (sameAddress(tokens[0], WQMS) && sameAddress(tokens[1], TestUSDC)) need = "QMS to tUSDC swap";
        else throw new Error("The QMS-to-token route is not the required QMS to tUSDC route."); break;
      case "removeLiquidity":
        tokens = call.args.slice(0, 2) as Address[]; recipient = call.args[5]; liquidity = call.args[2]; need = "ERC20 deposit"; event = "Burn"; minimums = [call.args[3], call.args[4]];
        if (!sameAddress(tokens[0], TestUSDC) && !sameAddress(tokens[1], TestUSDC) ||
            !sameAddress(tokens[0], TestUSDT) && !sameAddress(tokens[1], TestUSDT)) {
          throw new Error("The ERC20 withdrawal pair is not tUSDC/tUSDT.");
        } break;
      case "removeLiquidityQMS":
        tokens = [call.args[0], WQMS]; recipient = call.args[4]; liquidity = call.args[1]; need = "Native QMS deposit"; event = "Burn"; minimums = [call.args[2], call.args[3]];
        if (!sameAddress(tokens[0], TestUSDT)) throw new Error("The native withdrawal pair is not QMS/tUSDT."); break;
      default: throw new Error("Unexpected Router function in qualification evidence.");
    }
    if (!sameAddress(recipient, account) || tokens.length !== 2 || minimums.some((minimum) => minimum <= 0n) ||
        tokens.some((token) => ![WQMS, TestUSDC, TestUSDT].some((asset) => sameAddress(asset, token)))) {
      throw new Error("Unexpected qualification recipient, route, or zero minimum in: " + txHash);
    }
    const pair = await client.readContract({
      address: DEXFactory, abi: factoryAbi, functionName: "getPair", args: [tokens[0], tokens[1]], blockNumber: receipt.blockNumber,
    });
    if (pair === zeroAddress || !parseEventLogs({ abi: pairEvents, eventName: event, logs: receipt.logs })
      .some((log) => sameAddress(pair, log.address) && sameAddress(log.args.sender, DEXRouter))) {
      throw new Error("Missing settlement event from the verified Factory pair: " + txHash);
    }
    if (liquidity !== undefined) {
      const lpRead = { address: pair, abi: pairAbi, functionName: "balanceOf", args: [account] } as const;
      const [before, after] = await Promise.all([
        client.readContract({ ...lpRead, blockNumber: receipt.blockNumber - 1n }),
        client.readContract({ ...lpRead, blockNumber: receipt.blockNumber }),
      ]);
      if (liquidity <= 0n || before - after !== liquidity) throw new Error("LP settlement could not be classified: " + txHash);
      if (before === 0n) throw new Error("The withdrawal has no pre-transaction LP position: " + txHash);
      if (after === 0n &&
          ((sameAddress(tokens[0], WQMS) && sameAddress(tokens[1], TestUSDT)) ||
           (sameAddress(tokens[0], TestUSDT) && sameAddress(tokens[1], WQMS)))) {
        need = "100 percent QMS/tUSDT withdrawal";
      } else if (after === 0n && (sameAddress(tokens[0], TestUSDC) || sameAddress(tokens[1], TestUSDC)) &&
          (sameAddress(tokens[0], TestUSDT) || sameAddress(tokens[1], TestUSDT))) {
        throw new Error("The tUSDC/tUSDT operation is not a partial 25 percent withdrawal.");
      } else {
        const difference = liquidity * 100n >= before * 25n
          ? liquidity * 100n - before * 25n
          : before * 25n - liquidity * 100n;
        if ((sameAddress(tokens[0], TestUSDC) || sameAddress(tokens[1], TestUSDC)) &&
            (sameAddress(tokens[0], TestUSDT) || sameAddress(tokens[1], TestUSDT)) &&
            difference <= 100n) {
          need = "25 percent tUSDC/tUSDT withdrawal";
        } else {
          throw new Error("The withdrawal percentage or pair is not qualified: " + txHash);
        }
      }
    }
    addCoverage(need, txHash);
  }

  const originalRegistry = readFileSync(registryPath);
  const registry = JSON.parse(originalRegistry.toString("utf8"));
  const security = readJson(securityPath);
  const lockfileHash = keccak256(readFileSync(path.join(root, "package-lock.json")));
  if (security.lockfileHash !== lockfileHash) {
    throw new Error("The production dependency lockfile changed after the security review.");
  }
  if (selectActive(registry, qmsIdentity, "qms-testnet", retired)) throw new Error("An active QMS deployment already exists.");
  const candidate = {
    ...registry,
    records: [...registry.records.filter((entry: { deploymentId: string }) => entry.deploymentId !== record.deploymentId), record],
    active: [...registry.active, { chainId: qmsIdentity.chainId, genesisHash: qmsIdentity.genesisHash, deploymentId: record.deploymentId }],
  };
  if (selectActive(candidate, qmsIdentity, "qms-testnet", retired)?.digest !== record.digest) {
    throw new Error("The registry candidate did not select the reviewed record.");
  }
  const packageFileHash = (file: string) => keccak256(readFileSync(path.join(root, file)));
  const review = {
    deploymentDigest: record.digest, account, coverage: Object.fromEntries(coverage),
    missing: requirements.filter((requirement) => !coverage.has(requirement)),
    riskAcceptance: evidence.policyVersion === 1 ? {
      version: evidence.policyVersion,
      ownerAttested: evidence.ownerAttested === true,
      manualTesting: evidence.manualTesting ?? null,
      policy: evidence.riskPolicy ?? null,
      unresolvedTransactions: evidence.unresolvedTransactions ?? null,
    } : null,
    residualAdvisories: security.residualAdvisories, securityReviewDigest: jsonDigest(security),
    registryBefore: keccak256(originalRegistry), registryAfter: jsonDigest(candidate),
    frontendDigest: jsonDigest({
      sources: sourceHashes(path.join(root, "frontend/src")),
      config: packageFileHash("frontend/next.config.ts"), packages: packageFileHash("package.json"),
      frontendPackage: packageFileHash("frontend/package.json"),
    }),
  };
  if (review.riskAcceptance && (!review.riskAcceptance.ownerAttested ||
      review.riskAcceptance.policy !== "documented-owner-risk-based-acceptance-v1")) {
    throw new Error("Risk-based activation requires explicit owner attestation and the approved policy identifier.");
  }
  const activationEligible = review.riskAcceptance !== null;
  const digest = jsonDigest(review);
  if (stage === "review") {
    console.log(JSON.stringify({ ...review, activationDigest: activationEligible ? digest : null }, null, 2));
    return;
  }
  if (!activationEligible) throw new Error("The reviewed evidence is not eligible for risk-based activation.");
  const approval = readJson(approvalFile);
  if (approval.version !== 1 || approval.action !== "activation" || approval.digest !== digest ||
      approval.confirmedWebsiteResults !== true || jsonDigest(approval.acceptedResidualAdvisories ?? []) !== jsonDigest(review.residualAdvisories)) {
    throw new Error("Explicit activation approval must bind the review digest, witnessed website results, and accepted residual advisories.");
  }
  const temporary = registryPath + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, JSON.stringify(candidate, null, 2) + "\n", { flag: "wx" });
    if (!readFileSync(registryPath).equals(originalRegistry)) throw new Error("The active registry changed during approval.");
    renameSync(temporary, registryPath);
  } finally {
    try { unlinkSync(temporary); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Activation review failed.");
  process.exitCode = 1;
});
