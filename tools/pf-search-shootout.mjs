// Parallel Futures engine shootout / development harness (DEV seeds only by default).
//
// node tools/pf-search-shootout.mjs --engines voi,cem,tree,existing [--split dev|eval] [--seeds 3]
//      [--families all|id1,id2] [--workers 8] [--config '{"fixedFutures":8}'] [--tag name] [--out DIR]
//
// Every engine runs inside the same integrated controller (8-state FSM, closed-loop replanner,
// independent safety layer, learned residual world model, GRU actor-critic) through
// `candidateOverride`; "existing" is the unchanged selected multi-step model. Closed-loop outcomes come
// from the standalone emergency scenario plant; traces are validated against the trace schema.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SPLITS = Object.freeze({ dev: 71001, eval: 72001 });

function parseArgs(argv) {
  const out = { engines: ["voi"], split: "dev", seeds: 3, families: "all", workers: Math.max(1, Math.min(10, os.cpus().length - 2)), config: {}, tag: "shootout", out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const v = argv[i + 1];
    if (a === "--engines") { out.engines = v.split(","); i++; }
    else if (a === "--split") { out.split = v; i++; }
    else if (a === "--seeds") { out.seeds = Number(v); i++; }
    else if (a === "--families") { out.families = v; i++; }
    else if (a === "--workers") { out.workers = Number(v); i++; }
    else if (a === "--config") { out.config = JSON.parse(v); i++; }
    else if (a === "--tag") { out.tag = v; i++; }
    else if (a === "--out") { out.out = v; i++; }
  }
  return out;
}

const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const pct = (a, p) => {
  if (!a.length) return 0;
  const s = a.slice().sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))];
};
function spearman(xs, ys) {
  const n = xs.length;
  if (n < 3) return 0;
  const rank = (arr) => {
    const idx = arr.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
    const r = new Array(n);
    for (let i = 0; i < n; ) {
      let j = i;
      while (j + 1 < n && idx[j + 1][0] === idx[i][0]) j++;
      const avg = (i + j) / 2;
      for (let k = i; k <= j; k++) r[idx[k][1]] = avg;
      i = j + 1;
    }
    return r;
  };
  const rx = rank(xs), ry = rank(ys);
  const mx = mean(rx), my = mean(ry);
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) { num += (rx[i] - mx) * (ry[i] - my); dx += (rx[i] - mx) ** 2; dy += (ry[i] - my) ** 2; }
  return dx > 0 && dy > 0 ? num / Math.sqrt(dx * dy) : 0;
}

async function workerMain() {
  const imp = (p) => import(pathToFileURL(resolve(ROOT, p)).href);
  const lib = await imp("src/core/emergency-scenario-library.js");
  const ic = await imp("src/reinforcement/emergency-integrated-controller.js");
  const ppoM = await imp("src/reinforcement/emergency-temporal-ppo.js");
  const wsM = await imp("src/reinforcement/emergency-world-state.js");
  const pf = await imp("src/reinforcement/parallel-futures.js");
  const contracts = await imp("src/reinforcement/parallel-futures-contracts.js");
  const ppo = ppoM.EmergencyTemporalActorCritic.fromJSON(JSON.parse(readFileSync(resolve(ROOT, "public/threejs/emergency-intervention-ppo-v1.json"), "utf8")));
  const wm = wsM.LearnedResidualWorldModel.fromJSON(JSON.parse(readFileSync(resolve(ROOT, "public/threejs/emergency-world-model-v1.json"), "utf8")));
  ic.setDefaultEmergencyModels({ temporalPolicy: ppo, residualWorldModel: wm });
  let futuresPrior = null;
  try {
    const learning = await imp("src/reinforcement/parallel-futures-learning.js");
    if (typeof learning.loadFuturesPriorFromFile === "function") futuresPrior = learning.loadFuturesPriorFromFile(resolve(ROOT, "public/threejs/parallel-futures-prior-v1.json"));
  } catch { futuresPrior = null; }
  const engines = new Map();
  for (const job of workerData.jobs) {
    if (job.engine === "existing" || engines.has(job.engine)) continue;
    engines.set(job.engine, await imp(`src/reinforcement/parallel-futures-search-${job.engine}.js`));
  }
  const results = [];
  for (const job of workerData.jobs) {
    const traces = [];
    let candidateOverride = null;
    if (job.engine !== "existing") {
      candidateOverride = pf.createParallelFuturesCandidate(engines.get(job.engine), {
        config: workerData.config,
        futuresPrior: workerData.config?.learning?.useLearnedPrior === false ? null : futuresPrior,
        onTrace: (trace) => traces.push(trace),
      });
    }
    const world = lib.createStandaloneEmergencyScenario(job.family, job.seed);
    const ctrl = ic.createIntegratedEmergencyController({ systemId: "selected-multistep-decision-model", recordTrace: false, ...(candidateOverride ? { candidateOverride } : {}) });
    const lat = [];
    let error = null;
    let ticks = 0;
    try {
      while (!lib.evaluateEmergencyEpisodeOutcome(world).done && ticks < 2400) {
        const out = ctrl.step(world, lib.getEmergencyScenarioHumanCommand(world));
        lat.push(out.decisionLatencyMs ?? 0);
        lib.stepStandaloneEmergencyScenario(world, out.appliedCommand);
        ticks++;
      }
    } catch (e) {
      error = String(e?.stack ?? e).slice(0, 1200);
    }
    const o = lib.evaluateEmergencyEpisodeOutcome(world);
    let invalid = 0;
    const firstErrors = [];
    const decisions = traces.map((t) => {
      const v = contracts.validatePlanningTrace(t);
      if (!v.ok) {
        invalid++;
        if (firstErrors.length < 3) firstErrors.push(v.errors.slice(0, 4));
      }
      return {
        complexity: t.complexity.score,
        level: t.complexity.level,
        futures: t.budget.used.futures,
        maxFutures: t.budget.maxFutures,
        depth: t.budget.used.maxDepthReached,
        pruned: t.budget.used.pruned,
        unexplored: t.budget.used.unexplored,
        stopReason: t.budget.stopReason,
        wallMs: t.timing.planningWallMs,
        modeledMs: t.timing.modeledLatencyMs,
        deadlineMet: t.timing.deadlineMet,
        intervene: t.intervene,
        tier: t.selectionTier,
        branched: t.candidates.some((c) => c.origin === "branch" && c.status === "evaluated"),
        selectedOrigin: t.candidates.find((c) => c.id === t.selectedId)?.origin ?? null,
        selectedFamily: t.candidates.find((c) => c.id === t.selectedId)?.family ?? null,
        priorSource: t.rl.priorSource,
      };
    });
    results.push({
      engine: job.engine,
      family: job.family,
      seed: job.seed,
      error,
      ticks,
      solvable: o.scenario?.solvableCollisionFree !== false,
      collisionFree: Boolean(o.collisionFree),
      egoCollisionFree: Boolean(o.egoCollisionFree),
      secondaryCollision: Boolean(o.secondaryCollision) || o.events.some((e) => e.side === "rear") || Boolean(o.chainReactionTriggered),
      severityProxy: o.severityProxy ?? 0,
      safeRecovery: Boolean(o.safeRecovery),
      meanTickLatencyMs: mean(lat),
      maxTickLatencyMs: lat.length ? Math.max(...lat) : 0,
      invalidTraces: invalid,
      traceErrors: firstErrors,
      decisions,
    });
    parentPort.postMessage({ type: "progress" });
  }
  parentPort.postMessage({ type: "done", results });
}

function summarize(engine, runs) {
  const solv = runs.filter((r) => r.solvable);
  const decisions = runs.flatMap((r) => r.decisions);
  const fut = decisions.map((d) => d.futures);
  const byLevel = {};
  for (const d of decisions) (byLevel[d.level] ??= []).push(d.futures);
  const complexRuns = decisions.filter((d) => d.level === "complex" || d.level === "extreme");
  return {
    engine,
    episodes: runs.length,
    errors: runs.filter((r) => r.error).length,
    collisionFreeSolvable: Number(mean(solv.map((r) => (r.collisionFree ? 1 : 0))).toFixed(4)),
    collisionFreeAll: Number(mean(runs.map((r) => (r.collisionFree ? 1 : 0))).toFixed(4)),
    egoCollisionFree: Number(mean(runs.map((r) => (r.egoCollisionFree ? 1 : 0))).toFixed(4)),
    secondaryRate: Number(mean(runs.map((r) => (r.secondaryCollision ? 1 : 0))).toFixed(4)),
    meanSeverity: Number(mean(runs.map((r) => r.severityProxy)).toFixed(2)),
    safeRecovery: Number(mean(runs.map((r) => (r.safeRecovery ? 1 : 0))).toFixed(4)),
    decisions: decisions.length,
    invalidTraces: runs.reduce((s, r) => s + r.invalidTraces, 0),
    futuresMean: Number(mean(fut).toFixed(2)),
    futuresMedian: pct(fut, 0.5),
    futuresP95: pct(fut, 0.95),
    futuresMedianByLevel: Object.fromEntries(Object.entries(byLevel).map(([k, v]) => [k, pct(v, 0.5)])),
    spearmanComplexityVsFutures: Number(spearman(decisions.map((d) => d.complexity), fut).toFixed(3)),
    distinctCounts: new Set(fut).size,
    branchingRateComplex: Number(mean(complexRuns.map((d) => (d.branched ? 1 : 0))).toFixed(3)),
    prunedTotal: decisions.reduce((s, d) => s + d.pruned, 0),
    budgetViolations: decisions.filter((d) => d.futures > d.maxFutures).length,
    wallMsMean: Number(mean(decisions.map((d) => d.wallMs)).toFixed(3)),
    wallMsP95: Number(pct(decisions.map((d) => d.wallMs), 0.95).toFixed(3)),
    modeledMsMax: Number(Math.max(0, ...decisions.map((d) => d.modeledMs)).toFixed(3)),
    deadlineMisses: decisions.filter((d) => !d.deadlineMet).length,
    stopReasons: decisions.reduce((m, d) => ((m[d.stopReason] = (m[d.stopReason] ?? 0) + 1), m), {}),
    selectedOrigins: decisions.reduce((m, d) => ((m[d.selectedOrigin] = (m[d.selectedOrigin] ?? 0) + 1), m), {}),
    failures: runs.filter((r) => !r.collisionFree && r.solvable).map((r) => `${r.family}#${r.seed}`),
  };
}

if (isMainThread) {
  const args = parseArgs(process.argv.slice(2));
  const lib = await import(pathToFileURL(resolve(ROOT, "src/core/emergency-scenario-library.js")).href);
  const families = args.families === "all" ? lib.EMERGENCY_SURVIVE_SCENARIO_IDS.slice() : args.families.split(",");
  const base = SPLITS[args.split] ?? Number(args.split);
  const jobs = [];
  for (const engine of args.engines) for (const family of families) for (let s = 0; s < args.seeds; s++) jobs.push({ engine, family, seed: base + s });
  const outDir = resolve(args.out ?? join(ROOT, ".runtime-proof", "pf-dev-shootout", args.tag));
  mkdirSync(outDir, { recursive: true });
  const nW = Math.max(1, Math.min(args.workers, jobs.length));
  const buckets = Array.from({ length: nW }, () => []);
  jobs.forEach((j, i) => buckets[i % nW].push(j));
  const started = performance.now();
  let done = 0;
  const all = (await Promise.all(buckets.map((bucket) => new Promise((res, rej) => {
    const w = new Worker(fileURLToPath(import.meta.url), { workerData: { jobs: bucket, config: args.config } });
    w.on("message", (m) => {
      if (m.type === "progress") {
        done++;
        if (done % 10 === 0 || done === jobs.length) process.stderr.write(`  ${done}/${jobs.length} episodes\n`);
      } else if (m.type === "done") res(m.results);
    });
    w.on("error", rej);
  })))).flat();
  const summary = { tag: args.tag, split: args.split, seedsPerFamily: args.seeds, families, config: args.config, seconds: Number(((performance.now() - started) / 1000).toFixed(1)), engines: {} };
  for (const engine of args.engines) summary.engines[engine] = summarize(engine, all.filter((r) => r.engine === engine));
  writeFileSync(join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  writeFileSync(join(outDir, "episodes.json"), `${JSON.stringify(all, null, 1)}\n`);
  for (const [k, s] of Object.entries(summary.engines)) {
    console.log(`${k.padEnd(9)} CFsolv=${s.collisionFreeSolvable} CF=${s.collisionFreeAll} sec=${s.secondaryRate} sev=${s.meanSeverity} | dec=${s.decisions} fut mean=${s.futuresMean} med=${s.futuresMedian} p95=${s.futuresP95} rho=${s.spearmanComplexityVsFutures} distinct=${s.distinctCounts} branchC=${s.branchingRateComplex} pruned=${s.prunedTotal} | wall p95=${s.wallMsP95}ms modeledMax=${s.modeledMsMax} miss=${s.deadlineMisses} invalid=${s.invalidTraces} err=${s.errors}`);
    if (s.failures.length) console.log(`          failures: ${s.failures.join(" ")}`);
  }
  console.log(`summary: ${join(outDir, "summary.json")} (${summary.seconds}s)`);
} else {
  workerMain().catch((e) => {
    parentPort.postMessage({ type: "done", results: [{ engine: "?", family: "?", seed: 0, error: String(e?.stack ?? e), decisions: [], invalidTraces: 0 }] });
  });
}
