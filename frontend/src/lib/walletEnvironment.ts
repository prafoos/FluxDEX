import { qmsIdentity, selectActive, parseDeploymentRecord } from "./deploymentRecord";

export const localWalletAcceptance = (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test") &&
  process.env.NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST === "1";
export const localRpcUrl = "http://127.0.0.1:8545";

export function selectLocalRelease(serialized: string) {
  const record = parseDeploymentRecord(JSON.parse(serialized));
  if (record.environment !== "local") throw new Error("Expected an isolated local release.");
  const { chainId, genesisHash } = record.network;
  const selected = selectActive({
    schemaVersion: 1, historical: [], records: [record],
    active: [{ chainId, genesisHash, deploymentId: record.deploymentId }],
  }, { chainId, genesisHash }, "local");
  if (!selected) throw new Error("No verified local release was selected.");
  return selected;
}

const serialized = localWalletAcceptance ? process.env.NEXT_PUBLIC_FLUXDEX_LOCAL_RELEASE : undefined;
function loadLocalRelease() {
  try {
    return serialized ? selectLocalRelease(serialized) : undefined;
  } catch {
    return undefined;
  }
}
export const localRelease = loadLocalRelease();
export const localReleaseInvalid = Boolean(serialized && !localRelease);
export const walletNetwork = localWalletAcceptance
  ? { chainId: 31337, genesisHash: localRelease?.network.genesisHash }
  : qmsIdentity;
const localQmsProductionRouting = process.env.NODE_ENV === "production" &&
  process.env.NEXT_PUBLIC_FLUXDEX_LOCAL_QMS_SMART_ROUTING === "1";
const qmsProductionRouting = process.env.NODE_ENV === "production" &&
  process.env.NEXT_PUBLIC_FLUXDEX_QMS_PRODUCTION_SMART_ROUTING === "1";
export const smartRoutingEnabled = process.env.NEXT_PUBLIC_FLUXDEX_SMART_ROUTING === "1" &&
  ((process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test") ||
    localQmsProductionRouting || qmsProductionRouting);

const qualificationRecord = process.env.NEXT_PUBLIC_FLUXDEX_QMS_QUALIFICATION;
const qualificationDigest = process.env.NEXT_PUBLIC_FLUXDEX_QMS_QUALIFICATION_DIGEST;

export const qmsQualificationEnabled = process.env.NODE_ENV === "development" && Boolean(qualificationDigest);

function loadQmsQualification() {
  if (!qmsQualificationEnabled || localWalletAcceptance || !qualificationRecord) return undefined;
  try {
    const record = parseDeploymentRecord(JSON.parse(qualificationRecord));
    const account = record.contracts[0].deployer;
    if (record.environment !== "qms-testnet" || record.status !== "verified" || record.digest !== qualificationDigest ||
        record.network.chainId !== qmsIdentity.chainId || record.network.genesisHash !== qmsIdentity.genesisHash ||
        record.confirmation.kind !== "finalized" || record.externalAdmission ||
        record.contracts.some((contract) => contract.deployer !== account)) return undefined;
    return { record, account };
  } catch {
    return undefined;
  }
}

export const qmsQualification = loadQmsQualification();
export function isQualificationOrigin() {
  return typeof window !== "undefined" && window.location.origin === "http://127.0.0.1:3027";
}
