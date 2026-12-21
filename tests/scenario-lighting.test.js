import assert from "node:assert/strict";
import test from "node:test";
import { getDriveCandidate } from "../src/render/cel-art-direction.js";
import {
  buildScenarioLightingCandidate,
  hasScenarioLighting,
  sanitizeScenarioLighting,
  scenarioLightingDefaults,
  sunOffsetFromAngles,
  worldSunAzimuthDeg,
} from "../src/render/scenario-lighting.js";

const WARRAQ = "al-warraq-prevent-chain-reaction";

test("scenario lighting applies only to the Al-Warraq chain-reaction scenario", () => {
  assert.equal(hasScenarioLighting(WARRAQ), true);
  for (const other of ["al-warraq-multi-threat", "al-warraq-counterfactual", "pincer-crossfire", null, undefined]) {
    assert.equal(hasScenarioLighting(other), false);
    assert.equal(sanitizeScenarioLighting(other, {}), null);
  }
});

test("saved settings are clamped and incomplete input falls back to defaults", () => {
  const defaults = scenarioLightingDefaults(WARRAQ);
  const s = sanitizeScenarioLighting(WARRAQ, { sunElevationDeg: 400, exposure: -5, sunIntensity: "x" });
  assert.equal(s.sunElevationDeg, 88);
  assert.equal(s.exposure, 60);
  assert.equal(s.sunIntensity, defaults.sunIntensity);
  assert.equal(s.ambient, defaults.ambient);
});

test("sun angles map to an offset with the requested elevation and azimuth", () => {
  const [x, y, z] = sunOffsetFromAngles(90, 60, 100);
  assert.ok(Math.abs(x) < 1e-9);
  assert.ok(Math.abs(y - 100 * Math.sin(Math.PI / 3)) < 1e-9);
  assert.ok(Math.abs(z - 50) < 1e-9);
});

test("sun direction 0 sits behind the car on either avenue axis", () => {
  const horizontal = (deg) => [Math.cos(deg * Math.PI / 180), Math.sin(deg * Math.PI / 180)];
  // Heading 0 travels +Z and heading -pi/2 travels -X (staged-site convention).
  for (const [heading, behind] of [[0, [0, -1]], [Math.PI, [0, 1]], [Math.PI / 2, [-1, 0]], [-Math.PI / 2, [1, 0]]]) {
    const [hx, hz] = horizontal(worldSunAzimuthDeg(0, heading));
    assert.ok(Math.abs(hx - behind[0]) < 1e-9 && Math.abs(hz - behind[1]) < 1e-9, `heading ${heading}`);
    const [fx, fz] = horizontal(worldSunAzimuthDeg(180, heading));
    assert.ok(Math.abs(fx + behind[0]) < 1e-9 && Math.abs(fz + behind[1]) < 1e-9, `ahead for heading ${heading}`);
  }
});

test("daylight is re-lit higher and brighter while the scenario's look and weather stay intact", () => {
  const base = getDriveCandidate("cairo-golden-drive");
  const lit = buildScenarioLightingCandidate(base, scenarioLightingDefaults(WARRAQ));
  const elevation = (o) => Math.atan2(o[1], Math.hypot(o[0], o[2])) * 180 / Math.PI;
  assert.ok(elevation(lit.sunOffset) > elevation(base.sunOffset) + 20, "default sun must be clearly higher");
  assert.ok(lit.hemiIntensity > base.hemiIntensity);
  assert.ok(lit.contactShadowOpacity < base.contactShadowOpacity);
  assert.equal(lit.exactLighting, true);
  for (const key of ["id", "rainRate", "wetness", "nightWeight", "grade", "fogColor", "sky"]) {
    assert.deepEqual(lit[key], base[key], key);
  }
});

test("night profiles are left untouched", () => {
  const night = getDriveCandidate("cairo-noir-rain-2am");
  assert.equal(buildScenarioLightingCandidate(night, scenarioLightingDefaults(WARRAQ)), night);
});
