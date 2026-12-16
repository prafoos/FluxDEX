export function errorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "shortMessage" in error) {
    const message = (error as { shortMessage?: unknown }).shortMessage;
    if (typeof message === "string") {
      if (/user rejected|user denied/i.test(message)) return "Transaction was rejected in your wallet.";
      return message;
    }
  }
  if (error instanceof Error) {
    if (/user rejected|user denied/i.test(error.message)) return "Transaction was rejected in your wallet.";
    return error.message;
  }
  return "The transaction could not be completed. Please check your wallet and network.";
}

export function errorToastMessage(message: string): string {
  const detail = message.trim();
  if (/user rejected|user denied|rejected in your wallet|transaction was rejected/i.test(detail)) {
    return "Transaction cancelled";
  }
  if (/rpc|network|connection|verification|unavailable|timed out/i.test(detail)) {
    return detail ? `Connection unavailable: ${detail}` : "Connection unavailable";
  }
  return detail || "Transaction failed";
}
