import { keccak256, parseAbi, toHex, type Address, type PublicClient } from "viem";

export const externalAcquisitionUrl = "https://testnet.qwap.xyz/";
export const externalEvidenceBlock = 113624n;
export const externalAssets = [
  { symbol: "USDC", name: "QWAP USD Coin", decimals: 6,
    address: "0xdd4d61df875cc613e1372c78827a5f4c2741bf11",
    runtimeHash: "0xe99aaea4db88aa9d18971c706ee57aa91099d04dcb126f16f3ca9f8a96fc44b5",
    issuance: "owner-mintable", chainId: 19480,
    admissionStatus: "compatibility-verified", swapEligible: true, liquidityEligible: true,
    acquisitionMethod: "qwap-page", sourceProvenance: "QMS/QWAP testnet verified source",
    owner: "0xd83a953b8af73e9198e58f23f0ca46c0a8d87dff" },
  { symbol: "USDT", name: "QWAP Tether USD", decimals: 6,
    address: "0x5d1386fc130143f92511bc2d18124d3e414ed429",
    runtimeHash: "0x4a6af5d3e4f58b8b52a8f60157fcc64440c0b4856b89d195b60190a768dffe15",
    issuance: "owner-mintable", chainId: 19480,
    admissionStatus: "compatibility-verified", swapEligible: true, liquidityEligible: true,
    acquisitionMethod: "qwap-page", sourceProvenance: "QMS/QWAP testnet verified source",
    owner: "0xd83a953b8af73e9198e58f23f0ca46c0a8d87dff" },
  { symbol: "WETH", name: "QWAP Wrapped Ether", decimals: 18,
    address: "0x43d7c8434a5290a32c8725224870ad6f85132a31",
    runtimeHash: "0xf65bf38c6b28cc34a99a88a4a62763c6811aa0750e99d6eb829e79cf913dc830",
    issuance: "owner-mintable", chainId: 19480,
    admissionStatus: "compatibility-verified", swapEligible: true, liquidityEligible: true,
    acquisitionMethod: "qwap-page", sourceProvenance: "QMS/QWAP testnet verified source",
    owner: "0xd83a953b8af73e9198e58f23f0ca46c0a8d87dff" },
  { symbol: "WBTC", name: "QWAP Wrapped Bitcoin", decimals: 8,
    address: "0x5ebfe302200a5b22e182a5c0d10444fe44b2a678",
    runtimeHash: "0xf059c9f7db9f0f1556ae43cac1ce28ca45ba07170e0fad052a0d3b5253ff8c03",
    issuance: "owner-mintable", chainId: 19480,
    admissionStatus: "compatibility-verified", swapEligible: true, liquidityEligible: true,
    acquisitionMethod: "qwap-page", sourceProvenance: "QMS/QWAP testnet verified source",
    owner: "0xd83a953b8af73e9198e58f23f0ca46c0a8d87dff" },
  { symbol: "WQMS", name: "QWAP Wrapped QMS", decimals: 18,
    address: "0x9aa510295ac664a3d5a3182a3efe959de2b12c34",
    runtimeHash: "0x202001f48dc337a326d9a0a92e6e610a4f965257b38bf6e6edcd84aa9706c4e6",
    issuance: "native-backed", chainId: 19480,
    admissionStatus: "admission-rejected", swapEligible: false, liquidityEligible: false,
    acquisitionMethod: "external-only", sourceProvenance: "QMS/QWAP testnet wrapper",
    owner: null },
] as const;

export const externalPolicy = "qwap-testnet-owner-mint-risk-v1";
export const reviewedOwner = "0xd83a953b8af73e9198e58f23f0ca46c0a8d87dff";
const implementationSlot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const reviewedBlockHash = "0x746dd5a3542dd6d74ed67f7b82ea54ab19d57e9a300ce0f7c6c15e5555da9d53";
const externalNames = ["USD Coin", "Tether USD", "Wrapped Ether", "Wrapped Bitcoin"];

export type ExternalAdmission = {
  version: 1;
  policy: typeof externalPolicy;
  assets: readonly {
    address: Address;
    runtimeHash: string;
    owner: Address;
    decimals: number;
    acknowledgement: "owner-mint-and-liquidity-dilution";
  }[];
};
export type ExternalAsset = (typeof externalAssets)[number];

export type ExternalAdmissionCandidate = {
  version: 2;
  policy: typeof externalPolicy;
  chainId: 19480;
  genesisHash: "0xd6cc3645464c52b28689279443579352b41211474f0ed14b1fb9115b341cc8dc";
  verificationBlock: 113624;
  verificationBlockHash: "0x746dd5a3542dd6d74ed67f7b82ea54ab19d57e9a300ce0f7c6c15e5555da9d53";
  approvalStatus: "candidate-not-approved";
  assets: readonly {
    address: Address;
    symbol: string;
    decimals: number;
    name: string;
    runtimeHash: `0x${string}`;
    sourceProvenance: string;
    owner: Address;
    administrativeCapabilities: {
      minting: "owner-controlled";
      burning: "insufficient-evidence";
      proxy: "none";
      pausing: "insufficient-evidence";
      blacklisting: "insufficient-evidence";
      transferRestrictions: "insufficient-evidence";
      transferTax: "insufficient-evidence";
      rebasing: "insufficient-evidence";
    };
    acquisitionMethod: "qwap-page";
    swapEligibleProposal: true;
    liquidityEligibleProposal: true;
    economicTrustLimitations: "testnet-owner-mint-and-liquidity-dilution-risk";
  }[];
  digest: `0x${string}`;
};

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  if (value === null || typeof value === "boolean" || typeof value === "string" ||
      (typeof value === "number" && Number.isSafeInteger(value))) return JSON.stringify(value);
  throw new Error("Invalid admission candidate value.");
}

export function externalAdmissionCandidateDigest(candidate: Omit<ExternalAdmissionCandidate, "digest">): `0x${string}` {
  const { digest: _digest, ...body } = candidate as ExternalAdmissionCandidate;
  return keccak256(toHex(canonical(body)));
}

export function buildExternalAdmissionCandidates(): readonly ExternalAdmissionCandidate[] {
  return externalAssets.flatMap((asset) => {
    if (asset.issuance !== "owner-mintable") return [];
    const unsorted = {
      version: 2,
      policy: externalPolicy,
      chainId: 19480,
      genesisHash: "0xd6cc3645464c52b28689279443579352b41211474f0ed14b1fb9115b341cc8dc" as const,
      verificationBlock: 113624,
      verificationBlockHash: reviewedBlockHash,
      approvalStatus: "candidate-not-approved" as const,
      assets: [{
        address: asset.address,
        symbol: asset.symbol,
        decimals: asset.decimals,
        name: asset.name,
        runtimeHash: asset.runtimeHash,
        sourceProvenance: `${asset.address} at QMS/QWAP testnet block 113624`,
        owner: reviewedOwner,
        administrativeCapabilities: {
          minting: "owner-controlled",
          burning: "insufficient-evidence",
          proxy: "none",
          pausing: "insufficient-evidence",
          blacklisting: "insufficient-evidence",
          transferRestrictions: "insufficient-evidence",
          transferTax: "insufficient-evidence",
          rebasing: "insufficient-evidence",
        },
        acquisitionMethod: "qwap-page",
        swapEligibleProposal: true,
        liquidityEligibleProposal: true,
        economicTrustLimitations: "testnet-owner-mint-and-liquidity-dilution-risk",
      }],
    } as const;
    return [{ ...unsorted, digest: externalAdmissionCandidateDigest(unsorted) }];
  });
}

export function parseExternalAdmissionCandidate(value: unknown): ExternalAdmissionCandidate {
  const candidate = value as ExternalAdmissionCandidate;
  if (!candidate || candidate.version !== 2 || candidate.policy !== externalPolicy ||
      candidate.chainId !== 19480 || candidate.genesisHash !== "0xd6cc3645464c52b28689279443579352b41211474f0ed14b1fb9115b341cc8dc" ||
      candidate.verificationBlock !== 113624 ||
      candidate.verificationBlockHash !== reviewedBlockHash ||
      candidate.approvalStatus !== "candidate-not-approved" ||
      !Array.isArray(candidate.assets) || candidate.assets.length !== 1) {
    throw new Error("Invalid external admission candidate.");
  }
  const entry = candidate.assets[0];
  const reviewed = externalAssets.find((asset) => asset.address === entry.address);
  if (!reviewed || reviewed.issuance !== "owner-mintable" ||
      !/^0x[0-9a-f]{64}$/i.test(entry.runtimeHash) ||
      entry.runtimeHash !== reviewed.runtimeHash || entry.decimals !== reviewed.decimals ||
      entry.owner !== reviewedOwner || entry.acquisitionMethod !== "qwap-page" ||
      entry.swapEligibleProposal !== true || entry.liquidityEligibleProposal !== true ||
      entry.administrativeCapabilities?.minting !== "owner-controlled") {
    throw new Error("External admission candidate is outside the reviewed trust policy.");
  }
  if (candidate.digest !== externalAdmissionCandidateDigest(candidate)) {
    throw new Error("External admission candidate digest mismatch.");
  }
  if (!buildExternalAdmissionCandidates().some(({ digest }) => digest === candidate.digest)) {
    throw new Error("External admission candidate differs from reviewed evidence.");
  }
  return candidate;
}

export function parseExternalAdmission(value: unknown, excluded: readonly string[]): ExternalAdmission {
  const admission = value as ExternalAdmission;
  if (admission?.version !== 1 || admission.policy !== externalPolicy || !Array.isArray(admission.assets) ||
      !admission.assets.length || admission.assets.length > 4 ||
      new Set(admission.assets.map((entry) => entry?.address)).size !== admission.assets.length) {
    throw new Error("Invalid external admission.");
  }
  for (const entry of admission.assets) {
    const reviewed = externalAssets.find((asset) => asset.address === entry?.address);
    if (!reviewed || reviewed.issuance !== "owner-mintable" || reviewed.runtimeHash !== entry.runtimeHash ||
        reviewed.decimals !== entry.decimals || entry.owner !== reviewedOwner ||
        entry.acknowledgement !== "owner-mint-and-liquidity-dilution" ||
        excluded.some((address) => address.toLowerCase() === entry.address)) throw new Error("External asset is outside the reviewed policy.");
  }
  return admission;
}

const abi = parseAbi([
  "function name() view returns (string)", "function symbol() view returns (string)",
  "function decimals() view returns (uint8)", "function owner() view returns (address)",
]);

export async function verifyExternalAdmission(client: PublicClient, admission: ExternalAdmission, blockNumber: bigint) {
  const evidence = await client.getBlock({ blockNumber: externalEvidenceBlock });
  if (evidence.number !== externalEvidenceBlock || evidence.hash !== reviewedBlockHash || blockNumber < externalEvidenceBlock) {
    throw new Error("External asset evidence block is noncanonical.");
  }
  return Promise.all(admission.assets.map(async (entry) => {
    const index = externalAssets.findIndex((asset) => asset.address === entry.address);
    const reviewed = externalAssets[index];
    const at = { address: entry.address, blockNumber };
    const [code, slot, name, symbol, decimals, owner] = await Promise.all([
      client.getCode(at), client.getStorageAt({ ...at, slot: implementationSlot }),
      client.readContract({ ...at, abi, functionName: "name" }), client.readContract({ ...at, abi, functionName: "symbol" }),
      client.readContract({ ...at, abi, functionName: "decimals" }), client.readContract({ ...at, abi, functionName: "owner" }),
    ]);
    if (!code || code === "0x" || keccak256(code) !== entry.runtimeHash || !slot || !/^0x0{64}$/i.test(slot) ||
        name !== externalNames[index] || symbol !== reviewed.symbol || decimals !== entry.decimals ||
        owner.toLowerCase() !== entry.owner) throw new Error("External asset identity or administration changed.");
    return reviewed;
  }));
}
