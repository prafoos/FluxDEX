const path = require("node:path");

// Reuse the frontend policy through the existing contracts TypeScript toolchain.
require("ts-node").register({ project: path.join(__dirname, "../tsconfig.json"), transpileOnly: true });
const { assetIdentity, canPair, deploymentTokens } = require("../../frontend/src/lib/assetRegistry.ts");
const { parseLocalAdmission } = require("../../frontend/src/lib/localAdmission.ts");
const historical = require("../../frontend/src/constants/contracts.json");

function selectionCatalog(roles, network, deploymentId, admission) {
  const fixtures = admission ? parseLocalAdmission(admission, { ...network, deploymentId }, [
    ...Object.values(roles), ...Object.values(historical.addresses),
  ]).assets : [];
  return deploymentTokens(roles, fixtures);
}

function planPairSelection(current, target, { catalog, network, wrapper, canReverse = false }) {
  const identity = (asset) => asset && assetIdentity(asset, network);
  const same = (left, right) => identity(left) === identity(right);
  const eligible = new Map(catalog.map((asset) => [identity(asset), asset]));
  const requested = target.map(identity);
  if (requested.some((id) => !id || !eligible.has(id))) {
    throw new Error("Requested asset is outside the verified selection catalog.");
  }
  const desired = requested.map((id) => eligible.get(id));
  if (!canPair(...desired, wrapper)) {
    throw new Error("Requested pair violates FluxDEX pair eligibility.");
  }
  if (canReverse && same(current[0], desired[1]) && same(current[1], desired[0])) {
    return [{ kind: "reverse", pair: desired }];
  }

  // Breadth-first search chooses the fewest UI actions. Try target assets first
  // and use another eligible asset only when the direct orders cannot work.
  const candidates = [...new Set([...desired, ...catalog])];
  const queue = [{ pair: current, steps: [] }];
  const visited = new Set();
  for (const { pair, steps } of queue) {
    const key = JSON.stringify(pair.map(identity));
    if (visited.has(key)) continue;
    visited.add(key);
    if (same(pair[0], desired[0]) && same(pair[1], desired[1])) return steps;

    // Fill an empty output first. Changing the input with an unset output
    // would let the UI auto-select a counterpart based on pool availability.
    for (const side of pair[1] ? [0, 1] : [1]) {
      const counterpart = pair[1 - side];
      for (const asset of candidates) {
        if (same(asset, pair[side]) || (counterpart && !canPair(asset, counterpart, wrapper))) continue;
        const next = [...pair];
        next[side] = asset;
        queue.push({ pair: next, steps: [...steps, { kind: "select", side, asset, pair: next }] });
      }
    }
  }
  throw new Error("No valid transition through the available picker assets.");
}

function createPairSelector(page, { catalog, network, wrapper }) {
  const timeout = 10_000;
  const bySymbol = new Map(catalog.map((asset) => [asset.symbol, asset]));
  if (bySymbol.size !== catalog.length) throw new Error("Ambiguous asset labels in the verified selection catalog.");
  const identity = (asset) => asset && assetIdentity(asset, network);
  const describe = (asset) => asset ? `${asset.symbol} (${identity(asset)})` : "unset";

  return async function selectPair(task, input, output) {
    const panel = page.locator(`#${task}[aria-hidden="false"]`);
    const buttons = [0, 1].map((side) => panel.locator("button.token-select").nth(side));
    const target = [bySymbol.get(input), bySymbol.get(output)];
    const readPair = async () => Promise.all(buttons.map(async (button) => {
      await button.waitFor({ state: "visible", timeout });
      // The controls expose the symbol as direct text. Ignore decorative icons.
      const label = await button.evaluate((element) => Array.from(element.childNodes)
        .filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent).join("").trim(), null, { timeout });
      if (label === "Select token") return undefined;
      const asset = bySymbol.get(label);
      if (!asset) throw new Error(`Unknown selected asset label "${label}".`);
      return asset;
    }));
    const verifyPair = async (expected) => {
      for (const [side, asset] of expected.entries()) {
        await buttons[side].and(panel.getByRole("button", {
          name: asset?.symbol ?? "Select token", exact: true,
        })).waitFor({ state: "visible", timeout });
      }
      const observed = await readPair();
      if (observed.some((asset, side) => identity(asset) !== identity(expected[side]))) {
        throw new Error(`Pair assertion read ${observed.map(describe).join(" / ")}.`);
      }
      return observed;
    };

    let current;
    let attempted = "read current pair";
    try {
      current = await readPair();
      attempted = "plan pair transition";
      const steps = planPairSelection(current, target, { catalog, network, wrapper, canReverse: task === "swap" });
      for (const step of steps) {
        if (step.kind === "reverse") {
          attempted = "Switch tokens";
          await panel.getByRole("button", { name: attempted, exact: true }).click({ timeout });
        } else {
          attempted = `select ${describe(step.asset)} as ${step.side === 0 ? "input" : "output"}`;
          await buttons[step.side].click({ timeout });
          const dialog = page.getByRole("dialog", { name: "Select a token", exact: true });
          await dialog.getByRole("textbox", { name: "Search tokens by name or address", exact: true })
            .fill(step.asset.address ?? step.asset.symbol, { timeout });
          const symbol = page.getByText(step.asset.symbol, { exact: true }).and(page.locator(".token-name strong"));
          await dialog.getByRole("button").filter({ has: symbol }).click({ timeout });
          await dialog.waitFor({ state: "hidden", timeout });
        }
        current = await verifyPair(step.pair);
      }
      attempted = "verify final pair";
      await verifyPair(target);
    } catch (error) {
      const observed = await readPair().catch(() => current);
      const requested = [input, output].map((label, side) => target[side] ? describe(target[side]) : `${label} (unsupported)`);
      throw new Error(`${task} pair selection failed. Current input/output: ${observed?.map(describe).join(" / ") ?? "unavailable"}. `
        + `Requested input/output: ${requested.join(" / ")}. Attempted: ${attempted}. Reason: ${error.message}`, { cause: error });
    }
  };
}

module.exports = { createPairSelector, planPairSelection, selectionCatalog };
