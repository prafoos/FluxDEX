const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createWalletClient, custom, defineChain } = require("viem");
const { sendTransaction } = require("viem/actions");
const { getConnectorClient } = require("@wagmi/core");

const account = "0x1111111111111111111111111111111111111111";
const chain = defineChain({
  id: 19480,
  name: "QMS Testnet 2",
  nativeCurrency: { name: "QMS", symbol: "QMS", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.testnet.qms.finance"] } },
});

test("installed Viem emits the guarded legacy creation request over EIP-1193 without wallet secrets", async () => {
  let observed;
  const provider = {
    async request({ method, params }) {
      assert.equal(method, "eth_sendTransaction");
      observed = params[0];
      return `0x${"ab".repeat(32)}`;
    },
  };
  const wallet = createWalletClient({ chain, transport: custom(provider) });
  const data = `0x${"60".repeat(40)}`;
  const hash = await sendTransaction(wallet, {
    account,
    chain: null,
    to: null,
    data,
    value: 0n,
    nonce: 7,
    gas: 900_000n,
    gasPrice: 120_000_017n,
    type: "legacy",
  });

  assert.equal(hash, `0x${"ab".repeat(32)}`);
  assert.deepEqual(observed, {
    from: account,
    data,
    value: "0x0",
    nonce: "0x7",
    gas: "0xdbba0",
    gasPrice: "0x7270e11",
    type: "0x0",
  });
  assert.equal(observed.to, undefined);
  assert.equal(observed.chainId, undefined);
  assert.equal(typeof getConnectorClient, "function");
});

test("installed Viem formats a single EIP-1559 creation request for the browser wallet", async () => {
  const { formatTransactionRequest } = require("viem");
  const requests = [];
  const wallet = createWalletClient({ chain, transport: custom({
    async request(request) {
      requests.push(request);
      return `0x${"ab".repeat(32)}`;
    },
  }) });
  const data = "0x6000";
  const creation = formatTransactionRequest({
    from: account, data, value: 0n, nonce: 25, gas: 695740n,
    type: "eip1559", maxFeePerGas: 120000017n, maxPriorityFeePerGas: 120000000n,
  });
  await wallet.request({ method: "eth_sendTransaction", params: [creation] }, { retryCount: 0 });
  assert.deepEqual(requests, [{
    method: "eth_sendTransaction",
    params: [{
      from: account, data, value: "0x0", nonce: "0x19", gas: "0xa9dbc", type: "0x2",
      maxFeePerGas: "0x7270e11", maxPriorityFeePerGas: "0x7270e00",
    }],
  }]);
});
