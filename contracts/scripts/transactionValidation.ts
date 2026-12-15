type RequestIdentity = {
  from: string;
  to: string | null;
  chainId: number;
  nonce: number;
  data: string;
  value: string;
  gas: string;
};

type ApprovedRequest = RequestIdentity & (
  { type: "legacy"; gasPrice: string } |
  { type: "eip1559"; maxFeePerGas: string; maxPriorityFeePerGas: string }
);

type ObservedTransaction = {
  hash: string;
  from: string;
  to: string | null;
  chainId?: number;
  nonce: number;
  input: string;
  value: bigint;
  type: string;
  v?: bigint;
  gas: bigint;
  gasPrice?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
};

export function transactionMismatchDetails(
  expectedHash: string,
  request: ApprovedRequest,
  transaction: ObservedTransaction,
) {
  const mismatches: string[] = [];
  const compare = (field: string, expected: string | number | bigint | null, actual: string | number | bigint | null) => {
    if (expected !== actual) mismatches.push(`${field}: expected ${expected}, got ${actual}`);
  };
  const replayProtectedChain = transaction.type === "legacy" && transaction.v !== undefined && transaction.v >= 35n
    ? (transaction.v - 35n) / 2n
    : undefined;
  const observedChainId = transaction.chainId === undefined ? replayProtectedChain : BigInt(transaction.chainId);

  compare("transaction hash", expectedHash, transaction.hash);
  compare("sender", request.from.toLowerCase(), transaction.from.toLowerCase());
  compare("recipient", request.to, transaction.to);
  compare("nonce", request.nonce, transaction.nonce);
  compare("value", BigInt(request.value), transaction.value);
  if (request.data.toLowerCase() !== transaction.input.toLowerCase()) mismatches.push("creation data differs");
  compare("type", request.type, transaction.type);
  compare("chain ID", BigInt(request.chainId), observedChainId ?? null);
  compare("gas limit", BigInt(request.gas), transaction.gas);
  if (request.type === "legacy") {
    compare("gas price", BigInt(request.gasPrice), transaction.gasPrice ?? null);
  } else {
    compare("maximum fee per gas", BigInt(request.maxFeePerGas), transaction.maxFeePerGas ?? null);
    compare("priority fee per gas", BigInt(request.maxPriorityFeePerGas), transaction.maxPriorityFeePerGas ?? null);
  }
  return mismatches;
}
