import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { BrowserDeploymentOperator } from "@/components/BrowserDeploymentOperator";

export const dynamic = "force-dynamic";

export default async function OperatorPage() {
  if (process.env.NODE_ENV !== "development" ||
      process.env.FLUXDEX_BROWSER_OPERATOR !== "1" ||
      process.env.NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST === "1" ||
      (await headers()).get("host") !== "127.0.0.1:3027") {
    notFound();
  }
  return <BrowserDeploymentOperator />;
}
