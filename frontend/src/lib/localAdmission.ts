import { keccak256, parseAbi, type Address, type Hash, type PublicClient } from "viem";
import { hash, jsonDigest } from "./deploymentRecord";

export const fixtureDecimals = { USDC: 6, USDT: 6, WETH: 18, WBTC: 8 } as const;
type Symbol = keyof typeof fixtureDecimals;
export type LocalFixture = {
  address: Address;
  symbol: Symbol;
  decimals: number;
  runtimeHash: Hash;
};
export type LocalAdmission = {
  chainId: 31337;
  genesisHash: Hash;
  deploymentId: string;
  approval: "local-swap-and-liquidity";
  assets: LocalFixture[];
  digest: Hash;
};

export function parseLocalAdmission(value: unknown, deployment: {
  chainId: number; genesisHash?: string; deploymentId?: string;
}, excluded: readonly string[]): LocalAdmission {
  const admission = value as LocalAdmission;
  if (!admission || admission.chainId !== 31337 || deployment.chainId !== 31337 ||
      !hash(admission.genesisHash) || admission.genesisHash !== deployment.genesisHash ||
      !admission.deploymentId || admission.deploymentId !== deployment.deploymentId ||
      admission.approval !== "local-swap-and-liquidity" || !Array.isArray(admission.assets) ||
      admission.assets.length !== 4) throw new Error("Invalid local admission identity.");
  const { digest, ...body } = admission;
  if (jsonDigest(body) !== digest) throw new Error("Local admission digest mismatch.");
  const addresses = new Set(excluded.map((address) => address.toLowerCase()));
  const symbols = new Set<string>();
  for (const fixture of admission.assets) {
    if (!fixture || !/^0x[0-9a-f]{40}$/.test(fixture.address) || /^0x0{40}$/.test(fixture.address) ||
        !hash(fixture.runtimeHash) || !Object.prototype.hasOwnProperty.call(fixtureDecimals, fixture.symbol) ||
        fixtureDecimals[fixture.symbol] !== fixture.decimals ||
        addresses.has(fixture.address) || symbols.has(fixture.symbol)) throw new Error("Invalid local asset fixture.");
    addresses.add(fixture.address);
    symbols.add(fixture.symbol);
  }
  return admission;
}

const abi = parseAbi(["function decimals() view returns (uint8)"]);

export async function verifyLocalAdmission(client: PublicClient, admission: LocalAdmission, blockNumber: bigint) {
  return Promise.all(admission.assets.map(async (fixture) => {
    const at = { address: fixture.address, blockNumber };
    const [code, decimals] = await Promise.all([
      client.getCode(at),
      client.readContract({ ...at, abi, functionName: "decimals" }),
    ]);
    if (!code || code === "0x" || keccak256(code) !== fixture.runtimeHash || decimals !== fixture.decimals) {
      throw new Error("Local fixture runtime or decimals changed.");
    }
    return { ...fixture, name: "Local " + fixture.symbol, localFixture: true as const };
  }));
}
