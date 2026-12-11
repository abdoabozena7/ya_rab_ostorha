import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const OUTPUT_DIR = process.env.PROVE_IT_OUTPUT_DIR
  ? resolve(process.env.PROVE_IT_OUTPUT_DIR)
  : resolve(ROOT, ".runtime-proof", "emergency-decision-intelligence-v1-170202e6", "regressions");

const BASELINE_CHECKPOINT_HASHES = Object.freeze({
  "public/threejs/pako-chase-ppo.json":
    "4383457b1bde028091166df501645b4a66a312c790c344a2668c55231ab77606",
  "public/threejs/pursuit.policy.json":
    "2098fc64b13a3b24f1596ed0274ae67d09046d51a965df16c692453b9e5737c1",
  "public/threejs/tactical-decision-model-v1.json":
    "42a30d7fbd7cdc96b435d955a7d2bc593af8bac8f211c8efcf1c08e892b4fae8",
});

function sha256(relPath) {
  const full = resolve(ROOT, relPath);
  if (!existsSync(full)) return null;
  return createHash("sha256").update(readFileSync(full)).digest("hex");
}

function runNode(args, label) {
  const started = performance.now();
  const proc = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    label,
    exitCode: proc.status ?? 1,
    durationMs: Number((performance.now() - started).toFixed(2)),
    stdoutTail: (proc.stdout ?? "").slice(-1200),
    stderrTail: (proc.stderr ?? "").slice(-1200),
  };
}

mkdirSync(OUTPUT_DIR, { recursive: true });

// 1. Check preserved baseline checkpoints byte-for-byte
const checkpointStatus = {};
let allCheckpointsPreserved = true;
for (const [relPath, expectedHash] of Object.entries(BASELINE_CHECKPOINT_HASHES)) {
  const actualHash = sha256(relPath);
  const ok = actualHash === expectedHash;
  if (!ok) allCheckpointsPreserved = false;
  checkpointStatus[relPath] = { expectedHash, actualHash, preserved: ok };
}

// 2. Check compiled dashboard bundle parity
const bundleRes = runNode(["scripts/build-dashboard.js", "--check"], "bundle-parity");
const bundleParity = bundleRes.exitCode === 0;

// 3. Run existing decision-lab audit (verifying backward preservation of v1 decision lab)
const legacyDecisionAudit = runNode(["tools/run-decision-lab.mjs", "--mode", "audit"], "legacy-decision-audit");

// 4. Run focused standalone + emergency unit test suites
const testFiles = [
  "tests/core.test.js",
  "tests/decision-lab-system.test.js",
  "tests/city-survival.test.js",
  "tests/king-long-physics.test.js",
  "tests/embedded-pursuit-world.test.js",
];
if (existsSync(resolve(ROOT, "tests/emergency-decision-intelligence.test.js"))) {
  testFiles.push("tests/emergency-decision-intelligence.test.js");
}

const unitSuiteRes = runNode(
  ["--test", "--test-skip-pattern=spatial queries", ...testFiles],
  "node-unit-suites",
);

const checks = [bundleRes, legacyDecisionAudit, unitSuiteRes];
const failedSuites =
  checks.filter((c) => c.exitCode !== 0).length + (allCheckpointsPreserved ? 0 : 1);

const report = {
  outcome:
    failedSuites === 0 && bundleParity && allCheckpointsPreserved
      ? "NODE_AND_BUNDLE_REGRESSIONS_PASSED"
      : "NODE_AND_BUNDLE_REGRESSIONS_FAILED",
  at: new Date().toISOString(),
  bundleParity,
  allCheckpointsPreserved,
  failedSuites,
  checkpointStatus,
  suites: checks.map((c) => ({
    label: c.label,
    exitCode: c.exitCode,
    durationMs: c.durationMs,
    ...(c.exitCode !== 0 ? { stdoutTail: c.stdoutTail, stderrTail: c.stderrTail } : {}),
  })),
};

writeFileSync(join(OUTPUT_DIR, "node-regressions.json"), JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
if (failedSuites !== 0) {
  process.exit(1);
}
