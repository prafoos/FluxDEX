"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { nativeMaxAmount, nativeMaxGas } from "@/lib/nativeMax";
import { formatUnits, maxUint256, zeroAddress, type Hash } from "viem";
import { useAccount, usePublicClient, useReadContract, useReadContracts } from "wagmi";
import { useDeployment, useGuardedWrite } from "@/components/DeploymentProvider";
import type { GuardedContractWrite } from "@/components/DeploymentProvider";
import { erc20Abi, factoryAbi, pairAbi, routerAbi } from "@/constants/abis";
import { errorMessage } from "@/lib/errors";
import { factoryAddress, poolAsset, routerAddress } from "@/lib/tokens";
import { parseTokenAmount } from "@/lib/tokenPolicy";
import {
  buildSwapRequest,
  minimumOutput,
  parseSlippageBps,
  priceImpactBps,
  validateSwapQuote,
  type SwapQuote,
} from "@/lib/swapQuote";
import type { PlannedWrite } from "@/lib/walletOperation";
import type { Token } from "@/types";
import { readFreshness } from "@/lib/readArchitecture";
import { walletNetwork } from "@/lib/walletEnvironment";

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

  useEffect(() => {
    quoteSequence.current++;
    setQuote(undefined);
    setQuoteError(undefined);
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

  async function prepareQuote(): Promise<SwapQuote> {
    if (!ready || !from || !to || !path) throw new Error("Choose two different eligible assets.");
    if (!account || !publicClient || !routerAddress || !factoryAddress || !fromAddress || !toAddress ||
        amount !== debouncedAmount || amountIn <= 0n) throw new Error("Connect a wallet and enter a valid positive amount.");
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
    const sequence = ++quoteSequence.current;
    setQuoteError(undefined);
    setIsQuoting(true);
    setQuote(undefined);
    try {
      const slippageBps = parseSlippageBps(slippage);
      const blockNumber = await publicClient.getBlockNumber({ cacheTime: 0 });
      if (state.status !== "ready" || blockNumber < state.blockNumber) {
        throw new Error("The quote block predates the verified pool snapshot. Refresh the quote.");
      }
      const block = await publicClient.getBlock({ blockNumber });
      const livePair = await publicClient.readContract({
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
      const amountOutExpected = amounts[1];
      const amountOutMinimum = minimumOutput(amountOutExpected, slippageBps);
      const reserveIn = token0.toLowerCase() === fromAddress.toLowerCase() ? reserve0 : reserve1;
      const reserveOut = token0.toLowerCase() === fromAddress.toLowerCase() ? reserve1 : reserve0;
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
        inputToken: fromAddress,
        outputToken: toAddress,
        inputIsNative: Boolean(from.native),
        outputIsNative: Boolean(to.native),
        route: Object.freeze([...path]),
        tokenOrdering: Object.freeze([token0.toLowerCase() === fromAddress.toLowerCase() ? "0" as const : "1" as const]),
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
        priceImpactBps: priceImpactBps(amountIn, reserveIn, reserveOut, amountOutExpected),
        protocolFeeBps: 30,
      });
      validateSwapQuote(captured, { chainId: walletNetwork.chainId, deploymentIdentity: cacheScopeKey, account, now });
      if (sequence !== quoteSequence.current) throw new Error("The quote changed after input or wallet state changed. Refresh the quote.");
      setQuote(captured);
      return captured;
    } catch (caught) {
      const message = errorMessage(caught);
      if (sequence === quoteSequence.current) setQuoteError(message);
      throw new Error(message);
    } finally {
      setIsQuoting(false);
    }
  }

  async function swap(capturedQuote: SwapQuote): Promise<Hash> {
    setIsSuccess(false);
    setError(undefined);
    setTxHash(undefined);
    if (!account || !publicClient || !routerAddress) throw new Error("Connect a wallet before submitting.");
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
      const pairResult = await operation.boundary("preparing", () => publicClient.readContract({
        address: capturedQuote.factory, abi: factoryAbi, functionName: "getPair",
        args: [capturedQuote.route[0], capturedQuote.route[1]],
      }));
      if (pairResult.toLowerCase() !== capturedQuote.pair.toLowerCase()) {
        throw new Error("The pool identity changed. Refresh the quote.");
      }
      const freshAmounts = await operation.boundary("preparing", () => publicClient.readContract({
        address: capturedQuote.router, abi: routerAbi, functionName: "getAmountsOut",
        args: [capturedQuote.amountIn, [...capturedQuote.route]],
      }));
      if (freshAmounts.length < 2 || freshAmounts[freshAmounts.length - 1] <= 0n) {
        throw new Error("Insufficient liquidity or route liquidity changed. Refresh the quote.");
      }
      if (freshAmounts[freshAmounts.length - 1]! < capturedQuote.amountOutMinimum) {
        throw new Error("Pool reserves moved beyond the reviewed slippage limit. Refresh the quote.");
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

  const currentOutput = quoteData.data?.[quoteData.data.length - 1];
  return {
    quote: ready && amount === debouncedAmount ? currentOutput : undefined,
    reviewedQuote: ready ? quote : undefined,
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
    priceImpact: quote?.priceImpactBps !== undefined ? quote.priceImpactBps / 100 : undefined,
    rate: ready && currentOutput && amountIn > 0n && from && to
      ? Number(formatUnits(currentOutput, to.decimals)) / Number(formatUnits(amountIn, from.decimals))
      : undefined,
  };
}
