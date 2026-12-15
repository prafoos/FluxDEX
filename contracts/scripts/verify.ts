import { readFileSync } from "node:fs";
import { parseDeploymentRecord, qmsIdentity } from "../../frontend/src/lib/deploymentRecord";
import { assertLocalNode, localEndpoint, localOnly, readClient, verifyDeployment } from "./deploymentOps";

async function main() {
  localOnly(); // Expected runtime is always reproduced on the in-process VM.
  const file = process.env.FLUXDEX_RECORD_FILE;
  if (!file) throw new Error("Set FLUXDEX_RECORD_FILE to the deployment record to verify.");
  const record = parseDeploymentRecord(JSON.parse(readFileSync(file, "utf8")));
  const local = record.environment === "local";
  const endpoint = process.env.FLUXDEX_RECORD_RPC;
  if (local && !endpoint) throw new Error("Local verification requires the persistent Hardhat RPC in FLUXDEX_RECORD_RPC.");
  if (!local && endpoint) throw new Error("QMS verification uses the pinned official endpoint.");
  const client = readClient(local && endpoint ? localEndpoint(endpoint) : qmsIdentity.rpc);
  if (local) await assertLocalNode(client);
  await verifyDeployment(record, client);
  console.log(`Verified ${record.deploymentId} (${record.confirmation.kind}). Active configuration was not changed.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Deployment verification failed.");
  process.exitCode = 1;
});
