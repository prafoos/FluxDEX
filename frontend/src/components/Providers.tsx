"use client";

import { RainbowKitProvider, lightTheme } from "@rainbow-me/rainbowkit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { WagmiProvider } from "wagmi";
import { DeploymentProvider } from "./DeploymentProvider";
import { wagmiConfig } from "@/lib/wagmi";
import { isDeterministicReadError, retryDelay } from "@/lib/readArchitecture";

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => new QueryClient({
    defaultOptions: {
      queries: {
        retry(failureCount, error) {
          if (failureCount >= 2 || isDeterministicReadError(error)) return false;
          return true;
        },
        retryDelay(attempt, error) { return retryDelay(attempt, error); },
        gcTime: 5 * 60 * 1000,
        refetchOnWindowFocus: true,
        refetchOnReconnect: true,
      },
    },
  }));
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <RainbowKitProvider theme={lightTheme({ accentColor: "#075bc5", accentColorForeground: "#ffffff", borderRadius: "large", fontStack: "system", overlayBlur: "small" })}>
          <DeploymentProvider>{children}</DeploymentProvider>
        </RainbowKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
