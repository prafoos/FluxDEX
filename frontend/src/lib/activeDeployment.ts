import historical from "../constants/contracts.json";
import registry from "../constants/deployment-registry.json";
import { configForRecord } from "./deployment";
import { qmsIdentity, selectActive } from "./deploymentRecord";
import { localRelease, localReleaseInvalid, localWalletAcceptance, qmsQualification, qmsQualificationEnabled } from "./walletEnvironment";

export const historicalAddresses = Object.values(historical.addresses);

let registryInvalid = localReleaseInvalid || (qmsQualificationEnabled && !qmsQualification);

function getDeployment() {
  try {
    if (localWalletAcceptance) return localRelease && {
      ...configForRecord(localRelease, historicalAddresses),
      localAdmission: process.env.NEXT_PUBLIC_FLUXDEX_LOCAL_ADMISSION,
    };
    if (qmsQualificationEnabled) return qmsQualification && configForRecord(qmsQualification.record, historicalAddresses);
    const record = selectActive(registry, qmsIdentity, "qms-testnet", historicalAddresses);
    return record && configForRecord(record, historicalAddresses);
  } catch {
    registryInvalid = true;
    // Invalid release configuration must stay unavailable instead of using the legacy record.
    return undefined;
  }
}

export const activeDeployment = getDeployment();
export { registryInvalid };
