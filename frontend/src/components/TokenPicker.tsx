"use client";

import { AssetIcon, GlassDialog } from "./GlassDialog";

import { Check, Search, X } from "lucide-react";
import { useState } from "react";
import { isAddress } from "viem";
import { useAccount, useBalance, useReadContracts } from "wagmi";
import { useDeployment } from "./DeploymentProvider";
import { sameToken } from "@/lib/tokens";
import { assetIdentity, canPair, deploymentTokens } from "@/lib/assetRegistry";
import { erc20Abi } from "@/constants/abis";
import { readFreshness } from "@/lib/readArchitecture";
import { formatTokenAmount } from "@/lib/format";
import type { Token } from "@/types";
import { walletNetwork } from "@/lib/walletEnvironment";

function TokenRow({ token, onSelect, balance, isLoading, errorText, selected }: {
  token: Token; onSelect: (token: Token) => void; balance?: bigint; isLoading: boolean; errorText?: string; selected: boolean;
}) {
  const shown = balance === undefined ? "—" : formatTokenAmount(balance, token.decimals, 4);
  return (
    <button className="token-row" aria-pressed={selected} onClick={() => onSelect(token)}>
      <AssetIcon symbol={token.symbol} />
      <span className="token-name"><strong>{token.symbol}</strong><small>{token.name}</small></span>
      <span className="token-balance" title={errorText}>{isLoading ? "…" : errorText ? "Error" : shown}</span>
      {selected && <Check size={17} aria-hidden="true" />}
    </button>
  );
}

export function TokenPicker({ selected, counterpart, onSelect, onClose }: { selected?: Token; counterpart?: Token; onSelect: (token: Token) => void; onClose: () => void }) {
  const [search, setSearch] = useState("");
  const { ready, state, cacheScopeKey } = useDeployment();
  const { address } = useAccount();
  const query = search.trim().toLowerCase();
  const deployment = ready && state.status === "ready" ? state : undefined;
  const filtered = deploymentTokens(deployment?.contracts, deployment?.externalAssets).filter((token) =>
    (!counterpart || canPair(token, counterpart, deployment?.contracts.WQMS)) &&
    [token.name, token.symbol, token.address].some((value) => value?.toLowerCase().includes(query)));
  const eligibleErc20 = ready && address
    ? filtered.filter((token) => !token.native && token.address)
    : [];
  const balanceState = useReadContracts({
    scopeKey: cacheScopeKey,
    contracts: eligibleErc20.map((token) => ({
      address: token.address!,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [address!] as const,
    })),
    allowFailure: true,
    query: {
      enabled: Boolean(address && eligibleErc20.length),
      staleTime: readFreshness.accountBalance.staleTime,
      gcTime: readFreshness.accountBalance.gcTime,
      retry: readFreshness.accountBalance.retry,
    },
  });
  const nativeBalance = useBalance({
    address,
    chainId: walletNetwork.chainId,
    scopeKey: cacheScopeKey,
    query: {
      enabled: Boolean(address),
      staleTime: readFreshness.accountBalance.staleTime,
      gcTime: readFreshness.accountBalance.gcTime,
      retry: readFreshness.accountBalance.retry,
    },
  });

  return (
    <GlassDialog label="Select a token" onClose={onClose}>
        <header className="modal-heading"><div><h2>Select a token</h2><p>Available FluxDEX tokens</p></div><button className="icon-btn" onClick={onClose} aria-label="Close"><X size={19} /></button></header>
        <label className="search-field"><Search size={17} /><input aria-label="Search tokens by name or address" data-initial-focus value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search by name or address" /></label>
        <div className="token-list">
          {filtered.map((token) => {
            if (token.native) return <TokenRow
              key={assetIdentity(token, deployment)} token={token} onSelect={onSelect} selected={Boolean(selected && sameToken(token, selected))}
              balance={nativeBalance.data?.value}
              isLoading={nativeBalance.isLoading}
              errorText={nativeBalance.error ? "Balance unavailable" : undefined}
            />;
            const index = eligibleErc20.findIndex((candidate) => candidate.address?.toLowerCase() === token.address?.toLowerCase());
            const result = (index >= 0 ? balanceState.data?.[index] : undefined) as unknown as
              | { status: "success"; result: unknown }
              | { status: "failure"; error: unknown }
              | undefined;
            return <TokenRow
              key={assetIdentity(token, deployment)} token={token} onSelect={onSelect} selected={Boolean(selected && sameToken(token, selected))}
              balance={result?.status === "success" && typeof result.result === "bigint" ? result.result : undefined}
              isLoading={balanceState.isLoading}
              errorText={result?.status === "failure" ? "Balance unavailable" : undefined}
            />;
          })}
          {filtered.length === 0 && <p className="empty-note">{isAddress(query) ? "This token is unavailable for FluxDEX trading." : "No eligible tokens match this selection."}</p>}
        </div>
      </GlassDialog>
  );
}
