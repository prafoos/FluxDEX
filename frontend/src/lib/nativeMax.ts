export const nativeMaxGas = { swap: 200_000n, liquidity: 250_000n, initialLiquidity: 2_100_000n } as const;

export function nativeMaxAmount(balance: bigint, gas: bigint, feePerGas?: bigint): bigint | undefined {
  if (feePerGas === undefined || feePerGas <= 0n) return undefined;
  const reserve = gas * feePerGas;
  return balance > reserve ? balance - reserve : 0n;
}
