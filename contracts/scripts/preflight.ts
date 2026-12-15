import { getCreateAddress, type Address } from "viem";
import historical from "../../frontend/src/constants/contracts.json";
import registry from "../../frontend/src/constants/deployment-registry.json";
import { activeDeployment, historicalAddresses } from "../../frontend/src/lib/activeDeployment";
import { createDeploymentVerifier, createWriteGuard, type WriteScope } from "../../frontend/src/lib/deployment";
import { qmsIdentity, selectActive } from "../../frontend/src/lib/deploymentRecord";
import { preflight, readClient } from "./deploymentOps";

async function main() {
  const client = readClient(qmsIdentity.rpc);
  const deployer = "0x0000000000000000000000000000000000000100";
  const factory = getCreateAddress({ from: deployer, nonce: 1n }).toLowerCase();
  const wrapper = getCreateAddress({ from: deployer, nonce: 0n }).toLowerCase();
  const evidence = await preflight(client, { deployer, factory, wrapper });
  const selected = selectActive(registry, qmsIdentity, "qms-testnet", historicalAddresses);
  const verifier = createDeploymentVerifier(client, qmsIdentity, activeDeployment);
  try {
    const status = await verifier.check();
    const historicalCode = await Promise.all(Object.entries(historical.addresses).map(async ([role, address]) => {
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("Malformed historical address.");
      const code = await client.getCode({ address: `0x${address.slice(2)}` });
      if (code !== undefined && !/^0x(?:[a-f0-9]{2})*$/i.test(code)) throw new Error("Malformed historical runtime response.");
      return { role, address, runtimeBytes: code ? (code.length - 2) / 2 : 0 };
    }));
    let blockedWrites: { probes: number; walletCalls: number } | undefined;
    if (!selected && status.status === "unconfigured") {
      const bind = createWriteGuard(verifier, client, async () => {});
      const historicalRouter = historical.addresses.DEXRouter as Address;
      const mock = historical.addresses.TestUSDC as Address;
      const secondMock = historical.addresses.TestUSDT as Address;
      const wrapped = historical.addresses.WQMS as Address;
      const pair = historicalRouter; // Placeholder target exercises dispatch rejection before any wallet call.
      const tokens = [wrapped, mock] as const;
      const probes = [
        ["swap", mock, "approve"], ["add", mock, "approve"], ["add", wrapped, "approve"],
        ["remove", pair, "approve"],
        ["swap", historicalRouter, "swapExactTokensForTokens"],
        ["swap", historicalRouter, "swapExactQMSForTokens"],
        ["swap", historicalRouter, "swapExactTokensForQMS"],
        ["add", historicalRouter, "addLiquidity"], ["add", historicalRouter, "addLiquidityQMS"],
        ["remove", historicalRouter, "removeLiquidity"], ["remove", historicalRouter, "removeLiquidityQMS"],
        ["faucet", mock, "faucet"], ["faucet", secondMock, "faucet"],
      ] as const;
      let walletCalls = 0;
      for (const [mode, address, functionName] of probes) {
        const scope: WriteScope = mode === "faucet" ? { mode, token: address } : { mode, tokens };
        try {
          await bind(null, scope)({ address, functionName }, async () => { walletCalls++; });
          throw new Error("Unexpected successful write probe.");
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes("deployment verification is required")) throw error;
        }
      }
      blockedWrites = { probes: probes.length, walletCalls };
    }
    console.log(JSON.stringify({
      network: evidence.identity, compiler: evidence.build.compiler, reproducedRoles: evidence.reproducedRoles,
      activeDeployment: selected?.deploymentId ?? null, status: status.status, historical: historicalCode, blockedWrites,
    }, null, 2));
    if (selected && status.status !== "ready") throw new Error("The selected deployment failed preflight.");
  } finally {
    verifier.invalidate();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Preflight failed.");
  process.exitCode = 1;
});
