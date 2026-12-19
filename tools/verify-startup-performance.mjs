// Reproducible A/B check of default Metro City startup on this machine's real browser and GPU.
// Exports a baseline and a candidate git revision (isolated from any in-progress working tree), proves the
// candidate's committed bundle is exactly its own build, then measures both in interleaved runs with
// tools/measure-startup.mjs and writes result.json. Exits 1 when any acceptance check fails.
//
//   node tools/verify-startup-performance.mjs --baseline=HEAD~1 --candidate=HEAD --pairs=3
//   node tools/verify-startup-performance.mjs --disable-khr=1   (negative control: no parallel shader compile)
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)));
const args = new Map(process.argv.slice(2).map((arg) => {
  const [key, ...rest] = arg.replace(/^--/, "").split("=");
  return [key, rest.length ? rest.join("=") : "1"];
}));
const pairs = Math.max(1, Number(args.get("pairs") ?? 3));
const disableKhr = args.get("disable-khr") === "1";
const outDir = resolve(args.get("out") ?? process.env.PROVE_IT_OUTPUT_DIR ?? join(ROOT, "output", "startup-verify"));
mkdirSync(outDir, { recursive: true });

// Acceptance thresholds, fixed from the goal (a much faster first full-quality frame without stalls or
// lower quality), not from measured candidate numbers.
const LIMITS = {
  firstFullQualityFrameRatio: 0.75,
  fullyReadyRatio: 0.6,
  longestTaskAfterReadyMs: 1000,
  vramCachedCellsRatio: 0.9,
  // Settled City frames from the same start pose; a lost environment map or texture shifts them by ~28.
  screenshotMeanAbsDiff: 3,
  screenshotChannelMeanShift: 2,
};

const git = (...a) => execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).trim();
const commitOf = (ref) => git("rev-parse", "--verify", `${ref}^{commit}`);
const EXPORT_PATHS = ["index.html", "package.json", "backend", "config", "scripts", "src", "public",
  "assets/models", "assets/lighting", "assets/textures", "assets/LICENSES.md"];

function exportRevision(commit) {
  // Byte-exact committed content: git archive would otherwise apply this checkout's CRLF conversion.
  const dir = join(os.tmpdir(), "yro-startup-verify", `${commit.slice(0, 12)}-lf`);
  if (existsSync(join(dir, ".export-complete"))) return dir;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const tar = join(dir, "export.tar");
  execFileSync("git", ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "archive", commit, "-o", tar, "--", ...EXPORT_PATHS],
    { cwd: ROOT });
  execFileSync("tar", ["-xf", tar, "-C", dir]);
  rmSync(tar);
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "junction");
  writeFileSync(join(dir, ".export-complete"), commit);
  return dir;
}

// `build-dashboard.js --check` rebuilds every generated asset from the exported sources and compares bytes.
function bundleParity(dir) {
  const run = spawnSync(process.execPath, ["scripts/build-dashboard.js", "--check"], { cwd: dir, encoding: "utf8" });
  return { ok: run.status === 0, output: `${run.stdout}${run.stderr}`.trim() };
}

function measure(dir, label, extra = []) {
  const run = spawnSync(process.execPath, [join(ROOT, "tools", "measure-startup.mjs"), `--root=${dir}`, "--runs=1",
    `--label=${label}`, `--out=${outDir}`, ...extra], { cwd: ROOT, encoding: "utf8", timeout: 600000 });
  const file = join(outDir, `${label}.json`);
  if (run.status !== 0 || !existsSync(file)) {
    throw new Error(`measure-startup failed for ${label}: ${`${run.stdout}${run.stderr}`.slice(-2000)}`);
  }
  return JSON.parse(readFileSync(file, "utf8"));
}

const median = (values) => {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  return v.length ? v[Math.floor((v.length - 1) / 2)] : null;
};

// Pixel comparison of each pair's settled screenshots, decoded by the browser.
async function compareScreenshots(filePairs) {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    return await page.evaluate(async (pairsB64) => {
      const decode = async (b64) => {
        const image = new Image();
        image.src = `data:image/png;base64,${b64}`;
        await image.decode();
        const canvas = new OffscreenCanvas(image.width, image.height);
        const context = canvas.getContext("2d");
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, image.width, image.height).data;
      };
      const out = [];
      for (const [a64, b64] of pairsB64) {
        const [a, b] = [await decode(a64), await decode(b64)];
        if (a.length !== b.length) {
          out.push({ meanAbsDiff: Infinity, channelMeanShift: Infinity });
          continue;
        }
        let diff = 0;
        const sumA = [0, 0, 0], sumB = [0, 0, 0];
        for (let i = 0; i < a.length; i += 4) {
          for (let c = 0; c < 3; c++) {
            diff += Math.abs(a[i + c] - b[i + c]);
            sumA[c] += a[i + c];
            sumB[c] += b[i + c];
          }
        }
        const pixels = a.length / 4;
        out.push({
          meanAbsDiff: +(diff / (pixels * 3)).toFixed(2),
          channelMeanShift: +Math.max(...sumA.map((s, c) => Math.abs(s - sumB[c]) / pixels)).toFixed(2),
        });
      }
      return out;
    }, filePairs.map(([a, b]) => [readFileSync(a).toString("base64"), readFileSync(b).toString("base64")]));
  } finally {
    await browser.close();
  }
}

function summarize(runs) {
  const results = runs.map((r) => r.results[0]);
  const pick = (f) => median(results.map(f));
  return {
    runs: results.length,
    timedOutRuns: runs.reduce((s, r) => s + r.timedOutRuns, 0),
    pageErrors: runs.reduce((s, r) => s + r.pageErrors, 0),
    gpu: results[0]?.gpu ?? null,
    khrParallelCompile: results.every((r) => r.khrParallelCompile),
    median: {
      firstFullQualityFrameMs: pick((r) => r.assetsReady),
      fullyReadyMs: pick((r) => r.allReady),
      longestTaskBeforeReadyMs: pick((r) => r.longestTaskBeforeAssetsMs),
      longestTaskAfterReadyMs: pick((r) => r.longestTaskAfterAssetsMs),
      worstFrameAfterReadyMs: pick((r) => r.windowWorstFrameMs),
      programs: pick((r) => r.quality.programs),
      programsAddedAfterReady: pick((r) => (r.quality.programs ?? 0) - (r.programsAtAssetsReady ?? 0)),
      vramCachedCells: pick((r) => r.quality.vramCachedCells),
    },
    worst: {
      firstFullQualityFrameMs: Math.max(...results.map((r) => r.assetsReady ?? Infinity)),
      longestTaskAfterReadyMs: Math.max(...results.map((r) => r.longestTaskAfterAssetsMs)),
      programsAddedAfterReady: Math.max(...results.map((r) => (r.quality.programs ?? 0) - (r.programsAtAssetsReady ?? 0))),
    },
    display: {
      gpuTier: [...new Set(results.map((r) => r.quality.gpuTier))],
      pixelRatio: [...new Set(results.map((r) => r.quality.pixelRatio))],
      canvas: [...new Set(results.map((r) => r.quality.canvas.join("x")))],
    },
    startupDiagnostics: results.map((r) => r.startupDiagnostics),
    screenshots: runs.map((r) => `${r.label}-0.png`),
  };
}

const baselineCommit = commitOf(args.get("baseline") ?? "HEAD~1");
const candidateCommit = commitOf(args.get("candidate") ?? "HEAD");
const baselineDir = exportRevision(baselineCommit);
const candidateDir = exportRevision(candidateCommit);
const candidateParity = bundleParity(candidateDir);
const tag = disableKhr ? "nokhr-" : "";
const baselineRuns = [];
const candidateRuns = [];
for (let i = 0; i < pairs; i++) {
  baselineRuns.push(measure(baselineDir, `baseline-${tag}${i}`));
  candidateRuns.push(measure(candidateDir, `candidate-${tag}${i}`, disableKhr ? ["--disable-khr=1"] : []));
  console.log(JSON.stringify({ pair: i, baseline: baselineRuns.at(-1).median.assetsReady,
    candidate: candidateRuns.at(-1).median.assetsReady }));
}
const baseline = { commit: baselineCommit, ...summarize(baselineRuns) };
const candidate = { commit: candidateCommit, disableKhr, bundleParity: candidateParity, ...summarize(candidateRuns) };
const ratio = (key) => (baseline.median[key] ? +(candidate.median[key] / baseline.median[key]).toFixed(3) : null);
const ratios = { firstFullQualityFrame: ratio("firstFullQualityFrameMs"), fullyReady: ratio("fullyReadyMs") };
const fingerprints = candidate.startupDiagnostics.map((d) => d?.quality ?? null);
const imageComparisons = await compareScreenshots(baseline.screenshots.map((name, i) =>
  [join(outDir, name), join(outDir, candidate.screenshots[i])]));
const checks = {
  candidateBundleMatchesSource: candidateParity.ok,
  noTimeoutsOrPageErrors: baseline.timedOutRuns + candidate.timedOutRuns + baseline.pageErrors + candidate.pageErrors === 0,
  sameRealGpu: baseline.gpu === candidate.gpu && /NVIDIA|AMD|Radeon|Intel/i.test(candidate.gpu ?? ""),
  parallelCompileUsed: candidate.startupDiagnostics.every((d) => d?.parallelShaderCompile === true),
  fasterFirstFullQualityFrame: ratios.firstFullQualityFrame !== null && ratios.firstFullQualityFrame <= LIMITS.firstFullQualityFrameRatio,
  fasterFullyReady: ratios.fullyReady !== null && ratios.fullyReady <= LIMITS.fullyReadyRatio,
  noFreezeAfterReady: candidate.worst.longestTaskAfterReadyMs <= LIMITS.longestTaskAfterReadyMs,
  noShaderCompilesAfterReady: candidate.worst.programsAddedAfterReady === 0,
  sameDisplayResolution: JSON.stringify(candidate.display) === JSON.stringify(baseline.display),
  fullQualityScene: fingerprints.length > 0 && fingerprints.every((q) => q && q.environmentMap === true &&
    q.failedAssets === 0 && q.skinnedPrototypes > 0 && q.shadowMapSize >= 2048),
  vramCellCacheKept: (candidate.median.vramCachedCells ?? 0) >= LIMITS.vramCachedCellsRatio * (baseline.median.vramCachedCells ?? 0),
  sameRenderedImage: imageComparisons.length === pairs && imageComparisons.every((c) =>
    c.meanAbsDiff <= LIMITS.screenshotMeanAbsDiff && c.channelMeanShift <= LIMITS.screenshotChannelMeanShift),
};
const pass = Object.values(checks).every(Boolean);
const result = { pass, limits: LIMITS, ratios, checks, imageComparisons, baseline, candidate,
  measuredAt: new Date().toISOString(), host: { cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model ?? null } };
writeFileSync(join(outDir, "result.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ pass, ratios, checks, imageComparisons, baseline: baseline.median, candidate: candidate.median }));
process.exitCode = pass ? 0 : 1;
