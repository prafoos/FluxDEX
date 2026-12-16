const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { performance } = require("node:perf_hooks");
const { setTimeout: delay } = require("node:timers/promises");
const { test } = require("node:test");
const { probeFrontend, waitForFrontend, watchChild } = require("./frontendReadiness.cjs");

const html = '<a aria-label="FluxDEX home"></a><button aria-controls="swap"></button>'
  + '<button aria-controls="liquidity"></button><button aria-controls="faucet"></button>';
const response = (body = html, status = 200) => new Response(body, {
  status, headers: { "content-type": "text/html" },
});
const refuse = () => { throw new Error("fetch failed", { cause: { code: "ECONNREFUSED" } }); };

test("accepts a nonempty FluxDEX shell and reports its HTTP status and bytes", async () => {
  const result = await probeFrontend({ request: async (url, options) => {
    assert.equal(url, "http://127.0.0.1:3027/");
    assert.equal(options.redirect, "manual");
    return response();
  } });
  assert.equal(result.status, 200);
  assert.equal(result.bytes, Buffer.byteLength(html));
});

test("waits on the selected localhost live origin", async () => {
  await waitForFrontend({
    origin: "http://localhost:3000",
    request: async (url) => {
      assert.equal(url, "http://localhost:3000/");
      return response();
    },
  });
});

test("rejects an empty HTTP body", async () => {
  await assert.rejects(probeFrontend({ request: async () => response("") }), /empty body/);
});

test("reports connection refused", async () => {
  await assert.rejects(probeFrontend({ request: refuse }), { cause: { code: "ECONNREFUSED" } });
});

test("bounds the request deadline", async () => {
  await assert.rejects(probeFrontend({ timeoutMs: 10, request: async (_, { signal }) => {
    await delay(1_000, undefined, { signal });
  } }), /request timed out after 10 ms/);
});

test("rejects error status and redirects", async () => {
  for (const status of [302, 503]) {
    await assert.rejects(probeFrontend({ request: async () => response(html, status) }), new RegExp(`received ${status}`));
  }
});

test("rejects a successful HTTP response with the wrong application shell", async () => {
  await assert.rejects(probeFrontend({ request: async () => response("<h1>Wrong application</h1>") }), /expected application shell/);
});

test("fails readiness if the owned child exits before the route is ready", async () => {
  const child = new EventEmitter();
  const controller = new AbortController();
  const exited = watchChild(child, controller);
  const pending = waitForFrontend({
    signal: controller.signal,
    request: async (_, { signal }) => { await delay(1_000, undefined, { signal }); },
  });
  child.emit("close", 1, null);
  await assert.rejects(pending, /exited \(code 1/);
  assert.match(await exited, /exited \(code 1/);
});

test("ends connection-refused retries at the startup deadline", async () => {
  await assert.rejects(waitForFrontend({
    request: refuse, intervalMs: 5, deadline: performance.now() + 30,
  }), /startup|readiness deadline exceeded/);
});

test("probes serially and stops after the first valid response", async () => {
  let active = 0;
  let calls = 0;
  await waitForFrontend({ intervalMs: 2, request: async () => {
    assert.equal(++active, 1);
    try {
      await delay(15);
      if (++calls === 1) refuse();
      return response();
    } finally {
      active--;
    }
  } });
  assert.equal(calls, 2);
  assert.equal(active, 0);
});
