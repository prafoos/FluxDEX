import { isAddress, maxUint256, type Address, type Hex } from "viem";

export type SwapQuote = Readonly<{
  id: string;
  operationType: "swap";
  chainId: number;
  deploymentIdentity: string;
  router: Address;
  factory: Address;
  pair: Address;
  pairs: readonly Address[];
  intermediateOutputs: readonly bigint[];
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
  reserveSnapshots: readonly SwapReserveSnapshot[];
  feeAdjustedIdealOutput: bigint;
  unfeeAdjustedIdealOutput: bigint;
  curveImpactBps: number;
  totalDeteriorationBps: number;
  priceImpactBps: number;
  protocolFeeBps: 30;
}>;

export type SwapReserveSnapshot = Readonly<{
  pair: Address;
  tokenIn: Address;
  tokenOut: Address;
  reserveIn: bigint;
  reserveOut: bigint;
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

export function feeAdjustedIdealOutput(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  return amountIn * 997n * reserveOut / (reserveIn * 1000n);
}

export function unfeeAdjustedIdealOutput(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  return amountIn * reserveOut / reserveIn;
}

export function deteriorationBps(idealOutput: bigint, actualOutput: bigint): number {
  if (idealOutput <= 0n || actualOutput < 0n) return 0;
  if (actualOutput >= idealOutput) return 0;
  const difference = idealOutput - actualOutput;
  if (difference >= idealOutput) return 10_000;
  return Number(difference * 10_000n / idealOutput);
}

export function calculateRoutePriceImpact(
  amountIn: bigint,
  reserveSnapshots: readonly SwapReserveSnapshot[],
): {
  feeAdjustedIdealOutput: bigint;
  unfeeAdjustedIdealOutput: bigint;
  curveImpactBps: number;
  totalDeteriorationBps: number;
} | undefined {
  if (amountIn <= 0n || reserveSnapshots.length === 0) return undefined;
  let actualOutput = amountIn;
  let feeIdealOutput = amountIn;
  let unfeeIdealOutput = amountIn;
  for (const snapshot of reserveSnapshots) {
    if (snapshot.reserveIn <= 0n || snapshot.reserveOut <= 0n) return undefined;
    actualOutput = quoteOutputAmount(actualOutput, snapshot.reserveIn, snapshot.reserveOut);
    feeIdealOutput = feeAdjustedIdealOutput(feeIdealOutput, snapshot.reserveIn, snapshot.reserveOut);
    unfeeIdealOutput = unfeeAdjustedIdealOutput(unfeeIdealOutput, snapshot.reserveIn, snapshot.reserveOut);
  }
  if (actualOutput <= 0n || feeIdealOutput <= 0n || unfeeIdealOutput <= 0n) return undefined;
  return {
    feeAdjustedIdealOutput: feeIdealOutput,
    unfeeAdjustedIdealOutput: unfeeIdealOutput,
    curveImpactBps: deteriorationBps(feeIdealOutput, actualOutput),
    totalDeteriorationBps: deteriorationBps(unfeeIdealOutput, actualOutput),
  };
}

export function priceImpactBps(amountIn: bigint, reserveIn: bigint, reserveOut: bigint, amountOut: bigint): number {
  const ideal = unfeeAdjustedIdealOutput(amountIn, reserveIn, reserveOut);
  return deteriorationBps(ideal, amountOut);
}

export type PriceImpactLevel = "normal" | "elevated" | "high" | "severe";

export function priceImpactLevel(curveImpactBps: number): PriceImpactLevel {
  if (!Number.isInteger(curveImpactBps) || curveImpactBps < 0) return "normal";
  if (curveImpactBps >= 5_000) return "severe";
  if (curveImpactBps >= 500) return "high";
  if (curveImpactBps >= 300) return "elevated";
  return "normal";
}

export function requiresImpactAcknowledgement(curveImpactBps: number): boolean {
  return Number.isInteger(curveImpactBps) && curveImpactBps >= 1_000;
}

export function isSwapRouteAvailable(
  amountOut: bigint | undefined,
  smartRouting: boolean,
  directPoolFunded: boolean,
): boolean {
  return amountOut !== undefined && amountOut > 0n && (smartRouting || directPoolFunded);
}

export function quoteAcknowledgementIdentity(quote: SwapQuote): string {
  return canonicalQuoteIdentity({
    account: quote.recipient,
    chainId: quote.chainId,
    deploymentIdentity: quote.deploymentIdentity,
    inputToken: quote.inputToken,
    outputToken: quote.outputToken,
    amountIn: quote.amountIn.toString(),
    route: quote.route,
    pairs: quote.pairs,
    intermediateOutputs: quote.intermediateOutputs.map((output) => output.toString()),
    amountOutExpected: quote.amountOutExpected.toString(),
    amountOutMinimum: quote.amountOutMinimum.toString(),
    reserveSnapshots: quote.reserveSnapshots.map((snapshot) => ({
      pair: snapshot.pair,
      tokenIn: snapshot.tokenIn,
      tokenOut: snapshot.tokenOut,
      reserveIn: snapshot.reserveIn.toString(),
      reserveOut: snapshot.reserveOut.toString(),
    })),
    curveImpactBps: quote.curveImpactBps,
    totalDeteriorationBps: quote.totalDeteriorationBps,
    expiresAt: quote.expiresAt,
  });
}

function canonicalQuoteIdentity(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalQuoteIdentity).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalQuoteIdentity(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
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
  if (quote.pairs.length !== quote.route.length - 1 ||
      quote.intermediateOutputs.length !== quote.route.length - 2) {
    throw new Error("The quote route does not match its pair and intermediate-hop evidence.");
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
