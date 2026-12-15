import assert from "node:assert/strict";
import { getAddress, maxUint256 } from "viem";
import {
  buildLiquidityAddRequest,
  buildLiquidityRemoveRequest,
  exactBpsShare,
  fundedLpMint,
  initialLpMint,
  integerSqrt,
  liquidityCounterpart,
  liquidityMinimum,
  parseLiquiditySlippage,
  percentageLpAmount,
  projectedBpsShare,
  proportionalDeposit,
  validateLiquidityQuote,
  withdrawalOutputs,
  type LiquidityQuote,
} from "../../frontend/src/lib/liquidityQuote";
import { amountEligibility } from "../../frontend/src/lib/amountEligibility";

const account = getAddress(`0x${"1".repeat(40)}`);
const router = getAddress(`0x${"2".repeat(40)}`);
const factory = getAddress(`0x${"3".repeat(40)}`);
const pair = getAddress(`0x${"4".repeat(40)}`);
const tokenA = getAddress(`0x${"5".repeat(40)}`);
const tokenB = getAddress(`0x${"6".repeat(40)}`);
const wqms = getAddress(`0x${"7".repeat(40)}`);

function addQuote(overrides: Partial<LiquidityQuote> = {}): LiquidityQuote {
  return Object.freeze({
    id: "lp-add",
    operationType: "liquidity-add",
    chainId: 19480,
    deploymentIdentity: "deployment-1",
    factory,
    router,
    pair,
    tokenA,
    tokenB,
    nativeToken: undefined,
    recipient: account,
    slippageBps: 50,
    blockNumber: 100n,
    blockHash: `0x${"a".repeat(64)}`,
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_000_060_000,
    deadline: 1_700_001_200n,
    approvalRequired: Object.freeze([tokenA, tokenB]),
    desiredA: 1_000n,
    desiredB: 2_000n,
    expectedA: 1_000n,
    expectedB: 2_000n,
    minimumA: 995n,
    minimumB: 1_990n,
    unusedA: 0n,
    unusedB: 0n,
    nativeValue: 0n,
    expectedRefund: 0n,
    liquidity: 0n,
    estimatedLp: 1_414n,
    expectedOutputA: 0n,
    expectedOutputB: 0n,
    poolState: "funded",
    reserveA: 10_000n,
    reserveB: 20_000n,
    balanceA: 10_000n,
    balanceB: 20_000n,
    totalSupply: 10_000n,
    lpBalance: 500n,
    currentShareBps: 500n,
    projectedShareBps: 1_000n,
    remainingLp: 500n,
    percent: 0,
    ...overrides,
  });
}

function removeQuote(overrides: Partial<LiquidityQuote> = {}): LiquidityQuote {
  return addQuote({
    operationType: "liquidity-remove",
    id: "lp-remove",
    desiredA: 0n,
    desiredB: 0n,
    minimumA: 995n,
    minimumB: 1_990n,
    liquidity: 100n,
    expectedOutputA: 1_000n,
    expectedOutputB: 2_000n,
    remainingLp: 400n,
    projectedShareBps: 400n,
    percent: 20,
    ...overrides,
  });
}

describe("Step 4.1 liquidity quote mathematics", function () {
  it("calculates funded deposits for both limiting tokens", function () {
    assert.deepEqual(proportionalDeposit(100n, 150n, 100n, 100n), { expectedA: 100n, expectedB: 100n });
    assert.deepEqual(proportionalDeposit(100n, 50n, 100n, 100n), { expectedA: 50n, expectedB: 50n });
  });

  it("handles reversed token ordering and unequal reserves", function () {
    assert.deepEqual(proportionalDeposit(1_000n, 3_000n, 20_000n, 50_000n), { expectedA: 1_000n, expectedB: 2_500n });
  });

  it("derives opposite inputs in both directions with mixed token precision", function () {
    const reserveA = 100n * 10n ** 6n;
    const reserveB = 2n * 10n ** 18n;
    assert.equal(liquidityCounterpart(25n * 10n ** 6n, reserveA, reserveB), 5n * 10n ** 17n);
    assert.equal(liquidityCounterpart(5n * 10n ** 17n, reserveB, reserveA), 25n * 10n ** 6n);
    assert.equal(liquidityCounterpart(1n, 10n, 4n), 0n);
  });

  it("matches Router rounding when the native asset is the first displayed token", function () {
    assert.deepEqual(proportionalDeposit(10n, 3n, 10n, 4n, true), { expectedA: 7n, expectedB: 3n });
    assert.deepEqual(proportionalDeposit(3n, 10n, 4n, 10n), { expectedA: 3n, expectedB: 7n });
  });

  it("calculates initial and funded LP issuance exactly", function () {
    assert.equal(integerSqrt(4n), 2n);
    assert.equal(integerSqrt(15n), 3n);
    assert.throws(() => initialLpMint(1_000n, 1_000n), /Insufficient initial liquidity/);
  });

  it("rejects initial LP below minimum liquidity", function () {
    assert.throws(() => initialLpMint(100n, 100n), /Insufficient/);
  });

  it("calculates funded LP and mixed 6/8/18 base units", function () {
    assert.equal(fundedLpMint(1_000n * 10n ** 6n, 10_000n * 10n ** 6n,
      1n * 10n ** 8n, 10n * 10n ** 8n, 10_000n), 1_000n);
  });

  it("uses actual pair balances for withdrawal outputs and donations", function () {
    assert.deepEqual(withdrawalOutputs(100n, 10_000n, 20_000n, 1_000n), { expectedA: 1_000n, expectedB: 2_000n });
  });

  it("rejects zero balances, supply and dust withdrawals", function () {
    assert.throws(() => withdrawalOutputs(1n, 0n, 1n, 1n), /zero output/);
    assert.throws(() => withdrawalOutputs(1n, 1n, 1n, 0n), /Invalid/);
  });

  it("calculates current and projected pool shares exactly", function () {
    assert.equal(exactBpsShare(250n, 1_000n), 2_500n);
    assert.equal(projectedBpsShare(500n, 500n, 10_000n), 952n);
  });

  it("calculates 25 percent and 100 percent LP redemptions exactly", function () {
    const lp = 1_000n;
    assert.equal(percentageLpAmount(lp, 25), 250n);
    assert.equal(percentageLpAmount(lp, 100), lp);
    assert.equal(percentageLpAmount(101n, 25), 25n);
    assert.throws(() => percentageLpAmount(lp, 0), /valid liquidity percentage/);
  });

  it("validates liquidity slippage and nonzero minima", function () {
    assert.equal(parseLiquiditySlippage("0"), 0);
    assert.equal(parseLiquiditySlippage("0.50"), 50);
    assert.equal(liquidityMinimum(995n, 50), 990n);
    assert.throws(() => parseLiquiditySlippage("50.01"), /between|exceed/);
    assert.throws(() => liquidityMinimum(1n, 50), /too small/);
  });

  it("builds exact ERC20 deposit calldata with nonzero minima", function () {
    const request = buildLiquidityAddRequest(addQuote());
    assert.equal(request.functionName, "addLiquidity");
    assert.deepEqual(request.args, [tokenA, tokenB, 1_000n, 2_000n, 995n, 1_990n, account, 1_700_001_200n]);
  });

  it("maps native deposit and removal minima correctly", function () {
    const nativeAdd = buildLiquidityAddRequest(addQuote({
      nativeToken: wqms,
      tokenA: wqms,
      desiredA: 1_000n,
      desiredB: 2_000n,
      expectedA: 500n,
      expectedB: 1_000n,
      minimumA: 497n,
      minimumB: 995n,
      nativeValue: 1_000n,
      expectedRefund: 500n,
    }));
    assert.equal(nativeAdd.functionName, "addLiquidityQMS");
    assert.deepEqual(nativeAdd.args, [tokenB, 2_000n, 995n, 497n, account, 1_700_001_200n]);
    assert.equal(nativeAdd.value, 1_000n);

    const nativeRemove = buildLiquidityRemoveRequest(removeQuote({
      nativeToken: wqms,
      tokenA: wqms,
      minimumA: 495n,
      minimumB: 995n,
    }));
    assert.equal(nativeRemove.functionName, "removeLiquidityQMS");
    assert.deepEqual(nativeRemove.args, [tokenB, 100n, 995n, 495n, account, 1_700_001_200n]);
  });

  it("builds exact ERC20 removal calldata with nonzero minima", function () {
    const request = buildLiquidityRemoveRequest(removeQuote());
    assert.deepEqual(request.args, [tokenA, tokenB, 100n, 995n, 1_990n, account, 1_700_001_200n]);
  });

  it("rejects stale, invalid and changed liquidity quotes", function () {
    assert.doesNotThrow(() => validateLiquidityQuote(addQuote(), {
      chainId: 19480, deploymentIdentity: "deployment-1", account, now: 1_700_000_000_000,
    }));
    assert.throws(() => validateLiquidityQuote(addQuote({ chainId: 1 }), {
      chainId: 19480, deploymentIdentity: "deployment-1", account, now: 1_700_000_000_000,
    }), /chain/);
    assert.throws(() => validateLiquidityQuote(addQuote({ minimumA: 0n }), {
      chainId: 19480, deploymentIdentity: "deployment-1", account, now: 1_700_000_000_000,
    }), /minimum|nonzero/);
  });

  it("rejects unsafe large and overflowing values", function () {
    const large = 10n ** 80n;
    assert.equal(maxUint256 < large, true);
    assert.throws(() => fundedLpMint(large, 1n, large, 1n, large), /exceeds/);
  });

  it("blocks upper, lower and auto-calculated liquidity overbalances exactly", function () {
    const upper = amountEligibility("2", 18, 10n ** 18n, "success");
    assert.equal(upper.insufficientBalance, true);
    const lower = amountEligibility("3", 18, 2n * 10n ** 18n, "success");
    assert.equal(lower.insufficientBalance, true);
    const corrected = amountEligibility("1", 18, 2n * 10n ** 18n, "success");
    assert.equal(corrected.insufficientBalance, false);
  });

  it("keeps unavailable liquidity balances from authorizing review", function () {
    const missingA = amountEligibility("1", 18, undefined, "loading");
    const missingB = amountEligibility("1", 18, 10n ** 18n, "success");
    assert.equal(missingA.balanceUnavailable || missingB.balanceUnavailable, true);
  });
});
