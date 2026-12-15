import { encodeFunctionData, isAddress, parseEventLogs, type Address, type Hex, type TransactionReceipt } from "viem";
import { erc20Abi } from "../constants/abis";

export function confirmFaucetClaim(receipt: TransactionReceipt, token: Address, recipient: Address, amount: bigint) {
  if (receipt.status !== "success") throw new Error("The faucet claim transaction reverted.");
  const transfers = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs, strict: true });
  if (!transfers.some(({ address, args }) =>
    address.toLowerCase() === token.toLowerCase() &&
    args.from.toLowerCase() === token.toLowerCase() &&
    args.to.toLowerCase() === recipient.toLowerCase() &&
    args.value === amount)) {
    throw new Error("The receipt did not confirm the expected test token claim.");
  }
}

export type FaucetClaimQuote = Readonly<{
  id: string;
  operationType: "faucet";
  chainId: number;
  genesisIdentity: string;
  deploymentIdentity: string;
  token: Address;
  tokenRole: "TestUSDC" | "TestUSDT";
  claimAmount: bigint;
  remainingInventory: bigint;
  faucetSupply: bigint;
  faucetAllocation: bigint;
  recipient: Address;
  nativeValue: 0n;
  blockNumber: bigint;
  blockHash: Hex;
  createdAt: number;
  expiresAt: number;
  calldata: Hex;
}>;

export function faucetWalletProjectId(value: string | undefined): string {
  const trimmed = value?.trim();
  return trimmed && trimmed !== "YOUR_PROJECT_ID" ? trimmed : "";
}

export function buildFaucetClaimQuote(input: {
  id: string;
  chainId: number;
  genesisIdentity: string;
  deploymentIdentity: string;
  token: Address;
  tokenRole: "TestUSDC" | "TestUSDT";
  claimAmount: bigint;
  remainingInventory: bigint;
  faucetSupply: bigint;
  faucetAllocation: bigint;
  recipient: Address;
  blockNumber: bigint;
  blockHash: Hex;
  now: number;
}): FaucetClaimQuote {
  if (!isAddress(input.token)) throw new Error("The verified faucet token address is invalid.");
  if (!isAddress(input.recipient)) throw new Error("The claim recipient is invalid.");
  if (input.claimAmount <= 0n || input.remainingInventory < input.claimAmount ||
      input.faucetAllocation > input.faucetSupply ||
      input.remainingInventory > input.faucetAllocation ||
      input.faucetAllocation % input.claimAmount !== 0n ||
      input.remainingInventory % input.claimAmount !== 0n) {
    throw new Error("The verified faucet state or issuance terms are invalid.");
  }
  const calldata = encodeFunctionData({ abi: erc20Abi, functionName: "faucet" });
  return Object.freeze({
    id: input.id,
    operationType: "faucet",
    chainId: input.chainId,
    genesisIdentity: input.genesisIdentity,
    deploymentIdentity: input.deploymentIdentity,
    token: input.token,
    tokenRole: input.tokenRole,
    claimAmount: input.claimAmount,
    remainingInventory: input.remainingInventory,
    faucetSupply: input.faucetSupply,
    faucetAllocation: input.faucetAllocation,
    recipient: input.recipient,
    nativeValue: 0n,
    blockNumber: input.blockNumber,
    blockHash: input.blockHash,
    createdAt: input.now,
    expiresAt: input.now + 60_000,
    calldata,
  });
}

export function validateFaucetClaimQuote(
  quote: FaucetClaimQuote,
  current: {
    chainId: number;
    genesisIdentity: string;
    deploymentIdentity: string;
    account: Address;
    now: number;
  },
) {
  if (quote.chainId !== current.chainId) throw new Error("The faucet claim chain changed.");
  if (quote.genesisIdentity !== current.genesisIdentity) throw new Error("The QMS genesis identity changed.");
  if (quote.deploymentIdentity !== current.deploymentIdentity) throw new Error("The faucet deployment changed.");
  if (quote.recipient.toLowerCase() !== current.account.toLowerCase()) throw new Error("The faucet recipient changed.");
  if (current.now >= quote.expiresAt) throw new Error("The faucet claim review expired.");
  if (quote.nativeValue !== 0n) throw new Error("A faucet claim must not send native QMS value.");
  const calldata = encodeFunctionData({ abi: erc20Abi, functionName: "faucet" });
  if (quote.calldata.toLowerCase() !== calldata.toLowerCase()) throw new Error("The faucet claim calldata changed.");
}
