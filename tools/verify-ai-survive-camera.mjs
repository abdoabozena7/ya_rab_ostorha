import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = process.env.PROVE_IT_OUTPUT_DIR ?? join(root, ".runtime-proof", "ai-survive-camera-local");
const { values } = parseArgs({ options: { python: { type: "string", default: "python" } } });
await mkdir(output, { recursive: true });

const lock = createServer().listen(0, "127.0.0.1");
await once(lock, "listening");
const port = lock.address().port;
await new Promise((resolve, reject) => lock.close(error => error ? reject(error) : resolve()));
const base = `http://127.0.0.1:${port}`;
const server = spawn(values.python, ["-m", "backend.threejs.server", "--host", "127.0.0.1", "--port", String(port)],
  { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
const serverClosed = once(server, "close");
let browser, page;
const report = { scope: "Live rendered crossing fixture in the Metro plant at a controlled wall-time pace; not a full chase" };
try {
  for (let attempt = 0; ; attempt++) {
    if (server.exitCode !== null || attempt >= 60) throw new Error("Owned standalone server did not start");
    try { if ((await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) })).ok) break; }
    catch (error) { if (attempt === 59) throw error; }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  browser = await chromium.launch({ args: ["--use-angle=d3d11", "--enable-unsafe-swiftshader"] });
  page = await browser.newPage({ viewport: { width: 1100, height: 720 } });
  await page.addInitScript(() => localStorage.setItem("ya-rab-metro-graphics-v1", JSON.stringify({ preset: "performance" })));
  const wait = (fn, arg, timeout = 25_000) => page.waitForFunction(fn, arg, { timeout });
  await page.goto(base, { waitUntil: "domcontentloaded" });
  await wait(() => window.sim?.defaultChaseReady && window.sim.view.actorDiagnostics().ready);
  await page.evaluate(() => {
    window.sim.reset({ seed: "survive-live-camera", cityVersion: 5, terrainProfile: "flat",
      densityProfile: undefined, traffic: 0, pedestrians: 1 });
    const world = window.sim.world, ego = world.player;
    const pedestrian = world.actors.find(actor => actor.type === "pedestrian");
    const road = world.drivingRoads.find(item => item.id === "tahrir-boulevard");
    const position = { x: ego.x + 8.8, z: ego.z + 1.65 };
    const target = { x: position.x, z: ego.z - 3.8 };
    Object.assign(pedestrian, { ...position, kind: "man-polo", road, heading: Math.PI, speed: 0,
      walkSpeed: 1.28, crossing: true, pause: 0, target, walkRoute: [target], motionMode: "stop",
      walkGoal: `${target.x},${target.z}`, walkPlanTick: 0,
      district: { ...pedestrian.district, caseId: "chase-camera-witness", stage: "moving",
        routeConstrained: true, holdAtTarget: true, yieldAtCurb: false, origin: position } });
    pedestrian.previous = { ...pedestrian };
    world.updateSensors();
    window.cameraWitness = { pedestrian, rows: [], matched: null };
    const step = world.step.bind(world);
    let latest = null, nextTickAt = 0, startedCrossing = false;
    world.step = () => {
      // Give the installed detector time to process each real 10 Hz capture on shared machines.
      if (performance.now() < nextTickAt) return;
      nextTickAt = performance.now() + 28;
      if (!startedCrossing && world.pursuit?.phase === "running") {
        startedCrossing = true;
        pedestrian.motionMode = "ambient";
      }
      const decision = world.pursuit?.frozenDriver?.lastDecision;
      if (decision && decision !== latest) {
        latest = decision;
        const camera = decision.planner?.cameraForecast;
        const visual = world.visualState;
        window.cameraWitness.rows.push({ tick: world.tick, forecastZones: camera?.zones ?? 0, frameId: camera?.frameId ?? null,
          transport: window.sim.vision.status.status, tracker: visual?.forecasts?.map(row => [row.label, row.reason]),
          egoSpeed: ego.speed, personSpeed: pedestrian.speed });
        if (!window.cameraWitness.matched && camera?.zones > 0) {
          const result = window.sim.cameraResult(camera.streamId, camera.frameId);
          const frame = window.sim.cameraFrame(camera.streamId, camera.frameId);
          const people = result?.detections.filter(item => item.label === "person") ?? [];
          if (people.length && frame) window.cameraWitness.matched = { tick: world.tick, ...camera,
            forecastZones: camera.zones, personCount: people.length, model: result.model.id,
            matchedPixels: frame.streamId === result.streamId && frame.frameId === result.frameId &&
              frame.simulationTimeS === result.simulationTimeS,
            jpeg: frame.imageJpegBase64 };
        }
      }
      return step();
    };
  });
  await page.click("#driveSenseBtn");
  await page.getByRole("button", { name: /start detector/i }).click();
  await wait(() => window.sim.vision.status.result?.detections.some(row => row.label === "person"));
  await page.click("#driveSenseBtn");
  await page.click("#pakoBtn");
  await page.selectOption("#pursuitLevel", "1");
  await page.click("#pursuitRunBtn");
  await wait(() => window.cameraWitness.matched !== null);
  const { jpeg, ...accepted } = await page.evaluate(() => window.cameraWitness.matched);
  report.accepted = accepted;
  await writeFile(join(output, "matched-camera.jpg"), Buffer.from(jpeg, "base64"));
  await page.click("#driveSenseBtn");
  await page.screenshot({ path: join(output, "camera-survive.png") });
  await page.getByRole("button", { name: /stop detector/i }).click();
  await wait(() => window.sim.vision.status.status === "disabled");
  const boundaryTick = await page.evaluate(() => window.sim.world.tick + 1);
  await wait(tick => window.cameraWitness.rows.filter(row => row.tick >= tick).length >= 5, boundaryTick);
  const after = await page.evaluate(tick => window.cameraWitness.rows.filter(row => row.tick >= tick), boundaryTick);
  report.stopped = { decisionsWithoutCamera: after.filter(row => row.frameId === null).length,
    decisionsWithCamera: after.filter(row => row.frameId !== null).length };
  assert.ok(accepted.matchedPixels && accepted.forecastZones > 0);
  assert.ok(report.stopped.decisionsWithoutCamera >= 3);
  assert.equal(report.stopped.decisionsWithCamera, 0);
  const expiry = spawnSync(process.execPath, ["--test", "--test-name-pattern=transport freshness for driving",
    join(root, "tests", "camera-transport.test.js")], { encoding: "utf8", timeout: 15_000 });
  assert.equal(expiry.status, 0, expiry.error?.message ?? expiry.stdout + expiry.stderr);
  assert.match(expiry.stdout, /ok 1 - transport freshness for driving/);
} finally {
  if (page && !page.isClosed()) {
    try {
      const { jpeg, ...samples } = await page.evaluate(() => {
        const sim = window.sim, p = window.cameraWitness?.pedestrian;
        const { player } = sim.world, { state, status, frame } = sim.vision;
        return { rows: window.cameraWitness?.rows.slice(0, 100) ?? [], status: status.status,
          latestFrame: state?.frameId, forecasts: state?.forecasts?.map(row => [row.label, row.reason]),
          detections: status.result?.detections?.map(row => row.label), projected: status.result?.projectedDetections,
          player: [player.x, player.z, player.heading, player.speed],
          pedestrian: p ? [p.x, p.z, p.heading, p.speed, p.reason] : null,
          jpeg: !window.cameraWitness?.matched && frame?.imageJpegBase64 };
      });
      report.samples = samples;
      if (jpeg) await writeFile(join(output, "diagnostic-camera.jpg"), Buffer.from(jpeg, "base64"));
    } catch (error) {
      report.diagnosticError = error.message;
    }
  }
  await writeFile(join(output, "camera-survive.json"), JSON.stringify(report, null, 2) + "\n");
  await browser?.close();
  server.kill();
  await serverClosed;
}
