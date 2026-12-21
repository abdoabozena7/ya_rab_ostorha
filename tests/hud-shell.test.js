import test from "node:test";
import assert from "node:assert/strict";
import {
  deriveUiContext, describeMode, emergencyOutcomeLabel, emergencyStateLabel, humanizeIdentifier,
} from "../src/ui/hud-shell.js";
import { INTERVENTION_STATES } from "../src/reinforcement/emergency-contracts.js";

test("cinematic presentation outranks AI Studio, which outranks driving", () => {
  assert.equal(deriveUiContext({}), "driving");
  assert.equal(deriveUiContext({ studio: true }), "studio");
  assert.equal(deriveUiContext({ cinematic: true, studio: true }), "cinematic");
});

test("every intervention state has a human label distinct from its identifier", () => {
  for (const state of INTERVENTION_STATES) {
    const label = emergencyStateLabel(state);
    assert.ok(label.length > 0 && label !== state, `${state} -> ${label}`);
    assert.doesNotMatch(label, /_/);
  }
  assert.equal(emergencyStateLabel("CRITICAL_HAZARD"), "Critical hazard");
  assert.equal(emergencyStateLabel("AUTONOMOUS_INTERVENTION"), "AI intervening");
  assert.equal(emergencyStateLabel("SOME_NEW_STATE"), "Some new state");
  assert.equal(humanizeIdentifier("MAINTAIN_STABLE_TRAJECTORY"), "Maintain stable trajectory");
  assert.equal(humanizeIdentifier(""), "");
});

test("outcome labels report measured results only and stay pending without a record", () => {
  assert.deepEqual(emergencyOutcomeLabel(null), { text: "Outcome pending", tone: "neutral" });
  assert.equal(emergencyOutcomeLabel({ done: false, collisionFree: true }).text, "No contact so far");
  assert.equal(emergencyOutcomeLabel({ done: true, collisionFree: true, safeRecovery: true }).tone, "ok");
  assert.equal(emergencyOutcomeLabel({ done: false, collisionFree: false }).tone, "danger");
  assert.equal(emergencyOutcomeLabel({ done: true, collisionFree: false, chainReactionTriggered: true }).text, "Chain reaction");
  // An unfinished, contact-free episode is never announced as a successful recovery.
  assert.doesNotMatch(emergencyOutcomeLabel({ done: false, collisionFree: true, safeRecovery: true }).text, /recover/i);
});

test("the mode chip follows the real driving state", () => {
  assert.deepEqual(describeMode({ environment: "metro" }), { label: "Manual", tone: "neutral" });
  assert.deepEqual(describeMode({ environment: "metro", auto: true }), { label: "Self driving", tone: "ai" });
  assert.equal(describeMode({ pursuing: true, survive: true }).label, "AI Survive");
  assert.equal(describeMode({ pursuing: true, rlActive: true }).label, "Chase · RL AI");
  assert.deepEqual(describeMode({ cairo: true, auto: false }), { label: "Cairo Traffic", tone: "neutral" });
  assert.deepEqual(describeMode({ emergency: "CRITICAL_HAZARD" }), { label: "Critical hazard", tone: "danger" });
  assert.equal(describeMode({ emergency: "STABILIZATION" }).tone, "ai");
  assert.equal(describeMode({ emergency: "AUTONOMOUS_INTERVENTION" }).tone, "ai");
  assert.equal(describeMode({ emergency: "EMERGING_HAZARD" }).tone, "caution");
  assert.equal(describeMode({ environment: "lab" }).label, "Test lab");
  assert.equal(describeMode({ paused: true }).label, "Manual · Paused");
});
