// Full Node test-suite regression oracle for Parallel Futures.
// Runs every tests/*.test.js file, retries each failing test alone (sequentially) to separate
// load-sensitive timing tests from persistent failures, and compares the persistent failures with the
// clean pre-change baseline (tests/fixtures/pre-pf-test-baseline.json). Passing means: no test that
// passed on the clean commit fails persistently now.
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT_DIR = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : resolve(ROOT, ".runtime-proof", "pf-test-regressions-scratch");

/** Top-level TAP results: { name, ok } (subtests are indented and ignored). */
export function parseTopLevelTap(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(not ok|ok) \d+ - (.*)$/.exec(line);
    if (!m) continue;
    const name = m[2].replace(/ # (SKIP|TODO)\b.*$/i, "");
    out.push({ name, ok: m[1] === "ok" });
  }
  const num = (key) => {
    const m = new RegExp(`^# ${key} (\\d+)`, "m").exec(text);
    return m ? Number(m[1]) : null;
  };
  return { results: out, tests: num("tests"), pass: num("pass"), fail: num("fail"), cancelled: num("cancelled") };
}

/** TAP escapes '#' and '\\' in names. */
export function unescapeTapName(name) {
  return name.replace(/\\#/g, "#").replace(/\\\\/g, "\\");
}

export function classifyAgainstBaseline(persistent, baseline) {
  const known = new Set([...(baseline.persistentFailures ?? [])]);
  const newPersistent = persistent.filter((n) => !known.has(n));
  const stillFailing = new Set(persistent);
  const fixedSinceBaseline = (baseline.persistentFailures ?? []).filter((n) => !stillFailing.has(n));
  return { newPersistent, fixedSinceBaseline };
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findTestFile(name, files) {
  const plain = unescapeTapName(name);
  for (const f of files) {
    const src = readFileSync(join(ROOT, "tests", f), "utf8");
    if (src.includes(plain)) return f;
  }
  return null;
}

function runNode(args, timeoutMs) {
  const t0 = performance.now();
  const res = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", seconds: (performance.now() - t0) / 1000 };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  mkdirSync(OUTPUT_DIR, { recursive: true });
  // TEST_REGRESSION_BASELINE selects another frozen clean-commit baseline (relative to the repository root).
  const baselinePath = process.env.TEST_REGRESSION_BASELINE || "tests/fixtures/pre-pf-test-baseline.json";
  const baseline = JSON.parse(readFileSync(join(ROOT, baselinePath), "utf8"));
  const files = readdirSync(join(ROOT, "tests")).filter((f) => f.endsWith(".test.js")).sort();
  const full = runNode(["--test", "--test-reporter=tap", "tests/*.test.js"], 75 * 60 * 1000);
  writeFileSync(join(OUTPUT_DIR, "full-suite.tap.log"), full.stdout);
  const parsed = parseTopLevelTap(full.stdout);
  const failing = parsed.results.filter((r) => !r.ok).map((r) => r.name);
  const retries = [];
  const persistent = [];
  const loadSensitive = [];
  for (const name of failing) {
    const file = findTestFile(name, files);
    const target = file ? [`tests/${file}`] : ["tests/*.test.js"];
    let passed = false;
    const attempts = [];
    for (let attempt = 0; attempt < 2 && !passed; attempt++) {
      const r = runNode(
        ["--test", "--test-concurrency=1", "--test-reporter=tap", `--test-name-pattern=^${escapeRegex(unescapeTapName(name))}$`, ...target],
        20 * 60 * 1000,
      );
      const p = parseTopLevelTap(r.stdout);
      const hit = p.results.find((x) => x.name === name);
      attempts.push({ status: r.status, found: Boolean(hit), ok: hit?.ok ?? false, seconds: Number(r.seconds.toFixed(1)) });
      passed = Boolean(hit?.ok);
    }
    retries.push({ name, file, attempts });
    (passed ? loadSensitive : persistent).push(name);
  }
  const { newPersistent, fixedSinceBaseline } = classifyAgainstBaseline(persistent, baseline);
  const selfTest = classifyAgainstBaseline([...persistent, "__synthetic regression probe__"], baseline).newPersistent.includes("__synthetic regression probe__");
  const suiteCompleted = Number.isInteger(parsed.tests) && parsed.tests > 0 && full.status !== null;
  const report = {
    schema: "pf-test-regressions-v1",
    outcome: suiteCompleted && newPersistent.length === 0 && selfTest ? "NO_NEW_TEST_FAILURES" : "NEW_TEST_FAILURES_OR_INCOMPLETE",
    suiteCompleted,
    totalTests: parsed.tests,
    pass: parsed.pass,
    failFirstPass: parsed.fail,
    cancelledFirstPass: parsed.cancelled,
    fullSuiteSeconds: Number(full.seconds.toFixed(1)),
    persistentFailures: persistent,
    newPersistentFailures: newPersistent,
    newPersistentFailureCount: newPersistent.length,
    loadSensitivePassedInIsolation: loadSensitive,
    baselinePath,
    baselinePersistentFailures: baseline.persistentFailures,
    fixedSinceBaseline,
    noNewFailures: newPersistent.length === 0,
    comparatorSelfTestDetectsNewFailure: selfTest,
    retries,
  };
  writeFileSync(join(OUTPUT_DIR, "test-regressions.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ outcome: report.outcome, totalTests: report.totalTests, persistent: persistent.length, newPersistent }));
  if (report.outcome !== "NO_NEW_TEST_FAILURES") process.exit(1);
}
