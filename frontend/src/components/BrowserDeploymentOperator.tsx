"use client";

import { useRef, useState } from "react";
import { ConnectButton } from "@rainbow-me/rainbowkit";
import { getAccount, getConnectorClient, getPublicClient } from "@wagmi/core";
import { formatEther, formatGwei, formatTransactionRequest, keccak256, type Address, type Hash, type Hex } from "viem";
import { useAccount, useSwitchChain } from "wagmi";
import { qmsTestnet } from "@/constants/chain";
import { wagmiConfig } from "@/lib/wagmi";
import { qmsIdentity } from "@/lib/deploymentRecord";

type PlanStep = {
  role: string;
  address: Address;
  nonce: number;
  args: string[];
  estimate: string;
  gasLimit: string;
  estimateSource: string;
  evidence: { initCodeHash: Hash };
};

type DeploymentPlan = {
  digest: Hash;
  environment: string;
  network: { chainId: number; genesisHash: Hash; name: string; rpc: string };
  anchor: { number: string; hash: Hash };
  deployer: Address | null;
  nonce: number;
  balanceAtAnchor: string | null;
  estimatedCost: string;
  maxCost: string;
  requiredBalance: string;
  remainingAtMaxCost: string | null;
  gasPriceCap?: string;
  maxFeePerGasCap?: string;
  maxPriorityFeePerGasCap?: string;
  originalPlanDigest?: Hash;
  recovery?: { candidate: RecoveryCandidate };
  routerRecovery?: { candidate: RecoveryCandidate };
  expiresAt: number;
  steps: PlanStep[];
};

type DeploymentRequest = {
  planDigest: Hash;
  role: string;
  from: Address;
  to: null;
  chainId: number;
  nonce: number;
  data: Hex;
  value: string;
  type: "legacy" | "eip1559";
  gas: string;
  gasPrice?: string;
  gasLimitCap?: string;
  maxFeePerGas?: string;
  maxPriorityFeePerGas?: string;
  expectedAddress: Address;
  expiresAt: number;
};

type RecoveryCandidate = {
  digest: Hash;
  originalPlanDigest: Hash;
  originalRequestDigest: Hash;
  nonce: number;
  transaction: { hash: Hash; gas: string };
  receipt: { blockNumber: string; feePaid: string; maximumFeeExposure: string };
  contract: { role: string; address: Address; observedRuntimeHash: Hash; constructorArguments: string[] };
  factory?: { contract: { address: Address; transactionHash: Hash }; feePaid: string };
};

type JournalEntry = {
  state: string;
  tx?: Hash;
  contract?: { role: string; address: Address; observedRuntimeHash: Hash };
};

type WalletSnapshot = {
  chainId: number;
  genesisHash: Hash;
  balance: bigint;
  pendingNonce: number;
};

function gasCap(step: PlanStep, plan: DeploymentPlan) {
  const gas = BigInt(step.gasLimit);
  return plan.recovery ? (gas * (plan.routerRecovery ? 150n : 125n) + 99n) / 100n : gas;
}

function transactionLink(hash: Hash) {
  return <a href={"https://testnet.qmsscan.io/tx/" + hash} target="_blank" rel="noreferrer"><code>{hash}</code></a>;
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : "The operation failed.";
}

function isWalletRejection(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth++) {
    if ("code" in current && current.code === 4001) return true;
    if ("name" in current && typeof current.name === "string" && /UserRejected|UserDenied/i.test(current.name)) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

async function postOperator(body: Record<string, unknown>) {
  const response = await fetch("/api/operator", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  const result = await response.json() as { error?: string; [key: string]: unknown };
  if (!response.ok) throw new Error(result.error ?? `Operator request failed with HTTP ${response.status}.`);
  return result;
}

export function BrowserDeploymentOperator() {
  const { address, chainId, connector, isConnected } = useAccount();
  const { switchChainAsync, isPending: switching } = useSwitchChain();
  const [snapshot, setSnapshot] = useState<WalletSnapshot>();
  const [plan, setPlan] = useState<DeploymentPlan>();
  const [approvedDigest, setApprovedDigest] = useState<Hash>();
  const [prepared, setPrepared] = useState<DeploymentRequest>();
  const [walletGasEstimate, setWalletGasEstimate] = useState<bigint>();
  const [cancelToken, setCancelToken] = useState<string>();
  const [recovery, setRecovery] = useState<RecoveryCandidate>();
  const [recoveryApproved, setRecoveryApproved] = useState(false);
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  const [entry, setEntry] = useState<JournalEntry>();
  const [record, setRecord] = useState<Record<string, unknown>>();
  const [transactionHash, setTransactionHash] = useState<Hash>();
  const [manualHash, setManualHash] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [planAcknowledged, setPlanAcknowledged] = useState(false);
  const [confirmedNoTransaction, setConfirmedNoTransaction] = useState(false);
  const dispatching = useRef(false);

  const stepIndex = entry?.state === "verified" && plan
    ? Math.max(0, plan.steps.findIndex(({ role }) => role === entry.contract?.role) + 1)
    : 0;
  const currentStep = plan?.steps[stepIndex];
  const walletMatchesPlan = Boolean(
    isConnected && address && chainId === qmsIdentity.chainId &&
    address.toLowerCase() === plan?.deployer?.toLowerCase() &&
    snapshot?.chainId === qmsIdentity.chainId && snapshot.genesisHash === qmsIdentity.genesisHash,
  );
  const remainingBudget = plan
    ? plan.steps.slice(stepIndex).reduce((sum, step) => sum + gasCap(step, plan) * BigInt(plan.maxFeePerGasCap ?? plan.gasPriceCap!), 0n)
    : 0n;
  const planAffordable = Boolean(
    plan?.balanceAtAnchor && snapshot &&
    BigInt(plan.balanceAtAnchor) >= BigInt(plan.requiredBalance) &&
    snapshot.balance >= remainingBudget,
  );

  async function checkWallet(expected?: Address): Promise<WalletSnapshot & { account: Address }> {
    const account = getAccount(wagmiConfig);
    if (account.status !== "connected" || !account.address || !account.connector) {
      throw new Error("Connect a MetaMask or Rabby account before continuing.");
    }
    if (expected && account.address.toLowerCase() !== expected.toLowerCase()) {
      throw new Error("The connected wallet account changed. Review the plan again.");
    }
    const [externalAccounts, externalChainId] = await Promise.all([
      account.connector.getAccounts(),
      account.connector.getChainId(),
    ]);
    if (!externalAccounts[0] || externalAccounts[0].toLowerCase() !== account.address.toLowerCase() ||
        externalChainId !== qmsIdentity.chainId) {
      throw new Error("The wallet account or network does not match QMS Testnet 2.");
    }
    const client = getPublicClient(wagmiConfig, { chainId: qmsIdentity.chainId });
    if (!client) throw new Error("The QMS Testnet 2 read client is unavailable.");
    const [observedChainId, genesis, balance, pendingNonce] = await Promise.all([
      client.getChainId(),
      client.getBlock({ blockNumber: 0n }),
      client.getBalance({ address: account.address }),
      client.getTransactionCount({ address: account.address, blockTag: "pending" }),
    ]);
    if (observedChainId !== qmsIdentity.chainId || genesis.hash !== qmsIdentity.genesisHash) {
      throw new Error("The configured RPC does not match the verified QMS Testnet 2 chain and genesis.");
    }
    const result = { account: account.address, chainId: observedChainId, genesisHash: genesis.hash, balance, pendingNonce };
    setSnapshot(result);
    return result;
  }

  async function refreshWallet() {
    setError("");
    setStatus("");
    try {
      const current = await checkWallet();
      setStatus(`QMS Testnet 2 verified. Pending nonce ${current.pendingNonce}.`);
    } catch (failure) {
      setSnapshot(undefined);
      setError(messageOf(failure));
    }
  }

  async function generatePlan() {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const current = await checkWallet();
      const result = await postOperator({ action: "plan", account: current.account });
      const nextPlan = result.plan as DeploymentPlan;
      if (nextPlan.deployer?.toLowerCase() !== current.account.toLowerCase() ||
          nextPlan.environment !== "qms-testnet" ||
          nextPlan.network.chainId !== qmsIdentity.chainId ||
          nextPlan.network.genesisHash !== qmsIdentity.genesisHash ||
          nextPlan.steps.map(({ role }) => role).join(",") !== "WQMS,DEXFactory,DEXRouter,TestUSDC,TestUSDT" ||
          nextPlan.nonce !== current.pendingNonce) {
        throw new Error("The generated plan does not match the connected wallet, exact deployment roles, or pending nonce.");
      }
      setPlan(nextPlan);
      setEntry(undefined);
      setRecord(undefined);
      setPrepared(undefined);
      setCancelToken(undefined);
      setTransactionHash(undefined);
      setManualHash("");
      setApprovedDigest(undefined);
      setPlanAcknowledged(false);
      setStatus("The deployer-bound plan is ready. No transaction has been signed or sent.");
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  async function resumeExistingPlan() {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const current = await checkWallet();
      const result = await postOperator({ action: "resume", account: current.account });
      const resumedPlan = result.plan as DeploymentPlan;
      const resumedEntry = result.entry as JournalEntry | null;
      if (resumedPlan.deployer?.toLowerCase() !== current.account.toLowerCase() ||
          resumedPlan.network.chainId !== qmsIdentity.chainId ||
          resumedPlan.network.genesisHash !== qmsIdentity.genesisHash) {
        throw new Error("The stored plan is not bound to the connected QMS Testnet 2 account.");
      }
      setPlan(resumedPlan);
      setEntries(result.entries as JournalEntry[]);
      setRecoveryApproved(result.hasRecoveryApproval === true);
      setEntry(resumedEntry ?? undefined);
      setRecord(undefined);
      setPrepared(undefined);
      setCancelToken(undefined);
      setApprovedDigest(undefined);
      setPlanAcknowledged(false);
      setConfirmedNoTransaction(false);
      const tx = resumedEntry?.tx;
      setTransactionHash(tx);
      setManualHash(tx ?? "");
      if (!resumedPlan.routerRecovery && resumedEntry?.tx &&
          ["unknown-outcome", "submitted", "pending"].includes(resumedEntry.state)) {
        const review = await postOperator({ action: "inspect-recovery", account: current.account, digest: resumedPlan.digest });
        setRecovery(review.recovery as RecoveryCandidate);
      }
      setStatus(resumedEntry?.state === "awaiting-authorization"
        ? "An authorization is journaled without a known hash. Do not send it again; reconcile only the original transaction hash from wallet activity."
        : result.hasStoredRecord
          ? "A stored record exists. Reverify every receipt, runtime hash, relationship, and finality before displaying it."
          : "The original digest-bound plan and journal were resumed. No transaction was sent.");
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  async function continueRecovery(action: "approve-recovery" | "continuation") {
    if (!plan?.deployer) return;
    setBusy(true);
    setError("");
    try {
      const current = await checkWallet(plan.deployer);
      const result = await postOperator({
        action, digest: plan.digest, account: current.account, recoveryDigest: recovery?.digest,
      });
      if (action === "approve-recovery") {
        setRecoveryApproved(true);
        setStatus("Recovery approved. Generate a fresh remaining deployment plan.");
      } else {
        const continuation = result.plan as DeploymentPlan;
        const expected = plan.recovery ? "TestUSDC,TestUSDT" : "DEXFactory,DEXRouter,TestUSDC,TestUSDT";
        if (continuation.originalPlanDigest !== plan.digest ||
            continuation.deployer !== plan.deployer ||
            continuation.steps.map(({ role }) => role).join(",") !== expected) {
          throw new Error("The continuation plan does not match the original deployment.");
        }
        setPlan(continuation);
        setRecovery(undefined);
        setEntry(undefined);
        setEntries([]);
        setTransactionHash(undefined);
        setManualHash("");
        setPlanAcknowledged(false);
        setStatus("Review the estimated cost, fee bounds and approval digest for the remaining contracts.");
      }
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  async function releaseUnsubmittedRequest(currentPlan: DeploymentPlan, token = cancelToken) {
    if (!currentPlan.deployer || !token) throw new Error("No live pre-dispatch cancellation authorization is available.");
    const result = await postOperator({
      action: "cancel",
      digest: currentPlan.digest,
      account: currentPlan.deployer,
      cancelToken: token,
      confirmedNoTransaction: true,
    });
    setPrepared(undefined);
    setCancelToken(undefined);
    setEntry(result.entry ? result.entry as JournalEntry : undefined);
  }

  async function prepareNextStep() {
    if (!plan?.deployer || !currentStep || !planAcknowledged) return;
    setBusy(true);
    setError("");
    setStatus("");
    let requestStaged = false;
    let requestCancelToken: string | undefined;
    try {
      const current = await checkWallet(plan.deployer);
      const result = await postOperator({
        action: "prepare",
        digest: plan.digest,
        account: current.account,
        confirmedNoTransaction: false,
      });
      requestStaged = true;
      if (typeof result.cancelToken !== "string") {
        throw new Error("The operator did not return a pre-dispatch cancellation authorization. Do not dispatch this request.");
      }
      requestCancelToken = result.cancelToken;
      const request = result.request as DeploymentRequest;
      const exact = request.planDigest === plan.digest &&
        request.role === currentStep.role &&
        request.from.toLowerCase() === plan.deployer.toLowerCase() &&
        request.to === null &&
        request.chainId === qmsIdentity.chainId &&
        request.nonce === currentStep.nonce &&
        request.nonce === plan.nonce + stepIndex &&
        BigInt(request.value) === 0n &&
        BigInt(request.gas) === BigInt(currentStep.gasLimit) &&
        (request.type === "legacy"
          ? !plan.recovery && request.gasPrice === plan.gasPriceCap
          : request.maxFeePerGas === plan.maxFeePerGasCap &&
            request.maxPriorityFeePerGas === plan.maxPriorityFeePerGasCap &&
            BigInt(request.gasLimitCap!) === gasCap(currentStep, plan)) &&
        request.expectedAddress.toLowerCase() === currentStep.address.toLowerCase() &&
        keccak256(request.data) === currentStep.evidence.initCodeHash;
      if (!exact) {
        await releaseUnsubmittedRequest(plan, requestCancelToken);
        requestStaged = false;
        throw new Error("The prepared transaction differs from the approved digest. It was cancelled before wallet dispatch.");
      }
      const afterPrepare = await checkWallet(plan.deployer);
      if (afterPrepare.pendingNonce !== request.nonce) {
        await releaseUnsubmittedRequest(plan, requestCancelToken);
        requestStaged = false;
        throw new Error("The pending nonce changed before wallet dispatch. No transaction was sent.");
      }
      if (plan.routerRecovery) {
        const wallet = await getConnectorClient(wagmiConfig, { chainId: qmsIdentity.chainId });
        if (wallet.account.address.toLowerCase() !== plan.deployer) throw new Error("The browser wallet account changed during review.");
        const [genesis, estimate] = await Promise.all([
          wallet.request({ method: "eth_getBlockByNumber", params: ["0x0", false] }),
          wallet.request({
            method: "eth_estimateGas",
            params: [{ from: request.from, data: request.data, value: "0x0" }],
          }),
        ]);
        if (genesis?.hash !== qmsIdentity.genesisHash || BigInt(estimate) <= 0n ||
            BigInt(estimate) > BigInt(request.gas)) {
          throw new Error("The wallet RPC chain or creation gas estimate is outside the reviewed request. The wallet has not opened.");
        }
        setWalletGasEstimate(BigInt(estimate));
      } else {
        setWalletGasEstimate(undefined);
      }
      setCancelToken(requestCancelToken);
      setPrepared(request);
      setApprovedDigest(plan.digest);
      setStatus(`Review the exact ${request.role} creation request below. The wallet has not been opened yet.`);
    } catch (failure) {
      if (requestStaged && plan && requestCancelToken) {
        try {
          await releaseUnsubmittedRequest(plan, requestCancelToken);
        } catch (cancelFailure) {
          setEntry({ state: "awaiting-authorization" });
          setCancelToken(requestCancelToken);
          setError(`${messageOf(failure)} The unsubmitted request could not be released: ${messageOf(cancelFailure)} Do not retry.`);
          setBusy(false);
          return;
        }
      } else if (requestStaged && plan) {
        setError(`${messageOf(failure)} The staged request has no live cancellation authorization; do not dispatch or retry.`);
        setBusy(false);
        return;
      }
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  async function submitPrepared() {
    if (dispatching.current || !plan?.deployer || !prepared || prepared.planDigest !== approvedDigest) return;
    dispatching.current = true;
    setBusy(true);
    setError("");
    setStatus("");
    let walletRequestStarted = false;
    try {
      const current = await checkWallet(plan.deployer);
      if (current.pendingNonce !== prepared.nonce) {
        throw new Error("The pending nonce changed before the wallet was opened. The request was safely cancelled; review a fresh plan.");
      }
      const account = getAccount(wagmiConfig);
      if (!account.connector) throw new Error("The selected browser wallet is unavailable.");
      const walletClient = await getConnectorClient(wagmiConfig, {
        chainId: qmsIdentity.chainId,
        connector: account.connector,
      });
      if (walletClient.account.address.toLowerCase() !== plan.deployer.toLowerCase()) {
        throw new Error("The wallet client changed accounts before dispatch. The unsubmitted request was cancelled.");
      }
      const immediatelyBeforeDispatch = await checkWallet(plan.deployer);
      if (immediatelyBeforeDispatch.pendingNonce !== prepared.nonce) {
        throw new Error("The pending nonce changed before the wallet was opened. The request was safely cancelled; review a fresh plan.");
      }
      const client = getPublicClient(wagmiConfig, { chainId: qmsIdentity.chainId });
      if (!client) throw new Error("The QMS read client is unavailable.");
      const estimate = await client.estimateGas({
        account: plan.deployer, data: prepared.data, value: BigInt(prepared.value),
      });
      if (estimate > BigInt(prepared.gas)) throw new Error("The live estimate exceeds the reviewed request gas limit.");
      const [walletGenesis, latest] = await Promise.all([
        walletClient.request({ method: "eth_getBlockByNumber", params: ["0x0", false] }),
        client.getBlock(),
      ]);
      if (walletGenesis?.hash !== qmsIdentity.genesisHash) throw new Error("The browser wallet RPC genesis does not match QMS Testnet 2.");
      const feeCap = BigInt(prepared.maxFeePerGas ?? prepared.gasPrice!);
      if ((latest.baseFeePerGas ?? (prepared.type === "eip1559" ? feeCap : 0n)) +
          BigInt(prepared.maxPriorityFeePerGas ?? "0") > feeCap ||
          BigInt(prepared.gasLimitCap ?? prepared.gas) > latest.gasLimit) {
        throw new Error("Current QMS block gas or base fee exceeds the approved bounds.");
      }
      const finalWallet = await checkWallet(plan.deployer);
      if (finalWallet.pendingNonce !== prepared.nonce || Date.now() >= prepared.expiresAt) {
        throw new Error("The pending nonce or plan validity changed before wallet dispatch.");
      }
      setStatus(`Waiting for your ${prepared.role} confirmation in the browser wallet.`);
      walletRequestStarted = true;
      const request = formatTransactionRequest({
        from: plan.deployer,
        data: prepared.data,
        value: BigInt(prepared.value),
        nonce: prepared.nonce,
        gas: BigInt(prepared.gas),
        ...(prepared.type === "eip1559" ? {
          type: "eip1559" as const,
          maxFeePerGas: BigInt(prepared.maxFeePerGas!),
          maxPriorityFeePerGas: BigInt(prepared.maxPriorityFeePerGas!),
        } : { type: "legacy" as const, gasPrice: BigInt(prepared.gasPrice!) }),
      });
      const hash = await walletClient.request({ method: "eth_sendTransaction", params: [request] }, { retryCount: 0 });
      if (!hashPattern.test(hash)) throw new Error("The wallet returned an invalid transaction hash. Check its activity before proceeding.");
      setTransactionHash(hash);
      setManualHash(hash);
      setPrepared(undefined);
      setCancelToken(undefined);
      setStatus(`Transaction submitted as ${hash}. Checking the original transaction; no retry will be made.`);
      const submitted = await postOperator({ action: "submitted", digest: plan.digest, txHash: hash });
      setEntry(submitted.entry as JournalEntry);
      setEntries(submitted.entries as JournalEntry[]);
      try {
        await client.waitForTransactionReceipt({ hash, timeout: 60_000, checkReplacement: false });
      } catch {
        // Reconciliation reports the current state of this exact hash.
      }
      const result = await postOperator({ action: "reconcile", digest: plan.digest, txHash: hash });
      setEntries(result.entries as JournalEntry[]);
      const nextEntry = result.entry as JournalEntry;
      setEntry(nextEntry);
      if (nextEntry.state === "verified") {
        setPrepared(undefined);
        setStatus(`${nextEntry.contract?.role} receipt and runtime verified. Review the next role separately.`);
        await checkWallet(plan.deployer);
      } else {
        setStatus(`Original transaction state: ${nextEntry.state}. Recheck its receipt before continuing.`);
      }
    } catch (failure) {
      if (!walletRequestStarted) {
        try {
          await releaseUnsubmittedRequest(plan);
          setStatus(`${messageOf(failure)} No wallet request was sent; the unsubmitted authorization was safely released.`);
        } catch (cancelFailure) {
          setPrepared(undefined);
          setEntry({ state: "awaiting-authorization" });
          setError(`${messageOf(failure)} The request could not be safely released: ${messageOf(cancelFailure)} Do not retry.`);
        }
      } else if (isWalletRejection(failure)) {
        try {
          await releaseUnsubmittedRequest(plan);
          setStatus("The wallet rejected the request. The guard confirmed the nonce and address are unused; nothing was broadcast. Review again manually if desired.");
        } catch (cancelFailure) {
          setPrepared(undefined);
          setEntry({ state: "awaiting-authorization" });
          setError(`Wallet rejection received, but the request could not be safely released: ${messageOf(cancelFailure)} Do not retry; reconcile the original transaction.`);
        }
      } else {
        let cancellationError = "";
        if (walletRequestStarted) {
          setPrepared(undefined);
          if (cancelToken && plan.deployer) {
            try {
              await postOperator({
                action: "freeze",
                digest: plan.digest,
                account: plan.deployer,
                cancelToken,
              });
            } catch (freezeFailure) {
              cancellationError = ` Cancellation token could not be invalidated: ${messageOf(freezeFailure)}.`;
            }
          }
          setCancelToken(undefined);
        }
        setError(`${messageOf(failure)} If the wallet may have submitted, do not resend. Reconcile only the original transaction hash.${cancellationError}`);
      }
    } finally {
      dispatching.current = false;
      setBusy(false);
    }
  }

  async function reconcileOriginal(hashValue: string) {
    if (!plan || !hashPattern.test(hashValue)) {
      setError("Enter the original 32-byte deployment transaction hash from wallet activity.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const originalHash = hashValue.toLowerCase();
      setCancelToken(undefined);
      const result = await postOperator({ action: "reconcile", digest: plan.digest, txHash: originalHash });
      setEntries(result.entries as JournalEntry[]);
      const nextEntry = result.entry as JournalEntry;
      setEntry(nextEntry);
      setTransactionHash(originalHash as Hash);
      if (nextEntry.state === "verified") {
        setPrepared(undefined);
        setStatus(`${nextEntry.contract?.role} receipt and runtime verified. Review the next role separately.`);
        await checkWallet(plan.deployer ?? undefined);
      } else {
        setStatus(`Original transaction state: ${nextEntry.state}. No new transaction was sent.`);
      }
    } catch (failure) {
      setError(`${messageOf(failure)} No replacement transaction was submitted.`);
    } finally {
      setBusy(false);
    }
  }

  async function cancelRejectedRequest() {
    if (!plan?.deployer || !cancelToken || !confirmedNoTransaction || entry?.state !== "awaiting-authorization") return;
    setBusy(true);
    setError("");
    try {
      await checkWallet(plan.deployer);
      await releaseUnsubmittedRequest(plan);
      setTransactionHash(undefined);
      setManualHash("");
      setConfirmedNoTransaction(false);
      setStatus("The guard verified that the nonce and expected contract address are unused. No transaction was broadcast; you may review again manually.");
    } catch (failure) {
      setError(`${messageOf(failure)} Do not retry unless the original transaction has been reconciled.`);
    } finally {
      setBusy(false);
    }
  }

  async function createVerifiedRecord() {
    if (!plan || stepIndex !== plan.steps.length) return;
    setBusy(true);
    setError("");
    try {
      const result = await postOperator({ action: "record", digest: plan.digest });
      setRecord(result.record as Record<string, unknown>);
      setStatus("All five canonical receipts and runtime hashes were independently verified. Activation remains a separate, currently blocked approval.");
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  async function switchToQms() {
    setBusy(true);
    setError("");
    try {
      await switchChainAsync({ chainId: qmsIdentity.chainId });
      await refreshWallet();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="operator-shell">
      <section className="trade-card operator-card" aria-labelledby="operator-title">
        <div className="panel-title">
          <div>
            <h1 id="operator-title">QMS Testnet 2 deployment</h1>
            <p>Temporary loopback-only browser-wallet operator. Each contract requires its own wallet confirmation.</p>
          </div>
        </div>
        <div className="inline-warning" role="note">
          This interface never receives keys or recovery phrases. It can submit only the five digest-bound contract-creation requests below; it does not seed pools or activate a deployment.
        </div>
        <div className="operator-wallet">
          <ConnectButton.Custom>
            {({ account, chain, mounted, openAccountModal, openChainModal, openConnectModal }) => (
              <div className="topbar-actions">
                {mounted && account && chain ? <>
                  <button className="network-pill" type="button" onClick={openChainModal}>{chain.name}</button>
                  <button className="wallet-pill" type="button" onClick={openAccountModal}>{account.displayName}</button>
                </> : <button className="wallet-pill" type="button" disabled={!mounted} onClick={openConnectModal}>Connect MetaMask or Rabby</button>}
              </div>
            )}
          </ConnectButton.Custom>
          <button type="button" className="outline-btn" disabled={!isConnected || busy} onClick={() => void refreshWallet()}>
            Verify wallet and chain
          </button>
          {isConnected && chainId !== qmsIdentity.chainId &&
            <button type="button" className="outline-btn" disabled={busy || switching} onClick={() => void switchToQms()}>
              Switch to QMS Testnet 2
            </button>}
        </div>
        <dl className="operator-facts">
          <div><dt>Network</dt><dd>QMS Testnet 2 · Chain {qmsIdentity.chainId}</dd></div>
          <div><dt>RPC</dt><dd>{qmsIdentity.rpc}</dd></div>
          <div><dt>Genesis</dt><dd>{qmsIdentity.genesisHash}</dd></div>
          <div><dt>Connected account</dt><dd>{address ?? "Not connected"}</dd></div>
          <div><dt>QMS balance</dt><dd>{snapshot ? `${formatEther(snapshot.balance)} QMS` : "Not verified"}</dd></div>
          <div><dt>Pending nonce</dt><dd>{snapshot?.pendingNonce ?? "Not verified"}</dd></div>
        </dl>
        {!plan && <div className="operator-wallet">
          <button type="button" className="primary-btn operator-action" disabled={!snapshot || busy || chainId !== qmsIdentity.chainId} onClick={() => void generatePlan()}>
            {busy ? "Generating guarded plan…" : "Generate deployer-bound plan"}
          </button>
          <button type="button" className="outline-btn" disabled={!isConnected || busy || chainId !== qmsIdentity.chainId} onClick={() => void resumeExistingPlan()}>
            Resume existing plan
          </button>
        </div>}

        {plan && recovery && <section className="operator-section" aria-label="Contract recovery">
          <h2>Approve reuse of verified {recovery.contract.role}</h2>
          <p>Transaction {transactionLink(recovery.transaction.hash)} succeeded in block {recovery.receipt.blockNumber} at nonce {recovery.nonce}. The wallet submitted EIP-1559 with gas limit {recovery.transaction.gas}. {plan.recovery
            ? " The original approval capped gas at " + gasCap(plan.steps[1], plan).toString() + "."
            : " The original approval specified legacy and gas limit " + plan.steps[0].gasLimit + "."}</p>
          <dl className="operator-facts">
            <div><dt>Contract</dt><dd>{recovery.contract.address}</dd></div>
            <div><dt>Runtime hash</dt><dd>{recovery.contract.observedRuntimeHash}</dd></div>
            {recovery.factory && <div><dt>Constructor and verified getters</dt><dd>Factory {recovery.contract.constructorArguments[0]} ? WQMS {recovery.contract.constructorArguments[1]}</dd></div>}
            <div><dt>Original plan digest</dt><dd>{recovery.originalPlanDigest}</dd></div>
            <div><dt>Original request digest</dt><dd>{recovery.originalRequestDigest}</dd></div>
            <div><dt>Recovery approval digest</dt><dd>{recovery.digest}</dd></div>
            <div><dt>Fee paid</dt><dd>{formatEther(BigInt(recovery.receipt.feePaid))} QMS</dd></div>
            <div><dt>Maximum fee exposure</dt><dd>{formatEther(BigInt(recovery.receipt.maximumFeeExposure))} QMS</dd></div>
          </dl>
          <button type="button" className="primary-btn operator-action" disabled={busy || !walletMatchesPlan}
            onClick={() => void continueRecovery(recoveryApproved ? "continuation" : "approve-recovery")}>
            {recoveryApproved ? "Generate remaining deployment plan" : "Approve " + recovery.contract.role + " recovery"}
          </button>
        </section>}

        {plan && !record && <section className="operator-section" aria-label="Deployment plan">
          <h2>Digest-bound deployment plan</h2>
          <p>Anchor block {plan.anchor.number} · expires {new Date(plan.expiresAt).toLocaleString()}</p>
          <p className="operator-digest"><strong>Approval digest</strong><code>{plan.digest}</code></p>
          <dl className="operator-facts">
            <div><dt>Deployer</dt><dd>{plan.deployer}</dd></div>
            <div><dt>Confirmed/pending nonce</dt><dd>{plan.nonce} / {snapshot?.pendingNonce ?? "unknown"}</dd></div>
            <div><dt>Wallet balance at anchor</dt><dd>{plan.balanceAtAnchor ? `${formatEther(BigInt(plan.balanceAtAnchor))} QMS` : "Unavailable"}</dd></div>
            <div><dt>Estimated cost</dt><dd>{formatEther(BigInt(plan.estimatedCost))} QMS</dd></div>
            {plan.recovery && <div><dt>Remaining estimated cost</dt><dd>{formatEther(BigInt(plan.estimatedCost) - BigInt(plan.recovery.candidate.receipt.feePaid) -
              BigInt(plan.routerRecovery?.candidate.receipt.feePaid ?? "0") - BigInt(plan.routerRecovery?.candidate.factory?.feePaid ?? "0"))} QMS</dd></div>}
            {plan.recovery && <div><dt>Remaining maximum cost</dt><dd>{formatEther(BigInt(plan.requiredBalance))} QMS</dd></div>}
            <div><dt>Maximum cost cap</dt><dd>{formatEther(BigInt(plan.maxCost))} QMS</dd></div>
            <div><dt>Maximum remaining balance</dt><dd>{plan.remainingAtMaxCost ? `${formatEther(BigInt(plan.remainingAtMaxCost))} QMS` : "Unavailable"}</dd></div>
            <div><dt>Maximum fee per gas</dt><dd>{formatGwei(BigInt(plan.maxFeePerGasCap ?? plan.gasPriceCap!))} gwei</dd></div>
            {plan.maxPriorityFeePerGasCap && <div><dt>Maximum priority fee per gas</dt><dd>{formatGwei(BigInt(plan.maxPriorityFeePerGasCap))} gwei</dd></div>}
          </dl>
          <ol className="operator-steps">
            {plan.recovery && <li><strong>WQMS ? Verified and recovered</strong><span>{plan.recovery.candidate.contract.address}</span>{transactionLink(plan.recovery.candidate.transaction.hash)}</li>}
            {plan.routerRecovery?.candidate.factory && <li><strong>DEXFactory ? Verified</strong><span>{plan.routerRecovery.candidate.factory.contract.address}</span>{transactionLink(plan.routerRecovery.candidate.factory.contract.transactionHash)}</li>}
            {plan.routerRecovery && <li><strong>DEXRouter ? Verified and recovered</strong><span>{plan.routerRecovery.candidate.contract.address}</span>{transactionLink(plan.routerRecovery.candidate.transaction.hash)}</li>}
            {plan.steps.map((step, index) => (
              <li key={step.role}>
                <strong>{step.role} ? {prepared?.role === step.role
                  ? "Awaiting wallet confirmation"
                  : ({ verified: "Verified", submitted: "Submitted", pending: "Submitted", "awaiting-authorization": "Recovery required",
                    "unknown-outcome": "Recovery required", failed: "Recovery required" } as Record<string, string>)[entries[index]?.state] ?? "Pending"}</strong>
                {entries[index]?.tx && transactionLink(entries[index].tx!)}
                <span>Address {step.address} · nonce {step.nonce}</span>
                <span>Gas limit {step.gasLimit} to {gasCap(step, plan).toString()} · estimate source {step.estimateSource}</span>
                <span>Constructor arguments: {step.args.length ? step.args.join(", ") : "none"}</span>
              </li>
            ))}
          </ol>
          {!approvedDigest && !recovery &&
            <label className="operator-ack">
              <input type="checkbox" checked={planAcknowledged} onChange={(event) => setPlanAcknowledged(event.target.checked)} />
              I explicitly approve the displayed gas and fee bounds and remaining maximum cost for this deployment digest. I will review and confirm each wallet transaction separately.
            </label>}
          {stepIndex < plan.steps.length && !prepared &&
            (entry === undefined || entry.state === "verified") &&
            <button type="button" className="primary-btn operator-action"
              disabled={busy || !planAffordable || !walletMatchesPlan || !planAcknowledged}
              onClick={() => void prepareNextStep()}>
              {busy ? "Revalidating…" : approvedDigest
                ? `Review ${currentStep?.role} request`
                : `Approve plan digest and review ${currentStep?.role}`}
            </button>}
          {stepIndex === plan.steps.length && !record &&
            <button type="button" className="primary-btn operator-action" disabled={busy} onClick={() => void createVerifiedRecord()}>
              {busy ? "Verifying canonical release…" : "Verify all five deployments and create record"}
            </button>}
          {prepared && <>
            <div className="operator-review">
              <h3>Transaction review · {prepared.role}</h3>
              <dl className="operator-facts">
                <div><dt>From</dt><dd>{prepared.from}</dd></div>
                <div><dt>Expected contract</dt><dd>{prepared.expectedAddress}</dd></div>
                <div><dt>To / value</dt><dd>Contract creation · 0 QMS</dd></div>
                <div><dt>Chain / nonce / type</dt><dd>{prepared.chainId} / {prepared.nonce} / {prepared.type}</dd></div>
                {walletGasEstimate !== undefined && <div><dt>Wallet RPC estimate</dt><dd>{walletGasEstimate.toString()}</dd></div>}
                <div><dt>Approved gas range</dt><dd>{prepared.gas}{prepared.gasLimitCap && " to " + prepared.gasLimitCap}</dd></div>
                <div><dt>Maximum fee per gas</dt><dd>{formatGwei(BigInt(prepared.maxFeePerGas ?? prepared.gasPrice!))} gwei</dd></div>
                {prepared.maxPriorityFeePerGas && <div><dt>Maximum priority fee per gas</dt><dd>{formatGwei(BigInt(prepared.maxPriorityFeePerGas))} gwei</dd></div>}
                <div><dt>Maximum step fee</dt><dd>{formatEther(BigInt(prepared.gasLimitCap ?? prepared.gas) * BigInt(prepared.maxFeePerGas ?? prepared.gasPrice!))} QMS</dd></div>
                <div><dt>Creation bytecode hash</dt><dd>{keccak256(prepared.data)}</dd></div>
                <div><dt>Constructor args</dt><dd>{currentStep?.args.length ? currentStep.args.join(", ") : "none"}</dd></div>
              </dl>
              <p>Clicking below opens the connected wallet. Confirm only when the transaction intent matches this review and wallet gas and fees fall within the approved bounds.</p>
              <button type="button" className="primary-btn operator-action" disabled={busy || !walletMatchesPlan || !planAffordable} onClick={() => void submitPrepared()}>
                {busy ? "Waiting for wallet/reconciliation…" : `Open wallet to deploy ${prepared.role}`}
              </button>
            </div>
          </>}
          {(!recovery && (entry?.state === "submitted" || entry?.state === "pending" || entry?.state === "unknown-outcome" || entry?.state === "failed" ||
            entry?.state === "awaiting-authorization" || error)) && !record && <>
            <label className="operator-hash">
              Original transaction hash from wallet activity
              <input value={manualHash} onChange={(event) => setManualHash(event.target.value)} placeholder="0x…" spellCheck={false} />
            </label>
            <button type="button" className="outline-btn" disabled={busy || !manualHash} onClick={() => void reconcileOriginal(manualHash)}>
              Reconcile original transaction only
            </button>
            {entry?.state === "awaiting-authorization" && cancelToken && <>
              <label className="operator-ack">
                <input type="checkbox" checked={confirmedNoTransaction} onChange={(event) => setConfirmedNoTransaction(event.target.checked)} />
                I confirm the wallet rejected this request or no wallet request was dispatched.
              </label>
              <button type="button" className="outline-btn" disabled={busy || !confirmedNoTransaction} onClick={() => void cancelRejectedRequest()}>
                Safely release unsubmitted request
              </button>
            </>}
          </>}
          {transactionHash && <p className="operator-digest"><strong>Original transaction</strong>{transactionLink(transactionHash)}</p>}
        </section>}

        {record && <section className="operator-section" aria-label="Verified deployment record">
          <h2>Verified deployment record</h2>
          <p>Deployment ID: {String(record.deploymentId)}</p>
          <p>Record digest: <code>{String(record.digest)}</code></p>
          <ul className="operator-steps">
            {(record.contracts as { role: string; address: Address; observedRuntimeHash: Hash }[]).map((contract) => (
              <li key={contract.role}><strong>{contract.role}</strong><span>{contract.address}</span><span>Runtime {contract.observedRuntimeHash}</span></li>
            ))}
          </ul>
          <div className="inline-warning" role="status">
            Activation is separate and remains blocked by the existing QMS security-advisory and wallet-connected acceptance gate. The live registry is unchanged. Do not use this deployment for swaps, faucets, or liquidity until that gate is resolved and activation is separately approved.
          </div>
        </section>}

        {status && <p className="operator-status" role="status">{status}</p>}
        {error && <p className="operator-error" role="alert">{error}</p>}
        <footer className="operator-footer">
          <a href="/">Return to FluxDEX</a>
          <span>Loopback operator · browser wallet signs locally · no keys leave the wallet</span>
        </footer>
      </section>
    </main>
  );
}

const hashPattern = /^0x[0-9a-fA-F]{64}$/;
