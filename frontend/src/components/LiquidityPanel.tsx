"use client";

import { AssetIcon, GlassDialog } from "./GlassDialog";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { formatUnits } from "viem";
import { useAccount } from "wagmi";
import { useDeployment } from "./DeploymentProvider";
import { TokenPicker } from "@/components/TokenPicker";
import { useLiquidity } from "@/hooks/useLiquidity";
import { useTokenBalance } from "@/hooks/useTokenBalance";
import { errorMessage } from "@/lib/errors";
import { acceptDecimalInput, parseTokenAmount } from "@/lib/tokenPolicy";
import { poolAsset } from "@/lib/tokens";
import { canPair, chooseCounterpart, deploymentTokens } from "@/lib/assetRegistry";
import { curatedPairs, findPool, fundedCounterparts, poolLabels, type PoolEntry } from "@/lib/poolDirectory";
import { assetPolicy, assetRole, nativeQms, sameToken } from "@/lib/tokenPolicy";
import type { Token, ToastState } from "@/types";
import { Droplet, ChevronDown, Plus, Minus, ArrowDown, X } from "lucide-react";
import { liquidityCounterpart, type LiquidityQuote } from "@/lib/liquidityQuote";
import { formatDisplayNumber, formatTokenAmount } from "@/lib/format";
import { amountEligibility, balanceStatus } from "@/lib/amountEligibility";

function PairToken({ token, onClick }: { token?: Token; onClick: () => void }) {
  return <button className="token-select" onClick={onClick}>{token && <AssetIcon symbol={token.symbol} />}{token?.symbol ?? "Select token"}<ChevronDown size={16} /></button>;
}

function initialPrice(amountA: string, amountB: string, tokenA: Token, tokenB: Token) {
  try {
    const a = parseTokenAmount(amountA, tokenA.decimals);
    const b = parseTokenAmount(amountB, tokenB.decimals);
    const price = liquidityCounterpart(10n ** BigInt(tokenA.decimals + 8), a, b);
    return price === 0n ? "<0.00000001" : formatTokenAmount(price, tokenB.decimals + 8);
  } catch { return undefined; }
}

export function LiquidityPanel({ notify, active, visit, pools }: { notify: (toast: ToastState) => void; active: boolean; visit: number; pools: readonly PoolEntry[] }) {
  const [showPools, setShowPools] = useState(false);
  const [mode, setMode] = useState<"add" | "remove">("add");
  const [selectedA, setTokenA] = useState<Token>(nativeQms);
  const [selectedB, setTokenB] = useState<Token>();
  const [amountA, setAmountA] = useState("");
  const [amountB, setAmountB] = useState("");
  const [lastEdited, setLastEdited] = useState<"A" | "B">("A");
  const [percent, setPercent] = useState(50);
  const [picker, setPicker] = useState<"a" | "b">();
  const [slippage, setSlippage] = useState(0.5);
  const [reviewQuote, setReviewQuote] = useState<LiquidityQuote>();
  const [reviewMode, setReviewMode] = useState<"add" | "remove">("add");
  const [reviewPhase, setReviewPhase] = useState<"idle" | "preparing" | "ready" | "rejected">("idle");
  const [reviewAttempts, setReviewAttempts] = useState(0);
  const reviewVisit = useRef<number | undefined>(undefined);
  const confirmingRef = useRef(false);
  const reviewRevision = useRef(0);
  const { address } = useAccount();
  const { ready, canWrite, lastVerified } = useDeployment();
  const contracts = lastVerified?.contracts;
  const assets = deploymentTokens(contracts, lastVerified?.externalAssets);
  const tokenA: Token = assets.find((asset) => sameToken(asset, selectedA)) ?? nativeQms;
  const tokenB = chooseCounterpart(assets, tokenA, contracts?.WQMS, fundedCounterparts(pools, poolAsset(tokenA)), selectedB);
  const pool = findPool(pools, poolAsset(tokenA), poolAsset(tokenB));
  const pairReady = Boolean(contracts && tokenB && canPair(tokenA, tokenB, contracts.WQMS));
  const balanceA = useTokenBalance(tokenA, active);
  const balanceB = useTokenBalance(tokenB, active);
  const nativeBalance = useTokenBalance(nativeQms, active);
  const lp = useLiquidity(tokenA, tokenB, amountA, amountB, lastEdited, active);
  const price = lp.initial && tokenB ? initialPrice(lp.amountA, lp.amountB, tokenA, tokenB) : undefined;

  function maxInput(side: "A" | "B") {
    const own = side === "A" ? (tokenA.native ? lp.nativeMax : balanceA.balance)
      : (tokenB?.native ? lp.nativeMax : balanceB.balance);
    if (!lp.funded || own === undefined) return own;
    const other = side === "A" ? (tokenB?.native ? lp.nativeMax : balanceB.balance)
      : (tokenA.native ? lp.nativeMax : balanceA.balance);
    if (!other || !lp.reserveA || !lp.reserveB) return 0n;
    try {
      const limit = side === "A" ? liquidityCounterpart(other, lp.reserveB, lp.reserveA)
        : liquidityCounterpart(other, lp.reserveA, lp.reserveB);
      return own < limit ? own : limit;
    } catch { return undefined; }
  }
  useEffect(() => {
    if (tokenB && (!selectedB || !sameToken(selectedB, tokenB))) setTokenB(tokenB);
  }, [selectedB, tokenB]);
  const maxA = maxInput("A");
  const maxB = maxInput("B");

  function choose(token: Token) {
    const counterpart = picker === "a" ? tokenB : tokenA;
    if (counterpart && !canPair(token, counterpart, contracts?.WQMS)) return;
    const current = picker === "a" ? tokenA : tokenB;
    if (current && !sameToken(current, token)) {
      setAmountA("");
      setAmountB("");
    }
    if (picker === "a") {
      setTokenA(token);
      if (tokenB) setTokenB(tokenB);
    } else setTokenB(token);
    setPicker(undefined);
  }

  useLayoutEffect(() => {
    reviewRevision.current++;
    setReviewQuote(undefined);
    setReviewPhase("idle");
  }, [tokenA.address, tokenA.native, tokenB?.address, tokenB?.native, amountA, amountB, lastEdited, percent, slippage, address, visit, mode]);

  function setFirst(value: string) {
    setLastEdited("A");
    setAmountA(acceptDecimalInput(amountA, value, tokenA.decimals));
  }
  function setSecond(value: string) {
    setLastEdited("B");
    setAmountB(acceptDecimalInput(amountB, value, tokenB?.decimals ?? 18));
  }
  async function addLiquidity() {
    const revision = ++reviewRevision.current;
    setReviewAttempts((attempts) => attempts + 1);
    setReviewPhase("preparing");
    try {
      const quote = await lp.prepareAdd(slippage);
      if (revision !== reviewRevision.current) return;
      reviewVisit.current = visit;
      setReviewQuote(quote);
      setReviewMode("add");
      setReviewPhase("ready");
    } catch (error) {
      if (revision !== reviewRevision.current) return;
      setReviewPhase("rejected");
      notify({ kind: "error", message: errorMessage(error) });
    }
  }
  async function removeLiquidity() {
    const revision = ++reviewRevision.current;
    setReviewPhase("preparing");
    try {
      const quote = await lp.prepareRemove(percent, slippage);
      if (revision !== reviewRevision.current) return;
      setReviewPhase("ready");
      reviewVisit.current = visit;
      setReviewQuote(quote);
      setReviewMode("remove");
    } catch (error) {
      if (revision !== reviewRevision.current) return;
      setReviewPhase("rejected");
      notify({ kind: "error", message: errorMessage(error) });
    }
  }
  async function confirmLiquidity() {
    if (!reviewQuote || confirmingRef.current) return;
    confirmingRef.current = true;
    try {
      const hash = reviewMode === "add" ? await lp.add(reviewQuote) : await lp.remove(reviewQuote);
      setReviewQuote(undefined);
      setAmountA("");
      setAmountB("");
      notify({ kind: "success", message: reviewMode === "add" ? "Liquidity added." : "Liquidity removed.", hash });
    } catch (error) { notify({ kind: "error", message: errorMessage(error) }); }
    finally { confirmingRef.current = false; }
  }
  const lpDisplay = lp.lpBalance ? formatTokenAmount(lp.lpBalance, 18) : ready ? "0" : "—";
  const eligibilityA = amountEligibility(
    lp.amountA,
    tokenA.decimals,
    balanceA.balance,
    balanceStatus(balanceA.status, balanceA.balance, balanceA.isLoading),
    tokenA.native ? lp.nativeMax : undefined,
    tokenA.native,
  );
  const eligibilityB = amountEligibility(
    lp.amountB,
    tokenB?.decimals ?? 18,
    balanceB.balance,
    balanceStatus(balanceB.status, balanceB.balance, balanceB.isLoading),
    tokenB?.native ? lp.nativeMax : undefined,
    Boolean(tokenB?.native),
  );
  const addEmpty = eligibilityA.empty || eligibilityB.empty;
  const addInvalid = eligibilityA.invalid || eligibilityB.invalid;
  const addInsufficient = eligibilityA.insufficientBalance || eligibilityB.insufficientBalance;
  const insufficientNativeGas = eligibilityA.insufficientNativeGas || eligibilityB.insufficientNativeGas;
  const addBalanceUnavailable = eligibilityA.balanceUnavailable || eligibilityB.balanceUnavailable;
  const addDisabled = !pairReady || !canWrite || lp.busy || lp.operationBusy || !address ||
    addEmpty || addInvalid || addInsufficient || insufficientNativeGas || addBalanceUnavailable ||
    (!lp.funded && !lp.initial) ||
    reviewPhase === "preparing";
  const addLabel = lp.busy ? "Confirming…" :
    lp.operationBusy ? "Transaction in progress" :
    !pairReady ? "Select two assets" :
    !address ? "Connect wallet" :
    addEmpty ? "Enter amount" :
    addInvalid ? "Invalid amount" :
    addInsufficient ? "Insufficient balance" :
    insufficientNativeGas ? "Insufficient QMS for gas" :
    reviewPhase === "preparing" ? "Preparing review…" :
    !lp.funded && !lp.initial ? "No route found" : "Add liquidity";
  return (
    <section className="trade-card liquidity-card" data-review-phase={reviewPhase}
      data-review-attempts={reviewAttempts} data-native-max={lp.nativeMax?.toString()}>
      <div className="panel-title"><span className="panel-icon"><Droplet aria-hidden="true" /></span><div><h2>Liquidity</h2><p>Provide liquidity and earn swap fees</p></div><button className="outline-btn" onClick={() => setShowPools(true)}>Pools</button></div>
      <div className="segmented"><button aria-pressed={mode === "add"} className={mode === "add" ? "active" : ""} onClick={() => setMode("add")}><Plus size={15} /> Add</button><button aria-pressed={mode === "remove"} className={mode === "remove" ? "active" : ""} onClick={() => setMode("remove")}><Minus size={15} /> Remove</button></div>
      <div className="liquidity-slippage"><span>Slippage</span>{[0, 0.5, 1].map((value) => <button key={value} className={slippage === value ? "selected" : ""} onClick={() => setSlippage(value)}>{value}%</button>)}</div>
      {mode === "add" ? <>
        <div className="amount-box"><div className="amount-top"><span>Token A {lp.amountAApproximate && <abbr title="Rounded for display; the quote uses the exact calculated amount">≈</abbr>}</span><span>Balance {balanceA.balance === undefined ? "—" : formatTokenAmount(balanceA.balance, tokenA.decimals)}{maxA !== undefined && <button className="max-btn" disabled={maxA === 0n} onClick={() => setFirst(formatUnits(maxA, tokenA.decimals))}>MAX</button>}</span></div><div className="amount-entry"><input aria-label="Token A amount" value={lp.amountA} onChange={(event) => setFirst(event.target.value)} inputMode="decimal" placeholder="0.00" /><PairToken token={tokenA} onClick={() => setPicker("a")} /></div></div>
        <div className="switch-row"><span /><span className="plus-indicator"><Plus size={16} /></span><span /></div>
        <div className="amount-box"><div className="amount-top"><span>Token B {lp.amountBApproximate && <abbr title="Rounded for display; the quote uses the exact calculated amount">≈</abbr>}</span><span>Balance {!tokenB || balanceB.balance === undefined ? "—" : formatTokenAmount(balanceB.balance, tokenB.decimals)}{tokenB && maxB !== undefined && <button className="max-btn" disabled={maxB === 0n} onClick={() => setSecond(formatUnits(maxB, tokenB.decimals))}>MAX</button>}</span></div><div className="amount-entry"><input aria-label="Token B amount" value={lp.amountB} onChange={(event) => setSecond(event.target.value)} inputMode="decimal" placeholder="0.00" /><PairToken token={tokenB} onClick={() => setPicker("b")} /></div></div>
        <div className="position-row"><span>Pool</span><span>{pool ? poolLabels[pool.status] : tokenB ? `${tokenA.symbol} / ${tokenB.symbol}` : "Select a pair"}</span></div>
        {lp.initial && <div className="position-row"><span>Initial price</span><span>{price ? `1 ${tokenA.symbol} = ${price} ${tokenB?.symbol}` : "Enter both amounts to set the price"}</span></div>}
        <div className="position-row"><span>Estimated pool share</span><span>{lp.amountA && lp.amountB ? "Calculated on deposit" : "—"}</span></div>
        <button className="primary-btn" disabled={addDisabled} onClick={addLiquidity}>{lp.busy || lp.operationBusy || reviewPhase === "preparing" ? <><span className="spinner" /> {addLabel}</> : addLabel}</button>
      </> : <>
        <div className="position-card"><div className="position-card-header"><span className="token-pair-icons"><i>{tokenA.symbol.slice(0, 1)}</i><i>{tokenB?.symbol.slice(0, 1) ?? "—"}</i></span><div><strong>{tokenA.symbol} / {tokenB?.symbol ?? "—"}</strong><small>FluxDEX · 0.30% fee</small></div><button className="change-pair" onClick={() => setPicker(tokenB ? "a" : "b")}>Change</button></div>
          <div className="position-stats"><span>LP balance</span><strong>{lpDisplay}</strong><span>Your pool share</span><strong>{lp.share === undefined ? "—" : `${formatDisplayNumber(lp.share, 4)}%`}</strong></div>
        </div>
        {lp.lpBalance && lp.lpBalance > 0n ? <>
          <div className="range-label"><span>Remove amount</span><strong>{percent}%</strong></div>
          <input className="range-input" aria-label="Percentage of liquidity to remove" type="range" min="1" max="100" value={percent} onChange={(event) => setPercent(Number(event.target.value))} />
          <div className="range-quick">{[25, 50, 75, 100].map((value) => <button key={value} className={percent === value ? "selected" : ""} onClick={() => setPercent(value)}>{value}%</button>)}</div>
          <button className="primary-btn" disabled={!pairReady || !canWrite || lp.busy || lp.operationBusy || reviewPhase === "preparing" ||
            nativeBalance.status !== "success" || nativeBalance.balance === undefined || lp.nativeMax === undefined ||
            lp.nativeMax === 0n} onClick={removeLiquidity}>{lp.busy ? <><span className="spinner" /> Confirming…</> : lp.operationBusy ? "Transaction in progress" : !address ? "Connect wallet" :
              nativeBalance.status !== "success" || nativeBalance.balance === undefined || lp.nativeMax === undefined ? "Insufficient QMS for gas" :
              lp.nativeMax === 0n ? "Insufficient QMS for gas" :
              <><ArrowDown size={16} /> Remove {percent}% liquidity</>}</button>
        </> : <div className="empty-position">{ready ? "No active LP position found for this pair." : "Loading position…"}</div>}
      </>}
      {active && reviewVisit.current === visit && reviewQuote && tokenB && pairReady && <GlassDialog label="Review liquidity" onClose={() => setReviewQuote(undefined)} footer={
        <button className="primary-btn" disabled={!canWrite || lp.busy || lp.operationBusy} onClick={confirmLiquidity}>{lp.busy ? <><span className="spinner" /> Confirming…</> : "Confirm"}</button>
      }>
          <header className="modal-heading"><div><h2>Review liquidity</h2></div><button className="icon-btn" data-initial-focus onClick={() => setReviewQuote(undefined)} aria-label="Cancel review"><X size={19} /></button></header>
          {reviewMode === "add" ? <div className="review-rows">
            <div><span>Pool</span><strong>{tokenA.symbol} / {tokenB.symbol}</strong></div>
            <div><span>You deposit</span><strong>{formatTokenAmount(reviewQuote.desiredA, tokenA.decimals)} {tokenA.symbol} · {formatTokenAmount(reviewQuote.desiredB, tokenB.decimals)} {tokenB.symbol}</strong></div>
            <div><span>Estimated deposit</span><strong>{formatTokenAmount(reviewQuote.expectedA, tokenA.decimals)} {tokenA.symbol} · {formatTokenAmount(reviewQuote.expectedB, tokenB.decimals)} {tokenB.symbol}</strong></div>
            <div><span>Minimum amounts</span><strong>{formatTokenAmount(reviewQuote.minimumA, tokenA.decimals)} {tokenA.symbol} · {formatTokenAmount(reviewQuote.minimumB, tokenB.decimals)} {tokenB.symbol}</strong></div>
            <div><span>LP tokens received</span><strong>{formatTokenAmount(reviewQuote.estimatedLp, 18)} LP (estimated)</strong></div>
            <div><span>Estimated pool share</span><strong>{formatTokenAmount(reviewQuote.projectedShareBps, 2)}%</strong></div>
            <div><span>Slippage</span><strong>{(reviewQuote.slippageBps / 100).toFixed(2).replace(/\.?0+$/, "")}%</strong></div>
            <div><span>Approval</span><strong>{reviewQuote.approvalRequired.length ? "Required" : "Not required"}</strong></div>
          </div> : <div className="review-rows">
            <div><span>Pool</span><strong>{tokenA.symbol} / {tokenB.symbol}</strong></div>
            <div><span>LP tokens redeemed</span><strong>{formatTokenAmount(reviewQuote.liquidity, 18)} LP ({reviewQuote.percent}%)</strong></div>
            <div><span>Estimated amounts</span><strong>{formatTokenAmount(reviewQuote.expectedOutputA, tokenA.decimals)} {tokenA.symbol} · {formatTokenAmount(reviewQuote.expectedOutputB, tokenB.decimals)} {tokenB.symbol}</strong></div>
            <div><span>Minimum amounts</span><strong>{formatTokenAmount(reviewQuote.minimumA, tokenA.decimals)} {tokenA.symbol} · {formatTokenAmount(reviewQuote.minimumB, tokenB.decimals)} {tokenB.symbol}</strong></div>
            <div><span>Slippage</span><strong>{(reviewQuote.slippageBps / 100).toFixed(2).replace(/\.?0+$/, "")}%</strong></div>
            <div><span>Approval</span><strong>{reviewQuote.approvalRequired.length ? "Required" : "Not required"}</strong></div>
          </div>}
          <details className="review-details">
            <summary>Details</summary>
            <div className="review-rows">
              {reviewMode === "add" ? <>
                <div><span>Exact amounts</span><strong>{formatUnits(reviewQuote.desiredA, tokenA.decimals)} {tokenA.symbol} maximum · {formatUnits(reviewQuote.expectedA, tokenA.decimals)} {tokenA.symbol} estimated · {formatUnits(reviewQuote.minimumA, tokenA.decimals)} {tokenA.symbol} minimum; {formatUnits(reviewQuote.desiredB, tokenB.decimals)} {tokenB.symbol} maximum · {formatUnits(reviewQuote.expectedB, tokenB.decimals)} {tokenB.symbol} estimated · {formatUnits(reviewQuote.minimumB, tokenB.decimals)} {tokenB.symbol} minimum</strong></div>
              </> : <div><span>Exact amounts</span><strong>{formatUnits(reviewQuote.expectedOutputA, tokenA.decimals)} {tokenA.symbol} expected · {formatUnits(reviewQuote.minimumA, tokenA.decimals)} {tokenA.symbol} minimum; {formatUnits(reviewQuote.expectedOutputB, tokenB.decimals)} {tokenB.symbol} expected · {formatUnits(reviewQuote.minimumB, tokenB.decimals)} {tokenB.symbol} minimum</strong></div>}
              {reviewMode === "add" && <div><span>Unused amounts / refund</span><strong>{formatUnits(reviewQuote.unusedA, tokenA.decimals)} {tokenA.symbol} · {formatUnits(reviewQuote.unusedB, tokenB.decimals)} {tokenB.symbol} · {formatUnits(reviewQuote.expectedRefund, 18)} QMS refund</strong></div>}
              {reviewMode === "remove" && <div><span>Remaining LP</span><strong>{formatUnits(reviewQuote.remainingLp, 18)} LP · {(Number(reviewQuote.projectedShareBps) / 100).toFixed(4)}% share</strong></div>}
              <div><span>Recipient</span><strong className="review-address">{reviewQuote.recipient}</strong></div>
              <div><span>Transaction deadline</span><strong>{new Date(Number(reviewQuote.deadline) * 1000).toLocaleTimeString()}</strong></div>
              <div><span>Quote</span><strong>Refresh quote when necessary</strong></div>
            </div>
          </details>
        </GlassDialog>}
      {active && showPools && <GlassDialog label="FluxDEX pool directory" onClose={() => setShowPools(false)}>
        <header className="modal-heading"><div><h2>FluxDEX pools</h2><p>Curated pairs · 0.30% pool fee</p></div><button className="icon-btn" data-initial-focus onClick={() => setShowPools(false)} aria-label="Close pool directory"><X size={19} /></button></header>
        <div className="review-rows">
          {curatedPairs.map(([left, right], index) => {
            const entry = pools[index];
            return <div key={left + right}><span>{assetPolicy[left].symbol} / {assetPolicy[right].symbol}</span><strong>
              {entry ? poolLabels[entry.status] : ready ? "Loading…" : "Unavailable"}
              {entry && (entry.status === "funded" || entry.status === "empty") && <>
                <small className="pool-details">{[entry.token0, entry.token1].map((address, i) => {
                  const role = assetRole(contracts, address);
                  return role ? `${formatTokenAmount(entry.reserves[i], assetPolicy[role].decimals)} ${assetPolicy[role].symbol}` : "Unknown asset";
                }).join(" · ")}</small>
                <small className="pool-details">{formatTokenAmount(entry.totalSupply, 18)} LP</small>
                <a className="pool-details" href={`https://testnet.qmsscan.io/address/${entry.address}`} target="_blank" rel="noreferrer">View pair on QMSScan</a>
              </>}
            </strong></div>;
          })}
          {pools.slice(curatedPairs.length).map((entry) => {
            const labels = entry.tokens.map((address) => assets.find((asset) =>
              asset.address?.toLowerCase() === address.toLowerCase())?.symbol ?? address);
            return <div key={entry.tokens.join("/")}>
              <span>{labels.join(" / ")}</span><strong>{poolLabels[entry.status]}</strong>
            </div>;
          })}
        </div>
      </GlassDialog>}
      {active && picker && <TokenPicker selected={picker === "a" ? tokenA : tokenB} counterpart={picker === "a" ? tokenB : tokenA} onSelect={choose} onClose={() => setPicker(undefined)} />}
    </section>
  );
}
