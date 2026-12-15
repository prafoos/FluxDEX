const assert = require("node:assert/strict");
const { test } = require("node:test");

process.env.TS_NODE_COMPILER_OPTIONS = JSON.stringify({
  module: "CommonJS",
  moduleResolution: "Node",
  target: "ES2020",
});
require("ts-node/register/transpile-only");

const { transactionMismatchDetails } = require("./transactionValidation.ts");

const request = {
  from: "0x1111111111111111111111111111111111111111",
  to: null,
  chainId: 19480,
  nonce: 24,
  data: "0x60006000",
  value: "0",
  type: "legacy",
  gas: "695740",
  gasPrice: "120000017",
};

const transaction = {
  hash: `0x${"ab".repeat(32)}`,
  from: request.from,
  to: null,
  nonce: request.nonce,
  input: request.data,
  value: 0n,
  type: "legacy",
  v: 19480n * 2n + 35n,
  gas: BigInt(request.gas),
  gasPrice: BigInt(request.gasPrice),
};

test("derives chain identity from EIP-155 v when legacy RPC omits chainId", () => {
  assert.deepEqual(transactionMismatchDetails(transaction.hash, request, transaction), []);
});

test("reports wallet type and gas rewrites without misclassifying EIP-1559 chainId", () => {
  const rewritten = {
    ...transaction,
    chainId: 19480,
    v: 1n,
    type: "eip1559",
    gas: 869675n,
  };
  assert.deepEqual(transactionMismatchDetails(transaction.hash, request, rewritten), [
    "type: expected legacy, got eip1559",
    "gas limit: expected 695740, got 869675",
  ]);
});
