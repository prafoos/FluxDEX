import { validateDecimalInput, type DecimalInputValidation } from "./tokenPolicy";

export type BalanceStatus = "idle" | "loading" | "success" | "error";

export interface AmountEligibility {
  validation: DecimalInputValidation;
  empty: boolean;
  invalid: boolean;
  insufficientBalance: boolean;
  insufficientNativeGas: boolean;
  balanceUnavailable: boolean;
}

export function balanceStatus(status: string | undefined, balance: bigint | undefined, isLoading: boolean): BalanceStatus {
  if (balance !== undefined && status === "success") return "success";
  if (isLoading || status === "pending") return "loading";
  if (status === "error") return "error";
  return "idle";
}

export function amountEligibility(
  value: string,
  decimals: number,
  balance: bigint | undefined,
  status: BalanceStatus,
  nativeSpendable?: bigint,
  native: boolean = false,
): AmountEligibility {
  const validation = validateDecimalInput(value, decimals);
  const empty = validation.status === "empty" || validation.status === "intermediate" ||
    (validation.status === "valid" && validation.amount === 0n);
  const invalid = validation.status === "invalid";
  const balanceUnavailable = status !== "success" || balance === undefined ||
    (native && nativeSpendable === undefined);

  let insufficientBalance = false;
  let insufficientNativeGas = false;
  if (!empty && !invalid && validation.status === "valid" && balance !== undefined) {
    if (native) {
      if (validation.amount > balance) insufficientBalance = true;
      else if (nativeSpendable !== undefined && validation.amount > nativeSpendable) insufficientNativeGas = true;
    } else if (validation.amount > balance) {
      insufficientBalance = true;
    }
  }

  return { validation, empty, invalid, insufficientBalance, insufficientNativeGas, balanceUnavailable };
}
