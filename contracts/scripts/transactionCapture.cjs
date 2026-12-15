const assert = require("node:assert/strict");

function beginTransactionOperation({ transactions, account, chainId, deploymentId, id, approval, routerTransaction }) {
  if (!id || !account || chainId !== 31337 || !deploymentId) throw new Error("Invalid transaction operation identity.");
  const cursor = transactions.length;
  const existingHashes = new Set(transactions.map((entry) => entry.hash));
  return Object.freeze({
    id, cursor, existingHashes,
    account: account.toLowerCase(), chainId, deploymentId,
    approval: approval ? Object.freeze({ ...approval }) : undefined,
    routerTransaction: Object.freeze({ ...routerTransaction }),
  });
}

function observeTransactionRequest(operation, request) {
  if (!request) throw new Error("Invalid transaction request.");
  if (request.from?.toLowerCase() !== operation.account) throw new Error("Unexpected transaction account.");
  if (request.chainId !== undefined && Number(request.chainId) !== operation.chainId) throw new Error("Unexpected transaction chain.");
  const target = request.to?.toLowerCase();
  const value = BigInt(request.value ?? 0);
  const data = request.data;
  const allowed = [operation.approval, operation.routerTransaction].filter(Boolean).find((intent) =>
    intent.to.toLowerCase() === target && intent.data === data && BigInt(intent.value ?? 0) === value);
  if (!allowed) throw new Error("Unexpected transaction target or calldata.");
  return allowed;
}

function captureOnlyNewTransactions(operation, transactions) {
  const seen = new Set();
  const captured = [];
  for (const entry of transactions.slice(operation.cursor)) {
    if (!entry?.hash || operation.existingHashes.has(entry.hash) || seen.has(entry.hash)) continue;
    seen.add(entry.hash);
    captured.push(entry);
  }
  return captured;
}

async function settleOperationReceipts({ operation, transactions, rpc, timeoutMs = 30_000, intervalMs = 50 }) {
  const deadline = Date.now() + timeoutMs;
  let captured;
  do {
    captured = captureOnlyNewTransactions(operation, transactions);
    const expected = (operation.approval ? 1 : 0) + 1;
    if (captured.length >= expected) break;
    if (Date.now() >= deadline) {
      throw new Error(`Transaction capture timeout: expected ${expected} new transaction(s), observed ${captured.length}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  } while (true);

  const unique = captured.filter((entry, index) =>
    captured.findIndex((candidate) => candidate.hash === entry.hash) === index);
  const receipts = [];
  for (const entry of unique) {
    const [receipt, transaction] = await Promise.all([
      rpc("eth_getTransactionReceipt", [entry.hash]),
      rpc("eth_getTransactionByHash", [entry.hash]),
    ]);
    if (!receipt || receipt.status !== "0x1") throw new Error(`Transaction reverted or receipt unavailable: ${entry.hash}`);
    if (receipt.transactionHash !== entry.hash) throw new Error(`Canonical receipt hash mismatch: ${entry.hash}`);
    if (transaction?.from?.toLowerCase() !== operation.account) throw new Error("Captured transaction account mismatch.");
    receipts.push({ ...entry, receipt, transaction });
  }
  return receipts;
}

module.exports = {
  beginTransactionOperation,
  observeTransactionRequest,
  captureOnlyNewTransactions,
  settleOperationReceipts,
};
