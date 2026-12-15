import "@nomicfoundation/hardhat-toolbox";
import { HardhatUserConfig } from "hardhat/config";

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.24",
    settings: { optimizer: { enabled: true, runs: 200 } },
  },
  networks: {
    qmsTestnet: {
      url: process.env.QMS_TESTNET_RPC || process.env.QMS_TESTNET_RPC_URL || "https://rpc.testnet.qms.finance",
      chainId: 19480,
      accounts: [],
    },
  },
  etherscan: {
    apiKey: { qmsTestnet: process.env.QMSSCAN_API_KEY || "not-required" },
    customChains: [{
      network: "qmsTestnet",
      chainId: 19480,
      urls: {
        apiURL: "https://testnet.qmsscan.io/api",
        browserURL: process.env.QMS_TESTNET_EXPLORER_URL || "https://testnet.qmsscan.io",
      },
    }],
  },
};

export default config;
