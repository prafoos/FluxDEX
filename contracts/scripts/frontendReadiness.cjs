const { performance } = require("node:perf_hooks");
const { setTimeout: delay } = require("node:timers/promises");

const frontendOrigin = "http://127.0.0.1:3027";
const localRpcUrl = "http://127.0.0.1:8545";
const startupTimeoutMs = 300_000;
const firstRequestTimeoutMs = 240_000;

async function probeFrontend({ origin = frontendOrigin, timeoutMs = firstRequestTimeoutMs, signal, request = fetch, onResponse } = {}) {
  const started = performance.now();
  const timeout = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await request(origin + "/", { redirect: "manual", signal: requestSignal });
    if (response.status !== 200 || response.redirected) {
      await response.body?.cancel();
      throw new Error(`Expected HTTP 200 from FluxDEX /, received ${response.status}.`);
    }
    const body = await response.text();
    if (!body.trim()) throw new Error("FluxDEX / returned an empty body.");
    const result = { status: response.status, bytes: Buffer.byteLength(body), durationMs: Math.round(performance.now() - started) };
    onResponse?.(result);
    const contentType = response.headers.get("content-type") ?? "";
    const shell = ['aria-label="FluxDEX home"', 'aria-controls="swap"', 'aria-controls="liquidity"', 'aria-controls="faucet"'];
    if (!/^text\/html\b/i.test(contentType) || shell.some((marker) => !body.includes(marker))) {
      throw new Error("FluxDEX / did not return the expected application shell.");
    }
    return result;
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (timeout.aborted) throw new Error(`FluxDEX / request timed out after ${timeoutMs} ms.`, { cause: error });
    throw error;
  }
}

async function waitForFrontend({
  deadline = performance.now() + startupTimeoutMs, requestTimeoutMs = firstRequestTimeoutMs, intervalMs = 2_000,
  origin = frontendOrigin, signal, request, onResponse,
} = {}) {
  let refused;
  for (;;) {
    signal?.throwIfAborted();
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) {
      throw new Error("FluxDEX HTTP readiness deadline exceeded." + (refused ? " Last result: connection refused." : ""));
    }
    try {
      return await probeFrontend({ origin, timeoutMs: Math.min(requestTimeoutMs, remaining), signal, request, onResponse });
    } catch (error) {
      signal?.throwIfAborted();
      if (performance.now() >= deadline) throw new Error("FluxDEX HTTP readiness deadline exceeded.", { cause: error });
      if (error.cause?.code !== "ECONNREFUSED" && error.code !== "ECONNREFUSED") throw error;
      refused = true;
    }
    await delay(Math.min(intervalMs, Math.max(0, deadline - performance.now())), undefined, { signal }).catch((error) => {
      if (signal?.aborted) throw signal.reason;
      throw error;
    });
  }
}

function watchChild(child, controller) {
  child.once("error", (error) => controller.abort(error));
  return new Promise((resolve) => {
    child.once("close", (code, signal) => {
      const result = `Next.js exited (code ${code}, signal ${signal ?? "none"}).`;
      controller.abort(new Error(result));
      resolve(result);
    });
  });
}

module.exports = { frontendOrigin, localRpcUrl, startupTimeoutMs, probeFrontend, waitForFrontend, watchChild };
