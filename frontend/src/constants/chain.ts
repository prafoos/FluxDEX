import { defineChain } from "viem";

export const qmsTestnet = defineChain({
  id: 19480,
  name: "QMS Testnet 2",
  nativeCurrency: { name: "QMS", symbol: "QMS", decimals: 18 },
  rpcUrls: {
    default: { http: ["https://rpc.testnet.qms.finance"], webSocket: ["wss://rpc.testnet.qms.finance"] },
  },
  blockExplorers: { default: { name: "QMSScan", url: "https://testnet.qmsscan.io" } },
  testnet: true,
});
