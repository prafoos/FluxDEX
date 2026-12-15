import { isAddress, maxUint256, type Address, type Hex } from "viem";

export type SwapQuote = Readonly<{
  id: string;
  operationType: "swap";
  chainId: number;
  deploymentIdentity: string;
  router: Address;
  factory: Address;
  pair: Address;
  inputToken: Address;
  outputToken: Address;
  inputIsNative: boolean;
  outputIsNative: boolean;
  route: readonly Address[];
  tokenOrdering: readonly ("0" | "1")[];
  amountIn: bigint;
  amountOutExpected: bigint;
  amountOutMinimum: bigint;
  slippageBps: number;
  recipient: Address;
  nativeValue: bigint;
  blockNumber: bigint;
  blockHash: Hex;
  createdAt: number;
  expiresAt: number;
  deadline: bigint;
  approvalRequired: boolean;
  approvalTarget: Address;
  priceImpactBps: number;
  protocolFeeBps: 30;
}>;

export function parseSlippageBps(value: string | number): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value * 100) ||
        value < 0 || value > 50) throw new Error("Invalid slippage tolerance.");
    return Math.round(value * 100);
  }
  if (value === "" || !/^\d*(?:\.\d*)?$/.test(value)) throw new Error("Invalid slippage tolerance.");
  const [whole = "0", fraction = ""] = value.split(".");
  if (fraction.length > 2) throw new Error("Slippage supports at most two decimal places.");
  const bps = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isInteger(bps) || bps < 0 || bps > 5000) throw new Error("Slippage must be between 0% and 50%");
  return bps;
}

export function minimumOutput(amountOut: bigint, slippageBps: number): bigint {
  if (amountOut <= 0n) throw new Error("The quote has no positive output.");
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 5000) {
    throw new Error("Invalid slippage tolerance.");
  }
  const minimum = amountOut * BigInt(10_000 - slippageBps) / 10_000n;
  if (minimum === 0n) throw new Error("The expected output is too small for a protected quote.");
  if (minimum > maxUint256) throw new Error("Minimum output exceeds uint256.");
  return minimum;
}

export function quoteOutputAmount(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const amountInWithFee = amountIn * 997n;
  return amountInWithFee * reserveOut / (reserveIn * 1000n + amountInWithFee);
}

export function priceImpactBps(amountIn: bigint, reserveIn: bigint, reserveOut: bigint, amountOut: bigint): number {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n || amountOut <= 0n) return 0;
  const spotOut = amountIn * reserveOut / reserveIn;
  if (spotOut <= 0n) return 0;
  const difference = spotOut > amountOut ? spotOut - amountOut : 0n;
  if (difference > maxUint256) return 10_000;
  return Number(difference * 10_000n / spotOut);
}

export function validateSwapQuote(
  quote: SwapQuote,
  current: {
    chainId: number;
    deploymentIdentity: string;
    account: Address;
    now: number;
  },
): void {
  if (quote.chainId !== current.chainId) throw new Error("The quote chain no longer matches the connected wallet.");
  if (quote.deploymentIdentity !== current.deploymentIdentity) throw new Error("The deployment identity changed. Refresh the quote.");
  if (quote.recipient.toLowerCase() !== current.account.toLowerCase()) throw new Error("The quote recipient changed.");
  if (quote.amountIn <= 0n) throw new Error("The quote amount must be positive.");
  if (quote.amountOutExpected <= 0n) throw new Error("The quote has no positive expected output.");
  if (minimumOutput(quote.amountOutExpected, quote.slippageBps) !== quote.amountOutMinimum) {
    throw new Error("The quote minimum output is inconsistent.");
  }
  if (current.now >= quote.expiresAt) throw new Error("The swap quote expired. Refresh the quote.");
  if (quote.deadline <= BigInt(Math.floor(current.now / 1000))) throw new Error("The swap deadline expired.");
  if (quote.route.length < 2 || quote.route[0]?.toLowerCase() !== quote.inputToken.toLowerCase() ||
      quote.route[quote.route.length - 1]?.toLowerCase() !== quote.outputToken.toLowerCase()) {
    throw new Error("The quote route is invalid.");
  }
  if (quote.nativeValue > 0n && quote.nativeValue !== quote.amountIn) {
    throw new Error("Native transaction value does not match the quote input.");
  }
  if (new Set(quote.route.map((address) => address.toLowerCase())).size !== quote.route.length) {
    throw new Error("Repeated assets are not allowed in a swap route.");
  }
  if (!isAddress(quote.pair) || quote.pair === "0x0000000000000000000000000000000000000000") {
    throw new Error("Invalid pool identity.");
  }
}

export function buildSwapRequest(quote: SwapQuote) {
  if (quote.route.length < 2 ||
      quote.route[0]?.toLowerCase() !== quote.inputToken.toLowerCase() ||
      quote.route[quote.route.length - 1]?.toLowerCase() !== quote.outputToken.toLowerCase()) {
    throw new Error("The quote route is invalid.");
  }
  const nativeInput = quote.inputIsNative;
  const nativeOutput = quote.outputIsNative;
  if (nativeInput) {
    return {
      functionName: "swapExactQMSForTokens" as const,
      args: [quote.amountOutMinimum, [...quote.route], quote.recipient, quote.deadline] as const,
      value: quote.amountIn,
    };
  }
  if (nativeOutput) {
    return {
      functionName: "swapExactTokensForQMS" as const,
      args: [quote.amountIn, quote.amountOutMinimum, [...quote.route], quote.recipient, quote.deadline] as const,
      value: 0n,
    };
  }
  return {
    functionName: "swapExactTokensForTokens" as const,
    args: [quote.amountIn, quote.amountOutMinimum, [...quote.route], quote.recipient, quote.deadline] as const,
    value: 0n,
  };
}
