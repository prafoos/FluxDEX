"use client";

import { AssetIcon, GlassDialog } from "./GlassDialog";

import { ArrowLeftRight, ArrowDownUp, ChevronDown, Settings2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatUnits } from "viem";
import { useAccount } from "wagmi";
import { useDeployment } from "./DeploymentProvider";
import { TokenPicker } from "@/components/TokenPicker";
import { useSwap } from "@/hooks/useSwap";
import { useTokenBalance } from "@/hooks/useTokenBalance";
import { errorMessage } from "@/lib/errors";
import { formatDisplayNumber, formatRatio, formatTokenAmount } from "@/lib/format";
import { poolAsset } from "@/lib/tokens";
import { canPair, chooseCounterpart, deploymentTokens } from "@/lib/assetRegistry";
import { findPool, fundedCounterparts, poolLabels, type PoolEntry } from "@/lib/poolDirectory";
import { nativeQms, sameToken } from "@/lib/tokenPolicy";
import { acceptDecimalInput } from "@/lib/tokenPolicy";
import { amountEligibility, balanceStatus } from "@/lib/amountEligibility";
import type { Token, ToastState } from "@/types";
import {
  priceImpactLevel,
  quoteAcknowledgementIdentity,
  isSwapRouteAvailable,
  requiresImpactAcknowledgement,
  type SwapQuote,
} from "@/lib/swapQuote";
import { suggestedInputForCurveImpact } from "@/lib/routing";
import { smartRoutingEnabled } from "@/lib/walletEnvironment";

function AmountInput({ token, amount, balance, maxAmount, onChange, onChoose }: {
  token?: Token; amount: string; balance?: bigint; maxAmount?: bigint; onChange: (value: string) => void; onChoose: () => void;
}) {
  const max = !token || balance === undefined ? "—" : formatTokenAmount(balance, token.decimals);
  const spendable = token?.native ? maxAmount : balance;
  return (
    <div className="amount-box">
      <div className="amount-top"><span>You pay</span><span>Balance: {max} <button className="max-btn" disabled={!token || spendable === undefined || spendable === 0n} onClick={() => {
        if (spendable !== undefined && spendable > 0n) onChange(formatUnits(spendable, token?.decimals ?? 18));
      }}>MAX</button></span></div>
      <div className="amount-entry">
        <input className={amount.length > 18 ? "long-amount" : undefined} inputMode="decimal" value={amount} onChange={(event) => onChange(acceptDecimalInput(amount, event.target.value, token?.decimals ?? 18))} placeholder="0.00" aria-label="Input amount" />
        <button className="token-select" onClick={onChoose}>{token && <AssetIcon symbol={token.symbol} />}{token?.symbol ?? "Select token"}<ChevronDown size={16} /></button>
      </div>
    </div>
  );
}

export function SwapPanel({ notify, active, visit, pools }: { notify: (toast: ToastState) => void; active: boolean; visit: number; pools: readonly PoolEntry[] }) {
  const [selectedFrom, setFrom] = useState<Token>(nativeQms);
  const [selectedTo, setTo] = useState<Token>();
  const [amount, setAmount] = useState("");
  const [slippage, setSlippage] = useState(0.5);
  const [custom, setCustom] = useState("");
  const [picker, setPicker] = useState<"from" | "to">();
  const [review, setReview] = useState<SwapQuote>();
  const [acknowledgedQuote, setAcknowledgedQuote] = useState<string>();
  const [showSettings, setShowSettings] = useState(false);
  const reviewVisit = useRef<number | undefined>(undefined);
  const confirmingRef = useRef(false);
  const { isConnected } = useAccount();
  const { ready, canWrite, lastVerified } = useDeployment();
  const contracts = lastVerified?.contracts;
  const assets = deploymentTokens(contracts, lastVerified?.externalAssets);
  const from: Token = assets.find((asset) => sameToken(asset, selectedFrom)) ?? nativeQms;
  const to = chooseCounterpart(assets, from, contracts?.WQMS, fundedCounterparts(pools, poolAsset(from)), selectedTo);
  const pool = findPool(pools, poolAsset(from), poolAsset(to));
  const pairReady = Boolean(contracts && to && canPair(from, to, contracts.WQMS));
  const fromBalance = useTokenBalance(from, active);
  const toBalance = useTokenBalance(to, active);
  const swap = useSwap(from, to, amount, slippage, active);
  const routeAvailable = isSwapRouteAvailable(swap.quote, smartRoutingEnabled, pool?.status === "funded");
  const output = !routeAvailable || !to || !amount || swap.quote === undefined
    ? "" : formatTokenAmount(swap.quote, to.decimals);
  const reportedQuoteError = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!active || !swap.quoteError) {
      reportedQuoteError.current = undefined;
      return;
    }
    if (reportedQuoteError.current === swap.quoteError) return;
    reportedQuoteError.current = swap.quoteError;
    notify({ kind: "error", message: swap.quoteError });
  }, [active, notify, swap.quoteError]);

  useEffect(() => {
    if (swap.isSuccess) setAmount("");
  }, [swap.isSuccess]);

  useEffect(() => {
    setReview(undefined);
    setAcknowledgedQuote(undefined);
  }, [from.address, from.native, to?.address, to?.native, amount, slippage]);

  function choose(token: Token) {
    const counterpart = picker === "from" ? to : from;
    if (counterpart && !canPair(token, counterpart, contracts?.WQMS)) return;
    if (picker === "from") {
      setFrom(token);
      if (to && !sameToken(token, to)) setTo(to);
    }
    else setTo(token);
    setPicker(undefined);
  }
  async function prepare() {
    try {
      const quote = await swap.prepareQuote();
      reviewVisit.current = visit;
      setReview(quote);
    } catch (error) {
      setReview(undefined);
      notify({ kind: "error", message: errorMessage(error) });
    }
  }
  async function confirm() {
    if (!review || confirmingRef.current) return;
    if (requiresImpactAcknowledgement(review.curveImpactBps) &&
        acknowledgedQuote !== quoteAcknowledgementIdentity(review)) {
      return;
    }
    if (Date.now() >= review.expiresAt) {
      setAcknowledgedQuote(undefined);
      setReview(undefined);
      notify({ kind: "error", message: "The swap quote expired. Prepare a refreshed quote." });
      return;
    }
    confirmingRef.current = true;
    try {
      const hash = await swap.swap(review, acknowledgedQuote);
      setReview(undefined);
      setAcknowledgedQuote(undefined);
      notify({ kind: "success", message: "Swap successful", hash });
    } catch (error) {
      setAcknowledgedQuote(undefined);
      setReview(undefined);
      notify({ kind: "error", message: errorMessage(error) });
    } finally {
      confirmingRef.current = false;
    }
  }
  const impactLevel = priceImpactLevel(swap.curveImpactBps ?? 0);
  const impactWarning = impactLevel === "high" || impactLevel === "severe";
  const liveExecutionRate = output && swap.quote !== undefined
    ? formatRatio(swap.quote, swap.amountIn, to.decimals, from.decimals, 6)
    : undefined;
  const amountValidation = amountEligibility(
    amount,
    from.decimals,
    fromBalance.balance,
    balanceStatus(fromBalance.status, fromBalance.balance, fromBalance.isLoading),
    from.native ? swap.nativeMax : undefined,
    from.native,
  );
  const insufficientBalance = amountValidation.insufficientBalance;
  const insufficientNativeGas = amountValidation.insufficientNativeGas;
  const zeroAmount = amountValidation.empty;
  const invalidAmount = amountValidation.invalid;
  const actionLabel = swap.isSwapping ? "Confirming transaction…" :
    swap.isQuoting ? "Preparing quote…" :
    swap.operationBusy ? "Transaction in progress" :
    !ready ? "Swap unavailable" :
    !pairReady ? "Select two assets" :
    !isConnected ? "Connect wallet" :
    zeroAmount ? "Enter amount" :
    invalidAmount ? "Invalid amount" :
    insufficientBalance ? "Insufficient balance" :
    insufficientNativeGas ? "Insufficient QMS for gas" :
    !smartRoutingEnabled && pool?.status !== "funded" ? (pool ? poolLabels[pool.status] : "Finding pool…") :
    !output ? "No route found" : "Swap";
  const actionDisabled = !pairReady || !canWrite || swap.isSwapping || swap.isQuoting ||
    swap.operationBusy || zeroAmount || invalidAmount || insufficientBalance || insufficientNativeGas ||
    amountValidation.balanceUnavailable || !routeAvailable || !isConnected || !output;
  return (
    <section className="trade-card swap-card" data-pool-block={pool?.blockNumber.toString()} data-pool-status={pool?.status}>
      <div className="panel-title"><span className="panel-icon"><ArrowLeftRight aria-hidden="true" /></span><div><h2>Swap</h2><p>Swap tokens on QMS</p></div><button className="icon-btn" aria-label="Swap settings" aria-expanded={showSettings} onClick={() => setShowSettings(!showSettings)}><Settings2 size={19} /></button></div>
      {showSettings && <div className="settings-box"><div className="settings-title">Slippage tolerance <span>{slippage}%</span></div><div className="slippage-options">{[0.1, 0.5, 1].map((value) => <button className={slippage === value ? "selected" : ""} key={value} onClick={() => { setSlippage(value); setCustom(""); }}>{value}%</button>)}<input aria-label="Custom slippage percentage" value={custom} placeholder="Custom" inputMode="decimal" onChange={(event) => {
        const value = event.target.value;
        if (!/^\d*(?:\.\d{0,2})?$/.test(value)) return;
        setCustom(value);
        if (/^(?:\d+(?:\.\d{1,2})?)$/.test(value)) {
          const parsed = Number(value);
          if (parsed >= 0 && parsed <= 50) setSlippage(parsed);
        }
      }} /></div><small>Range 0–50%. Higher tolerance allows a larger loss relative to the expected output.</small></div>}
      <AmountInput token={from} amount={amount} balance={fromBalance.balance} maxAmount={from.native ? swap.nativeMax : undefined} onChange={setAmount} onChoose={() => setPicker("from")} />
      <div className="switch-row"><span /><button className="switch-token" disabled={!pairReady} onClick={() => { if (to) { setFrom(to); setTo(from); } }} aria-label="Switch tokens"><ArrowDownUp size={20} /></button><span /></div>
      <div className="amount-box">
        <div className="amount-top"><span>You receive</span><span>Balance: {!to || toBalance.balance === undefined ? "—" : formatTokenAmount(toBalance.balance, to.decimals)}</span></div>
        <div className="amount-entry"><input className={output.length > 18 ? "long-amount" : undefined} value={output ? output : ""} readOnly placeholder="0.00" aria-label="Estimated output" /><button className="token-select" onClick={() => setPicker("to")}>{to && <AssetIcon symbol={to.symbol} />}{to?.symbol ?? "Select token"}<ChevronDown size={16} /></button></div>
      </div>
      {amount && <div className="quote-details">
        {swap.isQuoting ? <span>Fetching best quote…</span> : liveExecutionRate && <span>Execution rate: 1 {from.symbol} ≈ {liveExecutionRate} {to?.symbol}</span>}
        {swap.route && <span>Route: {swap.route.map((address, index) => {
          if (index === 0) return from.symbol;
          if (index === swap.route!.length - 1) return to?.symbol ?? "Token";
          const symbol = address.toLowerCase() === contracts?.WQMS?.toLowerCase() ? "QMS"
            : address.toLowerCase() === contracts?.TestUSDC?.toLowerCase() ? "tUSDC"
            : address.toLowerCase() === contracts?.TestUSDT?.toLowerCase() ? "tUSDT"
            : "Pool";
          return symbol;
        }).join(" → ")}</span>}
        {output && swap.curveImpactBps !== undefined && <span className={impactWarning ? "warning-text" : ""}>Price impact {formatDisplayNumber(swap.curveImpactBps / 100, 2)}%</span>}
        {output && swap.minimumReceived !== undefined && <span>Minimum: {formatTokenAmount(swap.minimumReceived, to.decimals)} {to?.symbol}</span>}
      </div>}
      {impactLevel === "elevated" && <p className="inline-warning elevated-impact">Elevated price impact</p>}
      {impactLevel === "high" && <p className="inline-warning">High price impact</p>}
      {impactLevel === "severe" && <p className="inline-warning">Severe price impact — this trade is large relative to available liquidity and may receive substantially less than the reserve-derived spot estimate.</p>}
      <button className="primary-btn" disabled={actionDisabled} onClick={prepare}>
        {swap.isSwapping || swap.isQuoting ? <><span className="spinner" /> {actionLabel}</> : actionLabel}
      </button>
      <div className="fee-note"><ArrowDownUp size={13} /> 0.30% pool fee · Slippage {slippage}%</div>
      {active && reviewVisit.current === visit && review && to && pairReady && <GlassDialog label="Review swap" onClose={() => { setReview(undefined); setAcknowledgedQuote(undefined); }} footer={
        <button className="primary-btn" disabled={swap.isSwapping || swap.operationBusy || (requiresImpactAcknowledgement(review.curveImpactBps) && acknowledgedQuote !== quoteAcknowledgementIdentity(review))} onClick={confirm}>
          {swap.isSwapping ? <><span className="spinner" /> Confirming…</> : "Confirm"}
        </button>
      }>
          <header className="modal-heading"><div><h2>Review swap</h2></div><button className="icon-btn" data-initial-focus onClick={() => setReview(undefined)} aria-label="Cancel review"><X size={19} /></button></header>
          <div className="review-rows">
            <div><span>You pay</span><strong>{formatTokenAmount(review.amountIn, from.decimals)} {from.symbol}</strong></div>
            <div><span>Expected receive</span><strong>{formatTokenAmount(review.amountOutExpected, to.decimals)} {to.symbol}</strong></div>
            <div><span>Minimum receive</span><strong>{formatTokenAmount(review.amountOutMinimum, to.decimals)} {to.symbol}</strong></div>
            <div><span>Execution rate</span><strong>1 {from.symbol} ≈ {formatRatio(review.amountOutExpected, review.amountIn, to.decimals, from.decimals, 6)} {to.symbol}</strong></div>
            <div><span>Price impact</span><strong>{formatDisplayNumber(review.curveImpactBps / 100, 2)}%</strong></div>
            <div><span>Slippage</span><strong>{(review.slippageBps / 100).toFixed(2).replace(/\.?0+$/, "")}%</strong></div>
            <div><span>Trading fee</span><strong>0.30%</strong></div>
          </div>
          {requiresImpactAcknowledgement(review.curveImpactBps) && <label className="impact-acknowledgement">
            <input
              type="checkbox"
              checked={acknowledgedQuote === quoteAcknowledgementIdentity(review)}
              onChange={(event) => setAcknowledgedQuote(event.target.checked ? quoteAcknowledgementIdentity(review) : undefined)}
            />
            <span>I understand that this trade has high price impact.</span>
          </label>}
          <details className="review-details">
            <summary>Details</summary>
            <div className="review-rows">
              <div><span>Exact amounts</span><strong>{formatUnits(review.amountIn, from.decimals)} {from.symbol} · {formatUnits(review.amountOutExpected, to.decimals)} {to.symbol} expected · {formatUnits(review.amountOutMinimum, to.decimals)} {to.symbol} minimum</strong></div>
              <div><span>Route</span><strong>{review.route.map((_, index) => index === 0 ? from.symbol : index === review.route.length - 1 ? to.symbol : "Pool").join(" → ")}</strong></div>
              <div><span>Curve impact / total deterioration</span><strong>{formatDisplayNumber(review.curveImpactBps / 100, 2)}% · {formatDisplayNumber(review.totalDeteriorationBps / 100, 2)}%</strong></div>
              {review.reserveSnapshots.length === 1 && <div><span>Reserve spot rate</span><strong>1 {from.symbol} ≈ {formatRatio(review.reserveSnapshots[0].reserveOut, review.reserveSnapshots[0].reserveIn, to.decimals, from.decimals, 6)} {to.symbol}</strong></div>}
              {review.reserveSnapshots.length > 0 && <div><span>Suggested 3% impact amount</span><strong>{(() => {
                const candidate = { path: review.route, pairs: review.pairs };
                const amount = suggestedInputForCurveImpact(candidate, review.reserveSnapshots.map((snapshot) => ({
                  pair: snapshot.pair,
                  factory: review.factory,
                  token0: snapshot.tokenIn,
                  token1: snapshot.tokenOut,
                  reserve0: snapshot.reserveIn,
                  reserve1: snapshot.reserveOut,
                })), 300, 10n ** BigInt(from.decimals + 2));
                return `${formatUnits(amount, from.decimals)} ${from.symbol}`;
              })()}</strong></div>}
              <div><span>Recipient</span><strong className="review-address">{review.recipient}</strong></div>
              <div><span>Approval</span><strong>{review.approvalRequired ? "Required" : "Not required"}</strong></div>
              <div><span>Transaction deadline</span><strong>{new Date(Number(review.deadline) * 1000).toLocaleTimeString()}</strong></div>
              <div><span>Quote</span><strong>Refresh quote when necessary</strong></div>
            </div>
          </details>
        </GlassDialog>}
      {active && picker && <TokenPicker selected={picker === "from" ? from : to} counterpart={picker === "from" ? to : from} onSelect={choose} onClose={() => setPicker(undefined)} />}
    </section>
  );
}
