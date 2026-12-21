#!/usr/bin/env node
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compareSequences } from "./lib/ui-redesign-audit.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT = join(ROOT, ".runtime-proof", "ui-redesign-dev");
const args = process.argv.slice(2);
const outputFlag = args.indexOf("--output");
const outputArg = outputFlag === -1 ? null : args.splice(outputFlag, 2)[1];
if ((args.length !== 0 && args.length !== 2) || args.some((arg) => arg.startsWith("--")) ||
    (outputFlag !== -1 && (!outputArg || outputArg.startsWith("--")))) {
  console.error("Usage: node tools\\compare-ui-redesign.mjs [before.json after.json] [--output DIRECTORY]");
  process.exit(2);
}
const out = resolve(outputArg ?? process.env.PROVE_IT_OUTPUT_DIR ?? DEFAULT);
const paths = ["before", "after"].map((variant, i) => resolve(args[i] ?? join(DEFAULT, variant, `ui-redesign-${variant}.json`)));
const [before, after] = await Promise.all(paths.map(async (path, i) => {
  const report = JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
  if (report.schema !== "ui-redesign-browser-v1" || report.variant !== ["before", "after"][i] ||
      typeof report.captures !== "object" || report.captures === null) {
    throw new Error(`Not a ${["before", "after"][i]} UI redesign browser report: ${path}`);
  }
  return report;
}));

const number = (value) => Number.isFinite(value) ? value : null;
const diff = (a, b) => Number.isFinite(a) && Number.isFinite(b) ? b - a : null;
const reduction = (a, b) => Number.isFinite(a) && a > 0 && Number.isFinite(b) ? 100 * (a - b) / a : null;
const keys = (a, b) => [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])];
const href = (path) => {
  const local = relative(out, path);
  return isAbsolute(local) ? pathToFileURL(path).href : local.split(sep).map(encodeURIComponent).join("/");
};
async function imageHref(path, variant, id) {
  if (!isAbsolute(relative(out, path))) return href(path);
  if (!/^[a-z0-9-]+__\d+x\d+$/.test(id)) throw new Error(`Invalid screenshot key: ${id}`);
  // Windows cannot express a relative path across drives. Stage only the evidence images on that drive.
  const directory = join(out, "images", variant);
  const local = join(directory, `${id}.png`);
  await mkdir(directory, { recursive: true });
  await copyFile(path, local);
  return href(local);
}
const coveragePairs = await Promise.all(keys(before.captures, after.captures).map(async (id) => {
  const a = before.captures[id];
  const b = after.captures[id];
  const result = await Promise.all([a, b].map(async (s, i) => s && {
    status: s.status, evidence: s.evidence ?? null, reason: s.reason ?? null,
    image: s.path ? await imageHref(resolve(dirname(paths[i]), s.path), i ? "after" : "before", id) : null,
    coverage: s.coverage?.fraction ?? null, coveragePolicy: s.coverage?.policy ?? null,
    context: s.context ?? null, audit: s.audit ?? null,
  }));
  const matchedEvidence = result.every((s) => s?.status === "captured") && a.evidence === b.evidence;
  const matchedCoveragePolicy = matchedEvidence && Boolean(result[0].coveragePolicy) &&
    result[0].coveragePolicy === result[1].coveragePolicy;
  return {
    id, state: (a ?? b).state, viewport: (a ?? b).viewport, group: (a ?? b).group, mobile: (a ?? b).mobile,
    supplemental: (a ?? b).supplemental, before: result[0] ?? null, after: result[1] ?? null,
    matchedEvidence, matchedCoveragePolicy,
    reductionPct: matchedCoveragePolicy ? reduction(result[0]?.coverage, result[1]?.coverage) : null,
  };
}));

const parity = keys(before.controls, after.controls).map((id) => {
  const a = before.controls?.[id] ?? null;
  const b = after.controls?.[id] ?? null;
  const comparable = [a, b].every((control) => control && !["skipped", "not-applicable"].includes(control.status));
  const status = !comparable ? "not-comparable" : a.status !== b.status ? "mismatch" :
    a.status === "passed" ? "parity" : "same-failure";
  return {
    id, selector: b?.selector ?? a?.selector ?? null, status, sameResult: comparable ? a.status === b.status : null,
    revealCostDelta: diff(a?.revealCost, b?.revealCost), handlerLatencyDeltaMs: diff(a?.handlerLatencyMs, b?.handlerLatencyMs),
    before: a, after: b,
  };
});
function compareAssets(device) {
  const a = before.browser?.[device]?.assets;
  const b = after.browser?.[device]?.assets;
  return Object.fromEntries(keys(a, b).map((file) => [file, {
    before: a?.[file] ?? null, after: b?.[file] ?? null,
    identical: a?.[file] && b?.[file] ? a[file].sha256 === b[file].sha256 : null,
  }]));
}
const assetComparison = compareAssets("desktop");
const mobileAssetComparison = compareAssets("mobile");
const versionDrift = Object.fromEntries([before, after].map((r) => {
  const desktop = r.browser?.desktop?.assets ?? {};
  const mobile = r.browser?.mobile?.assets ?? {};
  return [r.variant, [...new Set([...(r.assets?.drift ?? []).map(({ file }) => file),
    ...Object.keys(desktop).filter((file) => mobile[file] && desktop[file].sha256 !== mobile[file].sha256)])]];
}));
const inventory = {
  available: Boolean(before.inventory && after.inventory),
  missingAfter: before.inventory && after.inventory ? before.inventory.ids.filter((id) => !after.inventory.ids.includes(id)) : null,
  addedAfter: before.inventory && after.inventory ? after.inventory.ids.filter((id) => !before.inventory.ids.includes(id)) : null,
  duplicatesBefore: before.inventory?.duplicateIds ?? null,
  duplicatesAfter: after.inventory?.duplicateIds ?? null,
  optionalMissingAfter: Object.entries(after.inventory?.optional ?? {}).filter(([, count]) => !count).map(([selector]) => selector),
};
const perfMetrics = (p) => p && {
  durationMs: number(p.durationMs), fps: number(p.fps), longTaskCount: number(p.longTasks?.count),
  longTaskDurationMs: number(p.longTasks?.durationMs), ...p.cdp,
};
const performance = Object.fromEntries(["driving", "contexts"].map((key) => {
  const a = perfMetrics(before.performance?.[key]) ?? null;
  const b = perfMetrics(after.performance?.[key]) ?? null;
  return [key, { before: a, after: b, delta: Object.fromEntries(keys(a, b).map((name) => [name, diff(a?.[name], b?.[name])])),
    actionsBefore: before.performance?.[key]?.actions ?? [], actionsAfter: after.performance?.[key]?.actions ?? [] }];
}));
const invariance = {
  withinBefore: before.invariance?.result ?? { status: "unavailable" },
  withinAfter: after.invariance?.result ?? { status: "unavailable" },
  afterUiExerciseComplete: after.invariance?.uiExerciseComplete ?? null,
  afterUiToggles: after.invariance?.toggles ?? [],
  crossVariant: compareSequences(before.invariance?.noUi, after.invariance?.noUi),
};
const aggregates = Object.fromEntries(["driving", "cinematic", "studio"].map((group) => {
  const shots = coveragePairs.filter((row) => row.group === group && row.matchedCoveragePolicy && !row.supplemental);
  const mean = (variant) => shots.length ? shots.reduce((sum, row) => sum + row[variant].coverage, 0) / shots.length : null;
  const a = mean("before");
  const b = mean("after");
  return [group, { matchedPairs: shots.length, before: a, after: b, reductionPct: reduction(a, b) }];
}));
const identicalAssets = ["index.html", "game.bundle.js", "game.styles.css"].every((file) => assetComparison[file]?.identical);
const comparison = {
  schema: "ui-redesign-comparison-v1", generatedAt: new Date().toISOString(),
  reports: paths.map(href), completed: { before: before.completed, after: after.completed },
  elapsedMs: { before: before.elapsedMs, after: after.elapsedMs }, assetComparison, mobileAssetComparison,
  assetSnapshots: { before: before.assets ?? null, after: after.assets ?? null },
  versionDrift, identicalAssets,
  inventory, coveragePairs, aggregates, parity, invariance, performance,
  performanceRetries: { before: before.performanceRetries ?? [], after: after.performanceRetries ?? [] },
  console: { before: before.errors ?? [], after: after.errors ?? [] },
  findings: { before: before.findings ?? [], after: after.findings ?? [] },
};

const fmt = (n, d = 2) => Number.isFinite(n) ? n.toFixed(d) : "—";
const pct = (f) => Number.isFinite(f) ? `${fmt(f * 100)}%` : "—";
const md = (s) => String(s ?? "—").replaceAll("|", "\\|").replaceAll("\n", " ");
const row = (cells) => `| ${cells.map(md).join(" | ")} |`;
const table = (labels, rows) => [row(labels), row(labels.map(() => "---")), ...rows.map(row), ""];
const assetNote = identicalAssets ? "All three delivered assets are byte-identical; this does not evaluate a UI redesign."
  : "SHA-256 identities are recorded from the browser responses. An unchanged JS hash can mean current HTML/CSS was tested with an older bundle.";
const driftNote = Object.entries(versionDrift).filter(([, files]) => files.length)
  .map(([variant, files]) => `${variant} served different asset bytes during the run (${files.join(", ")}); these captures are development snapshots, not one build.`).join(" ");
const cell = (s) => s?.status === "captured" ? `${pct(s.coverage)} · ${s.evidence}` : `${s?.status ?? "absent"}: ${s?.reason ?? "not reported"}`;
const auditCount = (s) => s?.audit ? `${s.audit.overlaps.length} / ${s.audit.clipped.length} / ${s.audit.textOverflow.length}` : "—";
const overlapNames = (s) => s?.audit?.overlaps.map(({ a, b }) => `${a} × ${b}`).join("; ") || "—";
const showCoverage = [
  "# UI redesign browser comparison", "", assetNote, "", driftNote, "",
  ...table(["Device", "Browser response", "Identical", "Before SHA-256", "After SHA-256"],
    [["desktop", assetComparison], ["mobile", mobileAssetComparison]].flatMap(([device, assets]) => Object.entries(assets)
      .map(([file, info]) => [device, file, info.identical, info.before?.sha256, info.after?.sha256]))),
  "## UI coverage", "",
  "Positive reduction means less estimated screen area painted. Only pairs with the same evidence class and measurement policy are aggregated.", "",
  ...table(["Group", "Matched pairs", "Before", "After", "Reduction %"], Object.entries(aggregates)
    .map(([group, v]) => [group, v.matchedPairs, pct(v.before), pct(v.after), fmt(v.reductionPct)])),
  ...table(["State", "Viewport", "Before", "After", "Reduction %", "Same evidence"], coveragePairs
    .map((v) => [v.state, v.viewport, cell(v.before), cell(v.after), fmt(v.reductionPct), v.matchedEvidence ? "yes" : "no"])),
  "## Controls and IDs", "",
  `- Control mismatches: ${parity.filter((v) => v.status === "mismatch").map(({ id }) => id).join(", ") || "none observed"}`,
  `- Missing IDs: ${inventory.missingAfter?.join(", ") || (inventory.available ? "none" : "inventory unavailable")}`,
  `- Optional redesign UI missing at READY: ${inventory.optionalMissingAfter.join(", ") || "none reported"}`,
  `- Duplicate IDs before: ${inventory.duplicatesBefore?.map(({ id, count }) => `${id} (${count})`).join(", ") || "none reported"}`,
  `- Duplicate IDs after: ${inventory.duplicatesAfter?.map(({ id, count }) => `${id} (${count})`).join(", ") || "none reported"}`, "",
  ...table(["Control", "Result", "Before", "After", "Reveal before → after", "Oracle latency ms before → after"], parity.map((v) =>
    [v.id, v.status, v.before?.status, v.after?.status, `${v.before?.revealCost ?? "—"} → ${v.after?.revealCost ?? "—"}`,
      `${v.before?.handlerLatencyMs ?? "—"} → ${v.after?.handlerLatencyMs ?? "—"}`])),
  "## Layout audit", "", "Counts: overlaps / clipped elements / overflowing text. JSON includes coordinates and text.", "",
  ...table(["State", "Viewport", "Before", "After", "Before overlap pairs", "After overlap pairs"], coveragePairs
    .map((v) => [v.state, v.viewport, auditCount(v.before), auditCount(v.after), overlapNames(v.before), overlapNames(v.after)])),
  "## World effect layers excluded from coverage", "",
  ...table(["State", "Viewport", "Before", "After"], coveragePairs
    .filter((v) => v.before?.audit?.effectLayers?.length || v.after?.audit?.effectLayers?.length).map((v) =>
      [v.state, v.viewport, v.before?.audit?.effectLayers?.map(({ layer, visible }) =>
        visible === false ? `${layer} (inactive)` : layer).join(", "),
      v.after?.audit?.effectLayers?.map(({ layer, visible }) => visible === false ? `${layer} (inactive)` : layer).join(", ")])),
  "## Simulation invariance", "",
  ...table(["Check", "Result", "Compared samples", "First divergence"], [
    ["Before: no UI vs UI", invariance.withinBefore], ["After: no UI vs UI", invariance.withinAfter],
    ["Before vs after: no UI", invariance.crossVariant],
  ].map(([label, v]) => [label, v.status, v.comparedSteps, v.firstDivergence ? JSON.stringify(v.firstDivergence) : "—"])),
  `After UI exercise complete: ${invariance.afterUiExerciseComplete ?? "unavailable"}.`, "",
  "## Performance", "",
  "These are local observations, not an isolated benchmark. CDP duration units are seconds; compare the window lengths and exercised controls alongside cost deltas.",
  ...(before.performanceRetries?.length || after.performanceRetries?.length
    ? ["Asset-checked performance retries are recorded separately in the JSON; original failures are retained."] : []), "",
  ...table(["Condition", "Metric", "Before", "After", "After − Before"], Object.entries(performance)
    .flatMap(([condition, v]) => keys(v.before, v.after).map((name) =>
      [condition, name, fmt(v.before?.[name], 4), fmt(v.after?.[name], 4), fmt(v.delta[name], 4)]))),
  `Console/page errors: ${comparison.console.before.length} before / ${comparison.console.after.length} after (see JSON).`, "",
].join("\n");

const esc = (s) => String(s ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const card = (s, label, title) => `<figure><figcaption>${label} · ${esc(cell(s))}</figcaption>${
  s?.image ? `<a href="${esc(s.image)}"><img loading="lazy" src="${esc(s.image)}" alt="${esc(label + " · " + title)}"></a>` :
    `<p>${esc(s?.reason || "No screenshot recorded")}</p>`}</figure>`;
const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ya Rab Ostorha — UI redesign contact sheet</title>
<style>
body{margin:clamp(.65rem,2vw,2rem);background:#10141a;color:#ecf0f3;font:16px system-ui}
article{border-top:1px solid #4f5b69;padding:1rem 0} h2{margin:.25rem 0}
.pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1rem}
figure{margin:0;padding:.6rem;background:#1a2532}figcaption{margin-bottom:.55rem}
img{display:block;width:100%;height:auto}p{color:#c6ced5}a{color:#99ceff}
</style>
<h1>Ya Rab Ostorha — UI redesign contact sheet</h1>
<p>${esc(assetNote)} ${esc(driftNote)}</p><p><a href="ui-redesign-comparison.md">Comparison tables</a> ·
<a href="ui-redesign-comparison.json">Raw comparison data</a></p>
${coveragePairs.map((v) => `<article><h2>${esc(v.state)} · ${esc(v.viewport)}</h2><div class="pair">${
  card(v.before, "Before", v.id)}${card(v.after, "After", v.id)}</div></article>`).join("\n")}
</html>
`;
await mkdir(out, { recursive: true });
await Promise.all([
  writeFile(join(out, "ui-redesign-comparison.json"), `${JSON.stringify(comparison, null, 2)}\n`),
  writeFile(join(out, "ui-redesign-comparison.md"), showCoverage),
  writeFile(join(out, "ui-redesign-contact-sheet.html"), html),
]);
console.log(`Wrote UI comparison tables and contact sheet to ${out} (${coveragePairs.length} state/viewport pairs)`);
