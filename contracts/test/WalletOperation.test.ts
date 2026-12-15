import assert from "node:assert/strict";
import { getAddress, type Hash } from "viem";
import {
  createWalletOperationManager,
  executeBoundWalletWrite,
  isMatchingRepricedTransaction,
  type WalletOperationIdentity,
} from "../../frontend/src/lib/walletOperation";

const hash = `0x${"a".repeat(64)}` as Hash;
const accountA = getAddress(`0x${"1".repeat(40)}`);
const accountB = getAddress(`0x${"2".repeat(40)}`);
const target = getAddress(`0x${"3".repeat(40)}`);

function fixture() {
  const connector = { uid: "connector-1" };
  let identity: WalletOperationIdentity<typeof connector> | undefined = {
    account: accountA,
    chainId: 19480,
    connector,
    connectorId: "injected",
    connectionGeneration: 1,
    deploymentIdentity: "deployment-1",
    deploymentGeneration: 1,
  };
  const manager = createWalletOperationManager(
    () => identity,
    async (captured) => {
      if (identity?.connector !== captured.connector) throw new Error("Connector changed.");
    },
  );
  return {
    manager,
    connector,
    get identity() { return identity; },
    set identity(next: WalletOperationIdentity<typeof connector> | undefined) { identity = next; },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("wallet operation identity binding", function () {
  it("locks synchronously and freezes the exact plan before any wallet request", function () {
    const { manager } = fixture();
    const operation = manager.begin("swap", { amount: "12", path: [accountA, accountB] });
    const source = [{ id: "swap", step: "transaction", request: { address: target, value: 3n } }] as const;
    const plan = operation.bindPlan(source);

    assert.equal(manager.isBusy(), true);
    assert.equal(Object.isFrozen(plan[0]), true);
    assert.equal(Object.isFrozen(plan[0].request), true);
    assert.throws(() => manager.begin("faucet", { token: target }), /Another wallet operation/);
    assert.throws(() => operation.bindPlan(source), /already bound/);
    assert.throws(() => operation.assertPlannedWrite({ id: "other", step: "transaction", request: {} }), /immutable plan/);
    operation.assertPlannedWrite(plan[0]);
  });

  it("invalidates A-to-B-to-A account changes through a monotonic generation", function () {
    const state = fixture();
    const operation = state.manager.begin("swap", { amount: "1" });
    state.identity = { ...state.identity!, account: accountB, connectionGeneration: 2 };
    state.manager.invalidate("account changed to B");
    state.identity = { ...state.identity!, account: accountA, connectionGeneration: 3 };
    state.manager.invalidate("account changed back to A");

    assert.throws(() => operation.assertCurrentSync(), /identity changed/);
    assert.equal(operation.getState()?.invalidated, true);
    assert.equal(operation.getState()?.busy, false);
  });

  it("rejects account, chain, connector, and deployment mismatches", function () {
    const changes: Array<(identity: WalletOperationIdentity<object>) => WalletOperationIdentity<object>> = [
      (identity) => ({ ...identity, account: accountB }),
      (identity) => ({ ...identity, chainId: 1 }),
      (identity) => ({ ...identity, connector: { uid: "connector-2" } }),
      (identity) => ({ ...identity, connectorId: "other" }),
      (identity) => ({ ...identity, connectionGeneration: 2 }),
      (identity) => ({ ...identity, deploymentIdentity: "deployment-2" }),
      (identity) => ({ ...identity, deploymentGeneration: 2 }),
    ];
    for (const change of changes) {
      const state = fixture();
      const operation = state.manager.begin("liquidity-add", { amount: "1" });
      state.identity = change(state.identity!) as WalletOperationIdentity<typeof state.connector>;
      assert.throws(() => operation.assertCurrentSync(), /identity changed/);
      state.manager.invalidate("release altered fixture");
      assert.equal(state.manager.isBusy(), false);
    }
  });

  it("stops after invalidation during simulation and never dispatches", async function () {
    const state = fixture();
    const operation = state.manager.begin("faucet", { token: target });
    const plan = operation.bindPlan([{
      id: "faucet",
      step: "transaction" as const,
      request: { address: target },
    }]);
    const started = deferred<void>();
    const finishSimulation = deferred<void>();
    let dispatches = 0;
    const pending = executeBoundWalletWrite(operation, plan[0]!, {
      authorize: async () => ({ target }),
      acquireClient: async () => ({ connector: state.connector }),
      simulate: async () => {
        started.resolve();
        await finishSimulation.promise;
      },
      dispatch: async () => {
        dispatches++;
        return hash;
      },
    });

    await started.promise;
    state.manager.invalidate("chain changed during simulation");
    finishSimulation.resolve();
    await assert.rejects(pending, /identity changed/);
    assert.equal(dispatches, 0);
    assert.equal(state.manager.isBusy(), false);
    assert.equal(operation.getState()?.phase, "invalidated-before-submission");
  });

  it("tracks late submission after invalidation and unlocks only after the captured receipt", async function () {
    const state = fixture();
    const operation = state.manager.begin("liquidity-remove", { percent: 50 });
    const plan = operation.bindPlan([{
      id: "remove",
      step: "transaction" as const,
      request: { address: target },
    }]);
    const dispatchStarted = deferred<void>();
    const finishDispatch = deferred<Hash>();
    const pending = executeBoundWalletWrite(operation, plan[0]!, {
      authorize: async () => ({ target }),
      acquireClient: async () => ({ connector: state.connector }),
      simulate: async () => undefined,
      dispatch: async () => {
        dispatchStarted.resolve();
        return finishDispatch.promise;
      },
    });

    await dispatchStarted.promise;
    state.manager.invalidate("account changed while the wallet was open");
    finishDispatch.resolve(hash);
    assert.equal(await pending, hash);
    assert.equal(operation.getState()?.phase, "invalidated-after-submission");
    assert.equal(operation.getState()?.transactionHash, hash);
    assert.equal(state.manager.isBusy(), true);
    assert.throws(() => operation.assertCurrentSync(), /identity changed/);
    operation.recordReceipt(hash, "success");
    assert.equal(operation.getState()?.phase, "invalidated-after-submission");
    assert.equal(operation.getState()?.receiptStatus, "success");
    assert.equal(state.manager.isBusy(), false);
  });

  it("does not continue from an approved stage after the wallet identity changes", async function () {
    const state = fixture();
    const operation = state.manager.begin("liquidity-add", { amount: "5" });
    const plan = operation.bindPlan([
      { id: "approval", step: "approval" as const, request: { address: target } },
      { id: "add", step: "transaction" as const, request: { address: target } },
    ]);
    let dispatches = 0;
    await executeBoundWalletWrite(operation, plan[0]!, {
      authorize: async () => ({ target }),
      acquireClient: async () => ({ connector: state.connector }),
      simulate: async () => undefined,
      dispatch: async () => {
        dispatches++;
        return hash;
      },
    });
    operation.recordReceipt(hash, "success");
    state.manager.invalidate("wallet changed after approval");
    await assert.rejects(executeBoundWalletWrite(operation, plan[1]!, {
      authorize: async () => ({ target }),
      acquireClient: async () => ({ connector: state.connector }),
      simulate: async () => undefined,
      dispatch: async () => {
        dispatches++;
        return hash;
      },
    }), /identity changed/);

    assert.equal(dispatches, 1);
    assert.equal(state.manager.isBusy(), false);
    operation.markFailed(new Error("No further write was authorized."));
    assert.equal(operation.getState()?.phase, "invalidated-after-submission");
  });

  it("records a known wallet rejection and releases the operation lock", async function () {
    const state = fixture();
    const operation = state.manager.begin("swap", { amount: "1" });
    const plan = operation.bindPlan([{
      id: "swap",
      step: "transaction" as const,
      request: { address: target },
    }]);
    await assert.rejects(executeBoundWalletWrite(operation, plan[0]!, {
      authorize: async () => ({ target }),
      acquireClient: async () => ({ connector: state.connector }),
      simulate: async () => undefined,
      dispatch: async () => { throw Object.assign(new Error("User rejected"), { code: 4001 }); },
    }), /User rejected/);

    assert.equal(operation.getState()?.phase, "rejected");
    assert.equal(operation.getState()?.transactionHash, undefined);
    assert.equal(state.manager.isBusy(), false);
  });

  it("keeps a known hash locked while its receipt is unknown and resolves it only on a receipt", function () {
    const state = fixture();
    const operation = state.manager.begin("swap", { amount: "1" });
    operation.bindPlan([{ id: "swap", step: "transaction" as const, request: { address: target } }]);
    operation.markDispatched("transaction");
    operation.recordHash(hash, "transaction");
    operation.markReceiptUnknown(new Error("RPC timed out"));

    assert.equal(operation.getState()?.phase, "receipt-unknown");
    assert.equal(operation.getState()?.transactionHash, hash);
    assert.equal(state.manager.isBusy(), true);
    operation.recordReceipt(hash, "success");
    assert.equal(operation.getState()?.phase, "confirmed");
    assert.equal(state.manager.isBusy(), false);
  });

  it("preserves a validated successful receipt if a later refresh step fails", function () {
    const state = fixture();
    const operation = state.manager.begin("swap", { amount: "1" });
    operation.markDispatched("transaction");
    operation.recordHash(hash, "transaction");
    operation.recordReceipt(hash, "success");
    operation.markFailed(new Error("Updated balances are temporarily unavailable."));

    assert.equal(operation.getState()?.phase, "confirmed");
    assert.equal(operation.getState()?.receiptStatus, "success");
    assert.equal(state.manager.isBusy(), false);
    assert.equal(state.manager.begin("liquidity-add", { amount: "1" }).getState()?.busy, true);
  });

  it("accepts only same-intent repricing and rejects material replacements", function () {
    const expected = { from: accountA, to: target, input: "0x1234", value: 7n };
    const matching = { ...expected, input: "0x1234" };
    assert.equal(isMatchingRepricedTransaction("repriced", expected, matching), true);
    assert.equal(isMatchingRepricedTransaction("replaced", expected, matching), false);
    assert.equal(isMatchingRepricedTransaction("cancelled", expected, matching), false);
    assert.equal(isMatchingRepricedTransaction("repriced", expected, { ...matching, to: accountB }), false);
    assert.equal(isMatchingRepricedTransaction("repriced", expected, { ...matching, input: "0xabcd" }), false);
    assert.equal(isMatchingRepricedTransaction("repriced", expected, { ...matching, value: 8n }), false);
    assert.equal(isMatchingRepricedTransaction("repriced", expected, { ...matching, from: accountB }), false);
  });

  it("preserves cancellation and material-replacement outcomes after receipt reconciliation", function () {
    for (const outcome of ["replaced", "cancelled"] as const) {
      const state = fixture();
      const operation = state.manager.begin("swap", { amount: "1" });
      operation.bindPlan([{ id: "swap", step: "transaction" as const, request: { address: target } }]);
      operation.markDispatched("transaction");
      operation.recordHash(hash, "transaction");
      operation.recordReplacement(hash, outcome);
      operation.recordReceipt(hash, "success");
      operation.markFailed(new Error("Replacement did not match the authorized intent."));
      assert.equal(operation.getState()?.phase, outcome);
      assert.equal(state.manager.isBusy(), false);
    }
  });

  it("releases a successful liquidity deposit before a sequential deposit", function () {
    const state = fixture();
    const first = state.manager.begin("liquidity-add", { desiredA: "1", desiredB: "100" });
    first.markDispatched("approval");
    first.recordHash(hash, "approval");
    first.recordReceipt(hash, "success");
    assert.equal(state.manager.isBusy(), true);
    first.markDispatched("transaction");
    first.recordHash(`0x${"b".repeat(64)}` as Hash, "transaction");
    first.recordReceipt(`0x${"b".repeat(64)}` as Hash, "success");
    assert.equal(state.manager.isBusy(), true);
    first.complete();
    assert.equal(state.manager.isBusy(), false);

    const second = state.manager.begin("liquidity-add", { desiredA: "2", desiredB: "10" });
    assert.equal(second.getState()?.busy, true);
    second.markDispatched("transaction");
    second.complete();
    assert.equal(state.manager.isBusy(), false);
  });

  it("does not allow stale completion callbacks to release a newer operation", function () {
    const state = fixture();
    const first = state.manager.begin("liquidity-add", { desiredA: "1" });
    first.markDispatched("transaction");
    first.recordHash(hash, "transaction");
    first.complete();
    assert.equal(state.manager.isBusy(), false);

    const second = state.manager.begin("liquidity-add", { desiredA: "2" });
    first.recordReceipt(hash, "success");
    assert.equal(second.getState()?.busy, true);
    assert.equal(state.manager.isBusy(), true);
  });
});
