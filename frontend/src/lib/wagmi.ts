"use client";

import { getDefaultConfig } from "@rainbow-me/rainbowkit";
import { injectedWallet, rabbyWallet } from "@rainbow-me/rainbowkit/wallets";
import { qmsTestnet } from "@/constants/chain";
import { faucetWalletProjectId } from "@/lib/faucetClaim";
import { defineChain, http } from "viem";
import { localRpcUrl, localWalletAcceptance, qmsQualificationEnabled } from "./walletEnvironment";

const walletConnectProjectId = localWalletAcceptance ? "" : faucetWalletProjectId(process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID);
const browserDeploymentOperator = process.env.NEXT_PUBLIC_FLUXDEX_BROWSER_OPERATOR === "1";

export const localTestnet = defineChain({
  id: 31337,
  name: "FluxDEX Local Testnet",
  nativeCurrency: { name: "QMS", symbol: "QMS", decimals: 18 },
  rpcUrls: { default: { http: [localRpcUrl] } },
  testnet: true,
});

const selectedChain = localWalletAcceptance ? localTestnet : qmsTestnet;
const selectedTransport = http(selectedChain.rpcUrls.default.http[0], {
  batch: { batchSize: 50, wait: 10 },
  timeout: 15_000,
  retryCount: 2,
  retryDelay: 250,
});

export const wagmiConfig = getDefaultConfig({
  appName: "FluxDEX",
  projectId: browserDeploymentOperator || qmsQualificationEnabled ? "" : walletConnectProjectId,
  chains: [selectedChain],
  transports: { [selectedChain.id]: selectedTransport },
  ssr: true,
  ...(!localWalletAcceptance
    ? { wallets: [{ groupName: "Browser wallets", wallets: [rabbyWallet, injectedWallet] }] }
    : browserDeploymentOperator || qmsQualificationEnabled
      ? { wallets: [{ groupName: "Browser wallets", wallets: [rabbyWallet, injectedWallet] }] }
      : walletConnectProjectId ? {} : { wallets: [{ groupName: "Browser wallets", wallets: [injectedWallet] }] }),
});
