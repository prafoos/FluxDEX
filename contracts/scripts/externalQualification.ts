import { keccak256 } from "viem";
import { qmsIdentity } from "../../frontend/src/lib/deploymentRecord";
import {
  buildExternalAdmissionCandidates, externalAssets, externalPolicy,
  parseExternalAdmissionCandidate, verifyExternalAdmission,
} from "../../frontend/src/lib/externalAssets";
import { readClient } from "./deploymentOps";

async function main() {
  const client = readClient(qmsIdentity.rpc);
  const [chainId, genesis] = await Promise.all([client.getChainId(), client.getBlock({ blockNumber: 0n })]);
  const network = { chainId, genesisHash: genesis.hash };
  if (network.chainId !== qmsIdentity.chainId || network.genesisHash !== qmsIdentity.genesisHash) {
    throw new Error("Unexpected QMS network identity.");
  }
  const block = await client.getBlock({ blockTag: "latest" });
  const candidates = buildExternalAdmissionCandidates().map(parseExternalAdmissionCandidate);
  const verified = await verifyExternalAdmission(client, {
    version: 1, policy: externalPolicy,
    assets: candidates.map(({ assets: [asset] }) => ({
      ...asset, acknowledgement: "owner-mint-and-liquidity-dilution",
    })),
  }, block.number);
  const runtimes = await Promise.all(externalAssets.map(async (asset) => {
    const code = await client.getCode({ address: asset.address, blockNumber: block.number });
    if (!code || code === "0x" || keccak256(code) !== asset.runtimeHash) {
      throw new Error(asset.symbol + " runtime differs from pinned evidence.");
    }
    return { symbol: asset.symbol, address: asset.address, runtimeHash: asset.runtimeHash };
  }));
  if ((await client.getBlock({ blockNumber: block.number })).hash !== block.hash) {
    throw new Error("Qualification block changed during review.");
  }
  console.log(JSON.stringify({
    network, blockNumber: String(block.number), blockHash: block.hash,
    verified: verified.map(({ symbol, decimals, owner }) => ({ symbol, decimals, owner })), runtimes, candidates,
  }, null, 2));
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
