const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");

const READS = new Set([
  "eth_accounts", "eth_chainId", "eth_blockNumber", "eth_call", "eth_estimateGas",
  "eth_getBalance", "eth_getBlockByNumber", "eth_getCode", "eth_getTransactionByHash",
  "eth_getTransactionCount", "eth_getTransactionReceipt", "eth_gasPrice", "eth_maxPriorityFeePerGas",
]);
const TRANSIENT = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "TimeoutError"]);

function sanitize(value, key = "") {
  if (Array.isArray(value)) return value.map((item) => sanitize(item));
  if (value && typeof value === "object") return Object.fromEntries(
    Object.entries(value).filter(([k]) => ["from", "to", "data", "input", "value", "gas",
      "gasPrice", "maxFeePerGas", "maxPriorityFeePerGas", "nonce", "blockHash", "blockNumber",
      "requireCanonical"].includes(k)).map(([k, v]) => [k, sanitize(v, k)]));
  if (typeof value !== "string") return value;
  if (["data", "input"].includes(key)) return { selector: /^0x[0-9a-f]{8}/i.exec(value)?.[0], length: value.length };
  return /^(0x[0-9a-f]*|latest|pending|earliest|safe|finalized)$/i.test(value) ? value : "[redacted]";
}

function createLocalAcceptanceRpc({ url, checkpoint, nodeStatus, diagnostics, recover,
  fetchRequest = fetch, backoff = delay, timeoutMs = 5000 }) {
  assert.equal(url, "http://127.0.0.1:8545", "Acceptance RPC must be the pinned loopback endpoint.");
  let id = 0;
  let inFlightWrite = false;
  let writeBlocked = false;
  const hashes = [];
  let recovering;
  let retryCount = 0;
  async function request(method, params, attempt, phase) {
    const body = JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params });
    const started = performance.now();
    try {
      const response = await fetchRequest(url, { method: "POST", redirect: "error",
        signal: AbortSignal.timeout(timeoutMs), headers: { "content-type": "application/json" }, body });
      const result = await response.json();
      if (result.error) throw Object.assign(new Error("Local RPC rejected " + method + ": " +
        (typeof result.error.message === "string" ? result.error.message : "JSON-RPC error")),
      { code: result.error.code, rpcResponse: true });
      if (!response.ok || !Object.hasOwn(result, "result")) throw new Error("Invalid local RPC response.");
      return result.result;
    } catch (error) {
      const rawCode = error.name === "TimeoutError" ? error.name : error.cause?.code ?? error.code ?? error.name;
      const code = typeof rawCode === "number" || /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(rawCode) ? rawCode : "UnknownError";
      diagnostics({ method, params: sanitize(JSON.parse(body).params), checkpoint: checkpoint(),
        timestamp: new Date().toISOString(), attempt, phase, code,
        cause: error.rpcResponse ? "JSON-RPC error response" : error.cause?.syscall ?? error.name,
        durationMs: Math.round(performance.now() - started), hardhat: nodeStatus() });
      error.transient = !error.rpcResponse && TRANSIENT.has(code);
      throw error;
    }
  }
  const recoveryRead = (method, params = []) => {
    assert(READS.has(method), "Recovery is read-only.");
    return request(method, params, 1, "identity-check");
  };
  async function rpc(method, params = []) {
    assert(READS.has(method) || method === "eth_sendTransaction", "Unsupported local acceptance RPC method: " + method);
    const immutableParams = JSON.parse(JSON.stringify(params));
    if (method === "eth_sendTransaction") {
      assert(!writeBlocked && !inFlightWrite && !recovering, "Further writes blocked by unresolved RPC state.");
      inFlightWrite = true;
      try {
        const hash = await request(method, immutableParams, 1, "write");
        assert(/^0x[0-9a-f]{64}$/i.test(hash), "Missing canonical transaction hash.");
        hashes.push(hash);
        return hash;
      } catch (error) {
        writeBlocked = true;
        throw error;
      } finally {
        inFlightWrite = false;
      }
    }
    for (let attempt = 1; ; attempt++) {
      try {
        return await request(method, immutableParams, attempt, "read");
      } catch (error) {
        if (!error.transient) throw error;
        if (attempt === 3 || !nodeStatus().alive || inFlightWrite || writeBlocked) {
          writeBlocked = true;
          throw error;
        }
        await backoff(250 * 2 ** (attempt - 1));
        if (writeBlocked || inFlightWrite || !nodeStatus().alive) {
          writeBlocked = true;
          throw error;
        }
        recovering ??= Promise.resolve().then(() => recover(recoveryRead, [...hashes]))
          .catch((failure) => {
            writeBlocked = true;
            diagnostics({ method, params: sanitize(immutableParams), checkpoint: checkpoint(),
              timestamp: new Date().toISOString(), attempt, phase: "recovery-rejected",
              code: "IDENTITY_CHECK_FAILED", cause: failure.name, durationMs: 0, hardhat: nodeStatus() });
            throw failure;
          }).finally(() => { recovering = undefined; });
        await recovering;
        retryCount++;
      }
    }
  }
  return { rpc, stats: () => ({ retryCount, submittedHashes: [...hashes], writeBlocked }) };
}

async function verifyRecoveryIdentity(read, { record, account, nonce, hashes, runtimeHash }) {
  assert.equal(await read("eth_chainId"), "0x7a69", "Local chain changed.");
  assert.equal((await read("eth_getBlockByNumber", ["0x0", false]))?.hash,
    record.network.genesisHash, "Local genesis changed.");
  const tag = "0x" + BigInt(record.confirmation.blockNumber).toString(16);
  assert.equal((await read("eth_getBlockByNumber", [tag, false]))?.hash,
    record.confirmation.blockHash, "Deployment confirmation block changed.");
  for (const contract of record.contracts) {
    assert.equal(runtimeHash(await read("eth_getCode", [contract.address, "latest"])),
      contract.expectedRuntimeHash, "Local deployment runtime changed.");
  }
  assert((await read("eth_accounts")).includes(account), "Disposable wallet changed.");
  for (const hash of hashes) {
    const receipt = await read("eth_getTransactionReceipt", [hash]);
    assert(receipt?.transactionHash === hash && receipt.status === "0x1", "Canonical receipt unavailable.");
    assert.equal(receipt.blockHash, (await read("eth_getBlockByNumber", [receipt.blockNumber, false]))?.hash,
      "Captured receipt block changed.");
  }
  if (nonce !== undefined) {
    const expected = nonce + BigInt(hashes.length);
    for (const block of ["latest", "pending"]) {
      assert.equal(BigInt(await read("eth_getTransactionCount", [account, block])), expected, "Disposable wallet nonce changed.");
    }
  }
}

module.exports = { createLocalAcceptanceRpc, verifyRecoveryIdentity };
