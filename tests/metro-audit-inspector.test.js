import test from "node:test";
import assert from "node:assert/strict";
import { mountCityPerception } from "../src/ui/city-perception.js";
import { createDecisionInspector } from "../src/ui/decision-inspector.js";
import { PursuitScanner } from "../src/signal_processing/pursuit-scanner.js";

function elements() {
  const nodes = new Map();
  const create = () => ({
    textContent: "",
    attributes: new Map(),
    setAttribute(name, value) { this.attributes.set(name, value); },
    replaceChildren(...children) { this.children = children; },
    append(...children) { this.children = children; },
    querySelector() { return null; },
  });
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, create());
    return nodes.get(id);
  };
  return { get, create };
}

function drawScan(scan, tick = scan.tick) {
  const { get } = elements();
  const fills = [], strokes = [];
  let path;
  const canvas = get("driveSenseMap");
  canvas.width = canvas.height = 250;
  canvas.getContext = () => ({
    canvas,
    beginPath() { path = []; },
    moveTo(...p) { path.push(["move", ...p]); },
    lineTo(...p) { path.push(["line", ...p]); },
    arc(...p) { path.push(["arc", ...p]); },
    closePath() { path.push(["close"]); },
    stroke() { strokes.push(path); },
    fill() { fills.push(path); },
    fillRect() {},
    fillText() {},
  });
  get("driveSenseImage").getContext = () => ({ clearRect() {} });
  get("driveSense").hidden = true;
  const panel = mountCityPerception(get, { onVisibility() {} });
  get("driveSenseBtn").onclick();
  panel.update({ scan, tick, evidence: { enabled: false } });
  const segments = strokes.flatMap(record => record.flatMap(([op, x, y], i) =>
    op === "line" ? [{ start: record[i - 1], x, y }] : []));
  const returns = fills.flatMap(record => record.filter(([op]) => op === "arc"));
  const polygons = fills.filter(record => record.some(([op]) => op === "line"));
  return { segments, returns, polygons, status: get("driveSenseRangeStatus").textContent, report: panel.report };
}

const box = (x, z, width = .30) => ({ type: "static", x, z, width, length: .30 });
const scene = (statics = [], actors = []) => ({ tick: 0, player: { x: 0, z: 0, heading: 0 }, statics, actors });
const halfway = Math.PI / 72;
const between = { x: 20 * Math.sin(halfway), z: 20 * Math.cos(halfway) };
const mapScale = 250 * .451 / 48;
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);

test("audit #29: an aligned 30 cm target returns at 20 m; a midpoint target leaves unknown between spans", () => {
  const aligned = drawScan(new PursuitScanner().sample(scene([box(0, 20)])));
  const gap = drawScan(new PursuitScanner().sample(scene([box(between.x, between.z)])));
  const empty = drawScan(new PursuitScanner().sample(scene()));
  for (const drawing of [aligned, gap, empty]) {
    assert.equal(drawing.polygons.length, 1, "only the ego marker may be a filled polygon");
    assert.match(drawing.status, /gaps.*unknown/i);
  }
  assert.equal(aligned.segments.length, 72);
  assert.ok(aligned.segments.every(({ start }) => start.join() === "move,125,125"));
  assert.equal(aligned.returns.length, 1);
  near(aligned.segments[0].x, 125);
  near(aligned.segments[0].y, 125 - 19.85 * mapScale);
  near(aligned.returns[0][2], aligned.segments[0].y);
  assert.equal(gap.returns.length, 0);
  assert.deepEqual(gap.segments, empty.segments, "an unsampled target supplies no range evidence");
  assert.equal(gap.segments.length, 72);
  near(gap.segments[0].y, 125 - 48 * mapScale);
  near(gap.segments[1].x, 125 + 48 * Math.sin(Math.PI / 36) * mapScale);
});

test("audit #29: an occluder stops the front spoke at its first hit, and an expired scan draws no spokes", () => {
  const scanner = new PursuitScanner();
  const scan = scanner.sample(scene([box(0, 20), box(0, 10, .50)]));
  const occluded = drawScan(scan);
  assert.equal(occluded.segments.length, 72);
  assert.equal(occluded.returns.length, 1, "the hidden target cannot add a return");
  assert.equal(occluded.polygons.length, 1, "space past the hit must not be filled");
  near(occluded.segments[0].y, 125 - 9.85 * mapScale);
  near(occluded.returns[0][2], occluded.segments[0].y);
  assert.match(occluded.status, /behind hits.*unknown/i);

  const expired = drawScan(scan, 6);
  assert.equal(expired.report.rangeTick, null);
  assert.equal(expired.segments.length, 0);
  assert.equal(expired.returns.length, 0);
});

test("audit #29: fine pedestrian returns are dots, not extra clearance rays or retained occluded hits", () => {
  const scanner = new PursuitScanner();
  const world = scene([], [{ type: "pedestrian", ...between, radius: .15 }]);
  const visible = drawScan(scanner.sample(world));
  assert.equal(visible.segments.length, 72);
  assert.equal(visible.returns.length, 1);
  near(visible.returns[0][1], 125 + 19.85 * Math.sin(halfway) * mapScale);
  near(visible.returns[0][2], 125 - 19.85 * Math.cos(halfway) * mapScale);

  world.tick = 6;
  world.statics.push(box(between.x / 2, between.z / 2));
  const scan = scanner.sample(world);
  assert.ok(scan.tracks.some(track => track.kind === "pedestrian" && track.ageS > 0),
    "control: the scanner still retains the previously seen person");
  assert.equal(drawScan(scan).returns.length, 0, "the map omits retained, now-occluded returns");
});

function decisionWorld(mode) {
  return {
    environment: "metro", mode, actors: [],
    player: { x: 0, z: 0, heading: 0, speed: 0, cursor: 0, path: [], reason: "occupied", blockedBy: "car-7" },
    statics: [], sensors: { anglesDeg: [], filteredM: [], maxRangeM: 0 },
    metrics: { interventions: 4, waitSeconds: 0, trafficTrips: 0, trafficStoppedOver5: 0,
      trafficStoppedOver20: 0, longestCurrentTrafficWait: 0, peakTrafficWait: 0, trafficBlockingCycles: 0 },
  };
}

function withInspector(check) {
  const { get, create } = elements();
  const previous = globalThis.document;
  globalThis.document = { getElementById: get, createElement: create };
  try {
    get("inspectorPanel").hidden = true;
    const inspector = createDecisionInspector();
    get("inspectorBtn").onclick();
    check((world, checkpointAvailable) => {
      inspector.update(world, null, { checkpointAvailable });
      return Object.fromEntries(get("inspectorMetrics").children.map(({ children: [label, value] }) =>
        [label.textContent, value.textContent]));
    });
  } finally { globalThis.document = previous; }
}

const originalAction = { steer: 0, throttle: 1, brake: 0, gear: 1 };
const stoppedAction = { steer: 0, throttle: 0, brake: 1, gear: 1 };
const ppoDecision = {
  source: "policy", status: "active", requested: originalAction, submitted: stoppedAction,
  planner: { controller: "pako-smart-escape-v3", reason: "PREDICTIVE_QUEUE", action: stoppedAction },
  shieldReason: "static obstacle",
};

test("audit #33: PPO is the controller; planner, guard, and comparison baseline are not", () => withInspector(read => {
  const world = decisionWorld("manual"); // Chase uses the manual actuator channel even during PPO inference.
  const driver = { status: "active", policy: {}, lastDecision: ppoDecision };
  world.pursuit = { phase: "running", frozenDriver: driver };
  world.policy = { q: {} };
  const active = read(world, true);
  assert.equal(active["Active controller"], "Frozen PPO");
  assert.match(active["Controller decision"], /modified before submission/i);
  assert.match(active["Planner report"], /smart escape.*predictive queue.*proposed change/i);
  assert.match(active["Current intervention"], /dispatch guard.*static obstacle/i);
  assert.match(active["Comparison baseline"], /rule driving.*comparison only/i);
  assert.match(active["Q-table preview (world state)"], /outside the current control path/i);
  assert.equal(active["World safety interventions (run)"], "4");

  driver.lastDecision = { source: "policy", status: "active", requested: originalAction, submitted: originalAction,
    planner: { reason: "PREDICTIVE_VETO", guardReason: "pedestrian", action: stoppedAction } };
  const veto = read(world, true);
  assert.match(veto["Controller decision"], /submitted unchanged/i);
  assert.match(veto["Planner report"], /predictive veto.*proposal guard.*pedestrian/i);
  assert.equal(veto["Current intervention"], "None reported", "a rejected proposal did not change the command");

  driver.lastDecision = { source: "policy", status: "active", requested: originalAction, submitted: stoppedAction,
    cameraBrake: { reason: "observed-person-crossing-conflict" } };
  const camera = read(world, true);
  assert.match(camera["Current intervention"], /camera brake.*observed person crossing conflict/i);
  assert.doesNotMatch(camera["Current intervention"], /static obstacle/i);
}));

test("audit #33: rule and manual paths are independent of checkpoint presence and previous PPO intervention", () => withInspector(read => {
  const world = decisionWorld("auto");
  world.actors.push({ x: 1, z: 1 }, { x: 30, z: 0 });
  world.player.districtSources = { appliedSource: "physical-guard" };
  const rule = read(world, false);
  assert.equal(rule["Active controller"], "Rule driving");
  assert.match(rule["PPO checkpoint"], /not loaded/i);
  assert.match(rule["Current intervention"], /physical guard/i);
  assert.equal(rule["Nearby actors (world, <25 m)"], "1");
  assert.equal(rule["Detector result"], "No recent result");

  world.mode = "manual";
  world.player.districtSources = null;
  world.pursuit = { phase: "running", frozenDriver: { status: "manual", policy: null, lastDecision: ppoDecision } };
  const manual = read(world, true);
  assert.equal(manual["Active controller"], "Manual input");
  assert.doesNotMatch(manual["Planner report"], /smart escape/i);
  assert.doesNotMatch(manual["Current intervention"], /static obstacle/i);
  assert.equal(manual["Comparison baseline"], rule["Comparison baseline"]);

  world.pursuit.frozenDriver = null;
  const missing = read(world, false);
  assert.equal(missing["Active controller"], "Manual input");
  assert.match(missing["PPO checkpoint"], /not loaded/i);
}));

test("audit #33: no current PPO decision and PPO holds are not rule fallback", () => withInspector(read => {
  const world = decisionWorld("manual");
  const driver = { status: "active", policy: {}, lastDecision: null };
  world.pursuit = { phase: "running", frozenDriver: driver };
  const pending = read(world, true);
  assert.match(pending["Active controller"], /PPO/i);
  assert.match(pending["Controller decision"], /awaiting.*decision/i);
  assert.doesNotMatch(pending["Current intervention"], /dispatch guard|camera brake/i);

  driver.status = "waiting-for-scan";
  driver.lastDecision = ppoDecision;
  const waiting = read(world, true);
  assert.equal(waiting["Active controller"], "Safety hold");
  assert.match(waiting["Controller decision"], /waiting.*scan/i);
  assert.doesNotMatch(waiting["Current intervention"], /static obstacle/i);

  driver.status = "fault";
  driver.policy = null;
  const fault = read(world, true);
  assert.equal(fault["Active controller"], "Safety hold");
  assert.match(fault["Controller decision"], /PPO stopped/i);

  world.pursuit.phase = "escaped";
  world.mode = "auto";
  assert.equal(read(world, true)["Active controller"], "Rule driving");
}));
