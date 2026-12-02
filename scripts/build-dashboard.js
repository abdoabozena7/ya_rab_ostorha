import { build } from "esbuild";
import { copyFile, readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== "--check")) {
  console.error("Usage: node scripts/build-dashboard.js [--check]");
  process.exit(2);
}
const check = args.length === 1;
const script = { format: "iife", platform: "browser", target: "es2022" };
const jobs = [
  ["frontend/dashboard.js", "frontend/dashboard.bundle.js", script],
  ["frontend/gta-live.js", "frontend/gta-live.bundle.js", script],
  ["frontend/dashboard-theme.css", "frontend/dashboard.styles.css", { external: ["/public/*"] }],
  ["src/main.js", "public/threejs/game.bundle.js", script],
  ["src/reinforcement/pursuit-lab-worker.js", "public/threejs/pursuit-lab-worker.bundle.js", script],
  ["src/ui/styles.css", "public/threejs/game.styles.css"],
];
let checked = 0;
const mismatches = [];

async function compare(path, generated) {
  const name = relative(root, path).replaceAll("\\", "/");
  try {
    if (!(await readFile(path)).equals(generated)) mismatches.push(`Outdated generated asset: ${name}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    mismatches.push(`Missing generated asset: ${name}`);
  }
  checked++;
}

for (const [entry, outfile, options] of jobs) {
  const result = await build({
    absWorkingDir: root, entryPoints: [entry], outfile, bundle: true,
    ...options, write: !check, logLevel: check ? "warning" : "info",
  });
  if (check) for (const file of result.outputFiles) await compare(file.path, file.contents);
}

const license = resolve(root, "node_modules/three/LICENSE");
const notice = resolve(root, "public/threejs/THREE-LICENSE.txt");
if (check) {
  await compare(notice, await readFile(license));
  if (mismatches.length) {
    console.error(mismatches.join("\n"));
    console.error("Regenerate the checked-in assets with npm run build:dashboard.");
    process.exitCode = 1;
  } else console.log(`Bundle parity verified: ${checked} generated assets match byte-for-byte.`);
} else await copyFile(license, notice);
