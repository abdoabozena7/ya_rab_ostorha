import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { build } from "esbuild";
import { classifyVisionHoldoutBrake, resolveVisionBrakeSupport, stageVisionHoldout } from "./metro-vision-holdout-browser.mjs";
import { metroVisionIdentity } from "./verify-metro-audit-models.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const proofRoot = join(root, ".runtime-proof", "metro-audit-repairs-20261128");
const sourceFiles = ["tools/run-metro-vision-holdout.mjs", "tools/metro-vision-holdout-browser.mjs",
  "tools/metro-vision-holdout-labels.mjs", "tools/metro_vision_fullframe_worker.py"];
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const validSha = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const expect = (condition, message) => { if (!condition) throw new Error(message); };
const encode = value => JSON.stringify(value, null, 2) + "\n";
const arms = ["camera-first", "sensors-only"];
const stimuli = ["cross-left", "cross-right", "parallel", "stationary", "empty", "missing", "stale"];
const origin = "live-rendered-metro";
const pinnedDesignSha256 = "6a66ea140ec46ca7c4b217576f80885dabc0290bd8f115e75f9f4b3bea59c3c1";
const weightsPath = join(root, ".cache", "models", "cv", "yolox_tiny.onnx");
const workerPython = join(root, ".venv-perception", "Scripts", "python.exe");
const targetDefaults = { id: "holdout-target", kind: "woman-shirt", phase: .5, radiusM: .3 };
const profileBase = { environment: "metro", vehicleModel: "king-long-microbus", worldOptions: {
  cityVersion: 5, densityProfile: "cairo-dense-v1", terrainProfile: "cairo-flyover-v2", cityIntegrity: "city-integrity-v1",
} };
const profiles = Object.fromEntries([["public-dense", [128, 280]], ["lighter", [68, 190]]].map(([key, counts]) =>
  [key, { ...profileBase, worldOptions: { ...profileBase.worldOptions, traffic: counts[0], pedestrians: counts[1] } }]));
const dryTrial = {
  id: "dry-cross", seed: "metro-vision-development-only-dry", profile: "public-dense", terrain: "flat",
  stimulus: "cross-left", ego: { roadId: "tahrir-boulevard", alongM: -254, direction: 1, speedMps: 4, pathLengthM: 30 },
  target: { path: [{ tick: 0, forwardM: 13, rightM: -2.05 }, { tick: 60, forwardM: 13, rightM: -.55 }] },
  occluder: null, cameraDelivery: { mode: "fresh", delayTicks: 0 }, durationTicks: 60, sampleTicks: [0, 12, 24, 36, 48, 60],
};
const development = { profiles, cases: [dryTrial] };

// JSON types from the frozen design; ordinary IEEE-754 JSON number rendering and UTF-16 key sorting match RFC 8785.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  const token = JSON.stringify(value);
  expect(typeof token === "string" && (typeof value !== "number" || Number.isFinite(value)), "Non-JSON frozen design field.");
  return token;
}

function trialInput(design, trial) {
  const profile = design.profiles[trial.profile];
  return { trial, profile, targetSpec: { ...targetDefaults, ...design.target }, stimulusSha256: sha(canonical({ profile, case: trial })) };
}

function openDesign(bytes) {
  const design = JSON.parse(bytes);
  expect(design?.schema === "metro-audit-38-holdout-design-v1" && isDeepStrictEqual(design.profiles, profiles) &&
    isDeepStrictEqual(design.protocol?.arms, ["sensors-only", "vision-first"]) && design.protocol.guardEnabled === true &&
    design.protocol.tickHz === 60 && design.protocol.labels?.corridorHalfWidthM === 1.15 &&
    Array.isArray(design.cases) && design.cases.length === 13, "Unexpected independently frozen Metro design or profile.");
  const ids = new Set(), seeds = new Set();
  for (const trial of design.cases) {
    const { id, seed, ego, target, occluder, terrain, profile, stimulus, durationTicks, sampleTicks, cameraDelivery } = trial;
    expect(typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/.test(id) && !ids.has(id) &&
      typeof seed === "string" && seed.length > 10 && seed.length <= 64 && seed !== dryTrial.seed && !seeds.has(seed) &&
      Object.hasOwn(profiles, profile) && stimuli.includes(stimulus) && ["flat", "slope", "occlusion"].includes(terrain) &&
      Number.isSafeInteger(durationTicks) && durationTicks >= 60 && durationTicks <= 1200 &&
      Array.isArray(sampleTicks) && sampleTicks.length > 1 && sampleTicks[0] === 0 &&
      sampleTicks.every((tick, i) => Number.isSafeInteger(tick) && tick >= 0 && tick <= durationTicks &&
        (!i || tick - sampleTicks[i - 1] >= 6)) &&
      typeof ego?.roadId === "string" && [ego.alongM, ego.speedMps, ego.pathLengthM].every(Number.isFinite) &&
      ego.speedMps > 0 && ego.speedMps < 13 && ego.pathLengthM > 3 && ego.pathLengthM < 150 && [1, -1].includes(ego.direction),
    `Invalid, repeated, or development case in frozen design: ${id}`);
    expect(stimulus === "empty" ? target === null :
      Object.entries(targetDefaults).every(([key, value]) => target?.[key] === value) &&
        Array.isArray(target.path) && target.path.length > 1 && target.path[0].tick === 0 &&
        target.path.every(({ tick, forwardM, rightM }, i) => Number.isSafeInteger(tick) && tick <= durationTicks &&
          [forwardM, rightM].every(Number.isFinite) && (!i || (tick > target.path[i - 1].tick &&
            Math.hypot(forwardM - target.path[i - 1].forwardM, rightM - target.path[i - 1].rightM) * 60 /
              (tick - target.path[i - 1].tick) <= 1.5 + 1e-8))),
    `Frozen target is absent or invalid: ${id}`);
    expect((terrain === "occlusion") === Boolean(occluder) && (!occluder ||
      (typeof occluder.id === "string" && occluder.type === "static" && occluder.kind === "wall" &&
        [occluder.forwardM, occluder.rightM, occluder.headingOffsetRad, occluder.widthM, occluder.lengthM, occluder.heightM]
          .every(Number.isFinite) && [occluder.widthM, occluder.lengthM, occluder.heightM].every(n => n > 0))),
    `Frozen occluder is absent or invalid: ${id}`);
    expect(cameraDelivery?.mode === (["missing", "stale"].includes(stimulus) ? stimulus : "fresh") &&
      cameraDelivery.delayTicks === 0 && (stimulus !== "stale" ||
        (sampleTicks.includes(cameraDelivery.lastDeliveryTick) && sampleTicks.includes(cameraDelivery.firstScoredStaleTick) &&
          cameraDelivery.firstScoredStaleTick - cameraDelivery.lastDeliveryTick > 45)),
    `Camera delivery was not frozen: ${id}`);
    ids.add(id);
    seeds.add(seed);
  }
  expect(stimuli.every(kind => design.cases.some(trial => trial.stimulus === kind)) &&
    ["cross-left", "cross-right"].every(kind => design.cases.some(trial => trial.stimulus === kind && trial.profile === "public-dense")) &&
    ["flat", "slope", "occlusion"].every(terrain => design.cases.some(trial =>
      ["cross-left", "cross-right"].includes(trial.stimulus) && trial.terrain === terrain)) &&
    design.cases.some(row => row.profile === "lighter"), "Incomplete independently frozen held-out matrix.");
  return design;
}

async function sourceIdentity(bundle) {
  const paths = [...sourceFiles, "tools/verify-metro-audit-models.mjs", "index.html", "package.json", "package-lock.json",
    "public/threejs/game.bundle.js", "public/threejs/game.styles.css",
    "assets/lighting/urban_alley_01_1k.hdr", "assets/models/props/market-produce.glb",
    ...["man-polo", "man-jacket", "woman-shirt", "woman-jacket"].map(name => `assets/models/people/${name}.glb`)];
  for (const dir of ["src", "backend/threejs", "assets/models/buildings", "assets/textures/roads"]) {
    const tree = await readdir(join(root, dir), { recursive: true, withFileTypes: true });
    paths.push(...tree.filter(entry => entry.isFile() && !entry.name.endsWith(".pyc")).map(entry =>
      relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/")));
  }
  const [vision, entries, model] = await Promise.all([
    metroVisionIdentity(), Promise.all([...new Set(paths)].sort().map(async path => [path, sha(await readFile(join(root, path)))])),
    readFile(weightsPath),
  ]);
  expect(sha(model) === vision.models.selected.weightsSha256 && sha(model) === vision.models.comparison.weightsSha256,
    "Installed model bytes differ from the frozen model.");
  return { vision, sourceInventory: Object.fromEntries(entries), inventorySha256: sha(canonical(entries)),
    captureBundleSha256: sha(bundle) };
}

function makeManifest(design, designSha256, identity) {
  return {
    schema: "metro-vision-frozen-v1", origin, identity: identity.vision, designSha256,
    sourceInventory: identity.sourceInventory, inventorySha256: identity.inventorySha256,
    captureBundleSha256: identity.captureBundleSha256,
    cases: design.cases.map(trial => ({ id: trial.id, seed: trial.seed, kind: trial.stimulus,
      population: trial.profile === "public-dense" ? "public" : "lighter-control",
      tags: [trial.terrain], stimulusSha256: trialInput(design, trial).stimulusSha256,
      durationTicks: trial.durationTicks, sampleTicks: trial.stimulus === "missing" ? [] : trial.sampleTicks,
      ...(trial.stimulus === "missing" ? { withheldSampleTicks: trial.sampleTicks } : {}),
      ...(trial.stimulus === "stale" ? { cameraDelivery: trial.cameraDelivery } : {}) })),
  };
}

async function browserBundle() {
  return (await build({ absWorkingDir: root, entryPoints: [sourceFiles[1]], write: false,
    bundle: true, platform: "browser", format: "esm", target: ["chrome120"] })).outputFiles[0].contents;
}

async function freshDirectory(raw) {
  const dir = resolve(root, raw);
  const path = relative(proofRoot, dir);
  expect(path && !isAbsolute(path) && !path.split(sep).includes(".."), "Write a new scratch directory under the current proof task.");
  const parent = await realpath(dirname(dir));
  expect(parent === dirname(dir), "Do not write through an aliased proof directory.");
  await mkdir(dir);
  return dir;
}

const save = (output, name, data) => writeFile(join(output, name), encode(data), { flag: "wx" });
async function timeBound(promise, ms, message) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  })]); }
  finally { clearTimeout(timer); }
}

function childTask(command, args, output, logName) {
  const proc = spawn(command, args, { cwd: root, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const log = createWriteStream(join(output, logName), { flags: "wx" });
  let failure;
  proc.once("error", err => { failure = err; });
  proc.stdin.on("error", err => { failure ??= err; });
  proc.stderr.on("data", bytes => log.write(bytes));
  const exit = new Promise(resolveClose => proc.once("close", (code, signal) => {
    log.end();
    resolveClose({ code, signal, error: failure?.message ?? null });
  }));
  const stream = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  const lines = stream[Symbol.asyncIterator]();
  return {
    proc, exit, log,
    async line(ms, purpose) {
      const next = await timeBound(lines.next(), ms, `${purpose} timed out.`);
      expect(!next.done, `${purpose}: ${failure?.message ?? "child exited without a response"}`);
      return next.value;
    },
    async stop() {
      proc.stdin.end();
      try { return await timeBound(exit, 600, "Child shutdown timeout."); }
      catch {
        proc.kill();
        return timeBound(exit, 6000, `Could not stop owned child ${proc.pid}.`);
      }
    },
  };
}

async function standalone(output, report) {
  const args = ["-B", "-S", "-u", "-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", "0"];
  const server = childTask("python", args, output, "server.log");
  report.standalone = { pid: server.proc.pid, args };
  let base;
  try {
    const line = await server.line(20_000, "Standalone loopback startup");
    server.log.write(`${line}\n`);
    const match = /^Three\.js: (http:\/\/127\.0\.0\.1:[1-9]\d*\/)$/.exec(line);
    expect(match, "Unexpected standalone listener or output.");
    base = match[1];
    report.standalone.base = base;
    const health = await fetch(new URL("api/health", base), { signal: AbortSignal.timeout(6000) });
    const service = await health.json();
    expect(health.ok && service.ok === true && service.mode === "threejs" && service.externalSimulator === false,
      "Not the owned standalone Three.js service.");
    const stopVision = async () => {
      const stopped = await fetch(new URL("api/vision/stop", base), {
        method: "POST", signal: AbortSignal.timeout(6000),
      });
      expect(stopped.ok && (await stopped.json()).status === "disabled", "Owned production worker did not stop.");
    };
    return { base, stopVision, async stop() {
      try {
        await stopVision();
        report.standalone.visionStopped = true;
      } catch (error) {
        report.standalone.visionStopError = error.message;
        throw error;
      }
      finally { report.standalone.exit = await server.stop(); }
    } };
  } catch (error) {
    report.standalone.exit = await server.stop();
    throw error;
  }
}

function comparator(output, model, report, transport = "same live browser capture via Node IPC; no predictor input",
  logName = "comparison-worker.log") {
  const args = ["-B", "-u", "-m", "tools.metro_vision_fullframe_worker", "--worker"];
  const worker = childTask(workerPython, args, output, logName);
  const lifecycle = report.comparator = { pid: worker.proc.pid, args, transport, logName };
  let id = 0, busy = false, pending = null, fatal = null;
  const start = worker.line(20_000, "Full-frame-only CPU worker startup").then(line => {
    const message = JSON.parse(line);
    expect(message.type === "ready" && isDeepStrictEqual(message.model, model), "Wrong installed full-frame-only worker identity.");
    lifecycle.ready = message;
  });
  async function pump(job) {
    busy = true;
    const requestId = ++id, dispatchedMs = performance.now();
    try {
      worker.proc.stdin.write(JSON.stringify({ type: "frame", requestId, frame: job.frame }) + "\n");
      const message = JSON.parse(await worker.line(5000, "Full-frame-only CPU RPC"));
      const result = message.result;
      expect(message.type === "result" && message.requestId === requestId &&
        result?.streamId === job.frame.streamId && result.frameId === job.frame.frameId &&
        result.simulationTimeS === job.frame.simulationTimeS && isDeepStrictEqual(result.camera, job.frame.camera) &&
        isDeepStrictEqual(result.model, model), message.error ?? "Comparison result did not preserve the exact production frame.");
      job.resolve({ result, dispatch: { queuedMs: dispatchedMs - job.arrivalMs, rpcMs: performance.now() - dispatchedMs } });
    } catch (error) {
      fatal = error;
      job.reject(error);
    } finally {
      busy = false;
      const next = pending;
      pending = null;
      if (next) {
        if (fatal) next.reject(fatal);
        else void pump(next);
      }
    }
  }
  return {
    start,
    async frame(frame) {
      await start;
      if (fatal) throw fatal;
      return new Promise((resolve, reject) => {
        const job = { frame, resolve, reject, arrivalMs: performance.now() };
        if (!busy) void pump(job);
        else {
          pending?.resolve({ result: null, dispatch: { dropped: "superseded by a newer captured frame" } });
          pending = job;
        }
      });
    },
    get needsReset() { return fatal !== null || busy; },
    async stop() { lifecycle.exit = await worker.stop(); },
  };
}

async function retainedTransportCheck(output) {
  const identity = await metroVisionIdentity();
  const path = ".runtime-proof/camera-people-20261117/camera-sample.json";
  const frame = JSON.parse(await readFile(join(root, path), "utf8"));
  const report = { status: "INCOMPLETE", scope: "one historical non-holdout JPEG; no browser, accuracy or brake score",
    path, jpegSha256: sha(Buffer.from(frame.imageJpegBase64, "base64")) };
  let service, comparison;
  try {
    service = await standalone(output, report);
    comparison = comparator(output, identity.models.comparison, report, "historical JPEG via Node IPC; no predictor input");
    await comparison.start;
    async function vision(path, body) {
      const request = body === undefined ? {} : { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
      const response = await fetch(new URL(`api/vision/${path}`, service.base), { ...request, signal: AbortSignal.timeout(10000) });
      const data = await response.json();
      expect(response.ok, data.error ?? "Production HTTP vision request failed.");
      return data;
    }
    const ready = await vision("start", {});
    expect(ready.available && isDeepStrictEqual(ready.model, identity.models.selected), "Wrong installed production worker.");
    await vision("stream", { streamId: frame.streamId, generation: 1 });
    const sentAt = performance.now();
    const ack = await vision("frame", frame);
    expect(ack.accepted && ack.frameId === frame.frameId, "Production worker did not admit retained JPEG.");
    let result;
    while (!result && performance.now() - sentAt < 1200) {
      result = (await vision(`state?streamId=${encodeURIComponent(frame.streamId)}`)).result;
      if (!result) await new Promise(resolve => setTimeout(resolve, 15));
    }
    expect(result?.streamId === frame.streamId && result.frameId === frame.frameId &&
      isDeepStrictEqual(result.camera, frame.camera) && isDeepStrictEqual(result.model, identity.models.selected),
    "Production worker did not publish the exact retained observation.");
    report.selected = { detections: result.detections.length, ipcMs: performance.now() - sentAt };
    const full = await comparison.frame(frame);
    report.comparisonResult = { detections: full.result.detections.length, ...full.dispatch };
    report.status = "RETAINED_TRANSPORT_ONLY";
  } catch (error) {
    report.error = error.stack ?? error.message;
    throw error;
  } finally {
    for (const [name, close] of [["comparison", () => comparison?.stop()], ["standalone", () => service?.stop()]]) {
      try { await close(); }
      catch (error) { (report.cleanupErrors ??= []).push({ name, error: error.message }); }
    }
    await save(output, "transport-report.json", report);
    if (report.cleanupErrors?.length) throw new Error("Owned process cleanup failed; see transport report.");
  }
  return report;
}

function armStats(value) {
  const evidence = value.evidence;
  const issues = evidence.supportIssues ?? [];
  return {
    status: evidence.status, errors: evidence.errors ?? [], frames: value.frames.length,
    withheldFrames: value.withheldFrames?.length ?? 0, ticks: value.trace.length,
    firstLaneEntryTick: value.trace.find(row => row.targetInLane)?.tick ?? null,
    brakes: value.trace.reduce((n, row) => n + Number(row.appliedBrake > 0), 0),
    selected: value.frames.filter(row => row.results.selected).length,
    comparison: value.frames.filter(row => row.results.comparison).length,
    targetLabelFrames: value.frames.filter(row => row.truth?.some(box => box.actorId === value.targetId)).length,
    vehicleCameraBrakeTicks: value.trace.filter(row => row.source === "camera-vehicle").length,
    olderSupportTicks: value.trace.filter(row =>
      ["camera", "camera-vehicle"].includes(row.source) && row.frameId < row.visualFrameId).length,
    staleSupportTicks: issues.filter(row => row.status === "stale").map(row => row.tick),
    unmappedSupport: issues.filter(row => row.status === "unmapped").map(({ tick, reason }) => ({ tick, reason })),
    error: evidence.error ?? null,
  };
}

function assertCaptureShape(trial, outputArm, expectedOpening) {
  const faults = [...(outputArm.evidence?.errors ?? [outputArm.evidence?.error].filter(Boolean))];
  if (outputArm.openingSha256 !== expectedOpening) faults.push("Actual arm opening differs from the preflight digest.");
  if (outputArm.trace.length !== trial.durationTicks + 1) faults.push("Incomplete fixed-step tick trace.");
  if (!isDeepStrictEqual((outputArm.withheldFrames ?? outputArm.frames).map(frame => frame.tick), trial.sampleTicks))
    faults.push("Incomplete scheduled RGB JPEG capture.");
  if (outputArm.trace.some(row => row.targetInLane) !== ["cross-left", "cross-right", "missing", "stale"].includes(trial.stimulus))
    faults.push("Observed lane entry does not meet the frozen case design.");
  if (trial.stimulus === "stale") {
    const { lastDeliveryTick, firstScoredStaleTick } = trial.cameraDelivery;
    if (outputArm.frames.some(row => row.tick > lastDeliveryTick && (row.results.selected || row.results.comparison)))
      faults.push("Observation delivered after the frozen stale delivery cutoff.");
    if (outputArm.trace.some(row => row.tick >= firstScoredStaleTick && ["camera", "camera-vehicle"].includes(row.source)))
      faults.push("Fresh camera credit recorded inside the frozen stale-scoring window.");
  }
  return { ...outputArm, evidence: { ...outputArm.evidence, errors: faults, error: faults[0] ?? null,
    status: faults.length ? "FAILED" : "CAPTURED" } };
}

const failedArm = (status, error) => ({ frames: [], trace: [], evidence: { status, error, errors: [error] } });

async function collectVisionMatrix(cases, { armOrder, openPair, runArm, recover, persistOpening, persistArm, onCase }) {
  const observations = [];
  for (const trial of cases) {
    const observation = { id: trial.id, seed: trial.seed, arms: {} };
    const caseErrors = [];
    const summary = { id: trial.id, openingSha256: null, sameOpening: false, errors: caseErrors,
      camera: armStats(failedArm("NOT_RUN", "No camera arm evidence yet.")),
      baseline: armStats(failedArm("NOT_RUN", "No sensor arm evidence yet.")) };
    onCase(summary);
    let openings, recovery;
    try {
      openings = await openPair(trial);
      const faults = [openings.a.error, openings.b.error, ...(openings.errors ?? [])].filter(Boolean);
      expect(!faults.length, `Browser opener failed: ${faults.join("; ")}`);
      expect(validSha(openings.a.openingSha256) && openings.a.openingSha256 === openings.b.openingSha256,
        `Unmatched frozen openers: ${trial.id}`);
      summary.openingSha256 = openings.a.openingSha256;
    } catch (error) {
      caseErrors.push(error.stack ?? error.message);
      recovery = error;
    }
    await persistOpening(trial, openings, caseErrors);
    for (const arm of armOrder) {
      let outputArm;
      if (caseErrors.length) outputArm = failedArm("NOT_RUN", "The pair did not have two verified matching openings.");
      else try {
        outputArm = assertCaptureShape(trial, await runArm(trial, arm, openings.a.openingSha256), openings.a.openingSha256);
      } catch (error) {
        outputArm = failedArm("FAILED", error.stack ?? error.message);
        recovery = error;
      }
      observation.arms[arm] = outputArm;
      summary[arm === "camera-first" ? "camera" : "baseline"] = armStats(outputArm);
      await persistArm(trial, arm, outputArm);
      if (recovery || outputArm.evidence.status === "FAILED") {
        const cause = recovery ?? outputArm.evidence.error;
        recovery = null;
        await recover(trial, arm, cause);
      }
    }
    const [a, b] = arms.map(name => observation.arms[name]);
    summary.sameOpening = Boolean(a.openingSha256 && a.openingSha256 === b.openingSha256);
    observations.push(observation);
  }
  return observations;
}

const completeMatrix = (cases, count) => cases.length === count && cases.every(row =>
  row.sameOpening && [row.camera, row.baseline].every(arm => arm.status === "CAPTURED"));

async function checkCaptureInstrumentation() {
  const streamId = "dev-stream", trackId = "person-track", supportingBox = [5, 6, 12, 19];
  const track = { id: trackId, streamId, label: "person", frameId: 7, lastSeenS: 1.2, box: supportingBox,
    stopEpisode: { trackId, streamId, phase: "stopping", lastSupportFrameId: 7, lastSupportTimeS: 1.2 } };
  const kept = { streamId, frameId: 7, capturedTick: 72, capturedMs: 1000, publishedMs: 1130,
    simulationTimeS: 1.2, detections: [{ label: "person", box: supportingBox }] };
  const snapshots = new Map([[JSON.stringify([trackId, streamId, 7]), track]]);
  const newer = { ...kept, frameId: 8, capturedTick: 84, capturedMs: 1300, publishedMs: 1430,
    simulationTimeS: 1.4, detections: [{ label: "person", box: [14, 6, 22, 18] }] };
  const frames = new Map([[`${streamId}/7`, kept], [`${streamId}/8`, newer]]);
  const settings = { tick: 84, atMs: 1450, state: { streamId, frameId: 8, tracks: [track] }, frameResults: frames,
    trackObservations: snapshots,
    visual: { streamId, frameId: 8, evidenceTrackId: trackId, available: true, reason: "committed-visual-stop", ageMs: 200 } };
  const support = resolveVisionBrakeSupport(settings);
  expect(support.status === "fresh" && support.frameId === 7 && support.boxIndex === 0,
    "An exact fresh observation in the older track frame must be credited instead of the newest published frame.");
  const moved = { ...track, frameId: 8, lastSeenS: 1.4, box: newer.detections[0].box };
  const historical = { ...settings, state: { ...settings.state, tracks: [moved] } };
  expect(resolveVisionBrakeSupport(historical).frameId === 7 && resolveVisionBrakeSupport(historical).status === "fresh" &&
    resolveVisionBrakeSupport({ ...historical, trackObservations: new Map() }).reason === "historical-track-box-not-retained",
  "A stop episode must not use a new box as historical evidence.");
  expect(resolveVisionBrakeSupport({ ...settings, atMs: 1750 }).status === "stale" &&
    resolveVisionBrakeSupport({ ...settings, tick: 117 }).status === "stale" &&
    resolveVisionBrakeSupport({ ...settings, atMs: 1100 }).status === "unmapped",
  "Use both frozen freshness clocks and reject unpublished evidence.");
  expect(resolveVisionBrakeSupport({ ...settings, frameResults: new Map([[`${streamId}/8`, newer]]) })
    .reason === "support-result-not-retained", "Never substitute a newer image for missing evidence.");
  const ambiguous = new Map(frames);
  ambiguous.set(`${streamId}/7`, { ...kept, detections: [...kept.detections, ...kept.detections] });
  expect(resolveVisionBrakeSupport({ ...settings, frameResults: ambiguous }).reason === "ambiguous-support-box",
    "Identical duplicate boxes do not give an unambiguous detector index.");

  const ids = ["bad-opening", "bad-camera", "next-case"];
  const inputs = ids.map(id => ({ id, stimulus: "cross-left", durationTicks: 2, sampleTicks: [0, 1] }));
  const digests = { a: { openingSha256: "1".repeat(64) }, b: { openingSha256: "1".repeat(64) } };
  const rows = [], attempted = [], persisted = [], recovered = [];
  await collectVisionMatrix(inputs, {
    armOrder: arms,
    openPair(trial) {
      return trial.id === ids[0] ? { ...digests, b: { openingSha256: "2".repeat(64) } } : digests;
    },
    runArm(trial, arm, openingSha256) {
      attempted.push(`${trial.id}/${arm}`);
      if (trial.id === ids[1] && arm === "camera-first") throw new Error("Injected instrumentation fault");
      return { openingSha256, trace: [{ targetInLane: false }, { targetInLane: false }, { targetInLane: true }],
        frames: [0, 1].map(tick => ({ tick, results: { selected: null, comparison: null } })), evidence: { errors: [] } };
    },
    recover(trial) { recovered.push(trial.id); },
    persistOpening() {},
    persistArm(trial, arm, value) { persisted.push([trial.id, arm, value.evidence.status]); },
    onCase: value => rows.push(value),
  });
  expect(attempted.length === 4 && persisted.length === 6 && recovered.join(" ") === ids.slice(0, 2).join(" ") &&
    rows[0].camera.status === "NOT_RUN" && rows[1].camera.status === "FAILED" && rows[1].baseline.status === "CAPTURED" &&
    !completeMatrix(rows, 3) && completeMatrix(rows.slice(2), 1),
  "A failed opening/arm must be retained, isolate before continuing, and block promotion of partial evidence.");
  return { olderSupportFrame: support.frameId, staleWallAndSimulationRejected: true, attempted, persisted };
}

async function captureBrowser({ output, identity, bundle, design, manifest, manifestSha256, mode, slot }) {
  await access(workerPython);
  const require = createRequire(import.meta.url);
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
  await access(chromium.executablePath());
  const started = performance.now();
  const report = { status: "INCOMPLETE", eligibleForIndependentReview: false, mode, slot,
    identity, browserScriptSha256: sha(bundle), cases: [], pageErrors: [], failedRequests: [], withheldRequests: [],
    badResponses: [], browserConsole: [], recoveries: [], comparatorHistory: [] };
  let service, comparison, context;
  let recording;
  try {
    service = await standalone(output, report);
    comparison = comparator(output, identity.vision.models.comparison, report);
    await comparison.start;
    const runtimeFiles = join(output, "browser-runtime");
    await mkdir(runtimeFiles);
    const browserEnvironment = { ...process.env, TMP: runtimeFiles, TEMP: runtimeFiles, TMPDIR: runtimeFiles };
    // Playwright's own temporary profile/runtime also stays inside the owned evidence directory.
    const oldTemp = Object.fromEntries(["TMP", "TEMP", "TMPDIR"].map(key => [key, process.env[key]]));
    Object.assign(process.env, { TMP: runtimeFiles, TEMP: runtimeFiles, TMPDIR: runtimeFiles });
    try {
      context = await chromium.launchPersistentContext(join(output, "browser-profile"), { headless: false,
        viewport: { width: 1100, height: 720 }, deviceScaleFactor: 1, acceptDownloads: false, env: browserEnvironment,
        args: ["--force-device-scale-factor=1", "--disable-background-networking"], timeout: 30_000 });
    } finally {
      for (const [key, value] of Object.entries(oldTemp)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    report.chromium = context.browser()?.version() ?? null;
    const page = context.pages()[0] ?? await context.newPage();
    let active;
    const activeIds = () => ({ caseId: active?.trial.id ?? null, arm: active?.arm ?? null });
    page.on("pageerror", error => report.pageErrors.push({ ...activeIds(), error: error.message }));
    page.on("console", message => {
      if (["warning", "error"].includes(message.type()))
        report.browserConsole.push({ ...activeIds(), level: message.type(), message: message.text(), location: message.location() });
    });
    page.on("response", response => {
      const path = new URL(response.url()).pathname;
      if (response.status() >= 400 && path !== "/favicon.ico")
        report.badResponses.push({ ...activeIds(), path, status: response.status() });
    });
    const withheld = new WeakSet();
    page.on("requestfailed", request => {
      if (!withheld.has(request))
        report.failedRequests.push({ ...activeIds(), url: new URL(request.url()).pathname, error: request.failure()?.errorText });
    });
    await page.exposeBinding("__metroCompareFrame", ({ frame: pageFrame }, envelope) => {
      expect(pageFrame === page.mainFrame() && active?.arm === "camera-first" && active.trial.stimulus !== "missing",
        "Unexpected offline comparison input or origin.");
      return comparison.frame(envelope);
    });
    const harnessHtml = new URL("__metro_vision_holdout__.html", service.base).href;
    const harnessJs = new URL("__metro_vision_holdout__.js", service.base).href;
    await page.route(harnessHtml, route => route.fulfill({ contentType: "text/html",
      body: '<!doctype html><meta charset="utf-8"><title>Metro vision holdout capture</title><script type="module" src="/__metro_vision_holdout__.js"></script>' }));
    await page.route(harnessJs, route => route.fulfill({ contentType: "text/javascript", body: Buffer.from(bundle) }));
    await page.route(new URL("api/vision/frame", service.base).href, route => {
      if (route.request().method() === "POST") {
        const frame = route.request().postDataJSON();
        const tick = Math.round(frame.simulationTimeS * 60);
        const cutoff = active?.trial.cameraDelivery.lastDeliveryTick;
        if (!active || active.trial.stimulus === "missing" ||
            (active.trial.stimulus === "stale" && tick > cutoff)) {
          report.withheldRequests.push({ caseId: active?.trial.id, arm: active?.arm, tick, frameId: frame.frameId });
          withheld.add(route.request());
          return route.abort("blockedbyclient");
        }
      }
      return route.continue();
    });
    const unexpectedConsole = row => row.level === "error" &&
      !/favicon\.ico/.test(row.location.url) &&
      !(/ERR_BLOCKED_BY_CLIENT/.test(row.message) &&
        new URL(row.location.url || service.base).pathname === "/api/vision/frame" &&
        report.withheldRequests.some(r => r.caseId === row.caseId && r.arm === row.arm));
    function browserFaults(caseId, arm) {
      const activeEvent = row => row.caseId === caseId && row.arm === arm;
      return [...report.pageErrors.filter(activeEvent).map(row => row.error),
        ...report.failedRequests.filter(activeEvent).map(row => `${row.url}: ${row.error}`),
        ...report.badResponses.filter(activeEvent).map(row => `${row.path}: HTTP ${row.status}`),
        ...report.browserConsole.filter(row => activeEvent(row) && unexpectedConsole(row)).map(row => row.message)];
    }
    async function resetPage() {
      await page.goto(harnessHtml, { timeout: 20_000 });
      await page.waitForFunction(() => typeof window.__runMetroVisionHoldoutArm === "function", null, { timeout: 20_000 });
    }
    await resetPage();
    const cases = await collectVisionMatrix(design.cases, {
      armOrder: mode === "capture" ? ["sensors-only", "camera-first"] : arms,
      async openPair(trial) {
        active = { trial, arm: "preflight" };
        try {
          const value = await timeBound(page.evaluate(async input => {
            const opening = () => window.__preflightMetroVisionHoldout(input)
              .catch(error => ({ error: error.stack ?? error.message }));
            return { a: await opening(), b: await opening() };
          }, trialInput(design, trial)), 30_000, `Opening preflight for ${trial.id} timed out.`);
          return { ...value, errors: browserFaults(trial.id, active.arm) };
        } finally { active = null; }
      },
      async runArm(trial, arm, expectedOpening) {
        active = { trial, arm };
        try {
          const value = await timeBound(page.evaluate(input => window.__runMetroVisionHoldoutArm(input),
            { ...trialInput(design, trial), arm, selectedModel: identity.vision.models.selected, expectedOpening }),
          180_000, `Browser arm ${trial.id}/${arm} timed out.`);
          return { ...value, evidence: { ...value.evidence,
            errors: [...(value.evidence.errors ?? []), ...browserFaults(trial.id, arm)] } };
        } finally { active = null; }
      },
      async recover(trial, arm, failure) {
        const item = { caseId: trial.id, arm, cause: failure?.message ?? failure, recovered: false };
        report.recoveries.push(item);
        try {
          await resetPage(); // Discard any still-running page evaluation before another paired arm starts.
          await service.stopVision();
          if (comparison.needsReset) {
            await comparison.stop();
            report.comparatorHistory.push(report.comparator);
            comparison = comparator(output, identity.vision.models.comparison, report,
              "same live browser capture via Node IPC; no predictor input", `comparison-worker-${report.comparatorHistory.length}.log`);
            await comparison.start;
          }
          item.recovered = true;
        } catch (error) {
          item.failure = error.message;
          throw new Error(`Cannot safely isolate the next arm after ${trial.id}/${arm}: ${error.message}`);
        }
      },
      persistOpening: (trial, openings, errors) =>
        save(output, `${trial.id}-opening.json`, errors.length ? { ...openings, errors } : openings),
      async persistArm(trial, arm, outputArm) {
        await save(output, `${trial.id}-${arm}.json`, outputArm);
        const witness = outputArm.frames.find(frame => frame.truth?.some(row => row.actorId === outputArm.targetId))
          ?? outputArm.frames[0] ?? outputArm.withheldFrames?.[0];
        if (witness) await writeFile(join(output, `${trial.id}-${arm}.jpg`),
          Buffer.from(witness.imageJpegBase64, "base64"), { flag: "wx" });
      },
      onCase: item => report.cases.push(item),
    });
    const after = await sourceIdentity(await browserBundle());
    report.changedInputs = Object.entries(after.sourceInventory).filter(([path, value]) => identity.sourceInventory[path] !== value)
      .map(([path]) => path);
    report.identityAfter = { inventorySha256: after.inventorySha256, captureBundleSha256: after.captureBundleSha256 };
    expect(isDeepStrictEqual(after, identity), "Frozen runtime or producer bytes changed during capture.");
    expect(completeMatrix(report.cases, design.cases.length) &&
      !report.pageErrors.length && !report.failedRequests.length && !report.badResponses.length &&
      !report.browserConsole.some(unexpectedConsole), "Capture incomplete; every attempted case and arm is retained. No scoring artifact written.");
    if (mode === "dry-run") {
      const first = report.cases[0];
      expect(first.camera.selected > 0 && first.camera.comparison > 0 && first.camera.targetLabelFrames > 0 &&
        first.camera.firstLaneEntryTick !== null && first.baseline.firstLaneEntryTick !== null,
      "Development pipeline did not observe both real CPU pipelines, rendered target and actual physical lane entries.");
      report.status = "NON_HOLDOUT_CAPTURED";
    } else {
      recording = { schema: "metro-vision-pairs-v1", origin, identity: manifest.identity, manifestSha256,
        designSha256: manifest.designSha256, inventorySha256: manifest.inventorySha256,
        captureBundleSha256: manifest.captureBundleSha256, cases };
    }
  } catch (error) {
    report.error = error.stack ?? error.message;
    throw error;
  } finally {
    for (const [name, close] of [["browser", () => context?.close()], ["comparison", () => comparison?.stop()],
      ["standalone", () => service?.stop()]]) {
      try { await close(); }
      catch (error) { (report.cleanupErrors ??= []).push({ name, error: error.message }); }
    }
    if (report.cleanupErrors?.length) report.status = "INCOMPLETE";
    else if (recording) {
      try {
        const text = encode(recording);
        await writeFile(join(output, "recording.json"), text, { flag: "wx" });
        report.recordingSha256 = sha(text);
        report.status = "CAPTURED_NOT_SCORED";
        report.eligibleForIndependentReview = true;
      } catch (error) {
        report.error = error.message;
        process.exitCode = 1;
      }
    }
    report.wallMs = performance.now() - started;
    report.unattemptedCases = design.cases.filter(trial => !report.cases.some(item => item.id === trial.id)).map(trial => trial.id);
    await save(output, "capture-report.json", report);
    if (report.cleanupErrors?.length) throw new Error("Owned process cleanup failed; see capture report.");
  }
  return report;
}

const usage = `Usage (relative paths, existing dependencies only):
  node tools/run-metro-vision-holdout.mjs offline-check
  node tools/run-metro-vision-holdout.mjs transport-check --output NEW_PROOF_DIR
  node tools/run-metro-vision-holdout.mjs freeze --design FILE --designSha SHA --output NEW_PROOF_DIR
  node tools/run-metro-vision-holdout.mjs dry-run --gpuSlot COORDINATOR_APPROVAL --output NEW_PROOF_DIR
  node tools/run-metro-vision-holdout.mjs capture --gpuSlot COORDINATOR_APPROVAL --design FILE --designSha SHA --manifest FILE --manifestSha SHA --output NEW_PROOF_DIR
Only freeze writes a scorer manifest; only capture writes a held-out recording, and only the independent reviewed scorer may score it.`;

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    help: { type: "boolean" }, design: { type: "string" }, designSha: { type: "string" },
    manifest: { type: "string" }, manifestSha: { type: "string" }, output: { type: "string" },
    gpuSlot: { type: "string" },
  } });
  if (values.help) return console.log(usage);
  const [mode] = positionals;
  expect(positionals.length === 1 && ["offline-check", "transport-check", "freeze", "dry-run", "capture"].includes(mode), usage);
  if (mode === "offline-check") {
    expect(Object.keys(values).length === 0, usage);
    const input = trialInput(development, dryTrial);
    const openings = await Promise.all(arms.map(() => stageVisionHoldout(input)));
    expect(openings[0].openingSha256 === openings[1].openingSha256, "Development openings differ.");
    const rows = openings.map(({ world, target, laneCoordinates, inLane }) => {
      const { rightM: initialRightM } = laneCoordinates(target);
      let firstLaneEntryTick = null;
      for (let tick = 0; tick < dryTrial.durationTicks; tick++) {
        world.step();
        if (inLane(laneCoordinates(target))) firstLaneEntryTick ??= world.tick;
      }
      return { initialRightM, firstLaneEntryTick, finalRightM: laneCoordinates(target).rightM, ticks: world.tick };
    });
    expect(rows.every(row => row.firstLaneEntryTick !== null && row.ticks === dryTrial.durationTicks), "Development actor did not enter the actual corridor.");
    const cameraSources = { appliedSource: "camera-pixels", visual: { available: true, reason: "observed-approach-slow" } };
    const controls = {
      guard: classifyVisionHoldoutBrake(1, true, cameraSources),
      noEvidence: classifyVisionHoldoutBrake(1, false, {
        ...cameraSources, visual: { available: true, reason: "camera-cap-release" },
      }),
      fresh: classifyVisionHoldoutBrake(1, false, cameraSources),
    };
    expect(isDeepStrictEqual(controls, { guard: "guard", noEvidence: "unavailable-hold", fresh: "camera" }),
      "Applied camera, startup-cap recovery and guard attribution are not separated.");
    return console.log(encode({ status: "DEV_WORLD_ONLY", browserLaunched: false, scored: false,
      openingSha256: openings[0].openingSha256, rows, controls, instrumentation: await checkCaptureInstrumentation() }));
  }
  expect(values.output, usage);
  if (mode === "transport-check") {
    expect(Object.keys(values).length === 1, usage);
    const output = await freshDirectory(values.output);
    return console.log(encode(await retainedTransportCheck(output)));
  }
  const live = mode === "capture" || mode === "dry-run";
  expect(!live || typeof values.gpuSlot === "string" && values.gpuSlot.trim().length >= 5,
    "Refusing browser launch without an explicit coordinator-approved GPU slot.");
  let design = development, designSha256, identity, manifest, manifestSha256;
  if (mode === "freeze" || mode === "capture") {
    expect(values.design && validSha(values.designSha), "Supply the independent design and its externally frozen byte hash.");
    const bytes = await readFile(values.design);
    designSha256 = sha(bytes);
    expect(designSha256 === values.designSha && designSha256 === pinnedDesignSha256, "Independent design byte hash did not match.");
    design = openDesign(bytes);
  } else expect(!values.design && !values.designSha && !values.manifest && !values.manifestSha, usage);
  const bundle = await browserBundle();
  identity = await sourceIdentity(bundle);
  if (mode === "freeze" || mode === "capture") manifest = makeManifest(design, designSha256, identity);
  if (mode === "capture") {
    expect(values.manifest && validSha(values.manifestSha), "Supply the sealed scorer manifest and separately recorded digest.");
    const bytes = await readFile(values.manifest);
    manifestSha256 = sha(bytes);
    expect(manifestSha256 === values.manifestSha && isDeepStrictEqual(JSON.parse(bytes), manifest),
      "Frozen manifest design/producer/runtime no longer matches; refuse to drive either held-out arm.");
  } else expect(!values.manifest && !values.manifestSha, usage);
  const output = await freshDirectory(values.output);
  if (mode === "freeze") {
    const bytes = encode(manifest);
    await writeFile(join(output, "manifest.json"), bytes, { flag: "wx" });
    return console.log(encode({ status: "FROZEN_NOT_RUN", designSha256, manifestSha256: sha(bytes), output }));
  }
  const report = await captureBrowser({ output, identity, bundle, design, manifest, manifestSha256, mode, slot: values.gpuSlot });
  console.log(encode({ status: report.status, output, recordingSha256: report.recordingSha256, cases: report.cases }));
}

try { await main(); }
catch (error) { console.error(error.stack ?? error.message); process.exitCode = 1; }
