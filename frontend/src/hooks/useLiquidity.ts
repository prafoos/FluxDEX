"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { nativeMaxAmount, nativeMaxGas } from "@/lib/nativeMax";
import { encodeFunctionData, formatUnits, zeroAddress, type Address, type Hash } from "viem";
import { useAccount, usePublicClient, useReadContract, useReadContracts } from "wagmi";
import { useDeployment, useGuardedWrite, type GuardedContractWrite } from "@/components/DeploymentProvider";
import { erc20Abi, factoryAbi, pairAbi, routerAbi } from "@/constants/abis";
import { errorMessage } from "@/lib/errors";
import { factoryAddress, poolAsset, routerAddress } from "@/lib/tokens";
import { parseTokenAmount } from "@/lib/tokenPolicy";
import {
  buildLiquidityAddRequest,
  buildLiquidityRemoveRequest,
  exactBpsShare,
  fundedLpMint,
  initialLpMint,
  liquidityCounterpart,
  liquidityMinimum,
  parseLiquiditySlippage,
  projectedBpsShare,
  proportionalDeposit,
  validateLiquidityQuote,
  withdrawalOutputs,
  percentageLpAmount,
  type LiquidityQuote,
} from "@/lib/liquidityQuote";
import type { PlannedWrite } from "@/lib/walletOperation";
import type { Token } from "@/types";
import { readFreshness } from "@/lib/readArchitecture";
import { walletNetwork } from "@/lib/walletEnvironment";
import { formatTokenAmount } from "@/lib/format";

function amountUnits(amount: string, decimals?: number) {
  if (decimals === undefined || !/^\d*\.?\d*$/.test(amount) || !/\d/.test(amount)) return 0n;
  const [whole, fraction] = amount.split(".");
  try { return parseTokenAmount((whole || "0") + (fraction ? "." + fraction : ""), decimals); }
  catch { return 0n; }
}

export function useLiquidity(tokenA: Token | undefined, tokenB: Token | undefined, inputA: string, inputB: string, lastEdited: "A" | "B", active = true) {
  const { address: account } = useAccount();
  const { ready, state, cacheScopeKey, operationBusy } = useDeployment();
  const guardedWrite = useGuardedWrite();
  const client = usePublicClient({ chainId: walletNetwork.chainId });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [txHash, setTxHash] = useState<Hash>();
  const [reviewAdd, setReviewAdd] = useState<LiquidityQuote>();
  const [reviewRemove, setReviewRemove] = useState<LiquidityQuote>();
  const [quoteError, setQuoteError] = useState<string>();
  const [nativeMax, setNativeMax] = useState<bigint>();
  const sequence = useRef(0);

  const addressA = poolAsset(tokenA);
  const addressB = poolAsset(tokenB);
  const validPair = addressA && addressB && addressA.toLowerCase() !== addressB.toLowerCase();
  const pair = useReadContract({
    chainId: walletNetwork.chainId, scopeKey: cacheScopeKey, address: factoryAddress, abi: factoryAbi,
    functionName: "getPair", args: validPair ? [addressA, addressB] : undefined,
    query: { enabled: active && ready && Boolean(factoryAddress && validPair),
      staleTime: readFreshness.publicPool.staleTime,
      gcTime: readFreshness.publicPool.gcTime,
      retry: readFreshness.publicPool.retry, refetchInterval: 15_000 },
  });
  const pairAddress = pair.data && pair.data !== zeroAddress ? pair.data : undefined;
  const lpState = useReadContracts({
    scopeKey: cacheScopeKey,
    contracts: pairAddress ? [
      { address: pairAddress, abi: pairAbi, functionName: "balanceOf", args: [account ?? zeroAddress] },
      { address: pairAddress, abi: pairAbi, functionName: "totalSupply" },
      { address: pairAddress, abi: pairAbi, functionName: "token0" },
      { address: pairAddress, abi: pairAbi, functionName: "reserve0" },
      { address: pairAddress, abi: pairAbi, functionName: "reserve1" },
      { address: pairAddress, abi: pairAbi, functionName: "token1" },
      { address: pairAddress, abi: pairAbi, functionName: "factory" },
    ] : [],
    allowFailure: true,
    query: {
      enabled: active && ready && Boolean(pairAddress),
      refetchInterval: 15_000,
      staleTime: readFreshness.publicPool.staleTime,
      gcTime: readFreshness.publicPool.gcTime,
      retry: readFreshness.publicPool.retry,
    },
  });
  const lpBalanceData = account && lpState.data?.[0]?.status === "success" ? lpState.data[0].result : undefined;
  const lpSupplyData = lpState.data?.[1]?.status === "success" ? lpState.data[1].result : undefined;
  const pairToken0Data = lpState.data?.[2]?.status === "success" ? lpState.data[2].result : undefined;
  const reserve0Data = lpState.data?.[3]?.status === "success" ? lpState.data[3].result : undefined;
  const reserve1Data = lpState.data?.[4]?.status === "success" ? lpState.data[4].result : undefined;

  const pairToken1Data = lpState.data?.[5]?.status === "success" ? lpState.data[5].result : undefined;
  const token0 = pairToken0Data?.toLowerCase();
  const token1 = pairToken1Data?.toLowerCase();
  const a = addressA?.toLowerCase();
  const b = addressB?.toLowerCase();
  const pairFactory = lpState.data?.[6]?.status === "success" ? lpState.data[6].result : undefined;
  const verifiedFactory = pairFactory && pairFactory.toLowerCase() === factoryAddress?.toLowerCase();
  const direct = Boolean(verifiedFactory && a && b && token0 === a && token1 === b);
  const reversed = Boolean(verifiedFactory && a && b && token0 === b && token1 === a);
  const reserveA = direct ? reserve0Data : reversed ? reserve1Data : undefined;
  const reserveB = direct ? reserve1Data : reversed ? reserve0Data : undefined;
  const funded = reserveA !== undefined && reserveB !== undefined && reserveA > 0n && reserveB > 0n;
  const independentA = amountUnits(inputA, tokenA?.decimals);
  const independentB = amountUnits(inputB, tokenB?.decimals);
  function derive(amount: bigint, reserveIn: bigint, reserveOut: bigint, decimals: number) {
    if (!amount) return { value: "", approximate: false };
    try {
      const result = liquidityCounterpart(amount, reserveIn, reserveOut);
      if (result <= 0n) return { value: "", approximate: false };
      return { value: formatUnits(result, decimals), approximate: false };
    } catch { return { value: "", approximate: false }; }
  }
  const derivedA = funded && lastEdited === "B" && tokenA
    ? derive(independentB, reserveB, reserveA, tokenA.decimals) : { value: inputA, approximate: false };
  const derivedB = funded && lastEdited === "A" && tokenB
    ? derive(independentA, reserveA, reserveB, tokenB.decimals) : { value: inputB, approximate: false };
  const amountA = derivedA.value;
  const amountB = derivedB.value;
  const initial = pair.data === zeroAddress || (reserveA === 0n && reserveB === 0n && lpSupplyData === 0n);
  const gasBudget = funded ? nativeMaxGas.liquidity : nativeMaxGas.initialLiquidity;

  useLayoutEffect(() => {
    sequence.current++;
    setReviewAdd(undefined);
    setReviewRemove(undefined);
  }, [addressA, addressB, inputA, inputB, lastEdited, account, cacheScopeKey]);

  useEffect(() => {
    if (!active || !ready || !account || !client) {
      setNativeMax(undefined);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const [balance, fees] = await Promise.all([
          client.getBalance({ address: account }),
          client.estimateFeesPerGas(),
        ]);
        const gasPrice = fees.maxFeePerGas ?? fees.gasPrice;
        if (!cancelled) setNativeMax(nativeMaxAmount(balance, gasBudget, gasPrice));
      } catch {
        if (!cancelled) setNativeMax(undefined);
      }
    })();
    return () => { cancelled = true; };
  }, [active, ready, account, client, tokenA?.native, tokenB?.native, gasBudget, state.status === "ready" ? state.blockNumber : undefined]);

  async function prepareAdd(slippageInput: string | number = "0.5"): Promise<LiquidityQuote> {
    const seq = ++sequence.current;
    setError(undefined);
    setQuoteError(undefined);
    setReviewAdd(undefined);
    if (!ready || !tokenA || !tokenB || !account || !client || !routerAddress || !factoryAddress || !addressA || !addressB ||
        (lastEdited === "A" ? independentA : independentB) <= 0n) throw new Error("Connect a wallet and enter both positive amounts.");
    if (addressA.toLowerCase() === addressB.toLowerCase()) throw new Error("Choose two different tokens.");
    const slippageBps = parseLiquiditySlippage(slippageInput);
    const blockNumber = await client.getBlockNumber();
    const block = await client.getBlock({ blockNumber });
    const factoryRead = { address: factoryAddress, abi: factoryAbi, functionName: "getPair", blockNumber } as const;
    const [livePair, reversePair] = await Promise.all([
      client.readContract({ ...factoryRead, args: [addressA, addressB] }),
      client.readContract({ ...factoryRead, args: [addressB, addressA] }),
    ]);
    if (livePair.toLowerCase() !== reversePair.toLowerCase()) throw new Error("The factory returned inconsistent pool addresses.");
    const pairAddress = livePair === zeroAddress ? undefined : livePair;
    let reserveA = 0n;
    let reserveB = 0n;
    let balanceA = 0n;
    let balanceB = 0n;
    let totalSupply = 0n;
    let poolState: "initial" | "empty" | "funded" = "initial";
    if (pairAddress) {
      const [token0, token1, factory, reserve0, reserve1, supply, actualA, actualB] = await Promise.all([
        client.readContract({ address: pairAddress, abi: pairAbi, functionName: "token0", blockNumber }),
        client.readContract({ address: pairAddress, abi: pairAbi, functionName: "token1", blockNumber }),
        client.readContract({ address: pairAddress, abi: pairAbi, functionName: "factory", blockNumber }),
        client.readContract({ address: pairAddress, abi: pairAbi, functionName: "reserve0", blockNumber }),
        client.readContract({ address: pairAddress, abi: pairAbi, functionName: "reserve1", blockNumber }),
        client.readContract({ address: pairAddress, abi: pairAbi, functionName: "totalSupply", blockNumber }),
        client.readContract({ address: addressA, abi: erc20Abi, functionName: "balanceOf", args: [pairAddress], blockNumber }),
        client.readContract({ address: addressB, abi: erc20Abi, functionName: "balanceOf", args: [pairAddress], blockNumber }),
      ]);
      const sortedA = token0.toLowerCase() === addressA.toLowerCase();
      if (factory.toLowerCase() !== factoryAddress.toLowerCase() ||
          token0.toLowerCase() !== (sortedA ? addressA : addressB).toLowerCase() ||
          token1.toLowerCase() !== (sortedA ? addressB : addressA).toLowerCase()) {
        throw new Error("The pool does not match the verified Factory and selected assets.");
      }
      reserveA = sortedA ? reserve0 : reserve1;
      reserveB = sortedA ? reserve1 : reserve0;
      balanceA = actualA;
      balanceB = actualB;
      totalSupply = supply;
      if ((reserveA === 0n) !== (reserveB === 0n)) throw new Error("Inconsistent pair reserves.");
      if (reserveA === 0n && reserveB === 0n) poolState = "empty";
      else poolState = "funded";
    }

    let amountAWei = independentA;
    let amountBWei = independentB;
    if (poolState === "funded") {
      if (lastEdited === "A") amountBWei = liquidityCounterpart(amountAWei, reserveA, reserveB);
      else amountAWei = liquidityCounterpart(amountBWei, reserveB, reserveA);
    }
    let expectedA = amountAWei;
    let expectedB = amountBWei;
    let estimatedLp: bigint;
    if (poolState === "funded") {
      const proportional = proportionalDeposit(amountAWei, amountBWei, reserveA, reserveB, Boolean(tokenA.native));
      expectedA = proportional.expectedA;
      expectedB = proportional.expectedB;
      estimatedLp = fundedLpMint(expectedA, reserveA, expectedB, reserveB, totalSupply);
    } else {
      estimatedLp = initialLpMint(expectedA, expectedB);
    }
    const minimumA = liquidityMinimum(expectedA, slippageBps);
    const minimumB = liquidityMinimum(expectedB, slippageBps);
    if (minimumA <= 0n || minimumB <= 0n) throw new Error("Liquidity protection resolved to a zero minimum.");
    const nativeToken = tokenA?.native ? addressA : tokenB?.native ? addressB : undefined;
    const nativeIsA = Boolean(tokenA?.native);
    const nativeDesired = nativeIsA ? amountAWei : amountBWei;
    const nativeExpected = nativeIsA ? expectedA : expectedB;
    const nativeValue = nativeToken ? nativeDesired : 0n;
    const expectedRefund = nativeToken ? nativeDesired - nativeExpected : 0n;
    if (nativeToken) {
      const [balance, fees] = await Promise.all([client.getBalance({ address: account }), client.estimateFeesPerGas()]);
      if (balance < nativeValue) throw new Error("Insufficient QMS balance.");
      const maximum = nativeMaxAmount(balance, poolState === "funded" ? nativeMaxGas.liquidity : nativeMaxGas.initialLiquidity,
        fees.maxFeePerGas ?? fees.gasPrice);
      if (maximum === undefined) throw new Error("Unable to verify the QMS gas reserve.");
      if (nativeValue > maximum) throw new Error("Insufficient QMS for gas.");
    }

    const approvals: Address[] = [];
    for (const [token, address, amount] of [
      [tokenA, addressA, amountAWei],
      [tokenB, addressB, amountBWei],
    ] as const) {
      if (token.native) continue;
      const [balance, allowance] = await Promise.all([
        client.readContract({ address, abi: erc20Abi, functionName: "balanceOf", args: [account], blockNumber }),
        client.readContract({ address, abi: erc20Abi, functionName: "allowance", args: [account, routerAddress], blockNumber }),
      ]);
      if (balance < amount) throw new Error("Insufficient token balance.");
      if (allowance < amount) approvals.push(address);
    }
    const now = Date.now();
    const quote: LiquidityQuote = Object.freeze({
      id: `liquidity-add-${blockNumber}-${now}-${amountAWei}-${amountBWei}`,
      operationType: "liquidity-add",
      chainId: walletNetwork.chainId,
      deploymentIdentity: cacheScopeKey,
      factory: factoryAddress,
      router: routerAddress,
      pair: pairAddress,
      tokenA: addressA,
      tokenB: addressB,
      nativeToken,
      recipient: account,
      slippageBps,
      blockNumber,
      blockHash: block.hash,
      createdAt: now,
      expiresAt: now + 60_000,
      deadline: BigInt(Math.floor(now / 1000) + 20 * 60),
      approvalRequired: Object.freeze(approvals),
      desiredA: amountAWei,
      desiredB: amountBWei,
      expectedA,
      expectedB,
      minimumA,
      minimumB,
      unusedA: amountAWei - expectedA,
      unusedB: amountBWei - expectedB,
      nativeValue,
      expectedRefund,
      liquidity: 0n,
      estimatedLp,
      expectedOutputA: 0n,
      expectedOutputB: 0n,
      poolState,
      reserveA,
      reserveB,
      balanceA,
      balanceB,
      totalSupply,
      lpBalance: lpBalanceData ?? 0n,
      currentShareBps: lpSupplyData && lpSupplyData > 0n
        ? exactBpsShare(lpBalanceData ?? 0n, lpSupplyData) : 0n,
      projectedShareBps: projectedBpsShare(lpBalanceData ?? 0n, estimatedLp, totalSupply),
      remainingLp: lpBalanceData ?? 0n,
      percent: 0,
    });
    validateLiquidityQuote(quote, { chainId: walletNetwork.chainId, deploymentIdentity: cacheScopeKey, account, now });
    if (seq !== sequence.current) throw new Error("Liquidity quote state changed. Refresh the quote.");
    setReviewAdd(quote);
    return quote;
  }

  async function prepareRemove(percent: number, slippageInput: string | number = "0.5"): Promise<LiquidityQuote> {
    const seq = ++sequence.current;
    setError(undefined);
    setQuoteError(undefined);
    setReviewRemove(undefined);
    if (!ready || !tokenA || !tokenB || !account || !client || !routerAddress || !factoryAddress || !addressA || !addressB) {
      throw new Error("No liquidity position was found.");
    }
    if (!Number.isInteger(percent) || percent < 1 || percent > 100) throw new Error("Choose a valid liquidity percentage.");
    const slippageBps = parseLiquiditySlippage(slippageInput);
    const blockNumber = await client.getBlockNumber();
    const block = await client.getBlock({ blockNumber });
    const livePair = await client.readContract({
      address: factoryAddress, abi: factoryAbi, functionName: "getPair",
      args: [addressA, addressB], blockNumber,
    });
    if (livePair === zeroAddress) throw new Error("No liquidity pool exists.");
    const pairAddress = livePair;
    const [token0, reserve0, reserve1, supply, liveLp, actualA, actualB, allowance] = await Promise.all([
      client.readContract({ address: pairAddress, abi: pairAbi, functionName: "token0", blockNumber }),
      client.readContract({ address: pairAddress, abi: pairAbi, functionName: "reserve0", blockNumber }),
      client.readContract({ address: pairAddress, abi: pairAbi, functionName: "reserve1", blockNumber }),
      client.readContract({ address: pairAddress, abi: pairAbi, functionName: "totalSupply", blockNumber }),
      client.readContract({ address: pairAddress, abi: pairAbi, functionName: "balanceOf", args: [account], blockNumber }),
      client.readContract({ address: addressA, abi: erc20Abi, functionName: "balanceOf", args: [pairAddress], blockNumber }),
      client.readContract({ address: addressB, abi: erc20Abi, functionName: "balanceOf", args: [pairAddress], blockNumber }),
      client.readContract({ address: pairAddress, abi: pairAbi, functionName: "allowance", args: [account, routerAddress], blockNumber }),
    ]);
    if (supply <= 0n || liveLp <= 0n) throw new Error("No active LP position exists.");
    const [nativeBalance, removalFees] = await Promise.all([
      client.getBalance({ address: account }),
      client.estimateFeesPerGas(),
    ]);
    const removalMaximum = nativeMaxAmount(nativeBalance, nativeMaxGas.liquidity,
      removalFees.maxFeePerGas ?? removalFees.gasPrice);
    if (removalMaximum === undefined || removalMaximum === 0n) {
      throw new Error("Insufficient QMS for gas.");
    }
    const liquidity = percentageLpAmount(liveLp, percent);
    const outputs = withdrawalOutputs(liquidity, actualA, actualB, supply);
    const sortedA = token0.toLowerCase() === addressA.toLowerCase();
    const reserveA = sortedA ? reserve0 : reserve1;
    const reserveB = sortedA ? reserve1 : reserve0;
    const minimumA = liquidityMinimum(outputs.expectedA, slippageBps);
    const minimumB = liquidityMinimum(outputs.expectedB, slippageBps);
    const nativeToken = tokenA?.native ? addressA : tokenB?.native ? addressB : undefined;
    const now = Date.now();
    const quote: LiquidityQuote = Object.freeze({
      id: `liquidity-remove-${blockNumber}-${now}-${liquidity}-${percent}`,
      operationType: "liquidity-remove",
      chainId: walletNetwork.chainId,
      deploymentIdentity: cacheScopeKey,
      factory: factoryAddress,
      router: routerAddress,
      pair: pairAddress,
      tokenA: addressA,
      tokenB: addressB,
      nativeToken,
      recipient: account,
      slippageBps,
      blockNumber,
      blockHash: block.hash,
      createdAt: now,
      expiresAt: now + 60_000,
      deadline: BigInt(Math.floor(now / 1000) + 20 * 60),
      approvalRequired: Object.freeze(allowance < liquidity ? [pairAddress] : []),
      desiredA: 0n,
      desiredB: 0n,
      expectedA: 0n,
      expectedB: 0n,
      minimumA,
      minimumB,
      unusedA: 0n,
      unusedB: 0n,
      nativeValue: 0n,
      expectedRefund: 0n,
      liquidity,
      estimatedLp: 0n,
      expectedOutputA: outputs.expectedA,
      expectedOutputB: outputs.expectedB,
      poolState: reserveA > 0n && reserveB > 0n ? "funded" : "empty",
      reserveA,
      reserveB,
      balanceA: actualA,
      balanceB: actualB,
      totalSupply: supply,
      lpBalance: liveLp,
      currentShareBps: exactBpsShare(liveLp, supply),
      projectedShareBps: exactBpsShare(liveLp - liquidity, supply - liquidity),
      remainingLp: liveLp - liquidity,
      percent,
    });
    validateLiquidityQuote(quote, { chainId: walletNetwork.chainId, deploymentIdentity: cacheScopeKey, account, now });
    if (seq !== sequence.current) throw new Error("Liquidity quote state changed. Refresh the quote.");
    setReviewRemove(quote);
    return quote;
  }

  async function executeLiquidityAdd(quote: LiquidityQuote): Promise<Hash> {
    setError(undefined);
    setTxHash(undefined);
    validateLiquidityQuote(quote, { chainId: walletNetwork.chainId, deploymentIdentity: cacheScopeKey, account: account!, now: Date.now() });
    setBusy(true);
    let operation: ReturnType<typeof guardedWrite.begin> | undefined;
    let finalHash: Hash | undefined;
    try {
      operation = guardedWrite.begin("liquidity-add", {
        quoteId: quote.id, tokenA: quote.tokenA, tokenB: quote.tokenB,
        desiredA: quote.desiredA.toString(), desiredB: quote.desiredB.toString(),
        expectedA: quote.expectedA.toString(), expectedB: quote.expectedB.toString(),
        minimumA: quote.minimumA.toString(), minimumB: quote.minimumB.toString(),
        recipient: quote.recipient, deadline: quote.deadline.toString(),
        slippageBps: quote.slippageBps, nativeValue: quote.nativeValue.toString(),
        pair: quote.pair ?? zeroAddress, blockNumber: quote.blockNumber.toString(), blockHash: quote.blockHash,
      });
      const livePair = await operation.boundary("preparing", () =>
        client!.readContract({
          address: quote.factory, abi: factoryAbi, functionName: "getPair",
          args: [quote.tokenA, quote.tokenB],
        }));
      if (quote.poolState === "initial" && livePair !== zeroAddress) throw new Error("The pool was created before execution. Refresh the liquidity quote.");
      if (quote.poolState !== "initial" && livePair.toLowerCase() !== quote.pair?.toLowerCase()) {
        throw new Error("The liquidity pool identity changed. Refresh the quote.");
      }
      if (quote.nativeToken) {
        const balance = await operation.boundary("preparing", () =>
          client!.getBalance({ address: quote.recipient }));
        if (balance < quote.nativeValue) throw new Error("Insufficient balance.");
        const erc20Address = quote.nativeToken.toLowerCase() === quote.tokenA.toLowerCase()
          ? quote.tokenB : quote.tokenA;
        const erc20Amount = quote.nativeToken.toLowerCase() === quote.tokenA.toLowerCase()
          ? quote.desiredB : quote.desiredA;
        const erc20Balance = await operation.boundary("preparing", () =>
          client!.readContract({ address: erc20Address, abi: erc20Abi, functionName: "balanceOf", args: [quote.recipient] }));
        if (erc20Balance < erc20Amount) throw new Error("Insufficient token balance.");
      } else {
        for (const [address, amount] of [[quote.tokenA, quote.desiredA], [quote.tokenB, quote.desiredB]] as const) {
          const balance = await operation.boundary("preparing", () =>
            client!.readContract({ address, abi: erc20Abi, functionName: "balanceOf", args: [quote.recipient] }));
          if (balance < amount) throw new Error("Insufficient token balance.");
        }
      }

      if (quote.pair) {
        const [reserve0, reserve1, token0] = await Promise.all([
          client!.readContract({ address: quote.pair, abi: pairAbi, functionName: "reserve0" }),
          client!.readContract({ address: quote.pair, abi: pairAbi, functionName: "reserve1" }),
          client!.readContract({ address: quote.pair, abi: pairAbi, functionName: "token0" }),
        ]);
        const reserveA = token0.toLowerCase() === quote.tokenA.toLowerCase() ? reserve0 : reserve1;
        const reserveB = token0.toLowerCase() === quote.tokenA.toLowerCase() ? reserve1 : reserve0;
        if (reserveA > 0n && reserveB > 0n) {
          const current = proportionalDeposit(quote.desiredA, quote.desiredB, reserveA, reserveB, quote.nativeToken === quote.tokenA);
          if (current.expectedA < quote.minimumA || current.expectedB < quote.minimumB) {
            throw new Error("Pool reserves moved outside the authorized liquidity tolerance.");
          }
        }
      }

      const writes: PlannedWrite<GuardedContractWrite>[] = [];
      const approvalTargets: readonly (readonly [Address, bigint])[] = quote.nativeToken
        ? (quote.nativeToken.toLowerCase() === quote.tokenA.toLowerCase()
          ? [[quote.tokenB, quote.desiredB]] as const
          : [[quote.tokenA, quote.desiredA]] as const)
        : [[quote.tokenA, quote.desiredA], [quote.tokenB, quote.desiredB]] as const;
      for (const [address, amount] of approvalTargets) {
        const allowance = await operation.boundary("preparing", () =>
          client!.readContract({ address, abi: erc20Abi, functionName: "allowance", args: [quote.recipient, quote.router] }));
        if (allowance < amount) writes.push({
          id: `approve-${address.toLowerCase()}`, step: "approval",
          request: { address, abi: erc20Abi, functionName: "approve", args: [quote.router, amount] },
        });
      }
      const request = buildLiquidityAddRequest(quote);
      writes.push({
        id: "add-liquidity", step: "transaction",
        request: {
          address: quote.router, abi: routerAbi, functionName: request.functionName,
          args: request.args, ...(request.value > 0n ? { value: request.value } : {}),
        } as GuardedContractWrite,
      });
      const scope = { mode: "add" as const, tokens: [quote.tokenA, quote.tokenB] as const, pair: quote.pair };
      const plan = operation.bindPlan(writes);
      for (const write of plan) {
        await operation.assertCurrent();
        if (write.step === "transaction" && quote.nativeValue > 0n) {
          const data = encodeFunctionData({ abi: routerAbi, functionName: request.functionName, args: request.args } as Parameters<typeof encodeFunctionData<typeof routerAbi>>[0]);
          const [balance, fees, gas] = await operation.boundary("preparing", () => Promise.all([
            client!.getBalance({ address: quote.recipient }),
            client!.estimateFeesPerGas(),
            client!.estimateGas({ account: quote.recipient, to: quote.router, data, value: quote.nativeValue }),
          ]));
          const maximum = nativeMaxAmount(balance, gas, fees.maxFeePerGas ?? fees.gasPrice);
          if (maximum === undefined || quote.nativeValue > maximum) {
            throw new Error("The reviewed QMS amount no longer leaves enough for network fees.");
          }
        }
        const hash = await guardedWrite.execute(operation, scope, write);
        setTxHash(hash);
        const receipt = await guardedWrite.waitForReceipt(operation, hash, write,
          quote.pair ? [quote.tokenA, quote.tokenB, quote.pair] : [quote.tokenA, quote.tokenB]);
        setTxHash(receipt.transactionHash);
        if (write.step === "approval") {
          await operation.assertCurrent();
          const approved = await client!.readContract({
            address: write.request.address, abi: erc20Abi, functionName: "allowance",
            args: [quote.recipient, quote.router],
          });
          const required = write.request.address.toLowerCase() === quote.tokenA.toLowerCase()
            ? quote.desiredA : quote.desiredB;
          if (approved < required) throw new Error("The confirmed approval did not establish the required allowance.");
          const livePairAfterApproval = await operation.boundary("preparing", () =>
            client!.readContract({
              address: quote.factory, abi: factoryAbi, functionName: "getPair",
              args: [quote.tokenA, quote.tokenB],
            }));
          if (quote.poolState === "initial" && livePairAfterApproval !== zeroAddress) {
            throw new Error("The pool changed after approval. Refresh the liquidity quote.");
          }
          if (quote.poolState !== "initial" &&
              livePairAfterApproval.toLowerCase() !== quote.pair?.toLowerCase()) {
            throw new Error("The pool identity changed after approval. Refresh the liquidity quote.");
          }
        } else finalHash = receipt.transactionHash;
      }
      operation.complete();
      if (!finalHash) throw new Error("The liquidity transaction was not submitted.");
      return finalHash;
    } catch (caught) {
      if (operation && operation.getState()?.phase !== "receipt-unknown") operation.markFailed(caught);
      setError(errorMessage(caught));
      throw caught;
    } finally { setBusy(false); }
  }

  async function executeLiquidityRemove(quote: LiquidityQuote): Promise<Hash> {
    setError(undefined);
    setTxHash(undefined);
    if (!account) throw new Error("Connect a wallet.");
    validateLiquidityQuote(quote, { chainId: walletNetwork.chainId, deploymentIdentity: cacheScopeKey, account, now: Date.now() });
    setBusy(true);
    let operation: ReturnType<typeof guardedWrite.begin> | undefined;
    let finalHash: Hash | undefined;
    try {
      operation = guardedWrite.begin("liquidity-remove", {
        quoteId: quote.id, tokenA: quote.tokenA, tokenB: quote.tokenB,
        pair: quote.pair, liquidity: quote.liquidity.toString(), percent: quote.percent,
        minimumA: quote.minimumA.toString(), minimumB: quote.minimumB.toString(),
        recipient: quote.recipient, deadline: quote.deadline.toString(),
        slippageBps: quote.slippageBps, blockNumber: quote.blockNumber.toString(), blockHash: quote.blockHash,
      });
      const livePair = await operation.boundary("verifying", () => client!.readContract({
        address: quote.factory, abi: factoryAbi, functionName: "getPair",
        args: [quote.tokenA, quote.tokenB],
      }));
      if (!quote.pair || livePair.toLowerCase() !== quote.pair.toLowerCase()) {
        throw new Error("The liquidity pool changed. Refresh the quote.");
      }
      const [liveLp, supply, actualA, actualB] = await operation.boundary("preparing", () => Promise.all([
        client!.readContract({ address: quote.pair!, abi: pairAbi, functionName: "balanceOf", args: [quote.recipient] }),
        client!.readContract({ address: quote.pair!, abi: pairAbi, functionName: "totalSupply" }),
        client!.readContract({ address: quote.tokenA, abi: erc20Abi, functionName: "balanceOf", args: [quote.pair!] }),
        client!.readContract({ address: quote.tokenB, abi: erc20Abi, functionName: "balanceOf", args: [quote.pair!] }),
      ]));
      if (liveLp < quote.liquidity) throw new Error("Insufficient LP balance.");
      const current = withdrawalOutputs(quote.liquidity, actualA, actualB, supply);
      if (current.expectedA < quote.minimumA || current.expectedB < quote.minimumB) {
        throw new Error("Pool balances moved outside the authorized withdrawal tolerance.");
      }
      const allowance = await operation.boundary("preparing", () => client!.readContract({
        address: quote.pair!, abi: pairAbi, functionName: "allowance",
        args: [quote.recipient, quote.router],
      }));
      const writes: PlannedWrite<GuardedContractWrite>[] = [];
      if (allowance < quote.liquidity) writes.push({
        id: "approve-lp-token", step: "approval",
        request: { address: quote.pair!, abi: pairAbi, functionName: "approve", args: [quote.router, quote.liquidity] },
      });
      const request = buildLiquidityRemoveRequest(quote);
      writes.push({
        id: "remove-liquidity", step: "transaction",
        request: {
          address: quote.router, abi: routerAbi, functionName: request.functionName, args: request.args,
        } as GuardedContractWrite,
      });
      const scope = { mode: "remove" as const, tokens: [quote.tokenA, quote.tokenB] as const, pair: quote.pair };
      const plan = operation.bindPlan(writes);
      for (const write of plan) {
        await operation.assertCurrent();
        const hash = await guardedWrite.execute(operation, scope, write);
        setTxHash(hash);
        const receipt = await guardedWrite.waitForReceipt(operation, hash, write,
          [quote.tokenA, quote.tokenB, quote.pair!]);
        setTxHash(receipt.transactionHash);
        if (write.step === "approval") {
          await operation.assertCurrent();
          const approved = await client!.readContract({
            address: quote.pair!, abi: pairAbi, functionName: "allowance",
            args: [quote.recipient, quote.router],
          });
          if (approved < quote.liquidity) throw new Error("The confirmed LP approval did not establish the required allowance.");
          const [liveLpAfterApproval, supplyAfterApproval, actualAAfterApproval, actualBAfterApproval] =
            await operation.boundary("preparing", () => Promise.all([
              client!.readContract({ address: quote.pair!, abi: pairAbi, functionName: "balanceOf", args: [quote.recipient] }),
              client!.readContract({ address: quote.pair!, abi: pairAbi, functionName: "totalSupply" }),
              client!.readContract({ address: quote.tokenA, abi: erc20Abi, functionName: "balanceOf", args: [quote.pair!] }),
              client!.readContract({ address: quote.tokenB, abi: erc20Abi, functionName: "balanceOf", args: [quote.pair!] }),
            ]));
          if (liveLpAfterApproval < quote.liquidity) throw new Error("LP balance changed after approval.");
          const afterApproval = withdrawalOutputs(quote.liquidity, actualAAfterApproval, actualBAfterApproval, supplyAfterApproval);
          if (afterApproval.expectedA < quote.minimumA || afterApproval.expectedB < quote.minimumB) {
            throw new Error("Pool balances moved outside the authorized tolerance after approval.");
          }
        } else finalHash = receipt.transactionHash;
      }
      operation.complete();
      if (!finalHash) throw new Error("The liquidity removal transaction was not submitted.");
      return finalHash;
    } catch (caught) {
      if (operation && operation.getState()?.phase !== "receipt-unknown") operation.markFailed(caught);
      setError(errorMessage(caught));
      throw caught;
    } finally { setBusy(false); }
  }

  const share = lpBalanceData && lpSupplyData && lpSupplyData > 0n
    ? exactBpsShare(lpBalanceData, lpSupplyData) : 0n;
  return {
    pairAddress,
    lpBalance: ready ? lpBalanceData : undefined,
    lpSupply: ready ? lpSupplyData : undefined,
    share: ready ? Number(share) / 100 : undefined,
    shareBps: ready ? share : undefined,
    prepareAdd,
    prepareRemove,
    add: executeLiquidityAdd,
    remove: executeLiquidityRemove,
    reviewAdd,
    reviewRemove,
    closeAddReview: () => setReviewAdd(undefined),
    closeRemoveReview: () => setReviewRemove(undefined),
    busy,
    operationBusy,
    error: error || quoteError,
    txHash,
    reserveA, reserveB, funded, initial, amountA, amountB,
    amountAApproximate: derivedA.approximate,
    amountBApproximate: derivedB.approximate,
    nativeMax,
  };
}
