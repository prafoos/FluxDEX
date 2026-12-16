const assert = require("node:assert/strict");
const { test } = require("node:test");

process.env.TS_NODE_COMPILER_OPTIONS = JSON.stringify({
  module: "CommonJS",
  moduleResolution: "Node",
  target: "ES2020",
});
require("ts-node/register/transpile-only");

const configPath = require.resolve("./next.config.ts");
const keys = [
  "NODE_ENV",
  "NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST",
  "NEXT_PUBLIC_FLUXDEX_LOCAL_RELEASE",
  "FLUXDEX_BROWSER_OPERATOR",
  "NEXT_PUBLIC_FLUXDEX_SMART_ROUTING",
  "FLUXDEX_LOCAL_QMS_SMART_ROUTING",
  "VERCEL",
  "VERCEL_ENV",
];

function readConfig(environment) {
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) {
    if (Object.hasOwn(environment, key)) process.env[key] = environment[key];
    else delete process.env[key];
  }
  delete require.cache[configPath];
  try {
    return require(configPath).default.env;
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete require.cache[configPath];
  }
}

test("development client config embeds the local flag and release unchanged", () => {
  const release = JSON.stringify({
    deploymentId: "local-config-test",
    network: { chainId: 31337 },
  });
  const environment = readConfig({
    NODE_ENV: "development",
    NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST: "1",
    NEXT_PUBLIC_FLUXDEX_LOCAL_RELEASE: release,
  });

  assert.equal(environment.NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST, "1");
  assert.equal(environment.NEXT_PUBLIC_FLUXDEX_LOCAL_RELEASE, release);
});

test("production client config excludes local activation and release data", () => {
  const environment = readConfig({
    NODE_ENV: "production",
    NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST: "1",
    NEXT_PUBLIC_FLUXDEX_LOCAL_RELEASE: "{\"deploymentId\":\"must-not-leak\"}",
  });

  assert.equal(environment.NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST, "0");
  assert.equal(environment.NEXT_PUBLIC_FLUXDEX_LOCAL_RELEASE, "");
});

test("development client config fails closed when local mode is not enabled", () => {
  const environment = readConfig({ NODE_ENV: "development" });

  assert.equal(environment.NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST, "0");
  assert.equal(environment.NEXT_PUBLIC_FLUXDEX_LOCAL_RELEASE, "");
  assert.equal(environment.NEXT_PUBLIC_FLUXDEX_BROWSER_OPERATOR, "0");
});

test("the browser deployment UI is enabled only for explicitly opted-in QMS development", () => {
  const enabled = readConfig({
    NODE_ENV: "development",
    FLUXDEX_BROWSER_OPERATOR: "1",
  });
  const disabledForLocal = readConfig({
    NODE_ENV: "development",
    FLUXDEX_BROWSER_OPERATOR: "1",
    NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST: "1",
    NEXT_PUBLIC_FLUXDEX_LOCAL_RELEASE: "{\"deploymentId\":\"local-only\"}",
  });
  const disabledForProduction = readConfig({
    NODE_ENV: "production",
    FLUXDEX_BROWSER_OPERATOR: "1",
  });

  assert.equal(enabled.NEXT_PUBLIC_FLUXDEX_BROWSER_OPERATOR, "1");
  assert.equal(disabledForLocal.NEXT_PUBLIC_FLUXDEX_BROWSER_OPERATOR, "0");
  assert.equal(disabledForProduction.NEXT_PUBLIC_FLUXDEX_BROWSER_OPERATOR, "0");
});

test("smart routing is opt-in for development and blocked from production", () => {
  const local = readConfig({
    NODE_ENV: "development",
    NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST: "1",
    NEXT_PUBLIC_FLUXDEX_SMART_ROUTING: "1",
  });
  const production = readConfig({
    NODE_ENV: "production",
    NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST: "1",
    NEXT_PUBLIC_FLUXDEX_SMART_ROUTING: "1",
  });
  const qmsDevelopment = readConfig({
    NODE_ENV: "development",
    NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST: "0",
    NEXT_PUBLIC_FLUXDEX_SMART_ROUTING: "1",
  });

  assert.equal(local.NEXT_PUBLIC_FLUXDEX_SMART_ROUTING, "1");
  assert.equal(production.NEXT_PUBLIC_FLUXDEX_SMART_ROUTING, "0");
  assert.equal(qmsDevelopment.NEXT_PUBLIC_FLUXDEX_SMART_ROUTING, "1");
});

test("local QMS production builds enable routing only outside Vercel", () => {
  const local = readConfig({
    NODE_ENV: "production",
    NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST: "0",
    FLUXDEX_LOCAL_QMS_SMART_ROUTING: "1",
  });
  const vercel = readConfig({
    NODE_ENV: "production",
    FLUXDEX_LOCAL_QMS_SMART_ROUTING: "1",
    VERCEL: "1",
    VERCEL_ENV: "production",
  });

  assert.equal(local.NEXT_PUBLIC_FLUXDEX_SMART_ROUTING, "1");
  assert.equal(local.NEXT_PUBLIC_FLUXDEX_LOCAL_QMS_SMART_ROUTING, "1");
  assert.equal(vercel.NEXT_PUBLIC_FLUXDEX_SMART_ROUTING, "0");
  assert.equal(vercel.NEXT_PUBLIC_FLUXDEX_LOCAL_QMS_SMART_ROUTING, "0");
});
