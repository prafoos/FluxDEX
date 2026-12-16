"use client";

import { getAccount, getConnections, getConnectorClient, getPublicClient, watchAccount, watchConnections } from "@wagmi/core";
import { useQueryClient } from "@tanstack/react-query";
import { encodeFunctionData, isAddress, keccak256, numberToHex, parseEther, toBytes, type Address, type Abi, type ContractFunctionParameters, type Hash } from "viem";
import { sendTransaction } from "viem/actions";
import { createContext, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { useAccount, useConfig, usePublicClient, type Connector } from "wagmi";
import { erc20Abi, pairAbi, routerAbi } from "@/constants/abis";
import { qmsTestnet } from "@/constants/chain";
import { localTestnet } from "@/lib/wagmi";
import { activeDeployment } from "@/lib/activeDeployment";
import { isQualificationOrigin, localWalletAcceptance, qmsQualification, qmsQualificationEnabled, walletNetwork } from "@/lib/walletEnvironment";
import {
  bounded, createDeploymentVerifier, createWriteGuard, sameAddress,
  type WriteScope,
} from "@/lib/deployment";
import {
  createWalletOperationManager, executeBoundWalletWrite, isMatchingRepricedTransaction,
  type PlannedWrite, type WalletOperationIdentity, type WalletOperationSession,
} from "@/lib/walletOperation";
import { persistTransactionHistory } from "@/lib/transactionHistory";
import { assertRouterSettlement, assertSubmittedIntent } from "@/lib/routerReceipt";

export type GuardedContractWrite = (ContractFunctionParameters<typeof routerAbi, "payable"> & { value: bigint }) |
  ((ContractFunctionParameters<typeof routerAbi, "nonpayable"> |
    ContractFunctionParameters<typeof erc20Abi | typeof pairAbi, "nonpayable">) & { value?: never });

type ContractWrite = GuardedContractWrite;
type OperationWrite = PlannedWrite<GuardedContractWrite>;

const network = walletNetwork;
const deploymentManifest = activeDeployment;
const selectedChain = localWalletAcceptance ? localTestnet : qmsTestnet;
const deploymentIdentity = keccak256(toBytes(JSON.stringify({ network, activeDeployment: deploymentManifest ?? null })));

function requestData(request: ContractWrite) {
  return {
    to: request.address,
    data: encodeFunctionData<Abi, string>({
      abi: request.abi,
      functionName: request.functionName,
      args: request.args,
    }),
    value: "value" in request && typeof request.value === "bigint" ? request.value : 0n,
  };
}

function qualificationWallet(account?: string) {
  return !qmsQualificationEnabled || Boolean(isQualificationOrigin() && qmsQualification &&
    account?.toLowerCase() === qmsQualification.account.toLowerCase());
}

function assertQualificationIntent(account: string, scope: WriteScope, request: ContractWrite) {
  if (!qmsQualificationEnabled) return;
  if (!qualificationWallet(account) || !deploymentManifest?.addresses) throw new Error("Connect the qualification wallet.");
  const { WQMS, TestUSDC, TestUSDT } = deploymentManifest.addresses;
  const tokens = scope.mode === "faucet" ? [scope.token] : scope.tokens;
  if (tokens.some((token) => ![WQMS, TestUSDC, TestUSDT].some((builtIn) => builtIn && sameAddress(token, builtIn)))) {
    throw new Error("Only the verified qualification assets are permitted.");
  }
  const maxToken = parseEther("100");
  const maxNative = parseEther("0.01");
  const args: readonly unknown[] = request.args ?? [];
  const value = requestData(request).value;
  const bound = (amount: unknown, max: bigint) => typeof amount === "bigint" && amount > 0n && amount <= max;
  const recipient = (index: number) => typeof args[index] === "string" && sameAddress(args[index], account);
  let permitted = false;
  switch (request.functionName) {
    case "faucet": permitted = scope.mode === "faucet" && args.length === 0; break;
    case "approve": permitted = bound(args[1], sameAddress(request.address, WQMS ?? "") ? maxNative : maxToken); break;
    case "addLiquidity": permitted = recipient(6) && bound(args[2], sameAddress(String(args[0]), WQMS ?? "") ? maxNative : maxToken) &&
      bound(args[3], sameAddress(String(args[1]), WQMS ?? "") ? maxNative : maxToken); break;
    case "addLiquidityQMS": permitted = recipient(4) && bound(value, maxNative) && bound(args[1], maxToken); break;
    case "swapExactQMSForTokens": permitted = recipient(2) && bound(value, parseEther("0.001")); break;
    case "swapExactTokensForQMS":
    case "swapExactTokensForTokens": permitted = recipient(3) &&
      bound(args[0], scope.mode === "swap" && sameAddress(scope.tokens[0], WQMS ?? "") ? parseEther("0.001") : parseEther("1")); break;
    case "removeLiquidity": permitted = recipient(5) && bound(args[2], maxToken); break;
    case "removeLiquidityQMS": permitted = recipient(4) && bound(args[1], maxToken); break;
  }
  if (!permitted || (value !== 0n && request.functionName !== "addLiquidityQMS" && request.functionName !== "swapExactQMSForTokens")) {
    const limit = scope.mode === "swap" ? "Use at most 1 test token or 0.001 QMS/WQMS per swap."
      : scope.mode === "add" ? "Use at most 100 of each test token and 0.01 QMS/WQMS per deposit."
      : scope.mode === "remove" ? "Use at most 100 LP tokens per withdrawal." : "Review the faucet request.";
    throw new Error(limit + " The qualification recipient must be the connected deployment wallet.");
  }
}

function queryAddresses(value: unknown, output: Set<string>) {
  if (typeof value === "string" && /^0x[\da-f]{40}$/i.test(value)) {
    output.add(value.toLowerCase());
  } else if (Array.isArray(value)) {
    value.forEach((item) => queryAddresses(item, output));
  }
}

function connectionSignature(connections: ReturnType<typeof getConnections>): string {
  return connections.map(({ connector, accounts, chainId }) =>
    `${connector.id}:${connector.uid}:${chainId}:${accounts.map((account) => account.toLowerCase()).join(",")}`,
  ).sort().join("|");
}

function useDeploymentService() {
  const config = useConfig();
  const client = usePublicClient({ chainId: network.chainId });
  const queryClient = useQueryClient();
  return useMemo(() => {
    let connectionGeneration = 0;
    let identityRevision = 0;
    const identityListeners = new Set<() => void>();
    const verifier = createDeploymentVerifier(client, network, deploymentManifest);
    const makeCacheScope = () => `${deploymentIdentity}:${connectionGeneration}:${verifier.epoch()}`;
    let currentCacheScope = makeCacheScope();
    const publishIdentityChange = () => {
      const nextScope = makeCacheScope();
      if (nextScope === currentCacheScope) return;
      const oldScope = currentCacheScope;
      currentCacheScope = nextScope;
      identityRevision++;
      void queryClient.cancelQueries({
        predicate(query) {
          const parameters = query.queryKey[1];
          return Boolean(parameters && typeof parameters === "object" &&
            "scopeKey" in parameters && parameters.scopeKey === oldScope);
        },
      });
      identityListeners.forEach((listener) => listener());
    };

    const readIdentity = (): WalletOperationIdentity<Connector> | undefined => {
      const wallet = getAccount(config);
      const verified = verifier.snapshot();
      if (wallet.status !== "connected" || !wallet.address || !wallet.connector ||
          !qualificationWallet(wallet.address) || wallet.chainId !== network.chainId || verified.status !== "ready" ||
          !verifier.current(verified) || getPublicClient(config, { chainId: network.chainId })?.uid !== client?.uid) {
        return undefined;
      }
      return {
        account: wallet.address,
        chainId: wallet.chainId,
        connector: wallet.connector,
        connectorId: wallet.connector.uid,
        connectionGeneration,
        deploymentIdentity: makeCacheScope(),
        deploymentGeneration: verifier.epoch(),
      };
    };

    const assertExternalIdentity = async (identity: WalletOperationIdentity<Connector>) => {
      const current = readIdentity();
      if (!current || current.account.toLowerCase() !== identity.account.toLowerCase() ||
          current.chainId !== identity.chainId || current.connector !== identity.connector ||
          current.connectorId !== identity.connectorId ||
          current.connectionGeneration !== identity.connectionGeneration ||
          current.deploymentIdentity !== identity.deploymentIdentity ||
          current.deploymentGeneration !== identity.deploymentGeneration) {
        throw new Error("Wallet or deployment identity changed. Review the action before continuing.");
      }
      const [chainId, accounts] = await Promise.all([
        identity.connector.getChainId(),
        identity.connector.getAccounts(),
      ]);
      const after = readIdentity();
      if (!after || chainId !== identity.chainId || !accounts[0] ||
          accounts[0].toLowerCase() !== identity.account.toLowerCase() ||
          after.connectionGeneration !== identity.connectionGeneration ||
          after.connector !== identity.connector ||
          getPublicClient(config, { chainId: network.chainId })?.uid !== client?.uid) {
        throw new Error("Wallet account, connector, network, or deployment changed. Review the action again.");
      }
    };

    const operations = createWalletOperationManager<Connector>(readIdentity, assertExternalIdentity);
    const guard = createWriteGuard(
      verifier,
      client,
      (identity: WalletOperationIdentity<Connector>) => assertExternalIdentity(identity),
    );
    const reconciliations = new Map<string, () => Promise<void>>();
    const reconciling = new Set<string>();

    const invalidateOperationQueries = async (
      identity: WalletOperationIdentity<Connector>,
      request: ContractWrite,
      additionalAddresses: readonly string[],
    ) => {
      const touched = new Set<string>([request.address.toLowerCase(), identity.account.toLowerCase()]);
      additionalAddresses.forEach((address) => touched.add(address.toLowerCase()));
      queryAddresses(request.args, touched);
      await queryClient.invalidateQueries({
        predicate(query) {
          const [kind, rawParameters] = query.queryKey;
          if (!rawParameters || typeof rawParameters !== "object") return false;
          const parameters = rawParameters as Record<string, unknown>;
          if (parameters.chainId !== identity.chainId ||
              parameters.scopeKey !== identity.deploymentIdentity) return false;
          if (kind === "balance") {
            return typeof parameters.address === "string" &&
              parameters.address.toLowerCase() === identity.account.toLowerCase();
          }
          if (kind === "poolDirectory") return typeof parameters.address === "string" && touched.has(parameters.address.toLowerCase());
          function touchesContract(value: unknown) {
            if (!value || typeof value !== "object") return false;
            const request = value as Record<string, unknown>;
            const addresses = new Set<string>();
            queryAddresses(request.address, addresses);
            queryAddresses(request.args, addresses);
            return [...addresses].some((item) => touched.has(item));
          }
          if (kind === "readContracts") {
            return Array.isArray(parameters.contracts) && parameters.contracts.some(touchesContract);
          }
          return kind === "readContract" && touchesContract(parameters);
        },
      });
    };

    async function waitForReceipt(
      operation: WalletOperationSession<Connector>,
      hash: Hash,
      write: OperationWrite,
      additionalAddresses: readonly string[] = [],
    ) {
      if (!client) throw new Error("The verified QMS receipt client is unavailable.");
      const expected = requestData(write.request);
      let receiptValidated = false;
      try {
        const original = await client.getTransaction({ hash });
        assertSubmittedIntent(original, { ...expected, account: operation.identity.account });
        persistTransactionHistory({
          hash,
          account: operation.identity.account,
          chainId: operation.identity.chainId,
          deploymentIdentity: operation.identity.deploymentIdentity,
          operationType: operation.getState()?.type ?? "swap",
          status: "pending",
          submittedAt: Date.now(),
          intent: operation.intent,
        });
        let replacementOutcome: "accepted" | "replaced" | "cancelled" | undefined;
        let receiptHash = hash;
        const receipt = await client.waitForTransactionReceipt({
          hash,
          replacement: {
            from: operation.identity.account,
            nonce: original.nonce,
            to: expected.to,
            input: expected.data,
            value: expected.value,
          },
          onReplaced({ reason, transaction }) {
            const matches = isMatchingRepricedTransaction(reason, {
              from: operation.identity.account,
              to: expected.to,
              input: expected.data,
              value: expected.value,
            }, transaction);
            replacementOutcome = reason === "cancelled" ? "cancelled" : matches ? "accepted" : "replaced";
            receiptHash = transaction.hash;
            operation.recordReplacement(transaction.hash, replacementOutcome);
          },
          timeout: 180_000,
        });
        const differentIntent = replacementOutcome === "cancelled" || replacementOutcome === "replaced";
        if (receipt.transactionHash.toLowerCase() !== receiptHash.toLowerCase() ||
            !sameAddress(receipt.from, operation.identity.account) ||
            (!differentIntent && (!receipt.to || !sameAddress(receipt.to, expected.to)))) {
          throw new Error("The receipt does not match the submitted transaction.");
        }
        const deploymentRouter = deploymentManifest?.addresses?.DEXRouter;
        const routerWrite = write.step === "transaction" && deploymentRouter &&
          sameAddress(write.request.address, deploymentRouter);
        if (routerWrite) {
          const blockNumber = numberToHex(receipt.blockNumber);
          const canonical = await bounded(() => client.request({
            method: "eth_getBlockByNumber", params: [blockNumber, false],
          }, { dedupe: false, retryCount: 0 }));
          if (canonical?.number !== blockNumber || canonical.hash !== receipt.blockHash) {
            throw new Error("The transaction receipt block could not be confirmed as canonical.");
          }
        }
        if (routerWrite && receipt.status === "success" && !differentIntent) {
          const operationType = operation.getState()?.type;
          if (operationType === "swap" || operationType === "liquidity-remove") {
            const pair = operation.intent.pair;
            const recipient = operation.intent.recipient;
            const wrapper = deploymentManifest?.addresses?.WQMS;
            if (typeof pair !== "string" || !isAddress(pair) ||
                typeof recipient !== "string" || !isAddress(recipient) ||
                !wrapper || !isAddress(wrapper)) {
              throw new Error("The reviewed pair, recipient, or verified WQMS address is missing.");
            }
            assertRouterSettlement(receipt, {
              ...expected, account: operation.identity.account, recipient,
              router: expected.to, pair, wrapper,
              route: typeof operation.intent.route === "object" && Array.isArray(operation.intent.route)
                ? operation.intent.route as Address[] : undefined,
              pairs: typeof operation.intent.pairs === "object" && Array.isArray(operation.intent.pairs)
                ? operation.intent.pairs as Address[] : undefined,
              intermediateOutputs: typeof operation.intent.intermediateOutputs === "object" &&
                Array.isArray(operation.intent.intermediateOutputs)
                ? (operation.intent.intermediateOutputs as string[]).map((output) => BigInt(output))
                : undefined,
            });
          }
        }
        persistTransactionHistory({
          hash: receipt.transactionHash,
          account: operation.identity.account,
          chainId: operation.identity.chainId,
          deploymentIdentity: operation.identity.deploymentIdentity,
          operationType: operation.getState()?.type ?? "swap",
          status: receipt.status,
          submittedAt: Date.now(),
          confirmedAt: Date.now(),
          blockNumber: receipt.blockNumber.toString(),
          blockHash: receipt.blockHash,
          intent: operation.intent,
        });
        receiptValidated = true;
        try {
          if (receipt.status === "success") {
            const verified = await verifier.check(receipt);
            await invalidateOperationQueries(operation.identity, write.request, additionalAddresses);
            if (verified.status !== "ready" && !differentIntent) {
              throw new Error("Transaction confirmed. Updated balances or reserves are temporarily unavailable.");
            }
          }
        } finally {
          operation.recordReceipt(receipt.transactionHash, receipt.status);
          reconciliations.delete(operation.id);
        }
        if (differentIntent) {
          throw new Error("A different transaction replaced this request. No further writes were submitted.");
        }
        if (receipt.status !== "success") throw new Error("The transaction reverted on-chain.");
        return receipt;
      } catch (error) {
        if (!receiptValidated) {
          operation.markReceiptUnknown(error);
          reconciliations.set(operation.id, async () => {
            await waitForReceipt(operation, hash, write, additionalAddresses);
          });
          throw new Error("Receipt status is unknown. Do not retry; recheck the original transaction.");
        }
        reconciliations.delete(operation.id);
        throw error;
      }
    }

    let verifierEpoch = verifier.epoch();
    const refresh = () => {
      const wallet = getAccount(config);
      if (wallet.isConnected && wallet.chainId !== network.chainId) {
        verifier.invalidate({ status: "wrong-network", detail: "Connected wallet is on a different chain." });
        return;
      }
      return verifier.check();
    };
    const identityChanged = (reason: string) => {
      connectionGeneration++;
      publishIdentityChange();
      operations.invalidate(reason);
      verifier.invalidate();
      refresh();
    };

    return {
      verifier,
      operations,
      guard,
      refresh,
      deploymentIdentity,
      cacheScope: makeCacheScope,
      identityRevision: () => identityRevision,
      subscribeIdentity(listener: () => void) {
        identityListeners.add(listener);
        return () => { identityListeners.delete(listener); };
      },
      begin: operations.begin,
      waitForReceipt,
      reconcile: async () => {
        const state = operations.getSnapshot();
        const retry = state && reconciliations.get(state.id);
        if (!retry) throw new Error("There is no known transaction hash to reconcile. Check the original wallet activity; do not retry.");
        if (reconciling.has(state.id)) throw new Error("Receipt reconciliation is already in progress.");
        reconciling.add(state.id);
        try {
          await retry();
        } finally {
          reconciling.delete(state.id);
        }
      },
      generation: () => connectionGeneration,
      start() {
        const stopAccount = watchAccount(config, {
          onChange(next, old) {
            if (next.address?.toLowerCase() === old.address?.toLowerCase() &&
                next.chainId === old.chainId && next.connector === old.connector && next.status === old.status) return;
            identityChanged("Wallet account, chain, connector, or connection status changed.");
          },
        });
        let lastConnections = connectionSignature(getConnections(config));
        const stopConnections = watchConnections(config, {
          onChange(connections) {
            const next = connectionSignature(connections);
            if (next === lastConnections) return;
            lastConnections = next;
            identityChanged("Wallet connection set changed.");
          },
        });
        const refreshLeadMs = 10_000;
        let retryCount = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const schedule = () => {
          clearTimeout(timer);
          if (document.visibilityState === "hidden") return;
          const state = verifier.snapshot();
          if (state.status === "ready") {
            retryCount = 0;
            timer = setTimeout(refresh, Math.max(0, state.expiresAt - Date.now() - refreshLeadMs));
          } else if (state.status === "expired") {
            void refresh();
          } else if (state.status === "rpc-unavailable" && retryCount < 2) {
            timer = setTimeout(() => {
              retryCount++;
              void refresh();
            }, 2_000 * (retryCount + 1));
          }
        };
        const onFocus = () => {
          if (document.visibilityState === "hidden") return;
          const state = verifier.snapshot();
          if (state.status === "ready" && state.expiresAt - Date.now() > refreshLeadMs) schedule();
          else if (state.status === "expired" || state.status === "rpc-unavailable" || state.status === "ready") {
            if (timer && state.status === "rpc-unavailable" && retryCount < 2) return;
            retryCount = 0;
            void refresh();
          }
        };
        window.addEventListener("focus", onFocus);
        document.addEventListener("visibilitychange", onFocus);
        const stopVerifier = verifier.subscribe(() => {
          schedule();
          const nextEpoch = verifier.epoch();
          if (nextEpoch === verifierEpoch) return;
          verifierEpoch = nextEpoch;
          publishIdentityChange();
          operations.invalidate("Deployment verification identity changed.");
        });
        refresh();
        return () => {
          stopAccount();
          stopConnections();
          stopVerifier();
          clearTimeout(timer);
          window.removeEventListener("focus", onFocus);
          document.removeEventListener("visibilitychange", onFocus);
          connectionGeneration++;
          publishIdentityChange();
          operations.invalidate("Deployment provider was reset.");
          verifier.invalidate();
        };
      },
    };
  }, [client, config, queryClient]);
}

const DeploymentContext = createContext<ReturnType<typeof useDeploymentService> | null>(null);

export function DeploymentProvider({ children }: { children: ReactNode }) {
  const service = useDeploymentService();
  useEffect(() => service.start(), [service]);
  return <DeploymentContext.Provider value={service}>{children}</DeploymentContext.Provider>;
}

function useService() {
  const service = useContext(DeploymentContext);
  if (!service) throw new Error("DeploymentProvider is required.");
  return service;
}

export function useDeployment() {
  const service = useService();
  const state = useSyncExternalStore(service.verifier.subscribe, service.verifier.snapshot, service.verifier.snapshot);
  const operation = useSyncExternalStore(service.operations.subscribe, service.operations.getSnapshot, service.operations.getSnapshot);
  useSyncExternalStore(service.subscribeIdentity, service.identityRevision, service.identityRevision);
  const { status, chainId, address } = useAccount();
  const ready = state.status === "ready" && service.verifier.current(state);
  return {
    state,
    lastVerified: service.verifier.lastVerified(),
    ready,
    canWrite: ready && status === "connected" && chainId === network.chainId && qualificationWallet(address),
    deploymentIdentity: service.deploymentIdentity,
    cacheScopeKey: service.cacheScope(),
    operation,
    operationBusy: operation?.busy ?? false,
    reconcile: service.reconcile,
    recheck: service.refresh,
  };
}

export function useGuardedWrite() {
  const service = useService();
  const config = useConfig();

  function clientFor(identity: WalletOperationIdentity<Connector>) {
    const client = getPublicClient(config, { chainId: identity.chainId });
    if (!client) throw new Error("The verified QMS simulation client is unavailable.");
    return client;
  }

  return {
    begin: service.begin,
    execute(operation: WalletOperationSession<Connector>, scope: WriteScope, write: OperationWrite) {
      return executeBoundWalletWrite(operation, write, {
        authorize: async () => {
          const bind = service.guard(operation.identity, scope);
          return bind(write.request, async (verified) => {
            return verified;
          });
        },
        acquireClient: async () => {
          const walletClient = await getConnectorClient(config, {
            chainId: selectedChain.id,
            connector: operation.identity.connector,
            account: operation.identity.account,
          });
          if (walletClient.account.address.toLowerCase() !== operation.identity.account.toLowerCase()) {
            throw new Error("The wallet client does not match the captured account and chain.");
          }
          return walletClient;
        },
        simulate: async (verified) => {
          const publicClient = getPublicClient(config, { chainId: selectedChain.id });
          if (!publicClient || publicClient.uid !== clientFor(operation.identity).uid) {
            throw new Error("The verified QMS simulation client changed.");
          }
          const data = encodeFunctionData<Abi, string>({
            abi: verified.abi,
            functionName: verified.functionName,
            args: verified.args,
          });
          const value = "value" in verified && typeof verified.value === "bigint" ? verified.value : 0n;
          await publicClient.call({
            account: operation.identity.account,
            to: verified.address,
            data,
            value,
          });
        },
        dispatch: (walletClient, verified) => {
          const data = encodeFunctionData<Abi, string>({
            abi: verified.abi,
            functionName: verified.functionName,
            args: verified.args,
          });
          const value = "value" in verified && typeof verified.value === "bigint" ? verified.value : 0n;
          return sendTransaction(walletClient, {
            account: operation.identity.account,
            chain: selectedChain,
            to: verified.address,
            data,
            value,
          });
        },
      });
    },
    waitForReceipt: service.waitForReceipt,
  };
}
