const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { activateTaskPanel } = require("./taskNavigation.cjs");

// Model the selected/shown distinction and inert slots from the workspace.
function fixture(start, { motion, hidden = false, missing = false } = {}) {
  const state = { selected: start, shown: start, motion, clicks: 0, trials: [] };
  const ids = ["swap", "liquidity", "faucet"];
  const active = (id) => state.shown === id && state.selected === id && state.motion !== "leaving" && !hidden;
  const slot = (id) => ({
    matches(selector) {
      if (selector === '[data-shown="true"][aria-hidden="false"]:not([inert])') {
        return active(id);
      }
      assert.equal(selector, '[data-shown="false"][aria-hidden="true"][inert]');
      return state.shown !== id && !active(id);
    },
  });
  const slots = Object.fromEntries(ids.map((id) => [id, slot(id)]));
  const controls = ids.map((id) => ({
    getAttribute: (name) => name === "aria-controls" ? id : String(state.selected === id),
  }));
  let checkedBeforeSettling = false;
  const trial = (name) => ({
    async click(options) {
      assert.equal(options.trial, true);
      assert.equal(state.motion, undefined);
      assert(active("swap"));
      state.trials.push(name);
    },
    async isEditable() { return true; },
  });
  const button = {
    and() { return this; },
    async waitFor() { if (missing) throw new Error("Button not found"); },
    async getAttribute() { return String(state.selected === "swap"); },
    async click(options) {
      assert.equal(options.force, undefined);
      state.selected = "swap";
      state.motion ??= "leaving";
      state.clicks++;
    },
  };
  const page = {
    getByRole: () => ({ getByRole: () => button, locator: () => ({}) }),
    locator(selector) {
      if (selector === "#swap") return {
        async waitFor() { assert(active("swap")); },
        getByRole: () => trial("amount"),
        locator: () => ({ nth: (side) => trial("token " + side) }),
      };
      return { evaluateAll: async () => [state] };
    },
    async waitForFunction(predicate, task) {
      const context = {
        task,
        document: {
          querySelector: () => ({
            querySelector: () => state.selected === task,
            querySelectorAll: () => controls,
          }),
          getElementById: (id) => Object.assign(slots[id], {
            closest: () => ({
              hasAttribute: () => Boolean(state.motion),
              querySelectorAll: () => Object.values(slots),
            }),
          }),
        },
      };
      const ready = () => vm.runInNewContext("(" + predicate + ")(task)", context);
      if (state.motion) {
        assert(!ready());
        state.shown = state.selected;
        state.motion = "entering";
        assert(!ready());
        assert.equal(state.trials.length, 0);
        checkedBeforeSettling = true;
        await Promise.resolve();
        state.motion = undefined;
      }
      if (!ready()) throw new Error("Panel did not settle");
    },
  };
  return { page, state, checkedTransition: () => checkedBeforeSettling };
}

for (const source of ["liquidity", "faucet", "swap"]) {
  test(source + " to Swap", async () => {
    const { page, state } = fixture(source);
    await activateTaskPanel(page, "swap");
    assert.equal(state.clicks, source === "swap" ? 0 : 1);
    assert.deepEqual(state.trials, ["amount", "token 0", "token 1"]);
  });
}

test("activation during the horizontal transition waits for motion to end", async () => {
  const { page, checkedTransition } = fixture("liquidity", { motion: "entering" });
  await activateTaskPanel(page, "swap");
  assert(checkedTransition());
});

test("resume with an existing pool starts from Liquidity and activates Swap", async () => {
  const { runNativeQmsAcceptance } = require("./nativeQmsAcceptance.cjs");
  const { page, state } = fixture("liquidity");
  const reachedPool = new Error("Reached resumed pool lookup");
  const checkpoints = [];
  await assert.rejects(runNativeQmsAcceptance({
    page, resumeNative: true, roles: {}, setCheckpoint: (value) => checkpoints.push(value),
    read: async () => { throw reachedPool; },
  }), reachedPool);
  assert.deepEqual(checkpoints, ["activate Swap after Liquidity"]);
  assert.equal(state.clicks, 1);
  assert.deepEqual(state.trials, ["amount", "token 0", "token 1"]);
});

test("selected but hidden Swap is rejected", async () => {
  const { page, state } = fixture("swap", { hidden: true });
  await assert.rejects(activateTaskPanel(page, "swap"), /Cannot activate Swap: selected navigation and settled panel/);
  assert.deepEqual(state.trials, []);
});

test("missing Swap navigation gives a control-specific diagnostic", async () => {
  const { page } = fixture("liquidity", { missing: true });
  await assert.rejects(activateTaskPanel(page, "swap"), /Cannot activate Swap: visible navigation control/);
});

test("native journey cannot reach review, pending intent or dispatch when Swap is hidden", async () => {
  const { runNativeQmsAcceptance } = require("./nativeQmsAcceptance.cjs");
  const { page } = fixture("swap", { hidden: true });
  let dispatches = 0;
  const dispatch = () => dispatches++;
  await assert.rejects(runNativeQmsAcceptance({
    page, resumeNative: true, roles: {}, setCheckpoint: () => {},
    selectPair: dispatch, setPending: dispatch, confirm: dispatch, rpc: dispatch,
  }), /Cannot activate Swap/);
  assert.equal(dispatches, 0);
});
