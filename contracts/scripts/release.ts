import path from "node:path";
import { readFileSync } from "node:fs";
import { ethers } from "hardhat";
import type { Address, Hash } from "viem";
import registry from "../../frontend/src/constants/deployment-registry.json";
import historical from "../../frontend/src/constants/contracts.json";
import { hash, parseDeploymentRecord, qmsIdentity } from "../../frontend/src/lib/deploymentRecord";
import { assertLocalNode, atomicJson, localEndpoint, localOnly, readClient } from "./deploymentOps";
import {
  approveWqmsRecovery, cancelUnsubmittedRequest, generateContinuationPlan, generatePlan, inspectRouterRecovery, inspectWqmsRecovery, parseContinuationPlan,
  prepareActivation, prepareRequest, quoteContinuation, reconcile, reconcileRelease, type Context,
} from "./guardedRelease";

function file(name: string) {
  const location = process.env[name];
  if (!location || path.extname(location) !== ".json") throw new Error("Set " + name + " to a JSON path.");
  return path.resolve(location);
}

const json = (name: string): unknown => JSON.parse(readFileSync(file(name), "utf8"));

async function main() {
  localOnly();
  const stage = process.env.FLUXDEX_RELEASE_STAGE ?? "plan";
  const endpoint = process.env.FLUXDEX_RELEASE_LOCAL_RPC;
  const environment = endpoint ? "local" : "qms-testnet";
  const rpc = endpoint ? localEndpoint(endpoint) : qmsIdentity.rpc;
  const client = readClient(rpc);
  const context: Context = { client, rpc, environment, registry, retired: Object.values(historical.addresses) };
  if (endpoint) await assertLocalNode(client);
  const deployer = process.env.FLUXDEX_RELEASE_DEPLOYER as Address | undefined;
  if (stage === "plan" || stage === "rehearse") {
    if (stage === "rehearse" && (!endpoint || !deployer)) throw new Error("Rehearsal requires loopback RPC and a named local signer.");
    const plan = await generatePlan(context, deployer);
    atomicJson(file("FLUXDEX_PLAN_FILE"), plan);
    console.log("Deployment plan " + plan.digest + " for " + environment);
    if (stage === "plan") return;
    const journal = file("FLUXDEX_JOURNAL_FILE");
    const provider = new ethers.JsonRpcProvider(rpc);
    try {
      const signer = await provider.getSigner(deployer);
      const address = (await signer.getAddress()) as Address;
      const approval = { version: 1, action: "deployment", digest: plan.digest };
      for (const step of plan.steps) {
        const request = await prepareRequest(context, plan, approval, journal, address);
        if (request.type !== "legacy") throw new Error("Local rehearsal requires a legacy request.");
        const transaction = await signer.sendTransaction({
          chainId: request.chainId, nonce: request.nonce, data: request.data, value: 0n, type: 0,
          gasLimit: BigInt(request.gas), gasPrice: BigInt(request.gasPrice),
        });
        const result = await reconcile(context, plan, journal, transaction.hash as Hash);
        if (result.state !== "verified") throw new Error(step.role + ": pause rehearsal for reconciliation.");
        console.log(step.role + " verified, gas " + result.gasUsed);
      }
      const record = await reconcileRelease(context, plan, journal);
      atomicJson(file("FLUXDEX_RECORD_FILE"), record);
      console.log(record.deploymentId + " written. Registry requires separate activation consent.");
    } finally {
      provider.destroy();
    }
    return;
  }

  if (stage === "activation") {
    const record = parseDeploymentRecord(json("FLUXDEX_RECORD_FILE"));
    const result = await prepareActivation(context, record, json("FLUXDEX_APPROVAL_FILE"));
    const output = file("FLUXDEX_ACTIVATION_CANDIDATE");
    atomicJson(output, result);
    console.log("Activation candidate written. The active registry was not modified.");
    return;
  }
  const plan = json("FLUXDEX_PLAN_FILE");
  const journal = file("FLUXDEX_JOURNAL_FILE");
  if (stage === "inspect-router" || stage === "quote-tokens") {
    const router = await inspectRouterRecovery(context, plan, journal);
    if (stage === "inspect-router") console.log(JSON.stringify(router, null, 2));
    else {
      const wrapper = parseContinuationPlan(plan).recovery.candidate;
      const quote = await quoteContinuation(context, wrapper, router);
      const paid = BigInt(wrapper.receipt.feePaid) + BigInt(router.receipt.feePaid) + BigInt(router.factory!.feePaid);
      console.log(JSON.stringify({
        router, nonce: quote.nonce, balance: quote.balanceAtAnchor,
        estimatedCost: String(BigInt(quote.estimatedCost) - paid), maximumCost: quote.requiredBalance,
        maxFeePerGas: quote.maxFeePerGasCap, maxPriorityFeePerGas: quote.maxPriorityFeePerGasCap,
        steps: quote.steps.map(({ role, estimate, gasLimit }) => ({
          role, estimate, gasLimit, maximumGas: String((BigInt(gasLimit) * 150n + 99n) / 100n),
        })),
      }, null, 2));
    }
    return;
  }
  if (stage === "inspect-recovery" || stage === "quote-recovery") {
    const candidate = await inspectWqmsRecovery(context, plan, journal);
    if (stage === "quote-recovery") {
      const quote = await quoteContinuation(context, candidate);
      console.log(JSON.stringify({
        balance: quote.balanceAtAnchor, nonce: quote.nonce,
        remainingEstimatedCost: String(BigInt(quote.estimatedCost) - BigInt(candidate.receipt.feePaid)),
        remainingMaximumCost: quote.requiredBalance,
      }, null, 2));
    } else {
      console.log(JSON.stringify(candidate, null, 2));
    }
    return;
  }
  if (stage === "approve-recovery" || stage === "approve-router") {
    const approval = json("FLUXDEX_APPROVAL_FILE") as { digest: Hash };
    if (!hash(approval?.digest)) throw new Error("A valid recovery approval digest is required.");
    await approveWqmsRecovery(context, plan, journal, approval.digest, approval, file("FLUXDEX_RECORD_FILE"), stage === "approve-router");
    return;
  }
  if (stage === "continuation" || stage === "token-continuation") {
    const recovery = json("FLUXDEX_RECORD_FILE") as Parameters<typeof generateContinuationPlan>[1];
    if (deployer !== recovery.candidate.deployer) throw new Error("Connect the recovered WQMS deployer.");
    atomicJson(file("FLUXDEX_CONTINUATION_FILE"), await (stage === "token-continuation"
      ? generateContinuationPlan(context, parseContinuationPlan(plan).recovery, recovery)
      : generateContinuationPlan(context, recovery)));
    return;
  }
  if (stage === "request") {
    if (!deployer) throw new Error("Specify the approved public deployer address.");
    const request = await prepareRequest(context, plan, json("FLUXDEX_APPROVAL_FILE"), journal, deployer);
    console.log(JSON.stringify(request, null, 2));
    return;
  }
  if (stage === "cancel") {
    if (!deployer) throw new Error("Specify the approved public deployer address.");
    console.log(JSON.stringify(await cancelUnsubmittedRequest(
      context, plan, json("FLUXDEX_APPROVAL_FILE"), journal, deployer,
    ), null, 2));
    return;
  }
  if (stage === "reconcile" || stage === "submitted") {
    const tx = process.env.FLUXDEX_CREATION_HASH;
    if (tx !== undefined && !hash(tx)) throw new Error("Invalid creation transaction hash.");
    console.log(JSON.stringify(await reconcile(context, plan, journal, tx === undefined ? undefined : tx as Hash, stage === "submitted"), null, 2));
    return;
  }
  if (stage === "record") {
    const record = await reconcileRelease(context, plan, journal);
    atomicJson(file("FLUXDEX_RECORD_FILE"), record);
    console.log("Verified record " + record.digest + " written. Activation is separate.");
    return;
  }
  throw new Error("Unknown release stage.");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Release stage failed.");
  process.exitCode = 1;
});
