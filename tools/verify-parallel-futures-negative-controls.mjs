import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

async function main() {
  const output = resolve(process.env.PROVE_IT_OUTPUT_DIR ||
    fileURLToPath(new URL("../.runtime-proof/pf-negative-controls-dev/", import.meta.url)));
  const artifact = resolve(output, "pf-negative-controls.json");
  await mkdir(output, { recursive: true });
  await rm(artifact, { force: true });
  if (process.argv.length !== 2) throw new Error("Run with no arguments; set PROVE_IT_OUTPUT_DIR to change the output directory.");

  // Import inside the error boundary so a broken audit import cannot masquerade as an expected exit 1.
  const { runNegativeControls } = await import("./lib/pf-negative-controls.mjs");
  const { checkpoint, faults } = runNegativeControls();
  const entries = Object.entries(faults);
  const missed = entries.filter(([, fault]) => !fault.detected || !fault.cleanPassed).map(([id]) => id);
  const allFaultsDetected = entries.length === 8 && missed.length === 0;
  const report = { schema: "pf-negative-controls-v1", allFaultsDetected, faultsInjected: entries.length, checkpoint, faults };
  await writeFile(artifact, `${JSON.stringify(report, null, 2)}\n`);
  console.log(allFaultsDetected ? "All eight faults detected; all clean controls passed." : `Negative controls not established: ${missed.join(", ")}`);
  return allFaultsDetected ? 1 : 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error("PF negative-control harness error:", error);
  process.exitCode = 2;
}
