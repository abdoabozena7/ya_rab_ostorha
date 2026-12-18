import { STEP } from "../../src/core/config.js";
import { createParallelFuturesBetrayalScenario } from "../../src/core/parallel-futures-scenarios.js";
import { evaluateEmergencyEpisodeOutcome, stepStandaloneEmergencyScenario } from "../../src/core/emergency-scenario-library.js";
import { seedVehicleMotion } from "../../src/core/vehicle.js";
import {
  cloneStrategyContext, computeEmergencyStrategyCommand, createStrategyContext, rolloutCandidateStrategy,
} from "../../src/reinforcement/emergency-decision-candidates.js";
import { OBSERVATION_PROVENANCE } from "../../src/reinforcement/emergency-contracts.js";
import { obbSeparationGapM } from "../../src/reinforcement/emergency-world-state.js";

const bodyPose = (body) => ({
  id: body.id, x: body.x, z: body.z, heading: body.heading, speed: body.speed, steer: body.steer,
  width: body.width, length: body.length, maxSpeed: body.maxSpeed, type: body.type, spec: body.spec,
  vehicleModel: body.vehicleModel,
});
const prefixPose = (world) => world.actors.map(({ id, x, z, speed, heading, steer }) => [id, x, z, speed, heading, steer]);

export function createBetrayalRecorder(family, seed, { betrayalOnsetS, betrayingActorId, promisedLateralM }, evalOptions) {
  const onsetTick = Math.round(betrayalOnsetS / STEP);
  const prefix = [];
  const legalSnapshots = [];
  let latestCommit = null, opening = null, onsetPose = null;
  const command = (context, ego, tick, dt) => {
    const probe = { ...ego };
    seedVehicleMotion(probe);
    return computeEmergencyStrategyCommand(opening.strategy, context, probe, dt, (tick - opening.tick) * STEP);
  };
  const warmedContext = () => {
    const context = structuredClone(opening.context);
    for (let tick = opening.tick; tick < prefix.length; tick++)
      command(context, prefix[tick].ego, tick, tick === opening.tick ? opening.servoDt : STEP);
    return context;
  };
  return {
    captureOnset(world) {
      if (world.tick === onsetTick) onsetPose = prefixPose(world);
    },
    record(world, out, commit, servoDt) {
      const { decisionRecord: decision, estimatedWorldState: snapshot } = out;
      if (world.tick >= onsetTick) {
        if (opening && world.tick * STEP < opening.tS + opening.horizonS - 1e-9 &&
          snapshot?.provenance === OBSERVATION_PROVENANCE.ESTIMATED_WORLD_STATE && snapshot.legalSensorOnly === true) {
          legalSnapshots.push({ tick: world.tick, snapshot: structuredClone(snapshot) });
        }
        return;
      }
      if (commit && decision?.activePlan && decision.rollout?.strategyDef && snapshot?.ego) {
        const strategy = decision.rollout.strategyDef;
        latestCommit = {
          ...commit, strategy, params: decision.rollout.params, servoDt: servoDt ?? STEP,
          context: createStrategyContext(snapshot, strategy, { params: decision.rollout.params }),
          horizonS: decision.activePlan.horizonS,
        };
      }
      const ego = bodyPose(world.player);
      if (snapshot?.ego) Object.assign(ego, {
        x: snapshot.ego.x, z: snapshot.ego.z, heading: snapshot.ego.heading, speed: snapshot.ego.speed, steer: snapshot.ego.steerRad,
      });
      prefix.push({ command: { ...out.appliedCommand }, ego });
      if (world.tick === onsetTick - 1 && latestCommit && decision?.activePlan?.selectedStrategy === latestCommit.strategyId &&
        out.attribution?.decisionModelSelected === latestCommit.strategyId) opening = latestCommit;
    },
    firstObservedViolation() {
      if (!opening || !legalSnapshots.length) return null;
      // Assess saved estimates after the episode, so evaluator scratch buffers
      // and the extra rollouts cannot influence the actual closed loop.
      const context = warmedContext();
      for (const { tick, snapshot } of legalSnapshots) {
        const rollout = rolloutCandidateStrategy(snapshot, opening.strategy, {
          ...evalOptions,
          ctx: cloneStrategyContext(context, snapshot, (tick - opening.tick) * STEP),
          params: opening.params,
        });
        if (rollout.hardViolations.length) return {
          tick, tS: tick * STEP, strategyId: opening.strategyId, commitmentTick: opening.tick,
          hardViolations: rollout.hardViolations.slice(), predictor: rollout.predictor,
        };
        const { ego } = snapshot;
        command(context, { ...ego, type: "vehicle", steer: ego.steerRad, maxSpeed: ego.maxSpeedMps }, tick, STEP);
      }
      return null;
    },
    observeContinuations() {
      if (!opening || !onsetPose || prefix.length !== onsetTick) return null;
      const untilS = opening.tS + opening.horizonS;
      if (untilS <= betrayalOnsetS) return null;
      const roll = (holdPromise) => {
        const clone = createParallelFuturesBetrayalScenario(family, seed, { holdPromise });
        const origin = bodyPose(clone.player);
        const context = warmedContext();
        for (const sample of prefix) stepStandaloneEmergencyScenario(clone, sample.command);
        if (clone.tick !== onsetTick || JSON.stringify(prefixPose(clone)) !== JSON.stringify(onsetPose))
          throw new Error(`Counterfactual does not reproduce the observed onset: ${family} #${seed}`);
        const actor = clone.actors.find((body) => body.id === betrayingActorId);
        if (!actor) throw new Error("Missing scheduled betrayal actor");
        const { boundaryViolation, egoCollisionFree } = evaluateEmergencyEpisodeOutcome(clone);
        const heading = origin.heading, s = Math.sin(heading), c = Math.cos(heading);
        const local = (body) => {
          const dx = body.x - origin.x, dz = body.z - origin.z;
          return { lat: c * dx - s * dz, forward: s * dx + c * dz };
        };
        const observations = [];
        const measure = (contactS = null) => {
          const ego = clone.player, e = local(ego), a = local(actor);
          const otherBodies = clone.actors.filter((body) => body !== ego);
          const clearanceM = Math.min(...otherBodies.map((body) => obbSeparationGapM(ego, body)));
          observations.push({
            tS: clone.tick * STEP, contactS, clearanceM,
            boundaryViolation: evaluateEmergencyEpisodeOutcome(clone).boundaryViolation,
            egoLateralM: e.lat, actorLateralM: a.lat, lateralEnvelopeM: (ego.width + actor.width) / 2,
            longitudinalGapM: Math.max(0, Math.abs(e.forward - a.forward) - (ego.length + actor.length) / 2),
          });
        };
        measure();
        while (clone.tick * STEP < Math.min(untilS, clone.horizonS) - 1e-9) {
          const beforeS = clone.tick * STEP;
          const step = stepStandaloneEmergencyScenario(clone, command(context, bodyPose(clone.player), clone.tick, STEP));
          measure(step.egoCollided ? beforeS : null);
        }
        return { observations, prefixAlreadyUnsafe: boundaryViolation || !egoCollisionFree };
      };
      return {
        strategyId: opening.strategyId, commitmentTick: opening.tick, untilS, promisedLateralM,
        trueFuture: roll(false), heldPromise: roll(true),
      };
    },
  };
}
