"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { nativeMaxAmount, nativeMaxGas } from "@/lib/nativeMax";
import { formatUnits, maxUint256, zeroAddress, type Address, type Hash } from "viem";
import { useAccount, usePublicClient, useReadContract, useReadContracts } from "wagmi";
import { useDeployment, useGuardedWrite } from "@/components/DeploymentProvider";
import type { GuardedContractWrite } from "@/components/DeploymentProvider";
import { erc20Abi, factoryAbi, pairAbi, routerAbi } from "@/constants/abis";
import { errorMessage } from "@/lib/errors";
import { factoryAddress, poolAsset, routerAddress } from "@/lib/tokens";
import { parseTokenAmount } from "@/lib/tokenPolicy";
import {
  buildSwapRequest,
  calculateRoutePriceImpact,
  minimumOutput,
  parseSlippageBps,
  quoteAcknowledgementIdentity,
  requiresImpactAcknowledgement,
  validateSwapQuote,
  type SwapReserveSnapshot,
  type SwapQuote,
} from "@/lib/swapQuote";
import type { PlannedWrite } from "@/lib/walletOperation";
import type { Token } from "@/types";
import { readFreshness } from "@/lib/readArchitecture";
import { walletNetwork } from "@/lib/walletEnvironment";
import { smartRoutingEnabled } from "@/lib/walletEnvironment";
import {
  enumerateRouteCandidates,
  evaluateRouteCandidate,
  selectBestRoute,
  verifyRouterAmounts,
  type RoutingPairSnapshot,
} from "@/lib/routing";

export function useSwap(from: Token | undefined, to: Token | undefined, amount: string, slippage: number, active = true) {
  const { address: account } = useAccount();
  const { ready, state, cacheScopeKey, operationBusy } = useDeployment();
  const guardedWrite = useGuardedWrite();
  const publicClient = usePublicClient({ chainId: walletNetwork.chainId });
  const [isSwapping, setIsSwapping] = useState(false);
  const [isSuccess, setIsSuccess] = useState(false);
  const [error, setError] = useState<string>();
  const [txHash, setTxHash] = useState<Hash>();
  const [quote, setQuote] = useState<SwapQuote>();
  const [quoteError, setQuoteError] = useState<string>();
  const [isQuoting, setIsQuoting] = useState(false);
  const [nativeMax, setNativeMax] = useState<bigint>();
  const [liveRouteOutput, setLiveRouteOutput] = useState<bigint>();
  const [liveRouteAddresses, setLiveRouteAddresses] = useState<readonly Address[]>();
  const [liveRouteImpact, setLiveRouteImpact] = useState<{
    curveImpactBps: number;
    totalDeteriorationBps: number;
  }>();
  const [liveRouteQuoteKey, setLiveRouteQuoteKey] = useState<string>();
  const quoteSequence = useRef(0);
  const [debouncedAmount, setDebouncedAmount] = useState(amount);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedAmount(amount), 120);
    return () => window.clearTimeout(timer);
  }, [amount]);

  const fromAddress = poolAsset(from);
  const toAddress = poolAsset(to);
  const amountIn = useMemo(() => {
    try { return debouncedAmount && fromAddress && from ? parseTokenAmount(debouncedAmount, from.decimals) : 0n; } catch { return 0n; }
  }, [debouncedAmount, from?.decimals, fromAddress]);
  const currentLiveRouteQuoteKey = `${cacheScopeKey}:${fromAddress?.toLowerCase() ?? ""}:${toAddress?.toLowerCase() ?? ""}:${amountIn}`;
  const path = fromAddress && toAddress && fromAddress.toLowerCase() !== toAddress.toLowerCase()
    ? [fromAddress, toAddress] as const : undefined;

  const pair = useReadContract({
    chainId: walletNetwork.chainId, scopeKey: cacheScopeKey, address: factoryAddress, abi: factoryAbi,
    functionName: "getPair", args: path,
    query: { enabled: active && ready && Boolean(factoryAddress && path),
      staleTime: readFreshness.publicPool.staleTime,
      gcTime: readFreshness.publicPool.gcTime,
      retry: readFreshness.publicPool.retry },
  });
  const pairAddress = pair.data && pair.data !== zeroAddress ? pair.data : undefined;
  const pairState = useReadContracts({
    scopeKey: cacheScopeKey,
    contracts: pairAddress ? [
      { address: pairAddress, abi: pairAbi, functionName: "token0" },
      { address: pairAddress, abi: pairAbi, functionName: "reserve0" },
      { address: pairAddress, abi: pairAbi, functionName: "reserve1" },
    ] : [],
    allowFailure: true,
    query: {
      enabled: active && ready && Boolean(pairAddress),
      staleTime: readFreshness.publicPool.staleTime,
      gcTime: readFreshness.publicPool.gcTime,
      retry: readFreshness.publicPool.retry,
    },
  });
  const token0 = pairState.data?.[0]?.status === "success" ? pairState.data[0].result : undefined;
  const reserve0 = pairState.data?.[1]?.status === "success" ? pairState.data[1].result : undefined;
  const reserve1 = pairState.data?.[2]?.status === "success" ? pairState.data[2].result : undefined;
  const quoteData = useReadContract({
    chainId: walletNetwork.chainId, scopeKey: cacheScopeKey, address: routerAddress, abi: routerAbi,
    functionName: "getAmountsOut", args: amountIn > 0n && path ? [amountIn, [...path]] : undefined,
    query: { enabled: active && ready && Boolean(routerAddress && amountIn > 0n && path),
      staleTime: readFreshness.quoteDisplay.staleTime,
      gcTime: readFreshness.quoteDisplay.gcTime,
      retry: readFreshness.quoteDisplay.retry },
  });
  const currentOutput = quoteData.data?.[quoteData.data.length - 1];
  const liveMetrics = useMemo(() => {
    if (!pairAddress || !token0 || reserve0 === undefined || reserve1 === undefined ||
        !fromAddress || !toAddress || amountIn <= 0n || currentOutput === undefined) return undefined;
    const reserveIn = token0.toLowerCase() === fromAddress.toLowerCase() ? reserve0 : reserve1;
    const reserveOut = token0.toLowerCase() === fromAddress.toLowerCase() ? reserve1 : reserve0;
    const snapshot: SwapReserveSnapshot = {
      pair: pairAddress,
      tokenIn: fromAddress,
      tokenOut: toAddress,
      reserveIn,
      reserveOut,
    };
    return calculateRoutePriceImpact(amountIn, [snapshot]);
  }, [pairAddress, token0, reserve0, reserve1, fromAddress, toAddress, amountIn, quoteData.data]);

  useEffect(() => {
    if (!smartRoutingEnabled || !active || !ready || !publicClient ||
        state.status !== "ready" || amountIn <= 0n || !fromAddress || !toAddress ||
        !factoryAddress || !routerAddress) {
      setLiveRouteOutput(undefined);
      setLiveRouteAddresses(undefined);
      setLiveRouteImpact(undefined);
      setLiveRouteQuoteKey(undefined);
      return;
    }
    setLiveRouteOutput(undefined);
    setLiveRouteAddresses(undefined);
    setLiveRouteImpact(undefined);
    setLiveRouteQuoteKey(undefined);
    let cancelled = false;
    void (async () => {
      try {
        const contracts = state.contracts;
        const blockNumber = await publicClient.getBlockNumber({ cacheTime: 0 });
        const normalizedInput = from?.native ? contracts.WQMS : fromAddress;
        const normalizedOutput = to?.native ? contracts.WQMS : toAddress;
        const pairEdges = [
          [contracts.WQMS, contracts.TestUSDC],
          [contracts.WQMS, contracts.TestUSDT],
          [contracts.TestUSDC, contracts.TestUSDT],
        ] as const;
        const snapshots: RoutingPairSnapshot[] = [];
        for (const [assetA, assetB] of pairEdges) {
          const pairAddress = await publicClient.readContract({
            address: factoryAddress, abi: factoryAbi, functionName: "getPair",
            args: [assetA, assetB], blockNumber,
          });
          if (pairAddress === zeroAddress) continue;
          const [pairFactory, token0, token1, reserve0, reserve1] = await Promise.all([
            publicClient.readContract({ address: pairAddress, abi: pairAbi, functionName: "factory", blockNumber }),
            publicClient.readContract({ address: pairAddress, abi: pairAbi, functionName: "token0", blockNumber }),
            publicClient.readContract({ address: pairAddress, abi: pairAbi, functionName: "token1", blockNumber }),
            publicClient.readContract({ address: pairAddress, abi: pairAbi, functionName: "reserve0", blockNumber }),
            publicClient.readContract({ address: pairAddress, abi: pairAbi, functionName: "reserve1", blockNumber }),
          ]);
          if (pairFactory.toLowerCase() !== factoryAddress.toLowerCase() ||
              reserve0 <= 0n || reserve1 <= 0n) continue;
          const expected0 = assetA.toLowerCase() < assetB.toLowerCase() ? assetA : assetB;
          const expected1 = assetA.toLowerCase() < assetB.toLowerCase() ? assetB : assetA;
          if (token0.toLowerCase() !== expected0.toLowerCase() ||
              token1.toLowerCase() !== expected1.toLowerCase()) continue;
          snapshots.push(Object.freeze({
            pair: pairAddress,
            factory: pairFactory,
            token0,
            token1,
            reserve0,
            reserve1,
          }));
        }
        const candidates = enumerateRouteCandidates(
          normalizedInput,
          normalizedOutput,
          [contracts.WQMS, contracts.TestUSDC, contracts.TestUSDT],
          snapshots,
        );
        if (candidates.length === 0) throw new Error("No verified route candidates.");
        const evaluations = [];
        for (const candidate of candidates) {
          const amounts = await publicClient.readContract({
            address: routerAddress, abi: routerAbi, functionName: "getAmountsOut",
            args: [amountIn, [...candidate.path]], blockNumber,
          });
          const independent = evaluateRouteCandidate(amountIn, candidate, snapshots);
          if (!independent || !verifyRouterAmounts(amountIn, candidate, amounts, independent)) {
            throw new Error("Route verification incomplete.");
          }
          evaluations.push(independent);
        }
        const selected = selectBestRoute(evaluations);
        if (!selected) throw new Error("No verified route selected.");
        if (!cancelled) {
          setLiveRouteOutput(selected.finalOutput);
          setLiveRouteAddresses(selected.candidate.path);
          setLiveRouteImpact({
            curveImpactBps: selected.curveImpactBps,
            totalDeteriorationBps: selected.totalDeteriorationBps,
          });
          setLiveRouteQuoteKey(currentLiveRouteQuoteKey);
        }
      } catch {
        if (!cancelled) {
          setLiveRouteOutput(undefined);
          setLiveRouteAddresses(undefined);
          setLiveRouteImpact(undefined);
          setLiveRouteQuoteKey(undefined);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [smartRoutingEnabled, active, ready, publicClient, state, debouncedAmount,
      amountIn, fromAddress, toAddress, from?.native, to?.native, factoryAddress, routerAddress,
      cacheScopeKey, currentLiveRouteQuoteKey]);

  useEffect(() => {
    quoteSequence.current++;
    setQuote(undefined);
    setQuoteError(undefined);
    setIsQuoting(false);
  }, [fromAddress, toAddress, amount, slippage, account, cacheScopeKey]);

  useEffect(() => {
    if (!active || !ready || !account || !publicClient || !from?.native) {
      setNativeMax(undefined);
      return;
    }
    let cancelled = false;
    setNativeMax(undefined);
    void (async () => {
      try {
        const [balance, fees] = await Promise.all([
          publicClient.getBalance({ address: account }),
          publicClient.estimateFeesPerGas(),
        ]);
        const gasPrice = fees.maxFeePerGas ?? fees.gasPrice;
        if (!cancelled) setNativeMax(nativeMaxAmount(balance, nativeMaxGas.swap, gasPrice));
      } catch {
        if (!cancelled) setNativeMax(undefined);
      }
    })();
    return () => { cancelled = true; };
  }, [active, ready, account, publicClient, from?.native]);

  useEffect(() => {
    if (!smartRoutingEnabled || !active || !ready || !account || !publicClient ||
        !fromAddress || !toAddress || amount === "" || amount !== debouncedAmount) return;
    void prepareQuote().catch(() => {});
  }, [smartRoutingEnabled, active, ready, account, publicClient, fromAddress, toAddress,
      debouncedAmount, amount, slippage]);

  async function prepareQuote(): Promise<SwapQuote> {
    const sequence = ++quoteSequence.current;
    setQuoteError(undefined);
    setIsQuoting(true);
    setQuote(undefined);
    try {
      if (!ready || !from || !to || !path) throw new Error("Choose two different eligible assets.");
      if (!account || !publicClient || !routerAddress || !factoryAddress || !fromAddress || !toAddress ||
          amount !== debouncedAmount || amountIn <= 0n) {
        throw new Error("Connect a wallet and enter a valid positive amount.");
      }
      if (from.native) {
        const [balance, fees] = await Promise.all([
          publicClient.getBalance({ address: account }),
          publicClient.estimateFeesPerGas(),
        ]);
        if (balance < amountIn) throw new Error("Insufficient balance.");
        const maximum = nativeMaxAmount(balance, nativeMaxGas.swap, fees.maxFeePerGas ?? fees.gasPrice);
        if (maximum === undefined) throw new Error("Unable to verify the QMS gas reserve.");
        if (amountIn > maximum) throw new Error("Insufficient QMS for gas.");
      } else {
        const balance = await publicClient.readContract({
          address: fromAddress, abi: erc20Abi, functionName: "balanceOf", args: [account],
        });
        if (balance < amountIn) throw new Error("Insufficient balance.");
      }
      const slippageBps = parseSlippageBps(slippage);
      const blockNumber = await publicClient.getBlockNumber({ cacheTime: 0 });
      if (state.status !== "ready" || blockNumber < state.blockNumber) {
        throw new Error("The quote block predates the verified pool snapshot. Refresh the quote.");
      }
      const block = await publicClient.getBlock({ blockNumber });
      let livePair: `0x${string}`;
      let routeAddresses: readonly `0x${string}`[];
      let pairAddresses: readonly `0x${string}`[];
      let reserveSnapshots: readonly SwapReserveSnapshot[];
      let intermediateOutputs: readonly bigint[];
      let amountOutExpected: bigint;
      let impact: ReturnType<typeof calculateRoutePriceImpact>;

      if (smartRoutingEnabled && state.status === "ready") {
        const contracts = state.contracts;
        const normalizedInput = from.native ? contracts.WQMS : fromAddress;
        const normalizedOutput = to.native ? contracts.WQMS : toAddress;
        const verifiedAssets = [contracts.WQMS, contracts.TestUSDC, contracts.TestUSDT] as const;
        const pairEdges = [
          [contracts.WQMS, contracts.TestUSDC],
          [contracts.WQMS, contracts.TestUSDT],
          [contracts.TestUSDC, contracts.TestUSDT],
        ] as const;
        const snapshots: RoutingPairSnapshot[] = [];
        for (const [assetA, assetB] of pairEdges) {
          const pairAddress = await publicClient.readContract({
            address: factoryAddress, abi: factoryAbi, functionName: "getPair",
            args: [assetA, assetB], blockNumber,
          });
          if (pairAddress === zeroAddress) continue;
          const [pairFactory, token0, token1, reserve0, reserve1] = await Promise.all([
            publicClient.readContract({ address: pairAddress, abi: pairAbi, functionName: "factory", blockNumber }),
            publicClient.readContract({ address: pairAddress, abi: pairAbi, functionName: "token0", blockNumber }),
            publicClient.readContract({ address: pairAddress, abi: pairAbi, functionName: "token1", blockNumber }),
            publicClient.readContract({ address: pairAddress, abi: pairAbi, functionName: "reserve0", blockNumber }),
            publicClient.readContract({ address: pairAddress, abi: pairAbi, functionName: "reserve1", blockNumber }),
          ]);
          if (pairFactory.toLowerCase() !== factoryAddress.toLowerCase() ||
              reserve0 <= 0n || reserve1 <= 0n) continue;
          const expected0 = assetA.toLowerCase() < assetB.toLowerCase() ? assetA : assetB;
          const expected1 = assetA.toLowerCase() < assetB.toLowerCase() ? assetB : assetA;
          if (token0.toLowerCase() !== expected0.toLowerCase() ||
              token1.toLowerCase() !== expected1.toLowerCase()) continue;
          snapshots.push(Object.freeze({
            pair: pairAddress,
            factory: pairFactory,
            token0,
            token1,
            reserve0,
            reserve1,
          }));
        }
        const candidates = enumerateRouteCandidates(normalizedInput, normalizedOutput, verifiedAssets, snapshots);
        if (candidates.length === 0) throw new Error("No fully verified swap route is available.");
        const evaluations = [];
        for (const candidate of candidates) {
          try {
            const routerAmounts = await publicClient.readContract({
              address: routerAddress, abi: routerAbi, functionName: "getAmountsOut",
              args: [amountIn, [...candidate.path]], blockNumber,
            });
            const independent = evaluateRouteCandidate(amountIn, candidate, snapshots);
            if (!independent || !verifyRouterAmounts(amountIn, candidate, routerAmounts, independent)) {
              throw new Error("The router result disagrees with independent route arithmetic.");
            }
            evaluations.push(independent);
          } catch (caught) {
            if (caught instanceof Error) throw new Error(`Route verification incomplete: ${caught.message}`);
            throw new Error("Route verification incomplete.");
          }
        }
        const selected = selectBestRoute(evaluations);
        if (!selected) throw new Error("No fully verified route could be evaluated.");
        routeAddresses = selected.candidate.path;
        pairAddresses = selected.candidate.pairs;
        livePair = pairAddresses[pairAddresses.length - 1]!;
        amountOutExpected = selected.finalOutput;
        intermediateOutputs = selected.intermediateOutputs;
        reserveSnapshots = Object.freeze(pairAddresses.map((pairAddress, index) => {
          const snapshot = snapshots.find((item) => item.pair.toLowerCase() === pairAddress.toLowerCase());
          if (!snapshot) throw new Error("The selected route is missing a reserve snapshot.");
          const inputAddress = routeAddresses[index];
          const outputAddress = routeAddresses[index + 1];
          const reserveIn = inputAddress.toLowerCase() === snapshot.token0.toLowerCase()
            ? snapshot.reserve0 : snapshot.reserve1;
          const reserveOut = inputAddress.toLowerCase() === snapshot.token0.toLowerCase()
            ? snapshot.reserve1 : snapshot.reserve0;
          return Object.freeze({
            pair: pairAddress,
            tokenIn: inputAddress,
            tokenOut: outputAddress,
            reserveIn,
            reserveOut,
          });
        }));
        impact = calculateRoutePriceImpact(amountIn, reserveSnapshots);
      } else {
        livePair = await publicClient.readContract({
          address: factoryAddress, abi: factoryAbi, functionName: "getPair",
          args: [path[0], path[1]], blockNumber,
        });
        if (livePair === zeroAddress) throw new Error("No liquidity pool exists for this route.");
        const [amounts, token0, reserve0, reserve1] = await Promise.all([
          publicClient.readContract({
            address: routerAddress, abi: routerAbi, functionName: "getAmountsOut",
            args: [amountIn, [...path]], blockNumber,
          }),
          publicClient.readContract({ address: livePair, abi: pairAbi, functionName: "token0", blockNumber }),
          publicClient.readContract({ address: livePair, abi: pairAbi, functionName: "reserve0", blockNumber }),
          publicClient.readContract({ address: livePair, abi: pairAbi, functionName: "reserve1", blockNumber }),
        ]);
        if (amounts.length !== 2 || amounts[1] <= 0n) throw new Error("Insufficient liquidity for this swap.");
        routeAddresses = path;
        pairAddresses = Object.freeze([livePair]);
        amountOutExpected = amounts[1];
        intermediateOutputs = Object.freeze([]);
        const reserveIn = token0.toLowerCase() === fromAddress.toLowerCase() ? reserve0 : reserve1;
        const reserveOut = token0.toLowerCase() === fromAddress.toLowerCase() ? reserve1 : reserve0;
        reserveSnapshots = Object.freeze([{
          pair: livePair,
          tokenIn: fromAddress,
          tokenOut: toAddress,
          reserveIn,
          reserveOut,
        }]);
        impact = calculateRoutePriceImpact(amountIn, reserveSnapshots);
      }
      if (!impact) throw new Error("The pool reserves are unavailable for price impact calculation.");
      const amountOutMinimum = minimumOutput(amountOutExpected, slippageBps);
      if (!impact) throw new Error("The pool reserves are unavailable for price impact calculation.");
      const now = Date.now();
      const deadline = BigInt(Math.floor(now / 1000) + 20 * 60);
      const approvalRequired = !from.native;
      let allowance = maxUint256;
      if (approvalRequired) {
        allowance = await publicClient.readContract({
          address: fromAddress, abi: erc20Abi, functionName: "allowance",
          args: [account, routerAddress], blockNumber,
        });
      }
      const captured: SwapQuote = Object.freeze({
        id: `swap-${blockNumber}-${now}-${amountIn}-${amountOutExpected}`,
        operationType: "swap",
        chainId: walletNetwork.chainId,
        deploymentIdentity: cacheScopeKey,
        router: routerAddress,
        factory: factoryAddress,
        pair: livePair,
        pairs: pairAddresses,
        intermediateOutputs,
        inputToken: fromAddress,
        outputToken: toAddress,
        inputIsNative: Boolean(from.native),
        outputIsNative: Boolean(to.native),
        route: routeAddresses,
        tokenOrdering: Object.freeze(routeAddresses.slice(0, -1).map((address, index) =>
          address.toLowerCase() < routeAddresses[index + 1].toLowerCase() ? "0" as const : "1" as const)),
        amountIn,
        amountOutExpected,
        amountOutMinimum,
        slippageBps,
        recipient: account,
        nativeValue: from.native ? amountIn : 0n,
        blockNumber,
        blockHash: block.hash,
        createdAt: now,
        expiresAt: now + 60_000,
        deadline,
        approvalRequired: approvalRequired && allowance < amountIn,
        approvalTarget: fromAddress,
        reserveSnapshots,
        feeAdjustedIdealOutput: impact.feeAdjustedIdealOutput,
        unfeeAdjustedIdealOutput: impact.unfeeAdjustedIdealOutput,
        curveImpactBps: impact.curveImpactBps,
        totalDeteriorationBps: impact.totalDeteriorationBps,
        priceImpactBps: impact.totalDeteriorationBps,
        protocolFeeBps: 30,
      });
      validateSwapQuote(captured, { chainId: walletNetwork.chainId, deploymentIdentity: cacheScopeKey, account, now });
      if (sequence !== quoteSequence.current) throw new Error("The quote changed after input or wallet state changed. Refresh the quote.");
      setQuote(captured);
      return captured;
    } catch (caught) {
      const message = errorMessage(caught).trim() || "Unable to prepare a swap quote. Refresh the quote and try again.";
      if (sequence === quoteSequence.current) setQuoteError(message);
      throw new Error(message);
    } finally {
      if (sequence === quoteSequence.current) setIsQuoting(false);
    }
  }

  async function swap(capturedQuote: SwapQuote, acknowledgement?: string): Promise<Hash> {
    setIsSuccess(false);
    setError(undefined);
    setTxHash(undefined);
    if (!account || !publicClient || !routerAddress) throw new Error("Connect a wallet before submitting.");
    if (requiresImpactAcknowledgement(capturedQuote.curveImpactBps) &&
        acknowledgement !== quoteAcknowledgementIdentity(capturedQuote)) {
      throw new Error("Acknowledge the high price impact before confirming this reviewed quote.");
    }
    setIsSwapping(true);
    let operation: ReturnType<typeof guardedWrite.begin> | undefined;
    let finalHash: Hash | undefined;
    try {
      validateSwapQuote(capturedQuote, {
        chainId: walletNetwork.chainId, deploymentIdentity: cacheScopeKey, account, now: Date.now(),
      });
      operation = guardedWrite.begin("swap", {
        quoteId: capturedQuote.id,
        from: capturedQuote.inputToken,
        to: capturedQuote.outputToken,
        amountIn: capturedQuote.amountIn.toString(),
        amountOutMinimum: capturedQuote.amountOutMinimum.toString(),
        route: [...capturedQuote.route],
        pair: capturedQuote.pair,
        recipient: capturedQuote.recipient,
        deadline: capturedQuote.deadline.toString(),
        slippageBps: capturedQuote.slippageBps,
        nativeValue: capturedQuote.nativeValue.toString(),
        blockNumber: capturedQuote.blockNumber.toString(),
        blockHash: capturedQuote.blockHash,
        pairs: [...capturedQuote.pairs],
        intermediateOutputs: capturedQuote.intermediateOutputs.map((output) => output.toString()),
      });
      const writes: PlannedWrite<GuardedContractWrite>[] = [];
      if (capturedQuote.inputIsNative) {
        const [balance, fees] = await operation.boundary("preparing", () => Promise.all([
          publicClient.getBalance({ address: account }),
          publicClient.estimateFeesPerGas(),
        ]));
        if (balance < capturedQuote.amountIn) throw new Error("Insufficient QMS balance for this swap.");
        const maximum = nativeMaxAmount(balance, nativeMaxGas.swap, fees.maxFeePerGas ?? fees.gasPrice);
        if (maximum === undefined) throw new Error("Unable to verify the QMS gas reserve.");
        if (capturedQuote.amountIn > maximum) throw new Error("Insufficient QMS for gas.");
      } else {
        const [balance, allowance] = await operation.boundary("preparing", () => Promise.all([
          publicClient.readContract({
            address: capturedQuote.inputToken, abi: erc20Abi, functionName: "balanceOf", args: [account],
          }),
          publicClient.readContract({
            address: capturedQuote.inputToken, abi: erc20Abi, functionName: "allowance",
            args: [account, capturedQuote.router],
          }),
        ]));
        if (balance < capturedQuote.amountIn) throw new Error(`Insufficient ${from?.symbol ?? "token"} balance for this swap.`);
        if (allowance < capturedQuote.amountIn) {
          writes.push({
            id: "input-token-approval",
            step: "approval",
            request: {
              address: capturedQuote.inputToken, abi: erc20Abi, functionName: "approve",
              args: [capturedQuote.router, capturedQuote.amountIn],
            },
          });
        }
      }
      const freshAmounts = await operation.boundary("preparing", () => publicClient.readContract({
        address: capturedQuote.router, abi: routerAbi, functionName: "getAmountsOut",
        args: [capturedQuote.amountIn, [...capturedQuote.route]],
      }));
      if (freshAmounts.length < 2 || freshAmounts[freshAmounts.length - 1] <= 0n) {
        throw new Error("Insufficient liquidity or route liquidity changed. Refresh the quote.");
      }
      const freshOutput = freshAmounts[freshAmounts.length - 1]!;
      if (freshOutput !== capturedQuote.amountOutExpected ||
          freshOutput < capturedQuote.amountOutMinimum) {
        throw new Error("Pool reserves moved beyond the reviewed slippage limit. Refresh the quote.");
      }
      const freshSnapshots: RoutingPairSnapshot[] = [];
      for (let index = 0; index < capturedQuote.route.length - 1; index++) {
        const pairAddress = await operation.boundary("preparing", () => publicClient.readContract({
          address: capturedQuote.factory, abi: factoryAbi, functionName: "getPair",
          args: [capturedQuote.route[index], capturedQuote.route[index + 1]],
        }));
        if (pairAddress.toLowerCase() !== capturedQuote.pairs[index]?.toLowerCase()) {
          throw new Error("The pool identity changed. Refresh the quote.");
        }
        const [pairFactory, token0, token1, reserve0, reserve1] = await operation.boundary("preparing", () =>
          Promise.all([
            publicClient.readContract({ address: pairAddress, abi: pairAbi, functionName: "factory" }),
            publicClient.readContract({ address: pairAddress, abi: pairAbi, functionName: "token0" }),
            publicClient.readContract({ address: pairAddress, abi: pairAbi, functionName: "token1" }),
            publicClient.readContract({ address: pairAddress, abi: pairAbi, functionName: "reserve0" }),
            publicClient.readContract({ address: pairAddress, abi: pairAbi, functionName: "reserve1" }),
          ]));
        if (pairFactory.toLowerCase() !== capturedQuote.factory.toLowerCase()) {
          throw new Error("The pair factory changed. Refresh the quote.");
        }
        freshSnapshots.push(Object.freeze({
          pair: pairAddress,
          factory: pairFactory,
          token0,
          token1,
          reserve0,
          reserve1,
        }));
      }
      const candidate = { path: capturedQuote.route, pairs: capturedQuote.pairs };
      const independent = evaluateRouteCandidate(capturedQuote.amountIn, candidate, freshSnapshots);
      if (!independent || !verifyRouterAmounts(capturedQuote.amountIn, candidate, freshAmounts, independent) ||
          independent.curveImpactBps !== capturedQuote.curveImpactBps ||
          independent.totalDeteriorationBps !== capturedQuote.totalDeteriorationBps ||
          independent.intermediateOutputs.some((output, index) => output !== capturedQuote.intermediateOutputs[index])) {
        throw new Error("The pool reserves or route changed. Review a refreshed quote.");
      }
      const request = buildSwapRequest(capturedQuote);
      const finalWrite: PlannedWrite<GuardedContractWrite> = {
        id: "swap",
        step: "transaction",
        request: {
          address: capturedQuote.router,
          abi: routerAbi,
          functionName: request.functionName,
          args: request.args,
          ...(request.value > 0n ? { value: request.value } : {}),
        } as GuardedContractWrite,
      };
      writes.push(finalWrite);
      const scope = {
        mode: "swap" as const,
        tokens: [capturedQuote.route[0], capturedQuote.route[capturedQuote.route.length - 1]] as const,
        pair: capturedQuote.pair,
        pairs: [...capturedQuote.pairs],
        route: [...capturedQuote.route],
      };
      const plan = operation.bindPlan(writes);
      for (const write of plan) {
        await operation.assertCurrent();
        const hash = await guardedWrite.execute(operation, scope, write);
        setTxHash(hash);
        if (write.step === "approval") {
          const receipt = await guardedWrite.waitForReceipt(operation, hash, write,
            [...capturedQuote.route, capturedQuote.pair]);
          setTxHash(receipt.transactionHash);
          await operation.assertCurrent();
          const allowance = await operation.boundary("preparing", () => publicClient.readContract({
            address: capturedQuote.inputToken, abi: erc20Abi, functionName: "allowance",
            args: [account, capturedQuote.router],
          }));
          if (allowance < capturedQuote.amountIn) throw new Error("The confirmed approval did not establish the required allowance.");
        } else {
          const receipt = await guardedWrite.waitForReceipt(operation, hash, write,
            [...capturedQuote.route, capturedQuote.pair]);
          finalHash = receipt.transactionHash;
          setTxHash(finalHash);
        }
      }
      operation.complete();
      setIsSuccess(true);
      if (!finalHash) throw new Error("The swap transaction was not submitted.");
      return finalHash;
    } catch (caught) {
      if (operation && operation.getState()?.phase !== "receipt-unknown") operation.markFailed(caught);
      setError(errorMessage(caught));
      throw caught;
    } finally {
      setIsSwapping(false);
    }
  }

  const hasCurrentLiveRoute = liveRouteQuoteKey === currentLiveRouteQuoteKey;
  return {
    quote: ready && amount === debouncedAmount
      ? smartRoutingEnabled
        ? hasCurrentLiveRoute ? liveRouteOutput : undefined
        : quote?.amountOutExpected ?? currentOutput
      : undefined,
    reviewedQuote: ready ? quote : undefined,
    route: smartRoutingEnabled
      ? hasCurrentLiveRoute ? liveRouteAddresses : undefined
      : quote?.route,
    prepareQuote,
    isQuoting,
    quoteError: ready ? quoteError || (quoteData.error ? errorMessage(quoteData.error) : undefined) : undefined,
    isSwapping,
    operationBusy,
    isSuccess,
    error,
    txHash,
    swap,
    amountIn,
    nativeMax,
    priceImpact: smartRoutingEnabled
      ? hasCurrentLiveRoute && liveRouteImpact?.curveImpactBps !== undefined
        ? liveRouteImpact.curveImpactBps / 100 : undefined
      : liveMetrics?.curveImpactBps !== undefined ? liveMetrics.curveImpactBps / 100 : undefined,
    curveImpactBps: smartRoutingEnabled
      ? hasCurrentLiveRoute ? liveRouteImpact?.curveImpactBps : undefined
      : liveMetrics?.curveImpactBps,
    totalDeteriorationBps: smartRoutingEnabled
      ? hasCurrentLiveRoute ? liveRouteImpact?.totalDeteriorationBps : undefined
      : liveMetrics?.totalDeteriorationBps,
    feeAdjustedIdealOutput: liveMetrics?.feeAdjustedIdealOutput,
    minimumReceived: (smartRoutingEnabled
      ? hasCurrentLiveRoute ? liveRouteOutput : undefined
      : currentOutput) !== undefined
      ? (smartRoutingEnabled ? liveRouteOutput! : currentOutput!) * 9950n / 10_000n
      : undefined,
    rate: ready && currentOutput && amountIn > 0n && from && to
      ? Number(formatUnits(currentOutput, to.decimals)) / Number(formatUnits(amountIn, from.decimals))
      : undefined,
  };
}
