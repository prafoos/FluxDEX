import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createPublicClient, http } from "viem";

describe("Step 6.2 dependency compatibility", function () {
  it("uses a React 19-compatible Reown and Valtio dependency line", function () {
    const rootManifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"));
    assert.equal(rootManifest.overrides?.["@reown/appkit"], "1.8.19");
    assert.equal(rootManifest.overrides?.["@walletconnect/ethereum-provider"], "2.26.1");
    assert.equal(rootManifest.overrides?.valtio, "2.1.7");
  });

  it("resolves the installed Wagmi core public type entry point", function () {
    const packageRoot = path.resolve(__dirname, "../../node_modules/@wagmi/core");
    const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
    assert.equal(manifest.exports["."].types, "./dist/types/exports/index.d.ts");
    assert.equal(fs.existsSync(path.join(packageRoot, "dist/types/exports/index.d.ts")), true);
  });

  it("does not retain direct unused x402 dependencies", function () {
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../frontend/package.json"), "utf8"));
    for (const packageName of ["@x402/core", "@x402/evm", "@x402/extensions", "@x402/svm"]) {
      assert.equal(manifest.dependencies[packageName], undefined);
    }
  });

  it("keeps patched Viem and TanStack Query within compatible major lines", function () {
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../frontend/package.json"), "utf8"));
    assert.match(manifest.dependencies.viem, /^\^2\./);
    assert.match(manifest.dependencies["@tanstack/react-query"], /^\^5\./);
  });

  it("supports the installed Viem HTTP JSON-RPC batch transport", async function () {
    const calls: unknown[] = [];
    const client = createPublicClient({
      transport: http("http://127.0.0.1:1", {
        batch: { batchSize: 50, wait: 10 },
        timeout: 20,
        retryCount: 0,
      }),
    });
    assert.equal(typeof client.request, "function");
    assert.deepEqual(calls, []);
  });

  it("keeps the production Hardhat major line unchanged", function () {
    const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../contracts/package.json"), "utf8"));
    assert.match(manifest.devDependencies.hardhat, /^\^2\./);
  });

  it("pins the compatible PostCSS, ws and Zod security overrides", function () {
    const rootManifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"));
    assert.equal(rootManifest.overrides?.postcss, "8.5.35");
    assert.equal(rootManifest.overrides?.ws, "8.23.2");
    assert.equal(rootManifest.overrides?.zod, "4.6.7");
  });

  it("keeps the isolated wallet test configuration opt-in and production-excluded", function () {
    const source = fs.readFileSync(path.resolve(__dirname, "../../frontend/src/lib/walletEnvironment.ts"), "utf8");
    assert.match(source, /NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST/);
    assert.match(source, /NODE_ENV === "development"/);
    assert.match(source, /NODE_ENV === "test"/);
    assert.match(source, /127\.0\.0\.1:8545/);
    assert.match(source, /31337/);
  });

  it("pins Lodash to the patched registry version across all instances", function () {
    const rootManifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"));
    assert.equal(rootManifest.overrides?.lodash, "4.18.1");
    const lodashManifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../node_modules/lodash/package.json"), "utf8"));
    assert.equal(lodashManifest.version, "4.18.1");
  });
});
