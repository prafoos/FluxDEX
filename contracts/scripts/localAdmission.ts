import { readFileSync } from "node:fs";
import { ethers } from "hardhat";
import { keccak256, type Address, type Hex } from "viem";
import { fixtureDecimals } from "../../frontend/src/lib/localAdmission";
import { jsonDigest, parseDeploymentRecord } from "../../frontend/src/lib/deploymentRecord";
import { assertLocalNode, atomicJson, localOnly, readClient, verifyDeployment } from "./deploymentOps";

async function main() {
  localOnly();
  const { FLUXDEX_RECORD_FILE, FLUXDEX_LOCAL_ADMISSION_FILE } = process.env;
  if (!FLUXDEX_RECORD_FILE || !FLUXDEX_LOCAL_ADMISSION_FILE) throw new Error("Set local release and admission paths.");
  const record = parseDeploymentRecord(JSON.parse(readFileSync(FLUXDEX_RECORD_FILE, "utf8")));
  if (record.environment !== "local" || record.status !== "verified") throw new Error("A verified local record is required.");
  const rpc = "http://127.0.0.1:8545";
  const client = readClient(rpc);
  await assertLocalNode(client);
  await verifyDeployment(record, client);
  const provider = new ethers.JsonRpcProvider(rpc);
  try {
    const signer = await provider.getSigner("0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266");
    const fixture = await ethers.getContractFactory("WithdrawalToken", signer);
    const assets = [];
    for (const [symbol, decimals] of Object.entries(fixtureDecimals)) {
      const token = await fixture.deploy(decimals);
      await token.waitForDeployment();
      const address = (await token.getAddress()).toLowerCase() as Address;
      await (await token.mint(await signer.getAddress(), ethers.parseUnits("20000", decimals))).wait();
      const runtimeHash = keccak256(await provider.getCode(address) as Hex);
      assets.push({ address, symbol, decimals, runtimeHash });
    }
    const body = {
      chainId: 31337, genesisHash: record.network.genesisHash, deploymentId: record.deploymentId,
      approval: "local-swap-and-liquidity", assets,
    };
    atomicJson(FLUXDEX_LOCAL_ADMISSION_FILE, { ...body, digest: jsonDigest(body) });
  } finally {
    provider.destroy();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
