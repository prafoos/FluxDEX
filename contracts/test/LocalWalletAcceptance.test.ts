import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { keccak256, type PublicClient } from "viem";
import { selectLocalRelease } from "../../frontend/src/lib/walletEnvironment";
import { fixtureDecimals, parseLocalAdmission, verifyLocalAdmission } from "../../frontend/src/lib/localAdmission";
import { jsonDigest, qmsIdentity, recordDigest, selectActive } from "../../frontend/src/lib/deploymentRecord";

const serialized = fs.readFileSync(path.resolve(__dirname, "../../docs/audit/guarded-release-local-record.json"), "utf8");
const release = selectLocalRelease(serialized);
const identity = { ...release.network, deploymentId: release.deploymentId };
const assets = Object.entries(fixtureDecimals).map(([symbol, decimals], index) => ({
  address: "0x" + (index + 100).toString(16).padStart(40, "0"),
  symbol, decimals, runtimeHash: keccak256("0x6000"),
}));
const terms = {
  chainId: 31337, genesisHash: identity.genesisHash, deploymentId: identity.deploymentId,
  approval: "local-swap-and-liquidity", assets,
};
const sign = (body: typeof terms) => ({ ...body, digest: jsonDigest(body) });

describe("Isolated wallet release and admission", () => {
  it("selects only verified local records and cannot select one through QMS identity", () => {
    const { chainId, genesisHash } = release.network;
    assert.equal(selectActive({
      schemaVersion: 1, historical: [], records: [release],
      active: [{ chainId, genesisHash, deploymentId: release.deploymentId }],
    }, qmsIdentity, "qms-testnet"), undefined);
    const candidate = { ...release, status: "candidate" as const };
    assert.throws(() => selectLocalRelease(JSON.stringify({ ...candidate, digest: recordDigest(candidate) })), /unverified/);
  });

  it("rejects candidate, tampered, wrong-network, wrong-decimal and core-role admission", () => {
    assert.equal(parseLocalAdmission(sign(terms), identity, []).assets.length, 4);
    assert.throws(() => parseLocalAdmission({ ...sign(terms), approval: "candidate-not-approved" }, identity, []));
    assert.throws(() => parseLocalAdmission({ ...sign(terms), assets: [...assets].reverse() }, identity, []), /digest/);
    assert.throws(() => parseLocalAdmission(sign(terms), { ...identity, ...qmsIdentity }, []), /identity/);
    const wrongDecimals = [{ ...assets[0], decimals: 18 as const }, ...assets.slice(1)];
    assert.throws(() => parseLocalAdmission(sign({ ...terms, assets: wrongDecimals }), identity, []), /fixture/);
    assert.throws(() => parseLocalAdmission(sign(terms), identity, [assets[0].address]), /fixture/);
  });

  it("requires on-chain runtime and decimals before returning eligible fixture tokens", async () => {
    const admission = parseLocalAdmission(sign(terms), identity, []);
    const client = {
      getCode: async () => "0x6000",
      readContract: async ({ address }: { address: string }) => assets.find((asset) => asset.address === address)?.decimals,
    };
    assert.equal((await verifyLocalAdmission(client as unknown as PublicClient, admission, 10n)).length, 4);
    await assert.rejects(verifyLocalAdmission({ ...client, getCode: async () => "0x6001" } as unknown as PublicClient, admission, 10n), /runtime/);
    await assert.rejects(verifyLocalAdmission({ ...client, readContract: async () => 0 } as unknown as PublicClient, admission, 10n), /decimals/);
  });
});
