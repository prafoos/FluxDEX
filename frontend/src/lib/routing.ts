import type { Address } from "viem";

export type RoutingPairSnapshot = Readonly<{
  pair: Address;
  factory: Address;
  token0: Address;
  token1: Address;
  reserve0: bigint;
  reserve1: bigint;
}>;

export type RoutingRouteCandidate = Readonly<{
  path: readonly Address[];
  pairs: readonly Address[];
}>;

export type RoutingEvaluation = Readonly<{
  candidate: RoutingRouteCandidate;
  intermediateOutputs: readonly bigint[];
  finalOutput: bigint;
  curveImpactBps: number;
  totalDeteriorationBps: number;
  feeAdjustedIdealOutput: bigint;
  unfeeAdjustedIdealOutput: bigint;
}>;

export function exactTwoHopConstantProduct(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const amountInWithFee = amountIn * 997n;
  return amountInWithFee * reserveOut / (reserveIn * 1000n + amountInWithFee);
}

export function enumerateRouteCandidates(
  input: Address,
  output: Address,
  verifiedAssets: readonly Address[],
  pairSnapshots: readonly RoutingPairSnapshot[],
): readonly RoutingRouteCandidate[] {
  const same = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();
  if (same(input, output) || pairSnapshots.some((snapshot) =>
    snapshot.reserve0 <= 0n || snapshot.reserve1 <= 0n)) return [];
  const pairKey = (a: Address, b: Address) => pairSnapshots.find((snapshot) =>
    (same(snapshot.token0, a) && same(snapshot.token1, b)) ||
    (same(snapshot.token1, a) && same(snapshot.token0, b)))?.pair;
  const paths: Address[][] = [[input, output]];
  for (const intermediate of verifiedAssets) {
    if (same(intermediate, input) || same(intermediate, output)) continue;
    paths.push([input, intermediate, output]);
  }
  const candidates: RoutingRouteCandidate[] = [];
  for (const path of paths) {
    if (new Set(path.map((address) => address.toLowerCase())).size !== path.length) continue;
    if (path.length > 3) continue;
    const pairs: Address[] = [];
    let valid = true;
    for (let index = 0; index < path.length - 1; index++) {
      const pair = pairKey(path[index], path[index + 1]);
      if (!pair) {
        valid = false;
        break;
      }
      if (pairs.some((existing) => same(existing, pair))) {
        valid = false;
        break;
      }
      pairs.push(pair);
    }
    if (valid) candidates.push(Object.freeze({ path: Object.freeze([...path]), pairs: Object.freeze([...pairs]) }));
  }
  return Object.freeze(candidates);
}

function reservesFor(snapshot: RoutingPairSnapshot, input: Address, output: Address): readonly [bigint, bigint] {
  const same = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();
  if (same(input, snapshot.token0) && same(output, snapshot.token1)) {
    return [snapshot.reserve0, snapshot.reserve1];
  }
  if (same(input, snapshot.token1) && same(output, snapshot.token0)) {
    return [snapshot.reserve1, snapshot.reserve0];
  }
  throw new Error("The route direction does not match the pair token ordering.");
}

export function evaluateRouteCandidate(
  amountIn: bigint,
  candidate: RoutingRouteCandidate,
  pairSnapshots: readonly RoutingPairSnapshot[],
): RoutingEvaluation | undefined {
  if (amountIn <= 0n || candidate.path.length < 2 || candidate.path.length > 3) return undefined;
  let actual = amountIn;
  let feeIdeal = amountIn;
  let unfeeIdeal = amountIn;
  const intermediateOutputs: bigint[] = [];
  for (let index = 0; index < candidate.path.length - 1; index++) {
    const pair = candidate.pairs[index];
    const snapshot = pairSnapshots.find((item) => item.pair.toLowerCase() === pair?.toLowerCase());
    if (!snapshot) return undefined;
    let reserveIn: bigint;
    let reserveOut: bigint;
    try {
      [reserveIn, reserveOut] = reservesFor(snapshot, candidate.path[index], candidate.path[index + 1]);
    } catch {
      return undefined;
    }
    if (reserveIn <= 0n || reserveOut <= 0n) return undefined;
    const output = exactTwoHopConstantProduct(actual, reserveIn, reserveOut);
    if (output <= 0n || output >= reserveOut) return undefined;
    if (index < candidate.path.length - 2) intermediateOutputs.push(output);
    actual = output;
    feeIdeal = feeIdeal * 997n * reserveOut / (reserveIn * 1000n);
    unfeeIdeal = unfeeIdeal * reserveOut / reserveIn;
  }
  if (feeIdeal <= 0n || unfeeIdeal <= 0n) return undefined;
  const curveDifference = feeIdeal > actual ? feeIdeal - actual : 0n;
  const totalDifference = unfeeIdeal > actual ? unfeeIdeal - actual : 0n;
  return Object.freeze({
    candidate,
    intermediateOutputs: Object.freeze([...intermediateOutputs]),
    finalOutput: actual,
    curveImpactBps: Number(curveDifference * 10000n / feeIdeal),
    totalDeteriorationBps: Number(totalDifference * 10000n / unfeeIdeal),
    feeAdjustedIdealOutput: feeIdeal,
    unfeeAdjustedIdealOutput: unfeeIdeal,
  });
}

export function selectBestRoute(
  evaluations: readonly RoutingEvaluation[],
): RoutingEvaluation | undefined {
  if (evaluations.length === 0) return undefined;
  return [...evaluations].sort((left, right) => {
    if (left.finalOutput !== right.finalOutput) return left.finalOutput > right.finalOutput ? -1 : 1;
    if (left.candidate.path.length !== right.candidate.path.length) {
      return left.candidate.path.length - right.candidate.path.length;
    }
    const leftKey = left.candidate.path.join("").toLowerCase();
    const rightKey = right.candidate.path.join("").toLowerCase();
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  })[0];
}

export function verifyRouterAmounts(
  amountIn: bigint,
  candidate: RoutingRouteCandidate,
  routerAmounts: readonly bigint[],
  independent: RoutingEvaluation,
): boolean {
  if (routerAmounts.length !== candidate.path.length ||
      routerAmounts[0] !== amountIn ||
      routerAmounts[routerAmounts.length - 1] !== independent.finalOutput) return false;
  for (let index = 0; index < independent.intermediateOutputs.length; index++) {
    if (routerAmounts[index + 1] !== independent.intermediateOutputs[index]) return false;
  }
  return true;
}

export function suggestedInputForCurveImpact(
  candidate: RoutingRouteCandidate,
  pairSnapshots: readonly RoutingPairSnapshot[],
  targetBps: number,
  maximum: bigint,
): bigint {
  if (!Number.isInteger(targetBps) || targetBps <= 0 || targetBps >= 10_000 ||
      maximum <= 0n) return 0n;
  let low = 1n;
  let high = maximum;
  let best = 0n;
  while (low <= high) {
    const mid = low + (high - low) / 2n;
    const evaluation = evaluateRouteCandidate(mid, candidate, pairSnapshots);
    if (evaluation && evaluation.curveImpactBps <= targetBps) {
      best = mid;
      low = mid + 1n;
    } else {
      high = mid - 1n;
    }
  }
  return best;
}
