import { keccak256, parseAbi, zeroAddress, type Address, type PublicClient } from "viem";
import { bounded, eligibleAsset, sameAddress, type Ready } from "./deployment";

const poolAbi = parseAbi([
  "function getPair(address,address) view returns (address)",
  "function factory() view returns (address)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function reserve0() view returns (uint256)",
  "function reserve1() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
]);

export const curatedPairs = [["WQMS", "TestUSDC"], ["WQMS", "TestUSDT"], ["TestUSDC", "TestUSDT"]] as const;
type Pair = { tokens: readonly [Address, Address]; factory: Address; blockNumber: bigint };
export type PoolEntry = Pair & (
  { status: "not-created" | "unverified" | "unavailable" } |
  { status: "funded" | "empty"; address: Address; token0: Address; token1: Address; runtimeHash: Address; reserves: readonly [bigint, bigint]; totalSupply: bigint; feeBps: 30 }
);

export async function readPool(client: PublicClient, deployment: Ready, tokens: Pair["tokens"]): Promise<PoolEntry> {
  const { contracts: { DEXFactory: factory }, blockNumber } = deployment;
  const base = { tokens, factory, blockNumber };
  if (sameAddress(...tokens) || tokens.some((token) => !eligibleAsset(deployment, token))) {
    return { ...base, status: "unverified" };
  }
  try {
    return await bounded(async () => {
      const lookup = { address: factory, abi: poolAbi, functionName: "getPair", blockNumber } as const;
      const [address, reverse] = await Promise.all([
        client.readContract({ ...lookup, args: tokens }),
        client.readContract({ ...lookup, args: [tokens[1], tokens[0]] }),
      ]);
      if (!sameAddress(address, reverse)) return { ...base, status: "unverified" } as const;
      if (sameAddress(address, zeroAddress)) return { ...base, status: "not-created" } as const;
      if (deployment.retiredAddresses.includes(address.toLowerCase())) return { ...base, status: "unverified" } as const;
      const read = { address, abi: poolAbi, blockNumber } as const;
      const [code, pairFactory, token0, token1, reserve0, reserve1, totalSupply] = await Promise.all([
        client.getCode({ address, blockNumber }),
        client.readContract({ ...read, functionName: "factory" }),
        client.readContract({ ...read, functionName: "token0" }),
        client.readContract({ ...read, functionName: "token1" }),
        client.readContract({ ...read, functionName: "reserve0" }),
        client.readContract({ ...read, functionName: "reserve1" }),
        client.readContract({ ...read, functionName: "totalSupply" }),
      ]);
      const [first, second] = [...tokens].map((token) => token.toLowerCase()).sort();
      if (!code || !/^0x(?:[\da-f]{2})+$/i.test(code) || !sameAddress(pairFactory, factory) ||
          !sameAddress(token0, first) || !sameAddress(token1, second) ||
          (reserve0 === 0n) !== (reserve1 === 0n) || (reserve0 > 0n && totalSupply === 0n)) {
        return { ...base, status: "unverified" } as const;
      }
      return {
        ...base, status: reserve0 > 0n ? "funded" : "empty", address, token0, token1,
        runtimeHash: keccak256(code), reserves: [reserve0, reserve1], totalSupply, feeBps: 30,
      } as const;
    });
  } catch {
    return { ...base, status: "unavailable" };
  }
}

export function readCuratedPools(client: PublicClient, deployment: Ready) {
  const pairs: [Address, Address][] = curatedPairs.map(([left, right]) => [deployment.contracts[left], deployment.contracts[right]]);
  const addresses: Address[] = [deployment.contracts.WQMS, deployment.contracts.TestUSDC, deployment.contracts.TestUSDT];
  for (const { address } of deployment.externalAssets ?? []) {
    for (const counterpart of addresses) pairs.push([counterpart, address]);
    addresses.push(address);
  }
  return Promise.all(pairs.map((tokens) => readPool(client, deployment, tokens)));
}

export function fundedCounterparts(pools: readonly PoolEntry[], token?: Address): Address[] {
  if (!token) return [];
  return pools.flatMap((pool) => {
    if (pool.status !== "funded") return [];
    if (sameAddress(pool.token0, token)) return [pool.token1];
    if (sameAddress(pool.token1, token)) return [pool.token0];
    return [];
  });
}

export const poolLabels = {
  funded: "Active pool",
  empty: "Empty pool",
  "not-created": "New pool",
  unverified: "Unavailable",
  unavailable: "Unavailable",
} as const;

export function findPool(pools: readonly PoolEntry[], a?: Address, b?: Address) {
  if (!a || !b || sameAddress(a, b)) return undefined;
  return pools.find(({ tokens: [left, right] }) =>
    (sameAddress(left, a) && sameAddress(right, b)) || (sameAddress(left, b) && sameAddress(right, a)));
}
