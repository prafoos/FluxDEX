"use client";

import { AssetIcon, GlassDialog } from "./GlassDialog";

import { ArrowUpRight, Gift, X } from "lucide-react";
import { encodeFunctionData, formatUnits, type Hash } from "viem";
import { useAccount, usePublicClient } from "wagmi";
import { useRef, useState } from "react";
import { useDeployment, useGuardedWrite, type GuardedContractWrite } from "./DeploymentProvider";
import { erc20Abi } from "@/constants/abis";
import { errorMessage } from "@/lib/errors";
import { buildFaucetClaimQuote, confirmFaucetClaim, validateFaucetClaimQuote, type FaucetClaimQuote } from "@/lib/faucetClaim";
import { assetPolicy, assetRole, nativeQms } from "@/lib/tokenPolicy";
import { nativeFaucetUrl } from "@/lib/assetRegistry";
import { formatTokenAmount } from "@/lib/format";
import type { PlannedWrite } from "@/lib/walletOperation";
import type { ToastState, Token } from "@/types";
import { walletNetwork } from "@/lib/walletEnvironment";

export function FaucetPanel({ notify, active, visit }: { notify: (toast: ToastState) => void; active: boolean; visit: number }) {
  const { address } = useAccount();
  const client = usePublicClient({ chainId: walletNetwork.chainId });
  const { canWrite, ready, state, recheck, operation, operationBusy, cacheScopeKey } = useDeployment();
  const guardedWrite = useGuardedWrite();
  const [review, setReview] = useState<FaucetClaimQuote>();
  const [preparing, setPreparing] = useState(false);
  const reviewVisit = useRef<number | undefined>(undefined);
  const confirmingRef = useRef(false);
  const busy = operationBusy;
  const deployment = ready && state.status === "ready" ? state : undefined;
  const faucetTokens = [
    { role: "QMS" as const, token: nativeQms },
    { role: "TestUSDC" as const, token: { ...assetPolicy.TestUSDC, address: deployment?.contracts.TestUSDC } },
    { role: "TestUSDT" as const, token: { ...assetPolicy.TestUSDT, address: deployment?.contracts.TestUSDT } },
  ];

  function assetRow({ role, token }: (typeof faucetTokens)[number]) {
    const inventory = role === "QMS" || !deployment ? undefined : deployment.faucets[role];
    return <div className="faucet-row" key={role}>
      <AssetIcon symbol={token.symbol} />
      <div className="faucet-token-name"><strong>{token.symbol}</strong></div>
      {role === "QMS" ? <a className="outline-btn" href={nativeFaucetUrl} target="_blank" rel="noreferrer">Official Faucet <ArrowUpRight size={14} /></a>
        : <button className="outline-btn" aria-label={`Claim ${token.symbol}`}
          disabled={!inventory || !canWrite || !address || !client || busy || preparing || inventory.remaining < inventory.amount}
          onClick={() => {
            if (inventory) void prepareFaucet(token, inventory.amount, inventory.remaining);
          }}>{busy && operation?.type === "faucet" && operation.intent.token === token.address ? "Claiming…"
            : preparing ? "Preparing…" : "Claim"}</button>}
    </div>;
  }

  async function prepareFaucet(token: Token, amount: bigint, remaining: bigint) {
    const target = token.address;
    if (!target || !address || !client || !canWrite || remaining < amount || !ready || state.status !== "ready") return;
    setPreparing(true);
    setReview(undefined);
    let activeOperation: ReturnType<typeof guardedWrite.begin> | undefined;
    try {
      activeOperation = guardedWrite.begin("faucet", { token: target, phase: "eligibility-review" });
      const role = assetRole(state.contracts, target);
      if (!role || role === "WQMS") throw new Error("This token is not an eligible test-token faucet.");
      const blockNumber = await activeOperation.boundary("preparing", () => client.getBlockNumber());
      const block = await activeOperation.boundary("preparing", () => client.getBlock({ blockNumber }));
      const [supply, allocation, claimAmount, remainingAmount] = await activeOperation.boundary("preparing", () =>
        client.readContract({
          address: target,
          abi: erc20Abi,
          functionName: "faucetState",
          blockNumber,
        }),
      );
      if (claimAmount !== amount || remainingAmount !== remaining ||
          claimAmount === 0n || allocation > supply || allocation % claimAmount !== 0n ||
          remainingAmount > allocation || remainingAmount % claimAmount !== 0n ||
          remainingAmount < claimAmount) {
        throw new Error("The faucet inventory or issuance terms changed. Refresh the faucet state.");
      }
      const quote = buildFaucetClaimQuote({
        id: `faucet-${blockNumber}-${target}-${address}-${claimAmount}`,
        chainId: walletNetwork.chainId,
        genesisIdentity: state.genesisHash,
        deploymentIdentity: cacheScopeKey,
        token: target,
        tokenRole: role,
        claimAmount,
        remainingInventory: remainingAmount,
        faucetSupply: supply,
        faucetAllocation: allocation,
        recipient: address,
        blockNumber,
        blockHash: block.hash,
        now: Date.now(),
      });
      validateFaucetClaimQuote(quote, {
        chainId: walletNetwork.chainId,
        genesisIdentity: state.genesisHash,
        deploymentIdentity: cacheScopeKey,
        account: address,
        now: Date.now(),
      });
      reviewVisit.current = visit;
      setReview(quote);
      activeOperation.complete();
    } catch (error) {
      if (activeOperation && activeOperation.getState()?.phase !== "receipt-unknown") activeOperation.markFailed(error);
      notify({ kind: "error", message: errorMessage(error) });
    } finally {
      setPreparing(false);
      recheck();
    }
  }

  async function requestFaucet(quote: FaucetClaimQuote) {
    if (confirmingRef.current || !address || !client || !canWrite || !ready || state.status !== "ready") return;
    confirmingRef.current = true;
    setReview(undefined);
    let activeOperation: ReturnType<typeof guardedWrite.begin> | undefined;
    try {
      validateFaucetClaimQuote(quote, {
        chainId: walletNetwork.chainId,
        genesisIdentity: state.genesisHash,
        deploymentIdentity: cacheScopeKey,
        account: address,
        now: Date.now(),
      });
      activeOperation = guardedWrite.begin("faucet", {
        quoteId: quote.id,
        token: quote.token,
        role: quote.tokenRole,
        claimAmount: quote.claimAmount.toString(),
        recipient: quote.recipient,
        chainId: quote.chainId,
        deploymentIdentity: quote.deploymentIdentity,
        blockNumber: quote.blockNumber.toString(),
        blockHash: quote.blockHash,
        calldata: quote.calldata,
        nativeValue: "0",
      });
      const target = quote.token;
      const role = assetRole(state.contracts, target);
      if (!role || role === "WQMS") throw new Error("This token is not an eligible test-token faucet.");
      if (role !== quote.tokenRole) throw new Error("The verified faucet role changed.");
      const [supply, allocation, claimAmount, remainingAmount] = await activeOperation.boundary("preparing", () => {
        return client.readContract({ address: target, abi: erc20Abi, functionName: "faucetState" });
      });
      if (claimAmount !== quote.claimAmount || allocation !== quote.faucetAllocation ||
          supply !== quote.faucetSupply || remainingAmount !== quote.remainingInventory ||
          remainingAmount < quote.claimAmount) {
        throw new Error("Faucet state changed after review. Recheck before claiming.");
      }
      const [nativeBalance, gas, fees] = await activeOperation.boundary("preparing", () => Promise.all([
        client.getBalance({ address: activeOperation!.identity.account }),
        client.estimateGas({
          account: activeOperation!.identity.account,
          to: target,
          data: encodeFunctionData({ abi: erc20Abi, functionName: "faucet" }),
          value: 0n,
        }),
        client.estimateFeesPerGas(),
      ]));
      const gasPrice = fees.maxFeePerGas ?? fees.gasPrice;
      if (gasPrice && nativeBalance < gas * gasPrice) {
        throw new Error("Insufficient native QMS balance for the faucet claim gas.");
      }
      const write: PlannedWrite<GuardedContractWrite> = {
        id: "faucet-claim",
        step: "transaction",
        request: { address: target, abi: erc20Abi, functionName: "faucet" },
      };
      const plan = activeOperation.bindPlan([write]);
      const hash: Hash = await guardedWrite.execute(
        activeOperation,
        { mode: "faucet", token: target },
        plan[0]!,
      );
      const receipt = await guardedWrite.waitForReceipt(activeOperation, hash, plan[0]!);
      confirmFaucetClaim(
        receipt,
        target,
        activeOperation.identity.account,
        quote.claimAmount,
      );
      activeOperation.complete();
      notify({ kind: "success", message: "Tokens claimed", hash: receipt.transactionHash });
    } catch (error) {
      if (activeOperation && activeOperation.getState()?.phase !== "receipt-unknown") activeOperation.markFailed(error);
      notify({ kind: "error", message: errorMessage(error) });
    } finally {
      recheck();
      confirmingRef.current = false;
    }
  }

  return <section className="trade-card faucet-card">
    <div className="panel-title"><span className="panel-icon"><Gift aria-hidden="true" /></span><div><h2>Get Test Tokens</h2></div></div>
    <div className="faucet-list">{faucetTokens.map(assetRow)}</div>
    {active && reviewVisit.current === visit && review && <GlassDialog label="Review test token claim" onClose={() => setReview(undefined)} footer={
      <button className="primary-btn" disabled={busy || operationBusy} onClick={() => void requestFaucet(review)}>Confirm claim</button>
    }>
        <header className="modal-heading"><div><h2>Confirm token claim</h2></div><button className="icon-btn" data-initial-focus onClick={() => setReview(undefined)} aria-label="Cancel claim review"><X size={19} /></button></header>
        <div className="review-rows">
          <div><span>You receive</span><strong>{formatTokenAmount(review.claimAmount, 18)} test tokens</strong></div>
          <div><span>Available after claim</span><strong>{formatTokenAmount(review.remainingInventory - review.claimAmount, 18)} test tokens</strong></div>
          <div><span>Approval</span><strong>Not required</strong></div>
        </div>
        <details className="review-details">
          <summary>Details</summary>
          <div className="review-rows">
            <div><span>Recipient</span><strong className="review-address">{review.recipient}</strong></div>
            <div><span>Exact claim amount</span><strong>{formatUnits(review.claimAmount, 18)} tokens</strong></div>
            <div><span>Quote</span><strong>Refresh quote when necessary</strong></div>
          </div>
        </details>
      </GlassDialog>}
  </section>;
}
