const { execFile, fork } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const readline = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");
const { promisify, stripVTControlCharacters } = require("node:util");
const { frontendOrigin, localRpcUrl, startupTimeoutMs, probeFrontend, waitForFrontend, watchChild } = require("./frontendReadiness.cjs");

const exec = promisify(execFile);
const frontend = path.resolve(__dirname, "../../frontend");
const nextBin = require.resolve("next/dist/bin/next");
const minimumMemory = 2 * 1024 ** 3;
const mib = (bytes) => Math.round(bytes / 1024 ** 2);
const localBuildProfile = "qms-testnet-19480-smart-routing-production-v1";
const localBuildMarker = "fluxdex-local-qms-build.json";
const requiredProductionBuildFiles = [
  "BUILD_ID",
  "routes-manifest.json",
  "required-server-files.json",
  path.join("server", "app-paths-manifest.json"),
];

function productionBuildFingerprint() {
  const hash = crypto.createHash("sha256");
  hash.update(localBuildProfile);
  const ignoredDirectories = new Set([".next", ".git", "node_modules", ".turbo", ".vercel", "coverage"]);

  function addDirectory(directory, relativeDirectory) {
    const entries = fs.readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name === "tsconfig.tsbuildinfo") continue;
      const file = path.join(directory, entry.name);
      const relativePath = path.join(relativeDirectory, entry.name).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        if (!ignoredDirectories.has(entry.name)) addDirectory(file, relativePath);
      } else if (entry.isFile()) {
        hash.update(relativePath);
        hash.update("\0");
        hash.update(fs.readFileSync(file));
        hash.update("\0");
      }
    }
  }

  addDirectory(frontend, ".");
  for (const name of ["package.json", "package-lock.json"]) {
    const file = path.resolve(frontend, "..", name);
    if (fs.existsSync(file)) {
      hash.update(`../${name}\0`);
      hash.update(fs.readFileSync(file));
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}

function hasReusableProductionBuild(fingerprint) {
  const output = path.join(frontend, ".next");
  if (!requiredProductionBuildFiles.every((name) => fs.existsSync(path.join(output, name)))) return false;
  try {
    const buildId = fs.readFileSync(path.join(output, "BUILD_ID"), "utf8").trim();
    const marker = JSON.parse(fs.readFileSync(path.join(output, localBuildMarker), "utf8"));
    return marker.schemaVersion === 1 &&
      marker.profile === localBuildProfile &&
      marker.chainId === 19480 &&
      marker.smartRouting === true &&
      marker.buildId === buildId &&
      marker.fingerprint === fingerprint;
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return false;
    throw error;
  }
}

function recordProductionBuild(fingerprint) {
  const output = path.join(frontend, ".next");
  const buildId = fs.readFileSync(path.join(output, "BUILD_ID"), "utf8").trim();
  if (!buildId || !requiredProductionBuildFiles.every((name) => fs.existsSync(path.join(output, name)))) {
    throw new Error("Next.js did not produce the required QMS production build files.");
  }
  fs.writeFileSync(path.join(output, localBuildMarker), JSON.stringify({
    schemaVersion: 1,
    profile: localBuildProfile,
    chainId: 19480,
    smartRouting: true,
    buildId,
    fingerprint,
  }));
}

function portListening(hostname, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: hostname, port: Number(port) });
    function finish(value) {
      socket.destroy();
      resolve(value);
    }
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(750, () => finish(false));
  });
}

async function readWindowsTree(pid) {
  if (process.platform !== "win32") return [];
  const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Select-Object ProcessId,ParentProcessId,WorkingSetSize | ConvertTo-Json -Compress",
  ], { windowsHide: true, timeout: 6_000 });
  const processes = [].concat(JSON.parse(stdout.trim() || "[]"));
  const tree = processes.filter((item) => item.ProcessId === pid);
  for (const item of tree) {
    tree.push(...processes.filter((child) => child.ParentProcessId === item.ProcessId && child.ProcessId !== item.ProcessId));
  }
  return tree;
}

async function stopChild(child, closed, log) {
  if (child.connected) child.send("shutdown", () => {});
  if (await Promise.race([closed, delay(7_000, null, { ref: false })])) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  log(`Graceful shutdown timed out. Stopping owned Next.js PID ${child.pid}.`);
  if (process.platform === "win32") {
    await exec("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 5_000 });
  } else {
    process.kill(-child.pid, "SIGKILL");
  }
  if (!await Promise.race([closed, delay(5_000, null, { ref: false })])) throw new Error("Could not confirm Next.js exit.");
}

function nextEnvironment(operatorMode, qualificationDigest, liveMode) {
  const env = {
    ...process.env,
    NODE_ENV: liveMode ? "production" : "development",
    NEXT_PUBLIC_FLUXDEX_LOCAL_WALLET_TEST: operatorMode || qualificationDigest || liveMode ? "0" : "1",
    NEXT_TELEMETRY_DISABLED: "1",
    FORCE_COLOR: "0",
    FLUXDEX_BROWSER_OPERATOR: operatorMode ? "1" : "0",
    NEXT_PUBLIC_FLUXDEX_SMART_ROUTING: liveMode ? "1" : "0",
    FLUXDEX_LOCAL_QMS_SMART_ROUTING: liveMode ? "1" : "0",
  };
  delete env.FLUXDEX_QMS_QUALIFICATION_RECORD;
  delete env.FLUXDEX_QMS_QUALIFICATION_DIGEST;
  env.FLUXDEX_QMS_QUALIFICATION = qualificationDigest ? "1" : "0";
  if (operatorMode || qualificationDigest || liveMode) {
    delete env.NEXT_PUBLIC_FLUXDEX_LOCAL_RELEASE;
    delete env.NEXT_PUBLIC_FLUXDEX_LOCAL_ADMISSION;
    delete env.FLUXDEX_RELEASE_LOCAL_RPC;
    for (const key of Object.keys(env)) {
      if (/PRIVATE.?KEY|MNEMONIC|SEED.?PHRASE|DEPLOYER.?KEY/i.test(key) ||
          /^FLUXDEX_RELEASE_|^FLUXDEX_(PLAN|JOURNAL|RECORD|APPROVAL)_FILE$/.test(key)) delete env[key];
    }
    const dataRoot = env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share");
    env.FLUXDEX_OPERATOR_DATA_DIR = path.join(dataRoot, "FluxDEX", "browser-operator");
    if (qualificationDigest) {
      const records = fs.readdirSync(env.FLUXDEX_OPERATOR_DATA_DIR)
        .filter((name) => /^[a-f0-9]{64}\.record\.json$/.test(name))
        .map((name) => JSON.parse(fs.readFileSync(path.join(env.FLUXDEX_OPERATOR_DATA_DIR, name), "utf8")));
      const record = records.find((entry) => entry.digest === qualificationDigest && entry.environment === "qms-testnet");
      if (!record) throw new Error("The requested verified QMS qualification record is missing.");
      env.FLUXDEX_QMS_QUALIFICATION_RECORD = JSON.stringify(record);
      env.FLUXDEX_QMS_QUALIFICATION_DIGEST = qualificationDigest;
    }
  } else {
    delete env.FLUXDEX_BROWSER_OPERATOR;
    for (const [file, variable] of [
      ["FLUXDEX_RECORD_FILE", "NEXT_PUBLIC_FLUXDEX_LOCAL_RELEASE"],
      ["FLUXDEX_LOCAL_ADMISSION_FILE", "NEXT_PUBLIC_FLUXDEX_LOCAL_ADMISSION"],
    ]) {
      if (env[file]) env[variable] = fs.readFileSync(env[file], "utf8").replace(/^\uFEFF/, "");
    }
  }
  delete env.IS_TURBOPACK_TEST;
  delete env.TURBOPACK;
  return env;
}

async function probeOperator(origin) {
  const response = await fetch(`${origin}/operator`, {
    redirect: "manual",
    signal: AbortSignal.timeout(120_000),
  });
  const body = await response.text();
  if (response.status !== 200 || !body.includes("QMS Testnet 2 deployment")) {
    throw new Error(`The explicitly enabled operator route did not become ready (HTTP ${response.status}).`);
  }
  return Buffer.byteLength(body);
}

async function runProductionBuild(env, log, signal) {
  const child = fork(__filename, ["--next-child", "build"], {
    cwd: frontend, env, silent: true, detached: process.platform !== "win32", execArgv: [],
  });
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, processSignal) => resolve({ code, processSignal }));
  });
  let rejectAbort;
  const aborted = new Promise((_, reject) => { rejectAbort = reject; });
  let abortReason;
  const abort = (reason) => {
    if (abortReason) return;
    abortReason = reason;
    rejectAbort(reason);
  };
  const onAbort = () => abort(signal.reason instanceof Error ? signal.reason : new Error("Production build interrupted."));
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });

  let lastProgress = performance.now();
  for (const [name, stream] of [["stdout", child.stdout], ["stderr", child.stderr]]) {
    readline.createInterface({ input: stream, crlfDelay: Infinity }).on("line", (line) => {
      lastProgress = performance.now();
      log(`Next.js build ${name} | ${stripVTControlCharacters(line)}`);
    });
  }

  let samplePending;
  let previousTree = 0;
  let growthSamples = 0;
  const sampleMemory = () => {
    if (os.freemem() < minimumMemory) {
      abort(new Error("Available physical memory fell below 2 GiB during production build."));
    }
  };
  const sampleTree = () => {
    if (samplePending || !child.pid || process.platform !== "win32") return;
    samplePending = readWindowsTree(child.pid).then((tree) => {
      if (!tree.length) return;
      const root = Number(tree[0].WorkingSetSize);
      const workers = tree.slice(1).reduce((sum, item) => sum + Number(item.WorkingSetSize), 0);
      const total = root + workers;
      growthSamples = total > previousTree + 128 * 1024 ** 2 ? growthSamples + 1 : 0;
      previousTree = total;
      log(`Build memory: available ${mib(os.freemem())} MiB, Next CLI ${mib(root)} MiB, workers ${mib(workers)} MiB.`);
      if (growthSamples >= 3 && performance.now() - lastProgress > 90_000) {
        abort(new Error("Next.js build memory kept growing without recent progress."));
      }
    }).catch((error) => log(`Build process memory sample unavailable: ${error.message}`))
      .finally(() => { samplePending = undefined; });
  };
  const memoryTimer = setInterval(sampleMemory, 2_000);
  const treeTimer = setInterval(sampleTree, 10_000);
  const deadlineTimer = setTimeout(() => abort(new Error("300-second production build deadline exceeded.")), startupTimeoutMs);
  sampleMemory();
  sampleTree();

  try {
    const result = await Promise.race([closed, aborted]);
    if (result.code !== 0) throw new Error(`Next.js production build failed (code ${result.code}, signal ${result.processSignal ?? "none"}).`);
  } catch (error) {
    await stopChild(child, closed, log);
    throw error;
  } finally {
    clearInterval(memoryTimer);
    clearInterval(treeTimer);
    clearTimeout(deadlineTimer);
    signal.removeEventListener("abort", onAbort);
    await samplePending;
  }
  log("QMS Testnet 2 production build completed.");
}

async function main() {
  const args = process.argv.slice(2);
  const liveMode = args.includes("--live");
  const qualificationArgs = args.filter((arg) => /^--qualify=0x[0-9a-f]{64}$/.test(arg));
  const qualificationDigest = qualificationArgs[0]?.slice("--qualify=".length);
  if (args.some((arg) => arg !== "--check" && arg !== "--operator" && arg !== "--live" && !qualificationArgs.includes(arg)) ||
      qualificationArgs.length > 1 || args.filter((arg) => arg === "--live").length > 1 ||
      [liveMode, Boolean(qualificationDigest), args.includes("--operator")].filter(Boolean).length > 1 ||
      args.filter((arg) => arg === "--operator").length > 1 ||
      args.filter((arg) => arg === "--check").length > 1) {
    throw new Error("Usage: node contracts/scripts/startFrontend.cjs [--check] [--operator | --qualify=0xDIGEST | --live]");
  }
  const operatorMode = args.includes("--operator");
  const serverOrigin = liveMode ? "http://localhost:3000" : frontendOrigin;
  const { hostname, port } = new URL(serverOrigin);
  const isPortListening = () => portListening(hostname, Number(port));
  if (liveMode) {
    if (process.env.VERCEL || process.env.VERCEL_ENV) {
      throw new Error("Local QMS Smart Routing builds cannot run in a Vercel environment.");
    }
    const registry = JSON.parse(fs.readFileSync(path.join(frontend, "src/constants/deployment-registry.json"), "utf8"));
    if (!registry.active?.some((entry) => entry.chainId === 19480)) throw new Error("Explicit activation is required before starting live QMS mode.");
  }
  if (os.freemem() < minimumMemory) throw new Error("Need at least 2 GiB available physical memory to start Next.js.");
  if (await isPortListening()) throw new Error(`${serverOrigin} is already listening. No server was started.`);
  const env = nextEnvironment(operatorMode, qualificationDigest, liveMode);
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fluxdex-startup-")), "next.log");
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const log = (message) => {
    const line = `[${elapsed()} ms] ${message}`;
    fs.appendFileSync(logPath, line + "\n");
    console.log(line);
  };
  const stage = (letter, detail) => log(`Stage ${letter} — ${detail}`);
  const controller = new AbortController();
  const { signal } = controller;
  const stop = (reason) => controller.abort(new Error(reason));
  const onInterrupt = () => stop("Operator requested shutdown.");
  const onMessage = (message) => { if (message === "shutdown") onInterrupt(); };
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onInterrupt);
  if (process.connected) {
    process.on("message", onMessage);
    process.on("disconnect", onInterrupt);
    process.channel?.unref();
  }

  log(`Log: ${logPath}`);
  log(`Loopback frontend ${serverOrigin}; ${operatorMode || qualificationDigest || liveMode ? "QMS Testnet 2 RPC https://rpc.testnet.qms.finance" : `isolated wallet RPC ${localRpcUrl}`}; physical memory available ${mib(os.freemem())} MiB.`);
  if (liveMode) {
    const fingerprint = productionBuildFingerprint();
    if (hasReusableProductionBuild(fingerprint)) {
      log("Reusing the valid local QMS Smart Routing production build.");
    } else {
      log("The local QMS production build is missing or stale; compiling it once.");
      await runProductionBuild(env, log, signal);
      if (productionBuildFingerprint() !== fingerprint) {
        throw new Error("Frontend build inputs changed during production compilation; refusing to start a stale build.");
      }
      recordProductionBuild(fingerprint);
    }
    if (os.freemem() < minimumMemory) {
      throw new Error("Need at least 2 GiB available physical memory to start Next.js after the build.");
    }
  }
  const nextCommand = liveMode ? "start" : "dev";
  const child = fork(__filename, ["--next-child", nextCommand, "-H", hostname, "-p", String(port)], {
    cwd: frontend, env, silent: true, detached: process.platform !== "win32", execArgv: [],
  });
  child.once("spawn", () => stage("A", `Next.js process spawned (PID ${child.pid}).`));
  const closed = watchChild(child, controller);
  let ready = false;
  let startupComplete = false;
  let fatalErrors = 0;
  let lastProgress = performance.now();
  for (const [name, stream] of [["stdout", child.stdout], ["stderr", child.stderr]]) {
    readline.createInterface({ input: stream, crlfDelay: Infinity }).on("line", (raw) => {
      const line = stripVTControlCharacters(raw);
      log(`Next.js ${name} | ${line}`);
      if (/\bReady in\b|(?:Compiling|Compiled) \//.test(line)) lastProgress = performance.now();
      if (!ready && /\bReady in\b/.test(line)) {
        ready = true;
        stage("C", "Next.js reported Ready.");
      }
      if (/EADDRINUSE|FATAL ERROR|JavaScript heap out of memory/.test(line)) stop(`Next.js fatal startup error: ${line.trim()}`);
      if (/Failed to compile|Module not found:/.test(line) && ++fatalErrors >= 3) stop("Repeated compilation errors.");
    });
  }

  let minAvailable = os.freemem();
  let peakTree = 0;
  let previousTree = 0;
  let growthSamples = 0;
  let peakRoot = 0;
  let peakWorkers = 0;
  let samplePending;
  const sampleMemory = () => {
    minAvailable = Math.min(minAvailable, os.freemem());
    if (minAvailable < minimumMemory) stop("Available physical memory fell below 2 GiB.");
  };
  const sampleTree = () => {
    if (samplePending || !child.pid || process.platform !== "win32") return;
    samplePending = readWindowsTree(child.pid).then((tree) => {
      if (!tree.length) return;
      const root = Number(tree[0].WorkingSetSize);
      const workers = tree.slice(1).reduce((sum, item) => sum + Number(item.WorkingSetSize), 0);
      peakRoot = Math.max(peakRoot, root);
      peakWorkers = Math.max(peakWorkers, workers);
      peakTree = Math.max(peakTree, root + workers);
      growthSamples = root + workers > previousTree + 128 * 1024 ** 2 ? growthSamples + 1 : 0;
      previousTree = root + workers;
      log(`Memory: available ${mib(os.freemem())} MiB, Next CLI ${mib(root)} MiB, Node workers ${mib(workers)} MiB (${tree.slice(1).map((item) => item.ProcessId).join(", ")}).`);
      if (!startupComplete && growthSamples >= 3 && performance.now() - lastProgress > 90_000) stop("Next.js memory kept growing with no recent startup progress.");
    }).catch((error) => log(`Process memory sample unavailable: ${error.message}`)).finally(() => { samplePending = undefined; });
  };
  const memoryTimer = setInterval(sampleMemory, 2_000);
  const treeTimer = setInterval(sampleTree, 10_000);
  const deadline = started + startupTimeoutMs;
  const startupTimer = setTimeout(() => stop("300-second frontend startup deadline exceeded."), Math.max(0, deadline - performance.now()));
  sampleTree();

  try {
    let listening = false;
    while (!listening || !ready) {
      signal.throwIfAborted();
      if (!listening && await isPortListening()) {
        listening = true;
        stage("B", `TCP port ${port} is listening.`);
      }
      if (!listening || !ready) await delay(750, undefined, { signal });
    }
    await waitForFrontend({
      deadline, signal, origin: serverOrigin,
      onResponse: ({ status, bytes, durationMs }) => stage("D", `HTTP ${status}, ${bytes} body bytes, request ${durationMs} ms.`),
    });
    stage("E", operatorMode || qualificationDigest || liveMode
      ? "FluxDEX application shell matched in QMS Testnet 2 mode."
      : "FluxDEX application shell matched. Stage F requires separate local deployment and browser verification.");
    if (operatorMode) {
      const bytes = await probeOperator(serverOrigin);
      stage("F", `Loopback-only browser deployment operator returned HTTP 200 (${bytes} body bytes).`);
    }
    clearTimeout(startupTimer);
    const warm = await probeFrontend({ origin: serverOrigin, timeoutMs: 15_000, signal });
    startupComplete = true;
    log(`Warm request: HTTP ${warm.status}, ${warm.bytes} body bytes, ${warm.durationMs} ms.`);
    if (!args.includes("--check")) {
      log(operatorMode
        ? "Serving the loopback QMS Testnet 2 browser-wallet operator. No transaction has been sent. Press Ctrl+C to stop."
        : qualificationDigest ? "Serving loopback QMS qualification. Press Ctrl+C to stop."
          : liveMode ? "Serving the active QMS registry on loopback. Press Ctrl+C to stop."
          : "Serving local acceptance. Press Ctrl+C to stop.");
      if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      if (signal.reason?.message !== "Operator requested shutdown.") signal.throwIfAborted();
    }
  } catch (error) {
    const reason = signal.aborted ? signal.reason : error;
    log(`Stopping: ${reason.message}`);
    if (reason.message !== "Operator requested shutdown.") throw reason;
  } finally {
    clearTimeout(startupTimer);
    clearInterval(memoryTimer);
    clearInterval(treeTimer);
    process.off("message", onMessage);
    process.off("disconnect", onInterrupt);
    await stopChild(child, closed, log);
    log(await closed);
    await samplePending;
    sampleMemory();
    log(`Minimum available memory: ${mib(minAvailable)} MiB. Peak observed working sets: Next CLI ${mib(peakRoot)} MiB, workers ${mib(peakWorkers)} MiB, combined ${mib(peakTree)} MiB.`);
    const listening = await isPortListening();
    log(`Cleanup: port ${port} ${listening ? "still listening" : "released"}. Log retained at ${logPath}.`);
    if (listening) throw new Error("Frontend port did not close after shutdown.");
  }
}

if (process.argv[2] === "--next-child") {
  const shutdown = () => process.emit("SIGTERM");
  process.on("message", (message) => { if (message === "shutdown") shutdown(); });
  process.on("disconnect", shutdown);
  process.argv.splice(1, 2, nextBin);
  require(nextBin);
} else {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
