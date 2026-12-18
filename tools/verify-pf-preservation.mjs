// Preservation oracle for the existing emergency decision intelligence.
// Re-runs tools/run-emergency-benchmark.mjs on the current source and compares every deterministic
// metric (wall-clock latency/runtime fields excluded) with the baseline captured before the
// Parallel Futures work (tests/fixtures/emergency-benchmark-baseline-pre-pf.json).
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT_DIR = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : resolve(ROOT, ".runtime-proof", "pf-preservation-scratch");
const BENCH_DIR = join(OUTPUT_DIR, "emergency-benchmark-rerun");
const VOLATILE = /latency|runtime|Ms$|^at$|durationMs|wallClock/i;

function strip(value) {
  if (Array.isArray(value)) return value.map(strip);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (!VOLATILE.test(key)) out[key] = strip(item);
    }
    return out;
  }
  return value;
}

function compare(expected, actual, path, diffs) {
  if (typeof expected !== typeof actual || Array.isArray(expected) !== Array.isArray(actual)) {
    diffs.push({ path, expected, actual });
    return;
  }
  if (expected && typeof expected === "object") {
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual ?? {})]);
    for (const key of keys) compare(expected[key], actual?.[key], `${path}/${key}`, diffs);
    return;
  }
  if (!Object.is(expected, actual)) diffs.push({ path, expected, actual });
}

export function diffAgainstBaseline(baseline, rerun) {
  const diffs = [];
  compare(baseline.systems, rerun.systems, "/systems", diffs);
  compare(baseline.sharedObservationCandidateShootout, rerun.sharedObservationCandidateShootout, "/shootout", diffs);
  compare(baseline.identicalStreamCandidateReplay, rerun.identicalStreamCandidateReplay, "/identicalStream", diffs);
  compare(baseline.ablations, rerun.ablations, "/ablations", diffs);
  return diffs;
}

function stripBenchmark(dir) {
  const bench = JSON.parse(readFileSync(join(dir, "emergency-benchmark.json"), "utf8"));
  const abl = JSON.parse(readFileSync(join(dir, "emergency-ablations.json"), "utf8"));
  return {
    systems: Object.fromEntries(
      Object.entries(bench.systems).map(([id, sys]) => [id, { aggregate: strip(sys.aggregate), perFamily: strip(sys.perFamily) }]),
    ),
    sharedObservationCandidateShootout: strip(bench.sharedObservationCandidateShootout),
    identicalStreamCandidateReplay: strip(bench.identicalStreamCandidateReplay),
    ablations: strip(abl),
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  mkdirSync(BENCH_DIR, { recursive: true });
  const started = performance.now();
  const run = spawnSync(process.execPath, ["tools/run-emergency-benchmark.mjs"], {
    cwd: ROOT,
    env: { ...process.env, PROVE_IT_OUTPUT_DIR: BENCH_DIR },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const baseline = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/emergency-benchmark-baseline-pre-pf.json"), "utf8"));
  let diffs = [{ path: "/", expected: "benchmark exit 0", actual: `exit ${run.status}` }];
  let selfTestDetects = false;
  if (run.status === 0) {
    const rerun = stripBenchmark(BENCH_DIR);
    diffs = diffAgainstBaseline(baseline, rerun);
    // Self-test of the comparator: a single perturbed metric must be reported.
    const perturbed = JSON.parse(JSON.stringify(rerun));
    perturbed.systems["selected-multistep-decision-model"].aggregate.collisionFreeRate += 0.0001;
    selfTestDetects = diffAgainstBaseline(baseline, perturbed).length > diffs.length;
  }
  const report = {
    schema: "pf-preservation-v1",
    outcome: diffs.length === 0 && selfTestDetects ? "EMERGENCY_BEHAVIOR_PRESERVED" : "EMERGENCY_BEHAVIOR_CHANGED",
    identical: diffs.length === 0,
    diffCount: diffs.length,
    comparatorSelfTestDetectsPerturbation: selfTestDetects,
    benchmarkExitCode: run.status,
    rerunSeconds: Number(((performance.now() - started) / 1000).toFixed(1)),
    baseline: "tests/fixtures/emergency-benchmark-baseline-pre-pf.json",
    diffs: diffs.slice(0, 200),
    benchmarkStderrTail: (run.stderr ?? "").slice(-2000),
  };
  writeFileSync(join(OUTPUT_DIR, "preservation.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ outcome: report.outcome, diffCount: report.diffCount, selfTest: selfTestDetects }));
  if (report.outcome !== "EMERGENCY_BEHAVIOR_PRESERVED") process.exit(1);
}
