import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { EMERGENCY_SURVIVE_SCENARIO_IDS } from "../src/core/emergency-scenario-library.js";
import { PF_BETRAYAL_FAMILIES, PF_BOX_IN_FAMILY } from "../src/core/parallel-futures-scenarios.js";
import { PF_DEFAULT_ENGINE_ID } from "../src/reinforcement/parallel-futures-engines.js";
import {
  AEB, EXISTING, FIXED, HUMAN, MATCHED, OFF, ORACLE, PF, REACTIVE, TIGHT_OFF, TIGHT_ON,
  buildReport, mean, newAudit, selectSamples,
} from "./lib/pf-benchmark-report.mjs";
import { installBenchmarkModels, LARGE_REFERENCE_FUTURES, runBenchmarkJob, runDecisionAudit } from "./lib/pf-benchmark-runner.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = "parallel-futures-benchmark.json";
const SIEGE_FAMILIES = [
  "pincer-crossfire", "rolling-box-trap", "cul-de-sac-trap", "crosswalk-split-hazard",
  "alley-chicane-ambush", "relentless-gauntlet",
];
const MAIN_SYSTEMS = [PF, OFF, FIXED, EXISTING, AEB, REACTIVE, HUMAN];
const families = EMERGENCY_SURVIVE_SCENARIO_IDS;
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const seq = (start, count) => Array.from({ length: count }, (_, n) => start + n);

function readBenchModels() {
  const dir = join(ROOT, "public", "threejs");
  const read = (file) => readFileSync(join(dir, file), "utf8");
  const priorPath = join(dir, "parallel-futures-prior-v1.json");
  return {
    temporalPolicy: read("emergency-intervention-ppo-v1.json"),
    residualWorldModel: read("emergency-world-model-v1.json"),
    futuresPrior: existsSync(priorPath) ? readFileSync(priorPath, "utf8") : null,
  };
}

function runWorker() {
  const prior = installBenchmarkModels(workerData.models);
  const audit = newAudit();
  const records = [];
  for (const slot of workerData.slots) {
    try { records.push({ index: slot.index, ...runBenchmarkJob(slot, audit, prior) }); }
    catch (error) {
      throw new Error(`Benchmark ${slot.block}, ${slot.family} #${slot.seed}`, { cause: error });
    }
    parentPort.postMessage({ progress: true });
  }
  parentPort.postMessage({ audit, records });
}

async function runWorkers(slots, models, count, label) {
  const buckets = Array.from({ length: Math.min(count, slots.length) }, () => []);
  slots.forEach((slot, i) => buckets[i % buckets.length].push(slot));
  const live = new Set();
  let done = 0;
  try {
    return await Promise.all(buckets.map((bucket) => new Promise((complete, fail) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { models, slots: bucket } });
      live.add(worker);
      let payload = null;
      worker.on("message", (msg) => {
        if (msg.progress) {
          done++;
          if (done % 12 === 0 || done === slots.length) process.stderr.write(`${label}: ${done}/${slots.length} jobs\n`);
        } else payload = msg;
      });
      worker.once("error", fail);
      worker.once("exit", (code) => {
        live.delete(worker);
        if (code !== 0 || !payload) fail(new Error(`${label}: worker exited ${code} without completing its assigned jobs`));
        else complete(payload);
      });
    })));
  } catch (error) {
    await Promise.allSettled([...live].map((worker) => worker.terminate()));
    throw error;
  }
}

function schedule(config) {
  const slots = [];
  const { seeds } = config;
  const slot = (block, family, seed, systems) => slots.push({
    block, family, seed, systems, index: slots.length, quick: config.quick, siegeMaxTicks: config.siegeMaxTicks,
  });
  const put = (block, ids, seedList, systems) => {
    for (const family of ids) for (const seed of seedList) slot(block, family, seed, systems);
  };
  for (const family of SIEGE_FAMILIES) slot("siege", family, `pf-siege-${family}-0`, []);
  put("main", families, config.mainSeeds, MAIN_SYSTEMS);
  put("tight", families, config.mainSeeds, [TIGHT_ON, TIGHT_OFF]);
  put("held-out", families, config.heldOutSeeds, [PF, EXISTING, FIXED]);
  for (const [i, family] of PF_BETRAYAL_FAMILIES.entries()) put("betrayal", [family], seq(seeds.betrayal + i * 8, config.betrayalSeedsPerFamily), [PF, EXISTING]);
  put("unavoidable", [PF_BOX_IN_FAMILY], config.boxSeeds, [PF]);
  put("decision-audit", families, config.decisionAuditSeeds, [PF]);
  put("decision-audit", ["peaceful-control"], config.peacefulAuditSeeds, [PF]);
  for (const [i, family] of families.entries()) {
    if (i % 5 === 0) slot("fairness", family, seeds.fairness + i, [PF]);
    if (i < 3) slot("leakage", family, seeds.leakage + i, [PF]);
    if (!config.quick || i % 4 === 0) slot("oracle", family, config.mainSeeds[0], [ORACLE]);
  }
  return slots;
}

function writeArtifacts(output, report, samples) {
  const traceDirectory = join(output, "sample-traces");
  // An old default-directory run must not satisfy the current run's trace inventory.
  if (existsSync(join(output, MANIFEST)) || existsSync(traceDirectory)) {
    const previous = join(output, "previous-runs", new Date().toISOString().replaceAll(":", "-"));
    mkdirSync(previous, { recursive: true });
    if (existsSync(join(output, MANIFEST))) renameSync(join(output, MANIFEST), join(previous, MANIFEST));
    if (existsSync(traceDirectory)) renameSync(traceDirectory, join(previous, "sample-traces"));
  }
  mkdirSync(traceDirectory, { recursive: true });
  for (const [name, { trace, context }] of Object.entries(samples))
    writeFileSync(join(traceDirectory, `${name}.json`), json({ ...trace, benchmarkEvidence: context }));
  writeFileSync(join(output, MANIFEST), json(report));
}

async function main() {
  if (process.argv.length !== 2) throw new Error("Run with no arguments. PF_BENCH_QUICK=1 selects development coverage; PF_BENCH_WORKERS may lower the worker count.");
  const quick = process.env.PF_BENCH_QUICK === "1";
  const requested = Number(process.env.PF_BENCH_WORKERS ?? availableParallelism());
  if (!Number.isInteger(requested) || requested < 1) throw new Error("PF_BENCH_WORKERS must be a positive integer");
  const workers = Math.max(1, Math.min(quick ? 6 : 8, availableParallelism(), requested));
  // The sealed profile uses the evaluation splits. The development profile uses development seeds only
  // (71001-71999), so iterating on it never exposes evaluation, unseen-betrayal or held-out seeds.
  const seeds = quick
    ? { main: 71001, heldOut: 71901, betrayal: 71001, box: 71101, decisionAudit: 71201, peaceful: 71251, fairness: 71401, leakage: 71501, latency: 71601 }
    : { main: 72001, heldOut: 90001, betrayal: 75001, box: 72101, decisionAudit: 72201, peaceful: 72251, fairness: 72401, leakage: 72501, latency: 72601 };
  const config = {
    profile: quick ? "development-quick" : "sealed-full", quick, workers, defaultEngineId: PF_DEFAULT_ENGINE_ID, seeds,
    families, mainSeeds: seq(seeds.main, quick ? 1 : 6), heldOutSeeds: seq(seeds.heldOut, quick ? 1 : 2),
    betrayalSeedsPerFamily: quick ? 2 : 8, boxSeeds: seq(seeds.box, quick ? 3 : 12),
    decisionAuditSeeds: seq(seeds.decisionAudit, quick ? 1 : 2), peacefulAuditSeeds: seq(seeds.peaceful, quick ? 4 : 8),
    tightMaxFutures: 4, largeReferenceFutures: LARGE_REFERENCE_FUTURES, siegeMaxTicks: quick ? 180 : 480,
  };
  const started = performance.now();
  const models = readBenchModels();
  const prior = installBenchmarkModels(models);
  const slots = schedule(config);
  const integrated = await runWorkers(slots, models, workers, "Parallel Futures closed loop and probes");
  const mainPf = integrated.flatMap((w) => w.records).filter((r) => r.block === "main")
    .flatMap((r) => r.episodes).filter((e) => e.system === PF).flatMap((e) => e.futures);
  const meanFutures = mean(mainPf);
  // A zero-decision regression leaves no matched budget. Do not silently substitute
  // a favorable fixed count or report a matched comparison with no work to match.
  const fixedFutures = meanFutures === null ? null : Math.round(meanFutures);
  const matchedSlots = slots.filter((s) => s.block === "main").map((s, i) => ({
    ...s, systems: [MATCHED], fixedFutures, index: slots.length + i,
  }));
  const matched = fixedFutures > 0 ? await runWorkers(matchedSlots, models, workers, "Matched fixed compute") : [];

  const sequenceAudit = newAudit();
  const latency = [];
  process.stderr.write("Sequential main-thread warm-up and latency measurement (all benchmark workers exited)\n");
  let sequence = slots.length + matchedSlots.length;
  for (const family of families.slice(0, 4))
    runDecisionAudit({ block: "latency-warmup", family, seed: config.seeds.latency, index: sequence++, quick }, sequenceAudit, prior, { warmup: true });
  for (const family of [...families, "peaceful-control"]) {
    const decisionAudit = runDecisionAudit({ block: "latency", family, seed: config.seeds.latency + 1, index: sequence++, quick }, sequenceAudit, prior, { latency: true });
    latency.push(...decisionAudit.times);
  }

  const audits = [...integrated, ...matched, { audit: sequenceAudit, records: [] }];
  const records = audits.flatMap((w) => w.records).sort((a, b) => a.index - b.index);
  const samples = selectSamples(audits.map((w) => w.audit));
  const checkpoint = {
    futuresPriorLoaded: Boolean(prior), futuresPriorStatus: models.futuresPrior === null ? "missing" : JSON.parse(models.futuresPrior).status ?? "unknown",
    sha256ByModel: Object.fromEntries(Object.entries(models).map(([name, data]) => [name, data === null ? null : createHash("sha256").update(data).digest("hex")])),
  };
  const report = buildReport({
    audits, records, samples, config, checkpoint, sequentialLatency: latency,
    metrics: { fixedMatched: { adaptiveDecisions: mainPf.length, adaptiveMean: meanFutures, configuredCount: fixedFutures } },
    runtimeSeconds: (performance.now() - started) / 1000,
  });
  const output = resolve(process.env.PROVE_IT_OUTPUT_DIR ?? join(ROOT, ".runtime-proof", "pf-benchmark-dev"));
  writeArtifacts(output, report, samples);
  console.log(json(report.gates).trimEnd());
  console.log(`${join(output, MANIFEST)} (${report.runtimeSeconds.toFixed(2)} s; ${config.profile})`);
}

if (isMainThread) await main();
else runWorker();
