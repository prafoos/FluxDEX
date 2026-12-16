import { formatUnits } from "viem";

export function formatTokenAmount(value: bigint, decimals: number, maximumFractionDigits = 6): string {
  const precision = Math.max(0, Math.min(decimals, maximumFractionDigits));
  const divisor = 10n ** BigInt(decimals - precision);
  const remainder = value % divisor;
  const rounded = value / divisor + (remainder * 2n >= divisor ? 1n : 0n);

  if (value > 0n && rounded === 0n) {
    return precision === 0 ? "<1" : `<0.${"0".repeat(precision - 1)}1`;
  }

  const display = formatUnits(rounded, precision);
  const compact = display.includes(".") ? display.replace(/0+$/, "").replace(/\.$/, "") : display;
  return remainder === 0n ? compact : `≈ ${compact}`;
}

export function formatDisplayNumber(value: number, maximumFractionDigits = 6): string {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  const precision = Math.max(0, maximumFractionDigits);
  const threshold = 10 ** -precision;
  const sign = value < 0 ? "-" : "";
  if (Math.abs(value) < threshold / 2) return `${sign}<${threshold.toFixed(precision)}`;
  return Number(value.toFixed(precision)).toLocaleString(undefined, { maximumFractionDigits: precision });
}

export function formatRatio(numerator: bigint, denominator: bigint, numeratorDecimals: number, denominatorDecimals: number, maximumFractionDigits = 6): string {
  if (numerator <= 0n || denominator <= 0n) return "—";
  const precision = Math.max(0, Math.min(18, maximumFractionDigits));
  const scale = 10n ** BigInt(precision);
  const dividend = numerator * (10n ** BigInt(denominatorDecimals)) * scale;
  const divisor = denominator * (10n ** BigInt(numeratorDecimals));
  let scaled = dividend / divisor;
  if ((dividend % divisor) * 2n >= divisor) scaled += 1n;
  if (scaled === 0n) return `<${(1 / (10 ** precision)).toFixed(precision)}`;
  const whole = scaled / scale;
  const fraction = scaled % scale;
  if (fraction === 0n) return whole.toString();
  const digits = fraction.toString().padStart(precision, "0").replace(/0+$/, "");
  return `${whole}.${digits}`;
}
