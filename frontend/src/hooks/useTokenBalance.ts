"use client";

import { useAccount, useBalance, useReadContract } from "wagmi";
import { erc20Abi } from "@/constants/abis";
import { errorMessage } from "@/lib/errors";
import { useDeployment } from "@/components/DeploymentProvider";
import { poolAsset } from "@/lib/tokens";
import type { Token } from "@/types";
import { readFreshness } from "@/lib/readArchitecture";
import { walletNetwork } from "@/lib/walletEnvironment";

export function useTokenBalance(token: Token | undefined, active = true) {
  const { address } = useAccount();
  const { ready, cacheScopeKey } = useDeployment();
  const verifiedAddress = ready && token && !token.native ? poolAsset(token) : undefined;
  const nativeBalance = useBalance({
    address,
    chainId: walletNetwork.chainId,
    scopeKey: cacheScopeKey,
    query: { enabled: active && Boolean(address && token?.native),
      staleTime: readFreshness.accountBalance.staleTime,
      gcTime: readFreshness.accountBalance.gcTime,
      retry: readFreshness.accountBalance.retry },
  });
  const balance = useReadContract({
    chainId: walletNetwork.chainId,
    scopeKey: cacheScopeKey,
    abi: erc20Abi,
    address: verifiedAddress,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    query: { enabled: active && Boolean(address && verifiedAddress),
      staleTime: readFreshness.accountBalance.staleTime,
      gcTime: readFreshness.accountBalance.gcTime,
      retry: readFreshness.accountBalance.retry },
  });
  return {
    balance: token?.native ? nativeBalance.data?.value : balance.data,
    isLoading: token?.native ? nativeBalance.isLoading : balance.isLoading,
    status: token?.native ? nativeBalance.status : balance.status,
    dataUpdatedAt: token?.native ? nativeBalance.dataUpdatedAt : balance.dataUpdatedAt,
    isFetching: token?.native ? nativeBalance.isFetching : balance.isFetching,
    error: token?.native ? nativeBalance.error : balance.error,
    errorText: token?.native
      ? nativeBalance.error ? errorMessage(nativeBalance.error) : undefined
      : balance.error ? errorMessage(balance.error) : undefined,
  };
}
