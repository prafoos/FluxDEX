"use client";

import { ArrowLeftRight, ArrowUpRight, ChevronDown, CircleAlert, CircleCheck, CircleX, Droplet, ExternalLink, Gift, Layers, Network, ShieldCheck, Wallet, Waves, Zap } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ConnectButton } from "@rainbow-me/rainbowkit";
import { useAccount, usePublicClient, useSwitchChain } from "wagmi";
import { useDeployment } from "@/components/DeploymentProvider";
import { FaucetPanel } from "@/components/FaucetPanel";
import { LiquidityPanel } from "@/components/LiquidityPanel";
import { SwapPanel } from "@/components/SwapPanel";
import { errorMessage } from "@/lib/errors";
import { useQuery } from "@tanstack/react-query";
import { readFreshness } from "@/lib/readArchitecture";
import { readCuratedPools } from "@/lib/poolDirectory";
import type { ToastState } from "@/types";
import { walletNetwork } from "@/lib/walletEnvironment";

type Tab = "swap" | "liquidity" | "faucet";

const tasks = [
  { id: "swap", label: "Swap", Icon: ArrowLeftRight, Panel: SwapPanel },
  { id: "liquidity", label: "Liquidity", Icon: Droplet, Panel: LiquidityPanel },
  { id: "faucet", label: "Faucet", Icon: Gift, Panel: FaucetPanel },
] as const;

const explorer = "https://testnet.qmsscan.io";
const networkName = walletNetwork.chainId === 31337 ? "FluxDEX Local Testnet" : "QMS Testnet 2";
const switchNetworkName = walletNetwork.chainId === 31337 ? "FluxDEX Local Testnet" : "QMS Testnet 2";

type Motion = "leaving" | "entering";
type Direction = "forward" | "backward";

type TaskWorkspace = {
  selected: Tab;
  shown: Tab;
  visit: number;
  motion?: Motion;
  direction?: Direction;
};

function travelDirection(shown: Tab, selected: Tab): Direction {
  return tasks.findIndex(({ id }) => id === selected) > tasks.findIndex(({ id }) => id === shown)
    ? "forward" : "backward";
}

export default function Home() {
  const [workspace, setWorkspace] = useState<TaskWorkspace>({ selected: "swap", shown: "swap", visit: 0 });

  function selectTask(selected: Tab) {
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    setWorkspace((current) => {
      if (current.selected === selected) return current;
      const next = { ...current, selected, visit: current.visit + 1 };
      if (reduceMotion) return { selected, shown: selected, visit: next.visit };
      if (current.motion) return next;
      return { ...next, motion: "leaving", direction: travelDirection(current.shown, selected) };
    });
  }

  function finishMotion(shown: Tab, motion: Motion) {
    setWorkspace((current) => {
      if (current.shown !== shown || current.motion !== motion) return current;
      if (motion === "leaving") {
        return { ...current, shown: current.selected, motion: "entering" };
      }
      if (current.shown !== current.selected) {
        return { ...current, motion: "leaving", direction: travelDirection(current.shown, current.selected) };
      }
      return { selected: current.selected, shown: current.shown, visit: current.visit };
    });
  }
  const [toast, setToast] = useState<ToastState>();
  const lastToast = useRef<{ key: string; at: number } | undefined>(undefined);
  function showToast(next: ToastState) {
    const message = next.kind === "success" || next.kind === "info" ? next.message
      : /user rejected|user denied|rejected in your wallet|transaction was rejected/i.test(next.message)
        ? "Transaction cancelled"
        : /rpc|network|connection|verification|unavailable|timed out/i.test(next.message)
          ? "Connection unavailable" : "Transaction failed";
    const normalized = { ...next, message };
    const key = `${normalized.kind}:${normalized.message}:${normalized.hash ?? ""}`;
    const now = Date.now();
    if (lastToast.current?.key === key && now - lastToast.current.at < 2_000) return;
    lastToast.current = { key, at: now };
    setToast(normalized);
  }
  const { isConnected, chainId } = useAccount();
  const deployment = useDeployment();
  const poolClient = usePublicClient({ chainId: walletNetwork.chainId });
  const verified = deployment.lastVerified;
  const poolQuery = useQuery({
    queryKey: ["poolDirectory", { chainId: walletNetwork.chainId, scopeKey: deployment.cacheScopeKey, address: verified?.contracts.DEXRouter, block: verified?.blockNumber.toString() }],
    enabled: Boolean(deployment.ready && verified && poolClient),
    queryFn: () => verified && poolClient ? readCuratedPools(poolClient, verified) : Promise.resolve([]),
    ...readFreshness.publicPool,
  });
  const pools = verified ? poolQuery.data ?? [] : [];
  const { switchChainAsync, isPending: switching } = useSwitchChain();
  const wrongNetwork = isConnected && chainId !== walletNetwork.chainId;
  const operation = deployment.operation;
  const verificationFailed = "detail" in deployment.state &&
    !wrongNetwork;
  const verificationFailure = verificationFailed ? deployment.state.status : undefined;
  const lastFailure = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (deployment.ready) lastFailure.current = undefined;
    if (verificationFailure && lastFailure.current !== verificationFailure) {
      lastFailure.current = verificationFailure;
      showToast({ kind: "error", message: "Connection unavailable" });
    }
  }, [verificationFailure, deployment.ready]);
  const phase = operation?.phase;
  const submittedHash = operation?.transactionHash ?? operation?.approvalHash;
  useEffect(() => {
    if (phase === "awaiting-approval-signature" || phase === "awaiting-final-signature") {
      showToast({ kind: "info", message: "Review the request in your wallet." });
    } else if ((phase === "approval-submitted" || phase === "transaction-submitted") && submittedHash) {
      showToast({ kind: "info", message: "Transaction submitted.", hash: submittedHash });
    }
  }, [phase, submittedHash]);
  useEffect(() => {
    if (phase === "receipt-unknown" && submittedHash) {
      showToast({
        kind: "info",
        message: "Transaction status unavailable. Check the original transaction before retrying.",
        hash: submittedHash,
        persistent: true,
      });
    }
  }, [phase, submittedHash]);
  useEffect(() => {
    if (!toast || toast.persistent) return;
    const timer = window.setTimeout(() => setToast((current) => current === toast ? undefined : current), toast.kind === "success" ? 3_000 : 5_000);
    return () => window.clearTimeout(timer);
  }, [toast]);
  async function switchNetwork() {
    try { await switchChainAsync({ chainId: walletNetwork.chainId }); }
    catch (error) { showToast({ kind: "error", message: errorMessage(error) }); }
  }
  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="FluxDEX home">
          <span className="brand-mark"><Waves aria-hidden="true" /></span>
          <span>Flux<span className="brand-light">DEX</span><small>Decentralized Exchange on QMS</small></span>
        </a>
        <nav className="main-tabs" aria-label="Exchange tasks">
          {tasks.map(({ id, label, Icon }) => (
            <button key={id} type="button" aria-controls={id} aria-pressed={workspace.selected === id} onClick={() => selectTask(id)}><Icon aria-hidden="true" size={19} />{label}</button>
          ))}
          <a className="explorer-link" href={explorer} target="_blank" rel="noreferrer">Explorer <ArrowUpRight size={17} /></a>
        </nav>
        <ConnectButton.Custom>
          {({ account, chain, mounted, openAccountModal, openChainModal, openConnectModal }) => (
            <div className="topbar-actions">
              {mounted && account && chain ? <>
                <button className="network-pill" onClick={openChainModal}><Network size={17} />{wrongNetwork ? "Wrong network" : networkName}<ChevronDown size={14} /></button>
                <button className="wallet-pill" onClick={openAccountModal}><Wallet size={18} />{account.displayName}<ChevronDown size={14} /></button>
              </> : <>
                <span className="network-pill network-label"><Network size={17} /> {networkName}</span>
                <button className="wallet-pill" disabled={!mounted} onClick={openConnectModal}><Wallet size={18} /> Connect Wallet</button>
              </>}
            </div>
          )}
        </ConnectButton.Custom>
      </header>
      <main className="main-content">
        <section className="hero" aria-labelledby="hero-title">
          <h1 id="hero-title">Flux<span>DEX</span></h1>
          <p>Trade <span>·</span> Provide Liquidity <span>·</span> Get Test Tokens</p>
          <ul className="hero-facts">
            <li><ShieldCheck aria-hidden="true" /> Non-custodial</li>
            <li><Layers aria-hidden="true" /> 0.30% pool fee</li>
            <li><Zap aria-hidden="true" /> {networkName}</li>
          </ul>
        </section>
        {wrongNetwork && <button className="network-banner" onClick={switchNetwork} disabled={switching}><span>Connected to the wrong network.</span><strong>{switching ? "Switching…" : `Switch to ${switchNetworkName}`} <ArrowUpRight size={14} /></strong></button>}
        <div className="task-viewport" data-motion={workspace.motion} data-direction={workspace.direction}>
          {tasks.map(({ id, label, Panel }) => {
            const shown = workspace.shown === id;
            const active = shown && workspace.selected === id && workspace.motion !== "leaving";
            return (
              <section className="task-slot" data-shown={shown} inert={!active} aria-hidden={!active}
                key={id} id={id} aria-label={label}
                onAnimationEnd={(event) => {
                  if (event.target === event.currentTarget && shown && workspace.motion) {
                    finishMotion(id, workspace.motion);
                  }
                }}>
                <Panel notify={showToast} active={active} visit={workspace.visit} pools={pools} />
              </section>
            );
          })}
        </div>
        <dl className="network-strip" aria-label="Network information">
          <div><Network aria-hidden="true" /><dt>Network</dt><dd>{networkName}</dd></div>
          <div><Droplet aria-hidden="true" /><dt>Pool fee</dt><dd>0.30%</dd></div>
        </dl>
      </main>
      <footer className="footer">
        <span><Waves aria-hidden="true" /><strong>FluxDEX</strong><span>{networkName} environment</span></span>
        <span><ShieldCheck aria-hidden="true" /> Non-custodial <b>·</b> Testnet only <a href={explorer} target="_blank" rel="noreferrer">QMSScan <ArrowUpRight size={14} /></a></span>
      </footer>
      {toast && <div className={`toast toast-${toast.kind}`} role="status" aria-live="polite">{toast.kind === "success" ? <CircleCheck size={18} /> : toast.kind === "error" ? <CircleX size={18} /> : <CircleAlert size={18} />}<div><strong>{toast.message}</strong>{toast.hash && <a href={`https://testnet.qmsscan.io/tx/${toast.hash}`} target="_blank" rel="noreferrer">View transaction <ExternalLink size={12} /></a>}</div><button onClick={() => setToast(undefined)} aria-label="Dismiss notification">×</button></div>}
    </div>
  );
}
