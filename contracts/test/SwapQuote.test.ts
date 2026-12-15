import assert from "node:assert/strict";
import { getAddress, maxUint256 } from "viem";
import {
  buildSwapRequest,
  minimumOutput,
  parseSlippageBps,
  priceImpactBps,
  quoteOutputAmount,
  validateSwapQuote,
  type SwapQuote,
} from "../../frontend/src/lib/swapQuote";
import { acceptDecimalInput, validateDecimalInput } from "../../frontend/src/lib/tokenPolicy";
import { amountEligibility } from "../../frontend/src/lib/amountEligibility";

const account = getAddress(`0x${"1".repeat(40)}`);
const router = getAddress(`0x${"2".repeat(40)}`);
const factory = getAddress(`0x${"3".repeat(40)}`);
const pair = getAddress(`0x${"4".repeat(40)}`);
const input = getAddress(`0x${"5".repeat(40)}`);
const output = getAddress(`0x${"6".repeat(40)}`);

function quote(overrides: Partial<SwapQuote> = {}): SwapQuote {
  const amountOutExpected = overrides.amountOutExpected ?? 995n;
  return Object.freeze({
    id: "quote-1",
    operationType: "swap",
    chainId: 19480,
    deploymentIdentity: "deployment-1",
    router,
    factory,
    pair,
    inputToken: input,
    outputToken: output,
    inputIsNative: false,
    outputIsNative: false,
    route: Object.freeze([input, output]),
    tokenOrdering: Object.freeze(["0"] as const),
    amountIn: 1_000n,
    amountOutExpected,
    amountOutMinimum: minimumOutput(amountOutExpected, 50),
    slippageBps: 50,
    recipient: account,
    nativeValue: 0n,
    blockNumber: 100n,
    blockHash: `0x${"a".repeat(64)}`,
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_000_060_000,
    deadline: 1_700_001_200n,
    approvalRequired: true,
    approvalTarget: input,
    priceImpactBps: 100,
    protocolFeeBps: 30,
    ...overrides,
  });
}

describe("Step 3.2 executable swap quotes", function () {
  it("parses exact slippage basis points and rejects invalid precision", function () {
    assert.equal(parseSlippageBps("0"), 0);
    assert.equal(parseSlippageBps("0.1"), 10);
    assert.equal(parseSlippageBps("0.50"), 50);
    assert.equal(parseSlippageBps("50"), 5_000);
    for (const value of ["-1", "50.01", "51", "1.001", ""]) {
      assert.throws(() => parseSlippageBps(value));
    }
  });

  it("uses bigint exact-minimum arithmetic and rejects dust minima", function () {
    assert.equal(minimumOutput(995n, 50), 990n);
    assert.equal(minimumOutput(1n, 0), 1n);
    assert.throws(() => minimumOutput(1n, 50), /too small/);
    assert.throws(() => minimumOutput(0n, 0), /positive output/);
  });

  it("matches the router constant-product formula and fee", function () {
    assert.equal(quoteOutputAmount(1_000n, 10_000n, 10_000n), 906n);
    assert.equal(quoteOutputAmount(0n, 10_000n, 10_000n), 0n);
  });

  it("calculates bounded price impact in basis points", function () {
    assert.equal(priceImpactBps(1_000n, 10_000n, 10_000n, 906n), 940);
    assert.equal(priceImpactBps(1_000n, 0n, 10_000n, 906n), 0);
  });

  it("builds identical calldata for ERC20, native input and native output", function () {
    const erc = buildSwapRequest(quote());
    assert.equal(erc.functionName, "swapExactTokensForTokens");
    assert.deepEqual(erc.args, [1_000n, 990n, [input, output], account, 1_700_001_200n]);
    assert.equal(erc.value, 0n);

    const nativeInput = buildSwapRequest(quote({ inputIsNative: true, nativeValue: 1_000n }));
    assert.equal(nativeInput.functionName, "swapExactQMSForTokens");
    assert.equal(nativeInput.value, 1_000n);

    const nativeOutput = buildSwapRequest(quote({ outputIsNative: true }));
    assert.equal(nativeOutput.functionName, "swapExactTokensForQMS");
  });

  it("freezes and validates recipient, identity, route, deadline and amount", function () {
    const current = { chainId: 19480, deploymentIdentity: "deployment-1", account, now: 1_700_000_000_000 };
    assert.doesNotThrow(() => validateSwapQuote(quote(), current));
    assert.throws(() => validateSwapQuote(quote({ chainId: 1 }), current), /chain/);
    assert.throws(() => validateSwapQuote(quote({ recipient: getAddress(`0x${"7".repeat(40)}`) }), current), /recipient/);
    assert.throws(() => validateSwapQuote(quote({ route: Object.freeze([input, input]) }), current), /Repeated|invalid/);
    assert.throws(() => validateSwapQuote(quote({ deadline: 1n }), current), /deadline/);
  });

  it("rejects stale expiration and inconsistent minima", function () {
    const base = quote();
    assert.throws(() => validateSwapQuote(base, {
      chainId: 19480, deploymentIdentity: "deployment-1", account, now: 1_700_000_060_000,
    }), /expired/);
    assert.throws(() => validateSwapQuote(quote({ amountOutMinimum: 989n }), {
      chainId: 19480, deploymentIdentity: "deployment-1", account, now: 1_700_000_000_000,
    }), /inconsistent/);
  });

  it("rejects unsupported routing and missing positive values", function () {
    assert.throws(() => buildSwapRequest(quote({ route: Object.freeze([input]) })));
    assert.throws(() => validateSwapQuote(quote({ amountIn: 0n }), {
      chainId: 19480, deploymentIdentity: "deployment-1", account, now: 1_700_000_000_000,
    }), /positive/);
  });

  it("handles large bigint values without overflow", function () {
    const amount = 10n ** 30n;
    assert.equal(minimumOutput(amount, 50), amount * 9950n / 10_000n);
    assert.equal(maxUint256 > amount, true);
  });

  it("rejects malformed, excess-precision and obsolete amount states", function () {
    assert.equal(validateDecimalInput("0.....", 18).status, "invalid");
    assert.equal(acceptDecimalInput("1.0", "0.....", 18), "1.0");
    assert.equal(acceptDecimalInput("", "1e3", 18), "");
    assert.equal(acceptDecimalInput("", "-1", 18), "");
    assert.equal(acceptDecimalInput("1", "1.000000001", 8), "1");
    assert.equal(validateDecimalInput("0.00000001", 18).status, "valid");
    assert.equal(validateDecimalInput("0.00000001", 8).status, "valid");
    assert.equal(validateDecimalInput("", 18).status, "empty");
    assert.equal(validateDecimalInput("0.", 18).status, "intermediate");
  });

  it("uses exact balance and native gas eligibility", function () {
    const erc20 = amountEligibility("10", 18, 9n * 10n ** 18n, "success");
    assert.equal(erc20.insufficientBalance, true);
    const affordable = amountEligibility("9", 18, 10n * 10n ** 18n, "success");
    assert.equal(affordable.insufficientBalance, false);
    const native = amountEligibility("0.01", 18, 10n ** 16n, "success", 5n ** 15n, true);
    assert.equal(native.insufficientBalance, false);
    assert.equal(native.insufficientNativeGas, true);
    const tooHigh = amountEligibility("0.02", 18, 10n ** 16n, "success", 5n ** 15n, true);
    assert.equal(tooHigh.insufficientBalance, true);
    const unavailable = amountEligibility("1", 18, undefined, "loading");
    assert.equal(unavailable.balanceUnavailable, true);
  });
});
