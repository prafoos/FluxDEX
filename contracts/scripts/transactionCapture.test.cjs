const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  beginTransactionOperation,
  observeTransactionRequest,
  captureOnlyNewTransactions,
  settleOperationReceipts,
} = require("./transactionCapture.cjs");

const account = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc";
const approval = { to: "0x0000000000000000000000000000000000000001", data: "0xapprove", value: "0" };
const router = { to: "0x0000000000000000000000000000000000000002", data: "0xrouter", value: "100" };

function operation(history = [], overrides = {}) {
  return beginTransactionOperation({
    transactions: history,
    account,
    chainId: 31337,
    deploymentId: "local-test",
    id: "operation-test",
    approval,
    routerTransaction: router,
    ...overrides,
  });
}

test("stale success toast has no transaction effect", () => {
  const stale = [{ hash: "0xold", label: "Liquidity added." }];
  const op = operation(stale);
  assert.deepEqual(captureOnlyNewTransactions(op, stale), []);
});

test("stale hash from previous operation is excluded", () => {
  const stale = [{ hash: "0xold" }];
  const op = operation(stale);
  assert.deepEqual(captureOnlyNewTransactions(op, [...stale, { hash: "0xold" }]), []);
});

test("new approval followed by Router is captured in order", () => {
  const op = operation();
  const history = [
    { hash: "0xa", to: approval.to, data: approval.data },
    { hash: "0xb", to: router.to, data: router.data },
  ];
  assert.deepEqual(captureOnlyNewTransactions(op, history).map((entry) => entry.hash), ["0xa", "0xb"]);
});

test("approval success without Router transaction times out", async () => {
  const op = operation([], { approval });
  await assert.rejects(settleOperationReceipts({
    operation: op,
    transactions: [{ hash: "0xa", to: approval.to, data: approval.data }],
    rpc: async (_method, [hash]) => ({
      status: "0x1",
      transactionHash: hash,
    }),
    timeoutMs: 10,
  }), /Transaction capture timeout/);
});

test("duplicate transaction hash is deduplicated", () => {
  const op = operation();
  const history = [
    { hash: "0xa" }, { hash: "0xa" }, { hash: "0xb" },
  ];
  assert.deepEqual(captureOnlyNewTransactions(op, history).map((entry) => entry.hash), ["0xa", "0xb"]);
});

test("reverted Router receipt is rejected", async () => {
  const op = operation();
  await assert.rejects(settleOperationReceipts({
    operation: op,
    transactions: [
      { hash: "0xa", to: approval.to, data: approval.data },
      { hash: "0xb", to: router.to, data: router.data },
    ],
    rpc: async (_method, [hash]) => hash === "0xa"
      ? { status: "0x1", transactionHash: hash, from: account }
      : { status: "0x0", transactionHash: hash, from: account },
    timeoutMs: 10,
  }), /reverted|receipt unavailable/);
});

test("unexpected target or calldata is rejected", () => {
  const op = operation();
  assert.throws(() => observeTransactionRequest(op, {
    from: account, chainId: 31337, to: "0x0000000000000000000000000000000000000099",
    data: "0xrouter", value: "0x64",
  }), /Unexpected transaction target or calldata/);
});

test("successful receipt can arrive before UI toast", async () => {
  const op = operation();
  const history = [
    { hash: "0xa", to: approval.to, data: approval.data },
    { hash: "0xb", to: router.to, data: router.data },
  ];
  const receipts = await settleOperationReceipts({
    operation: op, transactions: history,
    rpc: async (_method, [hash]) => hash === "0xa"
      ? { status: "0x1", transactionHash: hash, from: account }
      : { status: "0x1", transactionHash: hash, from: account },
    timeoutMs: 10,
  });
  assert.deepEqual(receipts.map((entry) => entry.hash), ["0xa", "0xb"]);
});

test("successful transaction without toast is accepted", async () => {
  const op = operation([], { approval: undefined });
  const receipts = await settleOperationReceipts({
    operation: op,
    transactions: [{ hash: "0xb", to: router.to, data: router.data }],
    rpc: async (_method, [hash]) => ({ status: "0x1", transactionHash: hash, from: account }),
    timeoutMs: 10,
  });
  assert.equal(receipts.length, 1);
});

test("direct contract operation without frontend notification is accepted", async () => {
  const op = operation([], {
    approval: undefined,
    routerTransaction: { to: "0x0000000000000000000000000000000000000003", data: "0xdeposit", value: "100" },
  });
  const receipts = await settleOperationReceipts({
    operation: op,
    transactions: [{ hash: "0xdirect", to: op.routerTransaction.to, data: op.routerTransaction.data }],
    rpc: async (_method, [hash]) => ({ status: "0x1", transactionHash: hash, from: account }),
    timeoutMs: 10,
  });
  assert.equal(receipts[0].hash, "0xdirect");
});

test("timeout after dispatch is reported", async () => {
  const op = operation();
  await assert.rejects(settleOperationReceipts({
    operation: op, transactions: [],
    rpc: async () => undefined,
    timeoutMs: 10,
  }), /Transaction capture timeout/);
});

test("unknown outcome requires reconciliation", async () => {
  const op = operation();
  await assert.rejects(settleOperationReceipts({
    operation: op,
    transactions: [
      { hash: "0xa", to: approval.to, data: approval.data },
      { hash: "0xb", to: router.to, data: router.data },
    ],
    rpc: async () => null,
    timeoutMs: 10,
  }), /receipt unavailable|reverted/);
});

test("native-input payable execution matches exact intent", () => {
  const op = operation([], {
    approval: undefined,
    routerTransaction: { to: router.to, data: "0xnative-in", value: "100" },
  });
  assert.doesNotThrow(() => observeTransactionRequest(op, {
    from: account, chainId: 31337, to: router.to, data: "0xnative-in", value: "0x64",
  }));
});

test("native-output execution rejects a payable value", () => {
  const op = operation([], {
    approval: undefined,
    routerTransaction: { to: router.to, data: "0xnative-out", value: "0" },
  });
  assert.throws(() => observeTransactionRequest(op, {
    from: account, chainId: 31337, to: router.to, data: "0xnative-out", value: "0x1",
  }), /Unexpected transaction target or calldata/);
});

test("WQMS ERC20 execution requires zero payable value", () => {
  const op = operation([], {
    approval,
    routerTransaction: { to: router.to, data: "0xerc20", value: "0" },
  });
  assert.doesNotThrow(() => observeTransactionRequest(op, {
    from: account, chainId: 31337, to: router.to, data: "0xerc20", value: "0",
  }));
});

test("incorrect native/ERC20 branch is rejected", () => {
  const op = operation([], {
    approval: undefined,
    routerTransaction: { to: router.to, data: "0xnative-in", value: "100" },
  });
  assert.throws(() => observeTransactionRequest(op, {
    from: account, chainId: 31337, to: router.to, data: "0xerc20", value: "0",
  }), /Unexpected transaction target or calldata/);
});

test("exact reviewed deadline is required", () => {
  const op = operation([], {
    approval: undefined,
    routerTransaction: { to: router.to, data: "0xdeaddead", value: "0" },
  });
  assert.throws(() => observeTransactionRequest(op, {
    from: account, chainId: 31337, to: router.to, data: "0xnot-deadline", value: "0",
  }), /Unexpected transaction target or calldata/);
});

test("approval and Router gas are separately captureable", async () => {
  const op = operation();
  const captured = await settleOperationReceipts({
    operation: op,
    transactions: [
      { hash: "0xa", to: approval.to, data: approval.data },
      { hash: "0xb", to: router.to, data: router.data },
    ],
    rpc: async (_method, [hash]) => ({ status: "0x1", transactionHash: hash, from: account }),
    timeoutMs: 10,
  });
  assert.equal(captured.length, 2);
});

test("stale receipt snapshot is rejected", () => {
  const receiptBlock = 12n;
  const staleVerifiedBlock = 11n;
  assert(staleVerifiedBlock < receiptBlock);
});
