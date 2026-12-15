import type { Address, Hash } from "viem";

export type TransactionHistoryEntry = Readonly<{
  hash: Hash;
  account: Address;
  chainId: number;
  deploymentIdentity: string;
  operationType: "swap" | "liquidity-add" | "liquidity-remove" | "faucet";
  status: "pending" | "success" | "reverted";
  submittedAt: number;
  confirmedAt?: number;
  blockNumber?: string;
  blockHash?: Hash;
  intent: Readonly<Record<string, unknown>>;
}>;

const storageKey = "fluxdex.transaction-history.v1";
const storageLimit = 25;

function isBrowser(): boolean {
  return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
}

export function readTransactionHistory(account?: Address): readonly TransactionHistoryEntry[] {
  if (!isBrowser()) return [];
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return [];
    const entries = JSON.parse(raw) as TransactionHistoryEntry[];
    return Array.isArray(entries)
      ? entries.filter((entry) => !account || entry.account.toLowerCase() === account.toLowerCase())
      : [];
  } catch {
    return [];
  }
}

export function persistTransactionHistory(entry: TransactionHistoryEntry): readonly TransactionHistoryEntry[] {
  if (!isBrowser()) return [];
  const entries = readTransactionHistory();
  const retained = [entry, ...entries.filter((item) =>
    !(item.hash.toLowerCase() === entry.hash.toLowerCase() &&
      item.account.toLowerCase() === entry.account.toLowerCase()))].slice(0, storageLimit);
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(retained));
  } catch {
    return retained;
  }
  return retained;
}
