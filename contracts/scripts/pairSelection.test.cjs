const assert = require("node:assert/strict");
const { test } = require("node:test");
const { getAddress } = require("ethers");
const { planPairSelection, selectionCatalog } = require("./pairSelection.cjs");
const { canPair, externalAssets } = require("../../frontend/src/lib/assetRegistry.ts");
const record = require("../../docs/audit/qualification-evidence/local-deployment-clean.json");
const admission = require("../../docs/audit/qualification-evidence/local-admission-clean.json");

const roles = Object.fromEntries(record.contracts.map(({ role, address }) => [role, address]));
const catalog = selectionCatalog(roles, record.network, record.deploymentId, admission);
const [qms, wqms, tusdc, tusdt, usdc, usdt, weth, wbtc] =
  ["QMS", "WQMS", "tUSDC", "tUSDT", "USDC", "USDT", "WETH", "WBTC"]
    .map((symbol) => catalog.find((asset) => asset.symbol === symbol));
const options = { catalog, network: record.network, wrapper: roles.WQMS, canReverse: true };

function verifyTransition(current, target, config = options) {
  const steps = planPairSelection(current, target, config);
  let pair = current;
  for (const step of steps) {
    if (step.kind === "reverse") {
      assert(config.canReverse);
      assert.deepEqual(step.pair, [pair[1], pair[0]]);
    } else {
      assert.equal(step.pair[1 - step.side], pair[1 - step.side]);
      assert.equal(step.pair[step.side], step.asset);
      assert.notEqual(step.asset, pair[step.side]);
      if (pair[1 - step.side]) assert(canPair(step.asset, pair[1 - step.side], roles.WQMS));
    }
    pair = step.pair;
  }
  assert.deepEqual(pair, target);
  return steps;
}

test("selects tUSDC to tUSDT from a QMS pair", () => {
  const steps = verifyTransition([qms, tusdc], [tusdc, tusdt]);
  assert.deepEqual(steps.map(({ side }) => side), [1, 0]);
});

test("reverses tUSDC/tUSDT with the Switch tokens action", () => {
  assert.deepEqual(verifyTransition([tusdc, tusdt], [tusdt, tusdc]), [
    { kind: "reverse", pair: [tusdt, tusdc] },
  ]);
});

test("reselecting the active pair uses canonical addresses and takes no actions", () => {
  const sameAsset = { ...tusdc, symbol: "Alias", address: getAddress(tusdc.address) };
  assert.deepEqual(planPairSelection([tusdc, tusdt], [sameAsset, tusdt], options), []);
});

test("unrelated eligible pairs take only the two requested selections", () => {
  const steps = verifyTransition([tusdc, tusdt], [weth, wbtc]);
  assert.deepEqual(steps.map(({ asset }) => asset), [weth, wbtc]);
});

test("rejects duplicate tokens", () => {
  assert.throws(() => planPairSelection([tusdc, tusdt], [tusdc, tusdc], options), /pair eligibility/);
});

test("rejects native QMS/canonical WQMS in either order", () => {
  for (const target of [[qms, wqms], [wqms, qms]]) {
    assert.throws(() => planPairSelection([tusdc, tusdt], target, options), /pair eligibility/);
  }
});

test("selects native QMS to ERC-20 without colliding with the current wrapper", () => {
  const steps = verifyTransition([tusdc, wqms], [qms, tusdt]);
  assert.deepEqual(steps.map(({ side }) => side), [1, 0]);
});

test("selects canonical WQMS to ERC-20 through an intermediate when both direct orders collide", () => {
  const steps = verifyTransition([tusdc, qms], [wqms, tusdc], { ...options, canReverse: false });
  assert.equal(steps.length, 3);
  assert.notEqual(steps[0].asset, wqms);
  assert.notEqual(steps[0].asset, tusdc);
});

test("selects admitted external fixtures across mixed-decimal pairs", () => {
  verifyTransition([tusdc, tusdt], [usdc, wbtc]);
  verifyTransition([usdc, wbtc], [usdt, weth]);
});

test("rejects unapproved external assets, including a candidate with an admitted symbol", () => {
  const withoutAdmission = selectionCatalog(roles, record.network, record.deploymentId);
  assert.throws(() => planPairSelection([tusdc, tusdt], [usdc, tusdt], {
    ...options, catalog: withoutAdmission,
  }), /outside the verified selection catalog/);
  assert.throws(() => planPairSelection([tusdc, tusdt], [externalAssets[0], tusdt], options),
    /outside the verified selection catalog/);
});

test("rejects QWAP WQMS even when canonical WQMS is admitted to the picker", () => {
  const qwapWrapper = externalAssets.find((asset) => asset.symbol === "WQMS");
  assert(qwapWrapper);
  assert.throws(() => planPairSelection([tusdc, tusdt], [qwapWrapper, tusdt], options),
    /outside the verified selection catalog/);
});

test("fails explicitly when no reversal or eligible intermediate is available", () => {
  assert.throws(() => planPairSelection([tusdc, tusdt], [tusdt, tusdc], {
    ...options, catalog: [tusdc, tusdt], canReverse: false,
  }), /No valid transition/);
});

test("fills an empty output before changing the input to avoid automatic counterpart selection", () => {
  const steps = verifyTransition([qms, undefined], [tusdc, tusdt]);
  assert.deepEqual(steps.map(({ side }) => side), [1, 0]);
});
