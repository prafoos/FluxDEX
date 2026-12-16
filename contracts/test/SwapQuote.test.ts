import assert from "node:assert/strict";
import { formatUnits, getAddress, maxUint256 } from "viem";
import {
  buildSwapRequest,
  calculateRoutePriceImpact,
  deteriorationBps,
  isSwapRouteAvailable,
  minimumOutput,
  parseSlippageBps,
  priceImpactBps,
  priceImpactLevel,
  quoteAcknowledgementIdentity,
  requiresImpactAcknowledgement,
  quoteOutputAmount,
  validateSwapQuote,
  type SwapQuote,
} from "../../frontend/src/lib/swapQuote";
import { formatDisplayNumber, formatRatio } from "../../frontend/src/lib/format";
import {
  enumerateRouteCandidates,
  evaluateRouteCandidate,
  exactTwoHopConstantProduct,
  selectBestRoute,
  verifyRouterAmounts,
  type RoutingPairSnapshot,
} from "../../frontend/src/lib/routing";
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
    pairs: Object.freeze([pair]),
    intermediateOutputs: Object.freeze([]),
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
    reserveSnapshots: Object.freeze([{
      pair,
      tokenIn: input,
      tokenOut: output,
      reserveIn: 10_000n,
      reserveOut: 10_000n,
    }]),
    feeAdjustedIdealOutput: 906n,
    unfeeAdjustedIdealOutput: 1_000n,
    curveImpactBps: 940,
    totalDeteriorationBps: 940,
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

  it("formats exact and rounded values with a single approximation symbol", function () {
    assert.equal(formatDisplayNumber(183.061321, 6), "183.061321");
    assert.equal(formatDisplayNumber(0.123456789, 4), "0.1235");
    assert.equal(formatRatio(183061320506960634421n, 1_000000000000000000n, 18, 18, 6), "183.061321");
  });

  it("calculates direct audited WQMS/tUSDT impact independently", function () {
    const reserveIn = 3050827105132037867n;
    const reserveOut = 743230265846879261254n;
    const amountIn = 1_000000000000000000n;
    const actual = quoteOutputAmount(amountIn, reserveIn, reserveOut);
    const snapshot = [{ pair, tokenIn: input, tokenOut: output, reserveIn, reserveOut }];
    const impact = calculateRoutePriceImpact(amountIn, snapshot);
    assert(impact);
    assert.equal(actual, 183061320506960634421n);
    assert.equal(impact.feeAdjustedIdealOutput, 242885142131733023060n);
    assert.equal(impact.curveImpactBps, 2463);
    assert.equal(impact.totalDeteriorationBps, 2485);
  });

  it("calculates a large reverse trade against the audited reserves", function () {
    const reserveIn = 743230265846879261254n;
    const reserveOut = 3050827105132037867n;
    const amountIn = 29600385724255100000000n;
    const snapshot = [{ pair, tokenIn: input, tokenOut: output, reserveIn, reserveOut }];
    const impact = calculateRoutePriceImpact(amountIn, snapshot);
    assert(impact);
    assert.equal(impact.feeAdjustedIdealOutput, 121139768184844257867n);
    assert.equal(impact.curveImpactBps, 9754);
    assert.equal(impact.totalDeteriorationBps, 9755);
  });

  it("uses exact threshold boundaries and acknowledgement rules", function () {
    assert.equal(priceImpactLevel(299), "normal");
    assert.equal(priceImpactLevel(300), "elevated");
    assert.equal(priceImpactLevel(499), "elevated");
    assert.equal(priceImpactLevel(500), "high");
    assert.equal(priceImpactLevel(999), "high");
    assert.equal(priceImpactLevel(1000), "high");
    assert.equal(priceImpactLevel(4999), "high");
    assert.equal(priceImpactLevel(5000), "severe");
    assert.equal(requiresImpactAcknowledgement(999), false);
    assert.equal(requiresImpactAcknowledgement(1000), true);
  });

  it("allows funded multi-hop quotes without a funded direct pool", function () {
    assert.equal(isSwapRouteAvailable(100n, false, true), true);
    assert.equal(isSwapRouteAvailable(100n, false, false), false);
    assert.equal(isSwapRouteAvailable(100n, true, false), true);
    assert.equal(isSwapRouteAvailable(undefined, true, false), false);
    assert.equal(isSwapRouteAvailable(0n, true, false), false);

    const bridge = getAddress(`0x${"7".repeat(40)}`);
    const secondPair = getAddress(`0x${"8".repeat(40)}`);
    const multiHop = quote({
      pair: secondPair,
      pairs: Object.freeze([pair, secondPair]),
      intermediateOutputs: Object.freeze([997n]),
      route: Object.freeze([input, bridge, output]),
      tokenOrdering: Object.freeze(["0", "1"] as const),
      reserveSnapshots: Object.freeze([
        { pair, tokenIn: input, tokenOut: bridge, reserveIn: 10_000n, reserveOut: 10_000n },
        { pair: secondPair, tokenIn: bridge, tokenOut: output, reserveIn: 10_000n, reserveOut: 10_000n },
      ]),
    });
    const current = { chainId: 19480, deploymentIdentity: "deployment-1", account, now: 1_700_000_000_000 };
    assert.doesNotThrow(() => validateSwapQuote(multiHop, current));
    assert.deepEqual(buildSwapRequest(multiHop).args[2], [input, bridge, output]);
  });

  it("builds and validates the QMS-to-tUSDC WQMS/tUSDT/tUSDC review quote", function () {
    const wqms = getAddress("0x521ebf81ead7ff68fb07790a3143a1c3308ca5d9");
    const usdc = getAddress("0xbf65dc8d5b9e3de4c1d32e34385f72fe7ea12415");
    const usdt = getAddress("0x84e5d11fc1cba4613cc4a2f5dcbef658456cbbcd");
    const qmsUsdc = getAddress("0xc9908e81d02552afd475390f19ea1ae465b6423c");
    const qmsUsdt = getAddress("0xb0bd4aff8c9d8311b5a6f6e48a65d5e5b3368ec3");
    const usdtUsdc = getAddress("0x856fd012adf6a71b23729baac8e691c58e003be4");
    const qmsFactory = getAddress("0x618bad8c14e97fa47b1c860030e7c917df1b86bc");
    const snapshots: readonly RoutingPairSnapshot[] = [
      { pair: qmsUsdc, factory: qmsFactory, token0: wqms, token1: usdc, reserve0: 3_000_809_635_486_287_786n, reserve1: 2_130_567_199_415_388_361n },
      { pair: qmsUsdt, factory: qmsFactory, token0: wqms, token1: usdt, reserve0: 3_050_827_105_132_037_867n, reserve1: 743_230_265_846_879_261_254n },
      { pair: usdtUsdc, factory: qmsFactory, token0: usdt, token1: usdc, reserve0: 100_500_000_000_000_000_000n, reserve1: 99_503_972_696_109_892_188n },
    ];
    const amountIn = 10n ** 18n;
    const candidates = enumerateRouteCandidates(wqms, usdc, [wqms, usdc, usdt], snapshots);
    const evaluations = candidates
      .map((candidate) => evaluateRouteCandidate(amountIn, candidate, snapshots))
      .filter((evaluation) => evaluation !== undefined);
    const selected = selectBestRoute(evaluations);
    assert(selected);
    assert.deepEqual(selected.candidate.path, [wqms, usdt, usdc]);
    assert.equal(formatUnits(selected.finalOutput, 18), "64.169271583907080026");

    const reserveSnapshots = selected.candidate.pairs.map((pairAddress, index) => {
      const snapshot = snapshots.find((item) => item.pair.toLowerCase() === pairAddress.toLowerCase());
      assert(snapshot);
      const tokenIn = selected.candidate.path[index]!;
      return {
        pair: pairAddress,
        tokenIn,
        tokenOut: selected.candidate.path[index + 1]!,
        reserveIn: tokenIn.toLowerCase() === snapshot.token0.toLowerCase() ? snapshot.reserve0 : snapshot.reserve1,
        reserveOut: tokenIn.toLowerCase() === snapshot.token0.toLowerCase() ? snapshot.reserve1 : snapshot.reserve0,
      };
    });
    const impact = calculateRoutePriceImpact(amountIn, reserveSnapshots);
    assert(impact);
    const now = 1_700_000_000_000;
    const captured = quote({
      pair: usdtUsdc,
      pairs: selected.candidate.pairs,
      intermediateOutputs: selected.intermediateOutputs,
      inputToken: wqms,
      outputToken: usdc,
      inputIsNative: true,
      route: selected.candidate.path,
      tokenOrdering: Object.freeze(selected.candidate.path.slice(0, -1).map((token, index) =>
        token.toLowerCase() < selected.candidate.path[index + 1]!.toLowerCase() ? "0" as const : "1" as const)),
      amountIn,
      amountOutExpected: selected.finalOutput,
      amountOutMinimum: minimumOutput(selected.finalOutput, 50),
      recipient: getAddress("0xe627f012c94f304ebe83a3ec476a3ea33cc7b716"),
      nativeValue: amountIn,
      blockNumber: 141_416n,
      createdAt: now,
      expiresAt: now + 60_000,
      deadline: BigInt(Math.floor(now / 1000) + 1_200),
      approvalRequired: false,
      approvalTarget: wqms,
      reserveSnapshots,
      feeAdjustedIdealOutput: impact.feeAdjustedIdealOutput,
      unfeeAdjustedIdealOutput: impact.unfeeAdjustedIdealOutput,
      curveImpactBps: impact.curveImpactBps,
      totalDeteriorationBps: impact.totalDeteriorationBps,
      priceImpactBps: impact.totalDeteriorationBps,
    });
    const current = { chainId: 19480, deploymentIdentity: "deployment-1", account: captured.recipient, now };
    assert.doesNotThrow(() => validateSwapQuote(captured, current));
    assert.equal(buildSwapRequest(captured).functionName, "swapExactQMSForTokens");
    assert.deepEqual(buildSwapRequest(captured).args[1], [wqms, usdt, usdc]);
    assert.equal(requiresImpactAcknowledgement(captured.curveImpactBps), true);
    assert.throws(() => validateSwapQuote({
      ...captured,
      intermediateOutputs: [...selected.intermediateOutputs, selected.finalOutput],
    }, current), /The quote route does not match its pair and intermediate-hop evidence/);
  });

  it("binds acknowledgement identity to the exact reviewed quote", function () {
    const base = quote();
    const identity = quoteAcknowledgementIdentity(base);
    assert.equal(quoteAcknowledgementIdentity(base), identity);
    assert.notEqual(quoteAcknowledgementIdentity(quote({ amountIn: 1_001n })), identity);
    assert.notEqual(quoteAcknowledgementIdentity(quote({ amountOutExpected: 994n })), identity);
    assert.notEqual(quoteAcknowledgementIdentity(quote({ expiresAt: base.expiresAt + 1 })), identity);
  });

  it("calculates mixed-hop fee-adjusted and unfee-adjusted metrics", function () {
    const snapshots = [
      { pair, tokenIn: input, tokenOut: output, reserveIn: 10_000n, reserveOut: 10_000n },
      { pair, tokenIn: output, tokenOut: input, reserveIn: 10_000n, reserveOut: 10_000n },
    ];
    const impact = calculateRoutePriceImpact(1_000n, snapshots);
    assert(impact);
    assert.equal(impact.curveImpactBps, 1670);
    assert.equal(impact.totalDeteriorationBps, 1720);
  });

  it("returns unavailable impact for missing reserves", function () {
    assert.equal(calculateRoutePriceImpact(1_000n, []), undefined);
    assert.equal(calculateRoutePriceImpact(1_000n, [{
      pair, tokenIn: input, tokenOut: output, reserveIn: 0n, reserveOut: 10_000n,
    }]), undefined);
  });

  it("enumerates direct and two-hop routes and rejects repeated assets", function () {
    const wqms = getAddress(`0x${"a".repeat(40)}`);
    const usdc = getAddress(`0x${"b".repeat(40)}`);
    const usdt = getAddress(`0x${"c".repeat(40)}`);
    const snapshots: readonly RoutingPairSnapshot[] = [
      { pair: pair, factory, token0: wqms, token1: usdc, reserve0: 3n * 10n ** 18n, reserve1: 2n * 10n ** 18n },
      { pair: router, factory, token0: wqms, token1: usdt, reserve0: 3n * 10n ** 18n, reserve1: 743n * 10n ** 18n },
      { pair: getAddress(`0x${"d".repeat(40)}`), factory, token0: usdc, token1: usdt, reserve0: 100n * 10n ** 18n, reserve1: 99n * 10n ** 18n },
    ];
    assert.equal(enumerateRouteCandidates(wqms, wqms, [wqms, usdc, usdt], snapshots).length, 0);
    const candidates = enumerateRouteCandidates(wqms, usdc, [wqms, usdc, usdt], snapshots);
    assert.equal(candidates.length, 2);
  });

  it("selects direct or two-hop by exact highest final output", function () {
    const wqms = getAddress(`0x${"a".repeat(40)}`);
    const usdc = getAddress(`0x${"b".repeat(40)}`);
    const usdt = getAddress(`0x${"c".repeat(40)}`);
    const directPair = pair;
    const bridgePair = router;
    const stablePair = getAddress(`0x${"d".repeat(40)}`);
    const snapshots: readonly RoutingPairSnapshot[] = [
      { pair: directPair, factory, token0: wqms, token1: usdc, reserve0: 3n * 10n ** 18n, reserve1: 2n * 10n ** 18n },
      { pair: bridgePair, factory, token0: wqms, token1: usdt, reserve0: 3n * 10n ** 18n, reserve1: 743n * 10n ** 18n },
      { pair: stablePair, factory, token0: usdc, token1: usdt, reserve0: 100n * 10n ** 18n, reserve1: 99n * 10n ** 18n },
    ];
    const candidates = enumerateRouteCandidates(wqms, usdc, [wqms, usdc, usdt], snapshots);
    const evaluations = candidates.map((candidate) => evaluateRouteCandidate(10n ** 18n, candidate, snapshots)).filter((item) => item !== undefined);
    assert.equal(selectBestRoute(evaluations)?.candidate.path.length, 3);
  });

  it("prefers fewer hops when exact output is equal", function () {
    const wqms = getAddress(`0x${"a".repeat(40)}`);
    const usdc = getAddress(`0x${"b".repeat(40)}`);
    const direct = { pair, factory, token0: wqms, token1: usdc, reserve0: 10_000n, reserve1: 10_000n };
    const directCandidate = Object.freeze({
      path: Object.freeze([wqms, usdc]),
      pairs: Object.freeze([pair]),
    });
    const evaluation = evaluateRouteCandidate(1_000n, directCandidate, [direct]);
    assert(evaluation);
    const tied = { ...evaluation };
    assert.equal(selectBestRoute([tied, evaluation])?.candidate.path.length, 2);
  });

  it("verifies intermediate router amounts and rejects mismatches", function () {
    const wqms = getAddress(`0x${"a".repeat(40)}`);
    const usdc = getAddress(`0x${"b".repeat(40)}`);
    const usdt = getAddress(`0x${"c".repeat(40)}`);
    const snapshots: readonly RoutingPairSnapshot[] = [
      { pair, factory, token0: wqms, token1: usdc, reserve0: 3n * 10n ** 18n, reserve1: 2n * 10n ** 18n },
      { pair: router, factory, token0: wqms, token1: usdt, reserve0: 3n * 10n ** 18n, reserve1: 743n * 10n ** 18n },
      { pair: getAddress(`0x${"d".repeat(40)}`), factory, token0: usdc, token1: usdt, reserve0: 100n * 10n ** 18n, reserve1: 99n * 10n ** 18n },
    ];
    const candidate = enumerateRouteCandidates(wqms, usdc, [wqms, usdc, usdt], snapshots).find((item) => item.path.length === 3);
    assert(candidate);
    const evaluation = evaluateRouteCandidate(10n ** 18n, candidate, snapshots);
    assert(evaluation);
    assert.equal(verifyRouterAmounts(10n ** 18n, candidate, [
      10n ** 18n,
      evaluation.intermediateOutputs[0],
      evaluation.finalOutput,
    ], evaluation), true);
    assert.equal(verifyRouterAmounts(10n ** 18n, candidate, [
      10n ** 18n,
      evaluation.intermediateOutputs[0]! + 1n,
      evaluation.finalOutput,
    ], evaluation), false);
  });

  it("rejects Step 52 decimal formatting error exactly", function () {
    const raw = 4074739821293639n;
    assert.equal(raw / 10n ** 18n, 0n);
    assert.equal(formatUnits(raw, 18), "0.004074739821293639");
  });

  it("rejects zero or reserve-exceeding hop outputs", function () {
    assert.equal(exactTwoHopConstantProduct(0n, 10_000n, 10_000n), 0n);
    assert.equal(exactTwoHopConstantProduct(1n, 1n, 1n), 0n);
  });
});
