import type { Address } from "viem";
import type { Token } from "../types";
import { qmsIdentity } from "./deploymentRecord";
import { assetAddress, assetPolicy, assetRoles, nativeQms, sameToken } from "./tokenPolicy";
import type { Ready } from "./deployment";
import { fundedCounterparts, type PoolEntry } from "./poolDirectory";

export const assetRegistryVersion = 2;
export const nativeFaucetUrl = "https://faucet.testnet.qms.finance/";

import { externalAssets } from "./externalAssets";
export { externalAssets, externalEvidenceBlock, externalAcquisitionUrl } from "./externalAssets";

export function deploymentTokens(contracts?: Partial<Record<keyof Ready["contracts"], string>>, external: Ready["externalAssets"] = []): Token[] {
  return [nativeQms, ...assetRoles.flatMap((role) => {
    const address = assetAddress(contracts?.[role]);
    return address ? [{ ...assetPolicy[role], address }] : [];
  }), ...(contracts ? external : [])];
}

export function assetIdentity(token: Token, network: Pick<Ready, "chainId" | "genesisHash"> = qmsIdentity) {
  const address = token.native ? "native" : assetAddress(token.address)?.toLowerCase();
  return address ? `${network.chainId}:${network.genesisHash.toLowerCase()}:${address}` : undefined;
}

export function canPair(left: Token, right: Token, wrapper?: Address) {
  if (sameToken(left, right)) return false;
  const a = left.native ? wrapper : assetAddress(left.address);
  const b = right.native ? wrapper : assetAddress(right.address);
  return Boolean(a && b && a.toLowerCase() !== b.toLowerCase());
}

export function chooseCounterpart(assets: readonly Token[], counterpart: Token, wrapper?: Address, funded: readonly Address[] = [], selected?: Token) {
  const matches = assets.filter((asset) => canPair(asset, counterpart, wrapper));
  return matches.find((asset) => selected && sameToken(asset, selected)) ?? matches.find((asset) => {
    const address = asset.native ? wrapper : asset.address;
    return address && funded.some((fundedAddress) => fundedAddress.toLowerCase() === address.toLowerCase());
  }) ?? matches[0];
}

export function acquisitionRoute(deployment: Ready | undefined, pools: readonly PoolEntry[], address?: Address) {
  if (!deployment || !address) return undefined;
  const assets = deploymentTokens(deployment.contracts, deployment.externalAssets);
  const to = assets.find((asset) => asset.address?.toLowerCase() === address.toLowerCase());
  const funded = fundedCounterparts(pools, address);
  const from = assets.find((asset) => to && canPair(asset, to, deployment.contracts.WQMS) &&
    funded.some((counterpart) => counterpart.toLowerCase() === (asset.native ? deployment.contracts.WQMS : asset.address)?.toLowerCase()));
  return from && to ? { from, to } : undefined;
}

export function acquisitionDirectory(deployment?: Ready) {
  const network = deployment ? { chainId: deployment.chainId, genesisHash: deployment.genesisHash } : qmsIdentity;
  return [
    { id: "QMS", ...nativeQms, identity: assetIdentity(nativeQms, network), network,
      source: "qms-network", trust: "native-network", issuance: "native", eligible: Boolean(deployment),
      method: "native", href: nativeFaucetUrl } as const,
    ...assetRoles.map((role) => {
      const token = { ...assetPolicy[role], address: deployment?.contracts[role] };
      return {
        id: role, ...token, identity: assetIdentity(token, network), network,
        source: "fluxdex-release" as const, trust: role === "WQMS" ? "canonical-wrapper" : "fixed-supply-mock", runtimeHash: deployment?.runtimeHashes[role],
        deploymentId: deployment?.deploymentId, eligible: Boolean(deployment),
        issuance: role === "WQMS" ? "native-backed" as const : "fixed-inventory" as const,
        method: role === "WQMS" ? "wrapper" as const : "claim" as const,
      };
    }),
    ...(deployment?.externalAssets ?? []).flatMap((asset) => "localFixture" in asset ? [{
      id: `local:${asset.address}`, ...asset, network, identity: assetIdentity(asset, network),
      source: "local-fixture", trust: "local-fixture", eligible: true, method: "fixture",
    } as const] : []),
    ...externalAssets.map((asset) => ({
      id: `external:${asset.address}`, ...asset, identity: assetIdentity(asset, qmsIdentity),
      network: qmsIdentity, source: "qwap" as const, trust: "external-testnet" as const,
      admission: asset.admissionStatus === "admission-rejected" ? "rejected"
        : deployment?.externalAssets?.some((token) => token.address === asset.address) ? "approved"
        : "compatibility-verified",
      eligible: asset.swapEligible && asset.liquidityEligible &&
        Boolean(deployment?.externalAssets?.some((token) => token.address === asset.address)),
      method: "external" as const,
    })),
  ];
}
