import type { NextConfig } from "next";

const localWalletAcceptance =
  (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test") &&
  process.env.NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST === "1";
const browserDeploymentOperator =
  process.env.NODE_ENV === "development" &&
  process.env.FLUXDEX_BROWSER_OPERATOR === "1" &&
  !localWalletAcceptance;

const qualification = process.env.NODE_ENV === "development" && !localWalletAcceptance && !browserDeploymentOperator &&
  process.env.FLUXDEX_QMS_QUALIFICATION === "1";

const nextConfig: NextConfig = {
  env: {
    NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST: localWalletAcceptance ? "1" : "0",
    NEXT_PUBLIC_FLUXDEX_LOCAL_RELEASE: localWalletAcceptance
      ? process.env.NEXT_PUBLIC_FLUXDEX_LOCAL_RELEASE ?? ""
      : "",
    NEXT_PUBLIC_FLUXDEX_QMS_QUALIFICATION: qualification ? process.env.FLUXDEX_QMS_QUALIFICATION_RECORD ?? "" : "",
    NEXT_PUBLIC_FLUXDEX_QMS_QUALIFICATION_DIGEST: qualification ? process.env.FLUXDEX_QMS_QUALIFICATION_DIGEST ?? "" : "",
    NEXT_PUBLIC_FLUXDEX_BROWSER_OPERATOR: browserDeploymentOperator ? "1" : "0",
  },
  webpack(config) {
    config.resolve.alias = {
      ...config.resolve.alias,
      "@react-native-async-storage/async-storage": false,
      "pino-pretty": false,
    };
    return config;
  },
};
export default nextConfig;
