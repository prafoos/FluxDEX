import { activeDeployment } from "./activeDeployment";
import { assetAddress, sameToken } from "./tokenPolicy";
import { deploymentTokens } from "./assetRegistry";
import type { Token } from "../types";

const addresses = activeDeployment?.addresses;
export const tokens = deploymentTokens(addresses);

export { sameToken };
export const routerAddress = assetAddress(addresses?.DEXRouter);
export const factoryAddress = assetAddress(addresses?.DEXFactory);

export function poolAsset(token?: Token) {
  if (!token) return undefined;
  const supported = tokens.find((asset) => sameToken(asset, token));
  if (supported?.decimals !== token.decimals) return undefined;
  return supported?.native ? assetAddress(addresses?.WQMS) : supported?.address;
}
