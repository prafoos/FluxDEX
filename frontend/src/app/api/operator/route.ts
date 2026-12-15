import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isAddress, type Address } from "viem";
import { NextResponse, type NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const execFileAsync = promisify(execFile);
const qmsOrigin = "http://127.0.0.1:3027";
const hashPattern = /^0x[0-9a-f]{64}$/;
const cancellationTokens = new Map<string, { digest: string; deployer: string; expiresAt: number }>();
let queue = Promise.resolve();

type StoredPlan = {
  digest: string;
  environment: string;
  network: { chainId: number; genesisHash: string };
  deployer: Address | null;
  expiresAt: number;
  originalPlanDigest?: string;
  routerRecovery?: unknown;
};

function enabled(request: NextRequest) {
  return process.env.NODE_ENV === "development" &&
    process.env.FLUXDEX_BROWSER_OPERATOR === "1" &&
    process.env.NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST !== "1" &&
    request.headers.get("host") === "127.0.0.1:3027" &&
    request.headers.get("origin") === qmsOrigin;
}

function dataDirectory() {
  const base = process.env.LOCALAPPDATA ?? path.join(os.homedir(), ".local", "share");
  const expected = path.resolve(base, "FluxDEX", "browser-operator");
  const configured = process.env.FLUXDEX_OPERATOR_DATA_DIR;
  if (configured && path.resolve(configured) !== expected) {
    throw new Error("The operator journal directory is not the expected per-user location.");
  }
  mkdirSync(expected, { recursive: true, mode: 0o700 });
  return expected;
}

function planPaths(directory: string, digest: string) {
  if (!hashPattern.test(digest)) throw new Error("Invalid deployment plan digest.");
  const key = digest.slice(2);
  return {
    plan: path.join(directory, `${key}.plan.json`),
    journal: path.join(directory, `${key}.journal.json`),
    record: path.join(directory, `${key}.record.json`),
    recovery: path.join(directory, `${key}.recovery.json`),
  };
}

function parsePlanFile(file: string, digest: string): StoredPlan {
  const plan = JSON.parse(readFileSync(file, "utf8")) as StoredPlan;
  if (plan.digest !== digest || plan.environment !== "qms-testnet" || plan.network.chainId !== 19480 ||
      plan.network.genesisHash !== "0xd6cc3645464c52b28689279443579352b41211474f0ed14b1fb9115b341cc8dc") {
    throw new Error("The stored plan is not bound to the verified QMS Testnet 2 identity.");
  }
  return plan;
}

function ensureNoPriorDeployment(directory: string) {
  for (const name of readdirSync(directory).filter((entry) => entry.endsWith(".plan.json"))) {
    const planFile = path.join(directory, name);
    const plan = JSON.parse(readFileSync(planFile, "utf8")) as StoredPlan;
    const paths = planPaths(directory, plan.digest);
    if (existsSync(paths.record)) throw new Error("A verified deployment record already exists; refusing a duplicate deployment plan.");
    if (existsSync(paths.journal)) {
      const journal = JSON.parse(readFileSync(paths.journal, "utf8")) as { entries?: unknown[] };
      if (!Array.isArray(journal.entries)) throw new Error("An existing deployment journal is malformed; stop for manual reconciliation.");
      if (journal.entries.length > 0) {
        throw new Error("An existing deployment journal must be reconciled or recorded before another plan is generated.");
      }
    }
    if (plan.expiresAt > Date.now()) throw new Error("An unexpired deployer-bound plan already exists.");
  }
}

function safeFailure(error: unknown) {
  const detail = error as Error & { stderr?: string; stdout?: string };
  const output = (detail.stderr || detail.stdout || detail.message || "Guarded release operation failed.")
    .trim().split(/\r?\n/).filter(Boolean);
  return (output[output.length - 1] ?? "Guarded release operation failed.")
    .replace(/0x[0-9a-f]{64}/gi, "[redacted hash]")
    .replace(/(private key|mnemonic|seed phrase|secret)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .slice(0, 400);
}

async function runRelease(
  stage: string,
  paths: Pick<ReturnType<typeof planPaths>, "plan" | "journal" | "record">,
  options: { deployer?: Address; approvalFile?: string; txHash?: string; continuationFile?: string } = {},
) {
  const root = path.resolve(process.cwd(), "..");
  const contracts = path.join(root, "contracts");
  const cli = path.join(root, "node_modules", "hardhat", "internal", "cli", "cli.js");
  const script = path.join(contracts, "scripts", "release.ts");
  if (!existsSync(cli) || !existsSync(script)) throw new Error("The installed guarded release runner is unavailable.");
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/PRIVATE.?KEY|MNEMONIC|SEED.?PHRASE|DEPLOYER.?KEY/i.test(key)) delete env[key];
  }
  Object.assign(env, {
    NODE_ENV: "development",
    NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST: "0",
    FLUXDEX_RELEASE_STAGE: stage,
    FLUXDEX_PLAN_FILE: paths.plan,
    FLUXDEX_JOURNAL_FILE: paths.journal,
    FLUXDEX_RECORD_FILE: paths.record,
  });
  delete env.FLUXDEX_RELEASE_LOCAL_RPC;
  delete env.NEXT_PUBLIC_FLUXDEX_LOCAL_RELEASE;
  delete env.NEXT_PUBLIC_FLUXDEX_LOCAL_ADMISSION;
  if (options.deployer) env.FLUXDEX_RELEASE_DEPLOYER = options.deployer;
  else delete env.FLUXDEX_RELEASE_DEPLOYER;
  if (options.approvalFile) env.FLUXDEX_APPROVAL_FILE = options.approvalFile;
  else delete env.FLUXDEX_APPROVAL_FILE;
  if (options.continuationFile) env.FLUXDEX_CONTINUATION_FILE = options.continuationFile;
  else delete env.FLUXDEX_CONTINUATION_FILE;
  if (options.txHash) env.FLUXDEX_CREATION_HASH = options.txHash;
  else delete env.FLUXDEX_CREATION_HASH;

  try {
    return await execFileAsync(process.execPath, [cli, "run", script, "--network", "hardhat", "--no-compile"], {
      cwd: contracts,
      env,
      windowsHide: true,
      timeout: 180_000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: "utf8",
    });
  } catch (error) {
    throw new Error(safeFailure(error));
  }
}

function readTrailingJson(output: string) {
  const start = output.lastIndexOf("\n{");
  const candidate = output.slice(start < 0 ? output.indexOf("{") : start + 1).trim();
  if (!candidate) throw new Error("The guarded release runner returned no transaction request.");
  return JSON.parse(candidate) as unknown;
}

function createApprovalFile(directory: string, digest: string, action = "deployment") {
  const file = path.join(directory, `approval-${randomUUID()}.json`);
  writeFileSync(file, JSON.stringify({ version: 1, action, digest }), { flag: "wx", mode: 0o600 });
  return file;
}

async function execute(request: NextRequest, body: Record<string, unknown>) {
  if (!enabled(request)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const directory = dataDirectory();
  const action = body.action;
  for (const [token, authorization] of cancellationTokens) {
    if (authorization.expiresAt <= Date.now()) cancellationTokens.delete(token);
  }

  if (action === "resume") {
    const rawAddress = body.account;
    if (typeof rawAddress !== "string" || !isAddress(rawAddress)) {
      return NextResponse.json({ error: "Connect the original public deployer account to resume." }, { status: 400 });
    }
    const candidates = readdirSync(directory)
      .filter((entry) => entry.endsWith(".plan.json"))
      .map((entry) => {
        const file = path.join(directory, entry);
        const plan = JSON.parse(readFileSync(file, "utf8")) as StoredPlan;
        const paths = planPaths(directory, plan.digest);
        const journal = existsSync(paths.journal)
          ? JSON.parse(readFileSync(paths.journal, "utf8")) as { entries?: unknown[] }
          : { entries: [] };
        const record = existsSync(paths.record) ? JSON.parse(readFileSync(paths.record, "utf8")) as unknown : undefined;
        return { plan, paths, journal, record };
      })
      .filter(({ plan, journal, record }) => plan.deployer?.toLowerCase() === rawAddress.toLowerCase() &&
        (Boolean(record) || Boolean(journal.entries?.length) || plan.expiresAt > Date.now()));
    const current = candidates.filter(({ plan }) =>
      !candidates.some((candidate) => candidate.plan.originalPlanDigest === plan.digest));
    if (current.length !== 1) {
      return NextResponse.json({ error: current.length ? "Multiple plans need manual reconciliation." : "No resumable plan exists for this account." }, { status: 404 });
    }
    const [{ plan, journal, record, paths }] = current;
    return NextResponse.json({
      plan,
      entry: journal.entries?.[journal.entries.length - 1] ?? null,
      hasStoredRecord: Boolean(record),
      entries: journal.entries ?? [],
      hasRecoveryApproval: existsSync(paths.recovery),
    });
  }

  if (action === "plan") {
    const rawAddress = body.account;
    if (typeof rawAddress !== "string" || !isAddress(rawAddress) || /^0x0{40}$/i.test(rawAddress)) {
      return NextResponse.json({ error: "Connect a valid public wallet account first." }, { status: 400 });
    }
    ensureNoPriorDeployment(directory);
    const draft = path.join(directory, `draft-${randomUUID()}.plan.json`);
    try {
      await runRelease("plan", { plan: draft, journal: draft.replace(".plan.json", ".journal.json"), record: draft.replace(".plan.json", ".record.json") }, {
        deployer: rawAddress.toLowerCase() as Address,
      });
      const plan = JSON.parse(readFileSync(draft, "utf8")) as StoredPlan;
      const paths = planPaths(directory, plan.digest);
      if (existsSync(paths.plan)) throw new Error("A plan with this digest already exists.");
      renameSync(draft, paths.plan);
      return NextResponse.json({ plan });
    } finally {
      if (existsSync(draft)) unlinkSync(draft);
    }
  }

  if (typeof body.digest !== "string" || !hashPattern.test(body.digest)) {
    return NextResponse.json({ error: "A valid plan digest is required." }, { status: 400 });
  }
  const paths = planPaths(directory, body.digest);
  if (!existsSync(paths.plan)) return NextResponse.json({ error: "The deployment plan is not available on this operator." }, { status: 404 });
  const plan = parsePlanFile(paths.plan, body.digest);

  if (action === "inspect-recovery" || action === "approve-recovery" || action === "continuation") {
    const account = body.account;
    if (typeof account !== "string" || !isAddress(account) || account.toLowerCase() !== plan.deployer || plan.routerRecovery) {
      throw new Error("Connect the original deployer and resume the submitted contract.");
    }
    const isRouter = Boolean(plan.originalPlanDigest);
    if (action === "inspect-recovery") {
      const result = await runRelease(isRouter ? "inspect-router" : action, paths);
      for (const [token, authorization] of cancellationTokens) {
        if (authorization.digest === plan.digest) cancellationTokens.delete(token);
      }
      return NextResponse.json({ recovery: readTrailingJson(result.stdout) });
    }
    if (action === "approve-recovery") {
      if (typeof body.recoveryDigest !== "string" || !hashPattern.test(body.recoveryDigest)) {
        throw new Error("Review and explicitly approve the WQMS recovery digest.");
      }
      const approvalFile = createApprovalFile(directory, body.recoveryDigest, "recovery");
      try {
        await runRelease(isRouter ? "approve-router" : action, { ...paths, record: paths.recovery }, { approvalFile });
      } finally {
        unlinkSync(approvalFile);
      }
      return NextResponse.json({ approved: true });
    }
    if (!existsSync(paths.recovery)) throw new Error("Approve the contract recovery before generating the remaining plan.");
    for (const name of readdirSync(directory).filter((entry) => entry.endsWith(".plan.json"))) {
      const stored = JSON.parse(readFileSync(path.join(directory, name), "utf8")) as StoredPlan;
      if (stored.originalPlanDigest !== plan.digest) continue;
      const prior = planPaths(directory, stored.digest);
      if (stored.expiresAt > Date.now() || existsSync(prior.record) ||
          (existsSync(prior.journal) && JSON.parse(readFileSync(prior.journal, "utf8")).entries.length)) {
        throw new Error("Resume the stored continuation plan before generating another one.");
      }
    }
    const draft = path.join(directory, "draft-" + randomUUID() + ".plan.json");
    try {
      await runRelease(isRouter ? "token-continuation" : action, { ...paths, record: paths.recovery }, {
        deployer: plan.deployer ?? undefined, continuationFile: draft,
      });
      const continuation = JSON.parse(readFileSync(draft, "utf8")) as StoredPlan;
      const destination = planPaths(directory, continuation.digest).plan;
      if (existsSync(destination)) throw new Error("This continuation plan already exists.");
      renameSync(draft, destination);
      return NextResponse.json({ plan: continuation });
    } finally {
      if (existsSync(draft)) unlinkSync(draft);
    }
  }

  if (action === "freeze") {
    const rawAddress = body.account;
    const token = body.cancelToken;
    const authorization = typeof token === "string" ? cancellationTokens.get(token) : undefined;
    if (typeof rawAddress !== "string" || rawAddress.toLowerCase() !== plan.deployer) {
      return NextResponse.json({ error: "Connect the original deployer to invalidate the token." }, { status: 409 });
    }
    const journal = existsSync(paths.journal)
      ? JSON.parse(readFileSync(paths.journal, "utf8")) as { entries: { tx?: string }[] } : undefined;
    const last = journal?.entries.at(-1);
    if (last?.tx && hashPattern.test(last.tx)) {
      for (const [key, pending] of cancellationTokens) {
        if (pending.digest === plan.digest) cancellationTokens.delete(key);
      }
      return NextResponse.json({ frozen: true, transactionHash: last.tx });
    }
    if (!authorization || authorization.digest !== plan.digest || authorization.deployer !== plan.deployer) {
      return NextResponse.json({ error: "The active pre-dispatch authorization could not be invalidated." }, { status: 409 });
    }
    cancellationTokens.delete(token as string);
    return NextResponse.json({ frozen: true });
  }

  if (action === "prepare" || action === "cancel") {
    const rawAddress = body.account;
    if (typeof rawAddress !== "string" || !isAddress(rawAddress) || !plan.deployer || !isAddress(plan.deployer) ||
        rawAddress.toLowerCase() !== plan.deployer ||
        (action === "cancel"
          ? body.confirmedNoTransaction !== true || typeof body.cancelToken !== "string"
          : body.confirmedNoTransaction === true)) {
      return NextResponse.json({ error: "The connected account or explicit request state does not match the plan." }, { status: 409 });
    }
    const approvalFile = createApprovalFile(directory, plan.digest);
    try {
      if (action === "cancel") {
        const authorization = cancellationTokens.get(body.cancelToken as string);
        if (!authorization || authorization.digest !== plan.digest ||
            authorization.deployer !== plan.deployer || authorization.expiresAt <= Date.now()) {
          return NextResponse.json({ error: "This page no longer has a live pre-dispatch cancellation token. Reconcile the original transaction instead." }, { status: 409 });
        }
      }
      const result = await runRelease(action === "prepare" ? "request" : "cancel", paths, {
        deployer: plan.deployer,
        approvalFile,
      });
      if (action === "prepare") {
        const cancelToken = randomUUID();
        cancellationTokens.set(cancelToken, {
          digest: plan.digest,
          deployer: plan.deployer,
          expiresAt: Date.now() + 30 * 60_000,
        });
        return NextResponse.json({ request: readTrailingJson(result.stdout), cancelToken });
      }
      cancellationTokens.delete(body.cancelToken as string);
      const journal = JSON.parse(readFileSync(paths.journal, "utf8")) as { entries: unknown[] };
      return NextResponse.json({ cancelled: true, entry: journal.entries[journal.entries.length - 1] ?? null });
    } finally {
      if (existsSync(approvalFile)) unlinkSync(approvalFile);
    }
  }

  if (action === "reconcile" || action === "submitted") {
    if (typeof body.txHash !== "string" || !hashPattern.test(body.txHash)) {
      return NextResponse.json({ error: "Supply the original deployment transaction hash; never retry the transaction." }, { status: 400 });
    }
    for (const [token, authorization] of cancellationTokens) {
      if (authorization.digest === plan.digest) cancellationTokens.delete(token);
    }
    await runRelease(action, paths, { txHash: body.txHash });
    if (!existsSync(paths.journal)) throw new Error("The deployment journal was not written.");
    const journal = JSON.parse(readFileSync(paths.journal, "utf8")) as { entries: unknown[] };
    return NextResponse.json({ entry: journal.entries[journal.entries.length - 1] ?? null, entries: journal.entries });
  }

  if (action === "record") {
    if (!existsSync(paths.journal)) return NextResponse.json({ error: "No deployment journal exists." }, { status: 409 });
    const stored = existsSync(paths.record);
    const verificationRecord = stored
      ? path.join(directory, `verify-${randomUUID()}.record.json`)
      : paths.record;
    try {
      await runRelease("record", { ...paths, record: verificationRecord });
      const verified = JSON.parse(readFileSync(verificationRecord, "utf8")) as { digest?: string };
      if (stored) {
        const previous = JSON.parse(readFileSync(paths.record, "utf8")) as { digest?: string };
        if (verified.digest !== previous.digest) {
          throw new Error("Fresh chain verification differs from the persisted deployment record.");
        }
      }
      return NextResponse.json({ record: JSON.parse(readFileSync(verificationRecord, "utf8")) as unknown });
    } finally {
      if (stored && existsSync(verificationRecord)) unlinkSync(verificationRecord);
    }
  }

  return NextResponse.json({ error: "Unsupported operator action." }, { status: 400 });
}

async function withQueue<T>(work: () => Promise<T>): Promise<T> {
  const previous = queue;
  let release = () => {};
  queue = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    return await work();
  } finally {
    release();
  }
}

export async function POST(request: NextRequest) {
  if (!enabled(request)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  if (declaredLength > 8_192) return NextResponse.json({ error: "Request is too large." }, { status: 413 });
  try {
    const text = await request.text();
    if (Buffer.byteLength(text) > 8_192) return NextResponse.json({ error: "Request is too large." }, { status: 413 });
    const body = JSON.parse(text) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid operator request." }, { status: 400 });
    }
    return await withQueue(() => execute(request, body as Record<string, unknown>));
  } catch (error) {
    return NextResponse.json({ error: safeFailure(error) }, { status: 409 });
  }
}
