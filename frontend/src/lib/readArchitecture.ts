import type { Address } from "viem";

export const readFreshness = Object.freeze({
  immutable: { staleTime: 300_000, gcTime: 1_800_000, retry: 2 },
  deployment: { staleTime: 15_000, gcTime: 300_000, retry: 2 },
  publicPool: { staleTime: 10_000, gcTime: 300_000, retry: 2 },
  accountBalance: { staleTime: 5_000, gcTime: 300_000, retry: 2 },
  allowance: { staleTime: 3_000, gcTime: 300_000, retry: 1 },
  faucet: { staleTime: 5_000, gcTime: 300_000, retry: 2 },
  quoteDisplay: { staleTime: 5_000, gcTime: 60_000, retry: 1 },
});

export function normalizeAddress(address: string): string {
  return address.toLowerCase();
}

export function canonicalBigint(value: bigint | number | string): string {
  if (typeof value === "bigint") return `bigint:${value.toString(10)}`;
  if (typeof value === "number") return `number:${value.toString(10)}`;
  return `string:${value}`;
}

export type CanonicalReadKey = Readonly<{
  category: "nativeBalance" | "tokenBalance" | "allowance" | "pair" | "pool" | "lp" | "faucet" | "metadata";
  chainId: number;
  genesis: string;
  deployment: string;
  account?: string;
  contract?: string;
  spender?: string;
  args?: readonly string[];
  block?: string;
}>;

export function canonicalReadKey(input: CanonicalReadKey) {
  return Object.freeze([
    "read",
    input.category,
    input.chainId,
    normalizeAddress(input.genesis),
    normalizeAddress(input.deployment),
    input.account ? normalizeAddress(input.account) : undefined,
    input.contract ? normalizeAddress(input.contract) : undefined,
    input.spender ? normalizeAddress(input.spender) : undefined,
    input.args?.map((arg) => /^0x[\da-f]{40}$/i.test(arg) ? normalizeAddress(arg) : arg),
    input.block ? canonicalBigint(input.block) : undefined,
  ] as const);
}

export function batchKey(addresses: readonly Address[], args: readonly string[] = []): string {
  return [...addresses.map(normalizeAddress), ...args.map((arg) => normalizeAddress(arg))].join("|");
}

export class ReadInstrumentation {
  private counts = {
    httpRequests: 0,
    rpcOperations: 0,
    contractCalls: 0,
    duplicateReads: 0,
    failedReads: 0,
    retryAttempts: 0,
  };
  record(patch: Partial<typeof this.counts>) {
    for (const [key, value] of Object.entries(patch)) {
      if (typeof value === "number") this.counts[key as keyof typeof this.counts] += value;
    }
  }
  snapshot() { return Object.freeze({ ...this.counts }); }
  reset() { this.counts = { httpRequests: 0, rpcOperations: 0, contractCalls: 0, duplicateReads: 0, failedReads: 0, retryAttempts: 0 }; }
}

export const readInstrumentation = new ReadInstrumentation();

export function deduplicatingRunner<Key, Value>() {
  const inflight = new Map<string, Promise<Value>>();
  return {
    async run(key: Key, work: () => Promise<Value>): Promise<Value> {
      const serialized = typeof key === "string" ? key : JSON.stringify(key);
      const existing = inflight.get(serialized);
      if (existing) {
        readInstrumentation.record({ duplicateReads: 1 });
        return existing;
      }
      const pending = work().finally(() => inflight.delete(serialized));
      inflight.set(serialized, pending);
      return pending;
    },
  };
}

export function retryDelay(attempt: number, error: unknown): number {
  if (typeof error === "object" && error !== null && "status" in error &&
      (error.status === 429 || error.status === 503)) {
    return Math.min(5_000, 250 * (2 ** attempt)) + Math.floor(Math.random() * 100);
  }
  return 250 * (attempt + 1);
}

export function isDeterministicReadError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && (error.code === -32601 || error.code === -32602)) return true;
  if ("shortMessage" in error && typeof error.shortMessage === "string") {
    return /execution reverted|contract function reverted|invalid params/i.test(error.shortMessage);
  }
  return false;
}

export function reductionPercent(baseline: number, optimized: number): number {
  if (baseline === 0) return 0;
  return ((baseline - optimized) / baseline) * 100;
}
