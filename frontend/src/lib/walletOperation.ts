import type { Address, Hash } from "viem";

export type OperationType = "swap" | "liquidity-add" | "liquidity-remove" | "faucet";
export type OperationStep = "approval" | "transaction";
export type OperationPhase =
  | "preparing"
  | "verifying"
  | "simulating"
  | "awaiting-approval-signature"
  | "approval-submitted"
  | "waiting-approval-receipt"
  | "awaiting-final-signature"
  | "transaction-submitted"
  | "waiting-receipt"
  | "confirmed"
  | "reverted"
  | "rejected"
  | "invalidated-before-submission"
  | "invalidated-after-submission"
  | "receipt-unknown"
  | "replaced"
  | "cancelled";

export type WalletOperationIdentity<ConnectorInstance extends object = object> = {
  account: Address;
  chainId: number;
  connector: ConnectorInstance;
  connectorId: string;
  connectionGeneration: number;
  deploymentIdentity: string;
  deploymentGeneration: number;
};

export type WalletOperationState = {
  id: string;
  generation: number;
  type: OperationType;
  account: Address;
  chainId: number;
  connectorId: string;
  deploymentIdentity: string;
  intent: Readonly<Record<string, unknown>>;
  phase: OperationPhase;
  busy: boolean;
  dispatched: boolean;
  invalidated: boolean;
  invalidationReason?: string;
  step?: OperationStep;
  transactionHash?: Hash;
  approvalHash?: Hash;
  replacementHash?: Hash;
  receiptStatus?: "success" | "reverted";
  error?: string;
};

export type PlannedWrite<Request> = {
  id: string;
  step: OperationStep;
  request: Request;
};

export type BoundWalletWrite<Request> = {
  id: string;
  step: OperationStep;
  request: Request;
};

export type WalletOperationSession<ConnectorInstance extends object = object> = {
  id: string;
  identity: Readonly<WalletOperationIdentity<ConnectorInstance>>;
  intent: Readonly<Record<string, unknown>>;
  assertCurrent: () => Promise<void>;
  assertCurrentSync: () => void;
  boundary: <T>(phase: OperationPhase, work: () => Promise<T>) => Promise<T>;
  setPhase: (phase: OperationPhase, step?: OperationStep) => void;
  bindPlan: <T extends readonly unknown[]>(plan: T) => Readonly<T>;
  assertPlannedWrite: (write: BoundWalletWrite<unknown>) => void;
  getState: () => WalletOperationState | undefined;
  markDispatched: (step: OperationStep) => void;
  recordHash: (hash: Hash, step: OperationStep) => void;
  recordReplacement: (hash: Hash, outcome: "accepted" | "replaced" | "cancelled") => void;
  recordReceipt: (hash: Hash, status: "success" | "reverted") => void;
  markRejected: (error: unknown) => void;
  markReceiptUnknown: (error: unknown) => void;
  markFailed: (error: unknown) => void;
  complete: () => void;
};

export class WalletOperationError extends Error {
  constructor(
    message: string,
    readonly code: "busy" | "invalidated" | "not-connected" | "unknown",
  ) {
    super(message);
    this.name = "WalletOperationError";
  }
}

function cloneAndFreeze<T>(value: T): T {
  if (Array.isArray(value)) return Object.freeze(value.map(cloneAndFreeze)) as T;
  if (value !== null && typeof value === "object") {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) copy[key] = cloneAndFreeze(item);
    return Object.freeze(copy) as T;
  }
  return value;
}

function sameIdentity<ConnectorInstance extends object>(
  left: WalletOperationIdentity<ConnectorInstance>,
  right: WalletOperationIdentity<ConnectorInstance>,
): boolean {
  return left.account.toLowerCase() === right.account.toLowerCase() &&
    left.chainId === right.chainId &&
    left.connector === right.connector &&
    left.connectorId === right.connectorId &&
    left.connectionGeneration === right.connectionGeneration &&
    left.deploymentIdentity === right.deploymentIdentity &&
    left.deploymentGeneration === right.deploymentGeneration;
}

function isUserRejection(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  return ("code" in error && error.code === 4001) ||
    ("name" in error && typeof error.name === "string" && /UserRejected|UserDenied/i.test(error.name));
}

export function createWalletOperationManager<ConnectorInstance extends object = object>(
  readIdentity: () => WalletOperationIdentity<ConnectorInstance> | undefined,
  assertExternalIdentity: (identity: WalletOperationIdentity<ConnectorInstance>) => Promise<void>,
) {
  let generation = 0;
  let active: { id: string; dispatched: boolean } | undefined;
  let snapshot: WalletOperationState | undefined;
  let sequence = 0;
  const listeners = new Set<() => void>();

  function publish(next: WalletOperationState) {
    snapshot = Object.freeze(next);
    listeners.forEach((listener) => listener());
  }

  function update(id: string, patch: Partial<WalletOperationState>) {
    if (snapshot?.id === id) publish({ ...snapshot, ...patch });
  }

  function release(id: string) {
    if (active?.id === id) {
      active = undefined;
      update(id, { busy: false });
    }
  }

  function invalidate(reason: string) {
    generation++;
    if (!active || snapshot?.id !== active.id) return;
    const current = active;
    update(current.id, {
      invalidated: true,
      invalidationReason: reason,
      phase: current.dispatched ? "invalidated-after-submission" : "invalidated-before-submission",
    });
    if (!current.dispatched || snapshot?.receiptStatus) release(current.id);
  }

  function begin<T extends Record<string, unknown>>(
    type: OperationType,
    intent: T,
  ): WalletOperationSession<ConnectorInstance> {
    if (active) {
      throw new WalletOperationError(
        "Another wallet operation is still pending. Resolve it before submitting another transaction.",
        "busy",
      );
    }

    const identity = readIdentity();
    if (!identity) {
      throw new WalletOperationError("Connect and verify a wallet before starting this operation.", "not-connected");
    }

    const id = `op-${++sequence}`;
    const operationGeneration = generation;
    const immutableIdentity = Object.freeze({ ...identity });
    const immutableIntent = cloneAndFreeze(intent);
    let immutablePlan: readonly unknown[] | undefined;
    active = { id, dispatched: false };
    publish({
      id,
      generation: operationGeneration,
      type,
      account: identity.account,
      chainId: identity.chainId,
      connectorId: identity.connectorId,
      deploymentIdentity: identity.deploymentIdentity,
      intent: immutableIntent,
      phase: "preparing",
      busy: true,
      dispatched: false,
      invalidated: false,
    });

    const assertCurrentSync = () => {
      const current = readIdentity();
      if (active?.id !== id || generation !== operationGeneration || !current ||
          !sameIdentity(immutableIdentity, current) || snapshot?.id !== id || snapshot.invalidated) {
        throw new WalletOperationError(
          "Wallet or deployment identity changed. Start a new operation after reviewing the action.",
          "invalidated",
        );
      }
    };

    const assertCurrent = async () => {
      assertCurrentSync();
      await assertExternalIdentity(immutableIdentity);
      assertCurrentSync();
    };

    const setPhase = (phase: OperationPhase, step?: OperationStep) => {
      if (snapshot?.id === id && !snapshot.invalidated) update(id, { phase, step, error: undefined });
    };

    return {
      id,
      identity: immutableIdentity,
      intent: immutableIntent,
      assertCurrent,
      assertCurrentSync,
      async boundary<T>(phase: OperationPhase, work: () => Promise<T>): Promise<T> {
        setPhase(phase);
        await assertCurrent();
        const value = await work();
        await assertCurrent();
        return value;
      },
      setPhase,
      bindPlan<T extends readonly unknown[]>(plan: T): Readonly<T> {
        if (immutablePlan) throw new Error("The operation transaction plan is already bound.");
        immutablePlan = cloneAndFreeze(plan);
        return immutablePlan as Readonly<T>;
      },
      assertPlannedWrite(write) {
        if (!immutablePlan || !immutablePlan.includes(write)) {
          throw new WalletOperationError("The write is not part of this operation's immutable plan.", "unknown");
        }
      },
      getState: () => snapshot?.id === id ? snapshot : undefined,
      markDispatched(step: OperationStep) {
        assertCurrentSync();
        if (!active || active.id !== id) {
          throw new WalletOperationError("Operation is no longer active.", "invalidated");
        }
        active.dispatched = true;
        update(id, {
          phase: step === "approval" ? "awaiting-approval-signature" : "awaiting-final-signature",
          step,
          dispatched: true,
          transactionHash: undefined,
          replacementHash: undefined,
          receiptStatus: undefined,
          error: undefined,
        });
      },
      recordHash(hash: Hash, step: OperationStep) {
        update(id, {
          phase: snapshot?.invalidated ? "invalidated-after-submission" :
            step === "approval" ? "waiting-approval-receipt" : "waiting-receipt",
          step,
          transactionHash: hash,
          approvalHash: step === "approval" ? hash : snapshot?.approvalHash,
          receiptStatus: undefined,
          error: undefined,
        });
      },
      recordReplacement(hash: Hash, outcome: "accepted" | "replaced" | "cancelled") {
        update(id, {
          phase: outcome === "accepted"
            ? (snapshot?.invalidated ? "invalidated-after-submission" : snapshot?.phase ?? "waiting-receipt")
            : outcome,
          replacementHash: hash,
        });
      },
      recordReceipt(hash: Hash, status: "success" | "reverted") {
        const wasUnknown = snapshot?.phase === "receipt-unknown";
        const replacementPhase = snapshot?.phase === "replaced" || snapshot?.phase === "cancelled";
        update(id, {
          phase: snapshot?.invalidated ? "invalidated-after-submission" : replacementPhase ? snapshot?.phase ?? "replaced" :
            status === "success" ? "confirmed" : "reverted",
          transactionHash: hash,
          approvalHash: snapshot?.step === "approval" ? hash : snapshot?.approvalHash,
          receiptStatus: status,
        });
        if (snapshot?.invalidated || replacementPhase || wasUnknown) release(id);
      },
      markRejected(error: unknown) {
        update(id, {
          phase: "rejected",
          error: isUserRejection(error) ? "The request was rejected in the wallet." :
            error instanceof Error ? error.message : "The wallet request was rejected.",
        });
        release(id);
      },
      markReceiptUnknown(error: unknown) {
        update(id, {
          phase: "receipt-unknown",
          receiptStatus: undefined,
          error: error instanceof Error ? error.message : "Transaction receipt status is unknown.",
        });
      },
      markFailed(error: unknown) {
        const invalidated = snapshot?.invalidated ?? false;
        const dispatched = snapshot?.dispatched ?? active?.dispatched ?? false;
        const replaced = snapshot?.phase === "replaced" || snapshot?.phase === "cancelled";
        const successfulReceipt = snapshot?.receiptStatus === "success";
        update(id, {
          phase: replaced ? snapshot?.phase ?? "replaced" : invalidated
            ? dispatched ? "invalidated-after-submission" : "invalidated-before-submission"
            : successfulReceipt ? "confirmed" : "reverted",
          error: error instanceof Error ? error.message : "The operation failed.",
        });
        if (!active?.dispatched || snapshot?.receiptStatus) release(id);
      },
      complete() {
        const dispatched = snapshot?.dispatched ?? active?.dispatched ?? false;
        if (snapshot?.invalidated) {
          update(id, { phase: dispatched ? "invalidated-after-submission" : "invalidated-before-submission" });
        } else {
          update(id, { phase: "confirmed", error: undefined });
        }
        release(id);
      },
    };
  }

  return {
    begin,
    invalidate,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,
    isBusy: () => active !== undefined,
  };
}

export async function executeBoundWalletWrite<Verified, Client>(
  operation: WalletOperationSession,
  write: BoundWalletWrite<unknown>,
  callbacks: {
    authorize: () => Promise<Verified>;
    acquireClient: () => Promise<Client>;
    simulate: (verified: Verified) => Promise<void>;
    dispatch: (client: Client, verified: Verified) => Promise<Hash>;
  },
): Promise<Hash> {
  operation.assertPlannedWrite(write);
  operation.setPhase("verifying", write.step);
  const verified = await operation.boundary("verifying", callbacks.authorize);
  const client = await operation.boundary("verifying", callbacks.acquireClient);
  operation.setPhase("simulating", write.step);
  await operation.boundary("simulating", () => callbacks.simulate(verified));
  operation.markDispatched(write.step);
  try {
    const hash = await callbacks.dispatch(client, verified);
    operation.recordHash(hash, write.step);
    return hash;
  } catch (error) {
    if (isUserRejection(error)) operation.markRejected(error);
    else operation.markReceiptUnknown(error);
    throw error;
  }
}

export function isMatchingRepricedTransaction(
  reason: "cancelled" | "replaced" | "repriced",
  expected: { from: string; to: string; input: string; value: bigint },
  replacement: { from: string; to?: string | null; input: string; value: bigint },
): boolean {
  return reason === "repriced" &&
    replacement.from.toLowerCase() === expected.from.toLowerCase() &&
    replacement.to?.toLowerCase() === expected.to.toLowerCase() &&
    replacement.input.toLowerCase() === expected.input.toLowerCase() &&
    replacement.value === expected.value;
}
