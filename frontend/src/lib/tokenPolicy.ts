import { isAddress, maxUint256, parseUnits, zeroAddress, type Address } from "viem";
import type { Token } from "../types";

export const nativeQms = { name: "QMS", symbol: "QMS", decimals: 18, native: true } as const;
export const assetPolicy = {
  WQMS: { name: "Wrapped QMS", symbol: "WQMS", decimals: 18, testOnly: false },
  TestUSDC: { name: "Test USDC", symbol: "tUSDC", decimals: 18, testOnly: true },
  TestUSDT: { name: "Test USDT", symbol: "tUSDT", decimals: 18, testOnly: true },
} as const;
export const assetRoles = Object.keys(assetPolicy) as (keyof typeof assetPolicy)[];

export function assetAddress(value?: string): Address | undefined {
  return value && isAddress(value) && value.toLowerCase() !== zeroAddress ? value : undefined;
}

export function assetRole(contracts: Partial<Record<keyof typeof assetPolicy, string>> | undefined, address: string) {
  return assetRoles.find((role) => assetAddress(contracts?.[role])?.toLowerCase() === address.toLowerCase());
}

export function sameToken(left: Token, right: Token): boolean {
  return Boolean(left.native) === Boolean(right.native) &&
    left.address?.toLowerCase() === right.address?.toLowerCase();
}

export function parseTokenAmount(value: string, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255 || !/^\d*(?:\.\d*)?$/.test(value)) {
    throw new Error("Invalid token amount or decimals.");
  }
  const fraction = value.split(".")[1]?.replace(/0+$/, "") ?? "";
  if (fraction.length > decimals) throw new Error("Amount exceeds token precision.");
  const amount = parseUnits(value, decimals);
  if (amount > maxUint256) throw new Error("Amount exceeds uint256.");
  return amount;
}
