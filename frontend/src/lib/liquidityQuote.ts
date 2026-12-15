import { isAddress, maxUint256, type Address, type Hex } from "viem";
import { minimumOutput, parseSlippageBps } from "./swapQuote";

export type LiquidityOperationType = "liquidity-add" | "liquidity-remove";

export type LiquidityQuote = Readonly<{
  id: string;
  operationType: LiquidityOperationType;
  chainId: number;
  deploymentIdentity: string;
  factory: Address;
  router: Address;
  pair: Address | undefined;
  tokenA: Address;
  tokenB: Address;
  nativeToken: Address | undefined;
  recipient: Address;
  slippageBps: number;
  blockNumber: bigint;
  blockHash: Hex;
  createdAt: number;
  expiresAt: number;
  deadline: bigint;
  approvalRequired: readonly Address[];
  desiredA: bigint;
  desiredB: bigint;
  expectedA: bigint;
  expectedB: bigint;
  minimumA: bigint;
  minimumB: bigint;
  unusedA: bigint;
  unusedB: bigint;
  nativeValue: bigint;
  expectedRefund: bigint;
  liquidity: bigint;
  estimatedLp: bigint;
  expectedOutputA: bigint;
  expectedOutputB: bigint;
  poolState: "initial" | "empty" | "funded";
  reserveA: bigint;
  reserveB: bigint;
  balanceA: bigint;
  balanceB: bigint;
  totalSupply: bigint;
  lpBalance: bigint;
  currentShareBps: bigint;
  projectedShareBps: bigint;
  remainingLp: bigint;
  percent: number;
}>;

export function parseLiquiditySlippage(value: string | number): number {
  const bps = parseSlippageBps(value);
  if (bps > 5000) throw new Error("Liquidity slippage must not exceed 50%");
  return bps;
}

export function liquidityMinimum(expected: bigint, slippageBps: number): bigint {
  if (expected <= 0n) throw new Error("A positive liquidity amount is required.");
  return minimumOutput(expected, slippageBps);
}

export function integerSqrt(value: bigint): bigint {
  if (value < 0n) throw new Error("Square root input is negative.");
  if (value < 2n) return value;
  let low = 1n;
  let high = 1n << BigInt((value.toString(2).length + 1) >> 1);
  while (low <= high) {
    const mid = (low + high) >> 1n;
    const squared = mid * mid;
    if (squared === value) return mid;
    if (squared < value) low = mid + 1n;
    else high = mid - 1n;
  }
  return high;
}

export function liquidityCounterpart(amount: bigint, reserveIn: bigint, reserveOut: bigint) {
  if (amount <= 0n || reserveIn <= 0n || reserveOut <= 0n) throw new Error("Amounts and funded reserves must be positive.");
  if (reserveIn > maxUint256 || amount * reserveOut > maxUint256) throw new Error("Liquidity amount exceeds uint256.");
  return amount * reserveOut / reserveIn;
}

export function proportionalDeposit(desiredA: bigint, desiredB: bigint, reserveA: bigint, reserveB: bigint, nativeIsA = false): { expectedA: bigint; expectedB: bigint } {
  if (nativeIsA) {
    // The native Router entry point always passes the ERC20 side first.
    const result = proportionalDeposit(desiredB, desiredA, reserveB, reserveA);
    return { expectedA: result.expectedB, expectedB: result.expectedA };
  }
  if (desiredA <= 0n || desiredB <= 0n) throw new Error("Deposit amounts must be positive.");
  if (reserveA <= 0n || reserveB <= 0n) throw new Error("Funded reserves must be positive.");
  if (desiredA > maxUint256 || desiredB > maxUint256 || reserveA > maxUint256 || reserveB > maxUint256) {
    throw new Error("Liquidity amount exceeds uint256.");
  }
  const optimalB = liquidityCounterpart(desiredA, reserveA, reserveB);
  if (optimalB <= desiredB) {
    if (optimalB === 0n) throw new Error("The expected token B consumption is zero.");
    return { expectedA: desiredA, expectedB: optimalB };
  }
  const optimalA = liquidityCounterpart(desiredB, reserveB, reserveA);
  if (optimalA === 0n) throw new Error("The expected token A consumption is zero.");
  return { expectedA: optimalA, expectedB: desiredB };
}

export function initialLpMint(amountA: bigint, amountB: bigint): bigint {
  if (amountA <= 0n || amountB <= 0n) throw new Error("Initial liquidity amounts must be positive.");
  if (amountA > maxUint256 || amountB > maxUint256 || amountA * amountB > maxUint256) {
    throw new Error("Initial LP amount exceeds uint256.");
  }
  const minted = integerSqrt(amountA * amountB);
  if (minted <= 1000n) throw new Error("Insufficient initial liquidity minted.");
  return minted - 1000n;
}

export function fundedLpMint(amountA: bigint, reserveA: bigint, amountB: bigint, reserveB: bigint, totalSupply: bigint): bigint {
  if (amountA <= 0n || amountB <= 0n || reserveA <= 0n || reserveB <= 0n || totalSupply <= 0n) {
    throw new Error("Funded LP mint inputs must be positive.");
  }
  if (amountA * totalSupply > maxUint256 || amountB * totalSupply > maxUint256) {
    throw new Error("Funded LP amount exceeds uint256.");
  }
  const lp = amountA * totalSupply / reserveA < amountB * totalSupply / reserveB
    ? amountA * totalSupply / reserveA
    : amountB * totalSupply / reserveB;
  if (lp === 0n) throw new Error("The expected LP issuance is zero.");
  return lp;
}

export function withdrawalOutputs(liquidity: bigint, balanceA: bigint, balanceB: bigint, totalSupply: bigint) {
  if (liquidity <= 0n || balanceA < 0n || balanceB < 0n || totalSupply <= 0n) {
    throw new Error("Invalid liquidity withdrawal inputs.");
  }
  if (liquidity * balanceA > maxUint256 || liquidity * balanceB > maxUint256) {
    throw new Error("Withdrawal amount exceeds uint256.");
  }
  const expectedA = liquidity * balanceA / totalSupply;
  const expectedB = liquidity * balanceB / totalSupply;
  if (expectedA === 0n || expectedB === 0n) throw new Error("The expected withdrawal contains zero output.");
  return { expectedA, expectedB };
}

export function exactBpsShare(userLp: bigint, totalSupply: bigint): bigint {
  if (totalSupply < 0n) throw new Error("LP supply is negative.");
  if (totalSupply === 0n) return 0n;
  if (userLp > maxUint256 || totalSupply > maxUint256) throw new Error("LP share exceeds uint256.");
  return userLp * 10_000n / totalSupply;
}

export function percentageLpAmount(lpBalance: bigint, percent: number): bigint {
  if (lpBalance <= 0n) throw new Error("LP balance must be positive.");
  if (!Number.isInteger(percent) || percent < 1 || percent > 100) {
    throw new Error("Choose a valid liquidity percentage.");
  }
  const liquidity = lpBalance * BigInt(percent) / 100n;
  if (liquidity <= 0n) throw new Error("The selected percentage resolves to zero LP tokens.");
  return liquidity;
}

export function projectedBpsShare(userLp: bigint, estimatedLp: bigint, totalSupply: bigint): bigint {
  if (totalSupply === 0n) return 0n;
  return (userLp + estimatedLp) * 10_000n / (totalSupply + estimatedLp);
}

export function validateLiquidityQuote(
  quote: LiquidityQuote,
  current: { chainId: number; deploymentIdentity: string; account: Address; now: number },
) {
  if (quote.chainId !== current.chainId) throw new Error("The liquidity quote chain changed.");
  if (quote.deploymentIdentity !== current.deploymentIdentity) throw new Error("The deployment identity changed.");
  if (quote.recipient.toLowerCase() !== current.account.toLowerCase()) throw new Error("The liquidity recipient changed.");
  if (!isAddress(quote.tokenA) || !isAddress(quote.tokenB) ||
      quote.tokenA.toLowerCase() === quote.tokenB.toLowerCase()) throw new Error("Invalid liquidity assets.");
  if (quote.operationType === "liquidity-add") {
    if (quote.desiredA <= 0n || quote.desiredB <= 0n) throw new Error("The liquidity desired amounts must be positive.");
    if (quote.minimumA <= 0n || quote.minimumB <= 0n) throw new Error("The liquidity minimum amounts must be nonzero.");
    if (quote.minimumA > quote.expectedA || quote.minimumB > quote.expectedB) {
      throw new Error("The liquidity minimum exceeds the expected consumption.");
    }
  } else {
    if (quote.minimumA <= 0n || quote.minimumB <= 0n) throw new Error("The liquidity minimum outputs must be nonzero.");
    if (quote.expectedOutputA <= 0n || quote.expectedOutputB <= 0n) {
      throw new Error("The liquidity expected outputs must be positive.");
    }
    if (quote.minimumA > quote.expectedOutputA || quote.minimumB > quote.expectedOutputB) {
      throw new Error("The liquidity minimum exceeds the expected withdrawal.");
    }
  }
  if (quote.nativeValue > quote.desiredA && quote.nativeToken?.toLowerCase() === quote.tokenA.toLowerCase()) {
    throw new Error("Native transaction value exceeds the authorized amount.");
  }
  if (current.now >= quote.expiresAt) throw new Error("The liquidity quote expired.");
  if (quote.deadline <= BigInt(Math.floor(current.now / 1000))) throw new Error("The liquidity deadline expired.");
  if (quote.operationType === "liquidity-remove" &&
      (quote.liquidity <= 0n || quote.expectedOutputA <= 0n || quote.expectedOutputB <= 0n)) {
    throw new Error("Invalid liquidity withdrawal quote.");
  }
  if (quote.pair !== undefined && quote.pair === "0x0000000000000000000000000000000000000000") {
    throw new Error("Invalid liquidity pair.");
  }
}

export function buildLiquidityAddRequest(quote: LiquidityQuote) {
  if (quote.operationType !== "liquidity-add") throw new Error("Not a liquidity-add quote.");
  if (quote.minimumA <= 0n || quote.minimumB <= 0n) throw new Error("Liquidity addition has zero minimums.");
  if (quote.nativeToken) {
    const nativeIsA = quote.nativeToken.toLowerCase() === quote.tokenA.toLowerCase();
    return {
      functionName: "addLiquidityQMS" as const,
      args: [
        nativeIsA ? quote.tokenB : quote.tokenA,
        nativeIsA ? quote.desiredB : quote.desiredA,
        nativeIsA ? quote.minimumB : quote.minimumA,
        nativeIsA ? quote.minimumA : quote.minimumB,
        quote.recipient,
        quote.deadline,
      ] as const,
      value: quote.nativeValue,
    };
  }
  return {
    functionName: "addLiquidity" as const,
    args: [
      quote.tokenA,
      quote.tokenB,
      quote.desiredA,
      quote.desiredB,
      quote.minimumA,
      quote.minimumB,
      quote.recipient,
      quote.deadline,
    ] as const,
    value: 0n,
  };
}

export function buildLiquidityRemoveRequest(quote: LiquidityQuote) {
  if (quote.operationType !== "liquidity-remove") throw new Error("Not a liquidity-remove quote.");
  if (quote.minimumA <= 0n || quote.minimumB <= 0n) throw new Error("Liquidity removal has zero minimums.");
  if (quote.nativeToken) {
    return {
      functionName: "removeLiquidityQMS" as const,
      args: [
        quote.nativeToken.toLowerCase() === quote.tokenA.toLowerCase()
          ? quote.tokenB : quote.tokenA,
        quote.liquidity,
        quote.nativeToken.toLowerCase() === quote.tokenA.toLowerCase()
          ? quote.minimumB : quote.minimumA,
        quote.nativeToken.toLowerCase() === quote.tokenA.toLowerCase()
          ? quote.minimumA : quote.minimumB,
        quote.recipient,
        quote.deadline,
      ] as const,
      value: 0n,
    };
  }
  return {
    functionName: "removeLiquidity" as const,
    args: [
      quote.tokenA,
      quote.tokenB,
      quote.liquidity,
      quote.minimumA,
      quote.minimumB,
      quote.recipient,
      quote.deadline,
    ] as const,
    value: 0n,
  };
}
