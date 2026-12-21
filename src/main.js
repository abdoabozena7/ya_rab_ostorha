import * as THREE from "three";
import { STEP, VEHICLE, clamp } from "./core/config.js";
import { World, setPinnedActorId } from "./core/world.js";
import { JETOUR_T2_ID, KING_LONG_MICROBUS_ID, SAFE_SPACE_PROFILE, playerVehicleDimensions } from "./core/vehicle-spec.js";
import { DirectorTimeline } from "./core/director-timeline.js";
import { measurePlayerClearance } from "./core/safe-space.js";
import { advanceVehicleState, createVehicleState } from "./core/vehicle-state.js";
import { CITY_FLYOVER_PROFILE } from "./core/city-flyover.js";
import {
  GRAND_CITY_POPULATION_LIMITS,
  METRO_POPULATION_LIMITS,
  RUSH_CITY_POPULATION_LIMITS,
} from "./core/unified-city.js";
import { FixedClock } from "./core/clock.js";
import { WorldView } from "./render/world-view.js";
import { createDirectorCameras } from "./render/director-cameras.js";
import { createPursuitCamera } from "./render/pursuit-camera.js";
import { createSurviveIntroDirector } from "./render/survive-intro-camera.js";
import { CITY_CLEAR_CINEMATIC_GRADE, createCinematicPost } from "./render/cinematic-post.js";
import {
  CEL_UI_TOKENS,
  DRIVE_STYLE_ID,
  DEFAULT_DRIVE_CANDIDATE_ID,
  DEFAULT_NIGHT_CANDIDATE_ID,
  getDriveCandidate,
  listDriveCandidates,
} from "./render/cel-art-direction.js";
import {
  applyDriveCandidateToShaderUniforms,
  getCelShaderDiagnostics,
  setCelSensorCleanMode,
  updateCelShaderTime,
} from "./render/cel-shader.js";
import { createMetroPlanarReflections } from "./render/metro-planar-reflections.js";
import { createPakoPerspective } from "./render/pako-perspective.js";
import { createPedestrianForecastView } from "./render/pedestrian-forecast-view.js";
import { getPedestrianWardrobeDiagnostics } from "./render/pedestrian-rig.js";
import { createPursuitRecoveryView } from "./render/pursuit-recovery-view.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { PLACES, LAB_PLACES } from "./core/places.js";
import {
  CAIRO_DISTRICTS,
  CAIRO_ROADS_AR,
  CAIRO_STOREFRONT_SIGNAGE,
  METRO_EXTRA_DESTINATIONS,
  resolveCairoDistrict,
  resolveCairoRoad,
} from "./core/cairo-districts.js";
import { mountPhone } from "./ui/phone.js";
import { createBridge, createVisualClient, probeVisionCapabilities } from "./integration/bridge.js";
import { pairCameraEvidence } from "./computer_vision/camera-evidence.js";
import { getDriverTrajectoryPreview } from "./core/driver/unified-driver.js";
import { createPerceptionOverlay } from "./ui/perception-overlay.js";
import { createDecisionInspector } from "./ui/decision-inspector.js";
import { recognizeWorldEnvironment } from "./reinforcement/decision-environment.js";
import { evaluateDecisionCounterfactuals } from "./reinforcement/decision-arena.js";
import {
  DECISION_SEED_SPLITS,
  TacticalDecisionEnsemble,
  auditDecisionPolicy,
} from "./reinforcement/tactical-decision-model.js";
import {
  SEQUENTIAL_COPILOT_PROFILE,
  advanceStagedDilemma,
  getSequentialCoPilotDiagnostics,
  setSharedSequentialDecisionEnsemble,
  stageLiveHighwayWeaveDilemma,
} from "./reinforcement/sequential-copilot.js";
import { createEmergencyTrajectoryView } from "./render/emergency-trajectory-view.js";
import { EmergencyTemporalActorCritic } from "./reinforcement/emergency-temporal-ppo.js";
import { LearnedResidualWorldModel } from "./reinforcement/emergency-world-state.js";
import * as emergencyLiveSessionModule from "./reinforcement/emergency-live-session.js";
import {
  EMERGENCY_INTELLIGENCE_VERSION,
  buildEmergencyGruNetworkFrame,
  getLiveEmergencyDiagnostics,
  getLiveEmergencyRoadHeading,
  getLiveEmergencyScenarioId,
  getLiveParallelFuturesFeed,
  getLiveParallelFuturesMajorSerial,
  isEmergencyScenarioId,
  replayLiveEmergencyWithSystem,
  setDefaultEmergencyModels,
  setLiveEmergencyTraceScrubIndex,
  startLiveEmergencyScenario,
  stopLiveEmergencyScenario,
} from "./reinforcement/emergency-live-session.js";
import { createParallelFuturesDirector } from "./render/parallel-futures-director.js";
import { createParallelFuturesView } from "./render/parallel-futures-view.js";
import { createParallelFuturesAudio } from "./ui/parallel-futures-audio.js";
import { mountParallelFuturesHud } from "./ui/parallel-futures-hud.js";
import {
  deriveUiContext, describeMode, emergencyOutcomeLabel, emergencyStateLabel, humanizeIdentifier, mountHudShell,
} from "./ui/hud-shell.js";
import { validatePlanningTrace } from "./reinforcement/parallel-futures-contracts.js";
import { loadFuturesPrior } from "./reinforcement/parallel-futures-learning.js";
import { mountGraphicsSettings } from "./ui/graphics-settings.js";
import { mountScenarioLightingPanel } from "./ui/scenario-lighting-panel.js";
import {
  SCENARIO_LIGHTING_FIELDS,
  SCENARIO_LIGHTING_STORAGE_KEY,
  buildScenarioLightingCandidate,
  hasScenarioLighting,
  sanitizeScenarioLighting,
  scenarioLightingDefaults,
} from "./render/scenario-lighting.js";
import { bodyOnRoad, distance, isDiagonalRoad } from "./core/geometry.js";
import { mountVehiclePanel } from "./ui/vehicle-panel.js";
import { mountVisionPanel } from "./ui/vision-panel.js";
import { mountCameraScreen } from "./ui/camera-screen.js";
import { mountPeoplePanel } from "./ui/people-panel.js";
import { mountCityPerception, pedestrianForecasts } from "./ui/city-perception.js";
import { createReplayBlob, readReplayFile } from "./ui/replay-file.js";
import { DISTRICT_CASES } from "./core/district-scenarios.js";
import { pursuitSnapshot } from "./core/pursuit-world.js";
import { streetChaosSnapshot } from "./core/street-chaos.js";
import { METRO_CRAZY_ASSAULT } from "./core/metro-crazy.js";
import {
  auditScenarioPhysics,
  buildAiSurvivePursuitConfig,
  listAiSurviveScenarios,
  stageAiSurviveEncirclement,
} from "./core/ai-survive.js";
import { stepProgressivePursuitSteer } from "./core/vehicle.js";
import { NATURAL_CROWD_PROFILE } from "./core/pedestrian.js";
import { METRO_DENSE_CITY } from "./core/unified-city.js";
import { DISPATCH_DAMAGE_FEEDBACK, HIGH_TEMPO_CHASE_PROFILE, PATROL_TRAFFIC_PREVIEW,
  RELENTLESS_RAM_PURSUIT } from "./core/pursuit-gta.js";
import { AGGRESSIVE_CHASE_PRESENCE } from "./core/pako-aggressive-police.js";
import { CITY_SUSTAINED_PACK, isSustainedCityPack, TACTICAL_PURSUIT_MODE } from "./core/pako-tactical-police.js";
import { METRO_CITY_CURBS, METRO_CURB_SUPPORT } from "./core/pako-curb.js";
import { PATROL_LATERAL_YIELD } from "./core/pako-patrol-yield.js";
import { SURVIVAL_GIANT_PHYSICS } from "./core/pursuit-survival.js";
import { nitroBoostLimits, OBSERVED_CORRIDOR_RETREAT, PURSUIT_STOP } from "./core/pursuit-controls.js";
import { PACK_DRILLS } from "./reinforcement/pack-drills.js";
import { mountPursuitPanel } from "./ui/pursuit-panel.js";
import { mountPursuitStrobe } from "./ui/pursuit-strobe.js";
import { mountStreetChaosHud } from "./ui/street-chaos-hud.js";
import { mountForecastComparison, mountRolloutPlayback } from "./ui/pako-rollouts.js";
import { PursuitAudio } from "./ui/pursuit-audio.js";
import { mountNeuralNetworkPanel } from "./ui/neural-network-panel.js";
import { mountDirectorPanel } from "./ui/director-panel.js";
import { isPackPursuit, onRoadLimit, rushRoadLimit, usesRushPace } from "./core/district-behavior.js";
import { validatePackPolicy } from "./reinforcement/pack-driving.js";
import { freezePursuitPolicy, PursuitPpo } from "./reinforcement/pursuit-ppo.js";
import { getDispatchObservation } from "./reinforcement/gta-pursuit-env.js";
import { SMART_ESCAPE_CONTROL } from "./reinforcement/pako-smart-escape.js";
import { applyFrozenDispatchAction, getLastDriverObservation, prewarmPursuitControllerJit } from "./reinforcement/pursuit-controller.js";
import { PursuitDecisionTrace, finishPursuitDecision, observePursuitDecision,
  startPursuitDecision } from "./reinforcement/pursuit-diagnostics.js";
import { CLEARANCE_ROUTE_CONTEXT, LEGACY_ROUTE_CONTEXT } from "./reinforcement/pursuit-route-context.js";
import { buildPpoNetworkFrame, buildQPolicyNetworkFrame } from "./reinforcement/neural-telemetry.js";
import { buildVisionNetworkFrame } from "./computer_vision/vision-telemetry.js";
import labCurriculum from "../config/pursuit-rl-development.json";
import labRouteCurriculum from "../config/pursuit-rl-route-development.json";
import labClearanceCurriculum from "../config/pursuit-rl-city-route-development.json";
import labChaseCurriculum from "../config/pursuit-rl-city-escape-focus.json";
import labSurviveCurriculum from "../config/pursuit-rl-ai-survive.json";
import pakoReleasePolicies from "../config/pako-release-policies.json";
import { PursuitScanner, PURSUIT_SCAN_TICKS } from "./signal_processing/pursuit-scanner.js";

const $ = (id) => document.getElementById(id);
const renderer = new THREE.WebGLRenderer({
  antialias: false,
  stencil: false,
  powerPreference: "high-performance",
});
const gl = renderer.getContext();
// Lets the browser link shader programs on its own worker threads; startup polls them instead of waiting on each.
const parallelShaderCompile = gl.getExtension("KHR_parallel_shader_compile");
const hardwareInfo = gl.getExtension("WEBGL_debug_renderer_info");
const graphicsAdapter = hardwareInfo ? gl.getParameter(hardwareInfo.UNMASKED_RENDERER_WEBGL) : null;
// gl.getParameter is a synchronous GPU-process round trip; read driver strings once.
const glVersionString = gl.getParameter(gl.VERSION);
const glRendererString = gl.getParameter(gl.RENDERER);
const diagnosticsViewProjection = new THREE.Matrix4();
const diagnosticsDirection = new THREE.Vector3();
const fastFrameMetricsSnapshot = {
  renderedFrames: 0, lastFrameWorkMs: 0, mainCalls: 0, mainTriangles: 0,
  programs: 0, textures: 0, vramCachedCells: 0, prewarmCanceled: 0,
};
const isDiscreteGpu = /NVIDIA|GeForce|RTX|GTX|Quadro|Radeon RX|Arc [AB]\d|Apple M[1-9]\s*(Pro|Max|Ultra)/i.test(
  graphicsAdapter ?? "",
);
const isIntegratedApu = !isDiscreteGpu &&
  /Radeon\(TM\)\s*(\w+\s+)?Graphics|Intel|UHD|Iris|SwiftShader|Basic Render|Microsoft Basic/i.test(graphicsAdapter ?? "");
const isSoftwareGl = /SwiftShader|llvmpipe|Basic Render Driver|Microsoft Basic/i.test(graphicsAdapter ?? "");
const supportsLiveReflections =
  renderer.capabilities.isWebGL2 && renderer.extensions.has("EXT_color_buffer_float");
const maxDisplayEdge = Math.min(renderer.capabilities.maxTextureSize, gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
const gpuTier = isIntegratedApu ? "integrated" : isDiscreteGpu ? "high-vram" : "standard";
const highVram = gpuTier === "high-vram";
const maxViewport = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
const MAX_METRO_DISPLAY_PIXELS = 3840 * 2160;
const CITY_INTEGRITY = "city-integrity-v1";
const LIVE_MANUAL_DRIVE_PROFILE = "live-manual-v1";
const CRAZY_BACKLOG_SECONDS = 0.1;
const METRO_BACKLOG_SECONDS = 0.068;
const HEAVY_BACKLOG_SECONDS = 0.052;
const HEAVY_FRAME_ENTER_MS = 15;
const HEAVY_FRAME_EXIT_MS = 12;
let heavySimFrames = false;
renderer.domElement.className = "scene";
document.body.prepend(renderer.domElement);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = isIntegratedApu ? THREE.BasicShadowMap : THREE.PCFShadowMap;
renderer.shadowMap.autoUpdate = false;
renderer.info.autoReset = false;
renderer.debug.checkShaderErrors = false;
renderer.useLegacyLights = false;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.98;
// Nothing is shown or simulated until the City's final (environment-mapped, skinned) programs are linked, so each
// program compiles once, in parallel, and the first visible frame is already full quality.
const startup = {
  pending: true, phase: "assets", startMs: performance.now(), assetsMs: null, readyMs: null,
  programs: 0, programsReady: 0,
};
renderer.compileOnly = true;
renderer.domElement.style.visibility = "hidden";
$("loadingStatus").textContent = "Preparing the City · loading models";
let viewportWidth = document.documentElement.clientWidth;
let viewportHeight = innerHeight;
const drivingHud = document.querySelector(".driving-hud");
let previewViewport;
const camera = new THREE.PerspectiveCamera(
  62,
  viewportWidth / viewportHeight,
  0.1,
  1500,
);
const frontCamera = new THREE.PerspectiveCamera(76, 16 / 9, 0.1, 1500);
const visionCamera = new THREE.PerspectiveCamera(76, 16 / 9, 0.1, 1500);
const frontPreviewTarget = new THREE.WebGLRenderTarget(240, 135, {
  samples: 0,
  depthBuffer: true,
  stencilBuffer: false,
  colorSpace: THREE.SRGBColorSpace,
  minFilter: THREE.LinearFilter,
  magFilter: THREE.LinearFilter,
  generateMipmaps: false,
});
const previewBlitScene = new THREE.Scene();
const previewBlitCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const previewBlitMat = new THREE.MeshBasicMaterial({
  depthTest: false,
  depthWrite: false,
  toneMapped: false,
});
const previewBlitQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), previewBlitMat);
previewBlitQuad.frustumCulled = false;
previewBlitScene.add(previewBlitQuad);
const VISION_PREVIEW_RING_SIZE = 12;
const visionPreviewRing = Array.from({ length: VISION_PREVIEW_RING_SIZE }, () => ({
  streamId: null,
  frameId: -1,
  frame: null,
  target: new THREE.WebGLRenderTarget(240, 135, {
    samples: 0,
    depthBuffer: false,
    stencilBuffer: false,
    colorSpace: THREE.SRGBColorSpace,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: false,
  }),
}));
let visionPreviewRingCursor = 0;
let inspectionSteerRad = 0;
let inspectionPreviewActor = null;
const DEFAULT_CAMERA_FOV = 62;
const pursuitCamera = createPursuitCamera();
const surviveIntroDirector = createSurviveIntroDirector();
const introHandoffPos = new THREE.Vector3();
const introHandoffLookAt = new THREE.Vector3();
let lastBannerHidden = true;
let lastBannerTag = "";
let lastBannerTitle = "";
let lastBannerProgressPct = -1;
// Context-aware HUD shell (presentation only); mounted once every panel exists.
let hudShell = null, pfCinematicShown = false;

function syncSurviveIntroBanner(introState) {
  const banner = $("surviveIntroBanner");
  if (!banner) return;
  if (!introState || !introState.active) {
    if (!lastBannerHidden || !banner.hidden) {
      banner.hidden = true;
      lastBannerHidden = true;
      lastBannerProgressPct = -1;
      syncHudShell();
    }
    return;
  }
  if (lastBannerHidden || banner.hidden) {
    banner.hidden = false;
    lastBannerHidden = false;
    syncHudShell();
  }
  const tagEl = $("surviveIntroTag");
  if (tagEl && introState.bannerTag && introState.bannerTag !== lastBannerTag) {
    tagEl.textContent = introState.bannerTag;
    lastBannerTag = introState.bannerTag;
  }
  const titleEl = $("surviveIntroTitle");
  if (titleEl && introState.bannerTitle && introState.bannerTitle !== lastBannerTitle) {
    titleEl.textContent = introState.bannerTitle;
    lastBannerTitle = introState.bannerTitle;
  }
  const fillEl = $("surviveIntroProgressFill");
  const pct = Math.max(0, Math.min(100, Math.round((introState.progress ?? 0) * 100)));
  if (fillEl && pct !== lastBannerProgressPct) {
    fillEl.style.width = `${pct}%`;
    lastBannerProgressPct = pct;
  }
}

function startSurviveIntro(targetWorld = world, options = {}) {
  directorCameras.resetOrbit();
  setChaseCameraStyle("chasing");
  const introState = surviveIntroDirector.start(targetWorld, options);
  syncSurviveIntroBanner(introState);
  return introState;
}

function skipSurviveIntro() {
  if (!surviveIntroDirector.active) return false;
  surviveIntroDirector.skip();
  $("surviveIntroSkipBtn")?.blur?.();
  syncSurviveIntroBanner(null);
  if (Math.abs(camera.fov - DEFAULT_CAMERA_FOV) > 1e-4) {
    camera.fov = DEFAULT_CAMERA_FOV;
    camera.updateProjectionMatrix();
  }
  cameraSnap = true;
  if (world === lastShadowWorld) {
    lastShadowFrame = renderedFrames;
  }
  clock = new FixedClock();
  lastTime = null;
  return true;
}

function cancelSurviveIntro() {
  const wasActive = surviveIntroDirector.active;
  surviveIntroDirector.cancel();
  syncSurviveIntroBanner(null);
  if (wasActive) {
    if (Math.abs(camera.fov - DEFAULT_CAMERA_FOV) > 1e-4) {
      camera.fov = DEFAULT_CAMERA_FOV;
      camera.updateProjectionMatrix();
    }
    cameraSnap = true;
  }
}

function resetSurviveObservations(targetWorld) {
  senseWorld = senseScan = null;
  lastSenseScanTick = -1;
  lastVisionCaptureTick = -999;
  if (visualClient) {
    targetWorld.command({ type: "visual-reset", streamId: visualClient.reset() });
    if (visualClient.enabled) perceptionOverlay.setExternal(null);
  }
}

const ATMOSPHERE_STORAGE_KEY = "ya-rab-ostorha:atmosphere-profile-v2";
function readSavedAtmosphereCandidateId() {
  try {
    const raw = window.localStorage?.getItem(ATMOSPHERE_STORAGE_KEY);
    if (raw && getDriveCandidate(raw)?.id === raw) return raw;
  } catch {}
  return DEFAULT_DRIVE_CANDIDATE_ID;
}

let activeVisualCandidateId = readSavedAtmosphereCandidateId();
let weatherRainOverride = null;
let weatherWetnessOverride = null;
applyDriveCandidateToShaderUniforms(getDriveCandidate(activeVisualCandidateId));

// Scenario lighting re-lights the daylight profile only while its live City scenario runs.
let scenarioLightingTarget = null;
let scenarioLightingRoadHeading = 0;
let scenarioLightingView = null;
let scenarioLightingRevision = 0;
let scenarioLightingAppliedRevision = 0;
const scenarioLightingSaved = readSavedScenarioLighting();
function readSavedScenarioLighting() {
  try {
    const raw = JSON.parse(window.localStorage?.getItem(SCENARIO_LIGHTING_STORAGE_KEY) ?? "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}
function scenarioLightingFor(scenarioId) {
  return sanitizeScenarioLighting(scenarioId, scenarioLightingSaved[scenarioId]);
}
function activeScenarioLighting() {
  return scenarioLightingTarget ? scenarioLightingFor(scenarioLightingTarget) : null;
}
function scenarioExposureScale() {
  const settings = activeScenarioLighting();
  return settings && isDaylightCandidate() ? settings.exposure / 100 : 1;
}
function updateScenarioLighting(scenarioId, next) {
  if (!hasScenarioLighting(scenarioId)) return null;
  const settings = next ? sanitizeScenarioLighting(scenarioId, next) : scenarioLightingDefaults(scenarioId);
  if (next) scenarioLightingSaved[scenarioId] = settings;
  else delete scenarioLightingSaved[scenarioId];
  try {
    window.localStorage?.setItem(SCENARIO_LIGHTING_STORAGE_KEY, JSON.stringify(scenarioLightingSaved));
  } catch {}
  scenarioLightingRevision++;
  return settings;
}

function isDaylightCandidate(cand = getDriveCandidate(activeVisualCandidateId)) {
  return !cand?.isNight && (cand?.nightWeight ?? 0) < 0.25;
}

function effectiveRainRate() {
  if (Number.isFinite(weatherRainOverride)) return clamp(weatherRainOverride, 0, 1);
  return getDriveCandidate(activeVisualCandidateId)?.rainRate ?? 0;
}

function effectiveWetness() {
  if (Number.isFinite(weatherWetnessOverride)) return clamp(weatherWetnessOverride, 0, 1);
  return getDriveCandidate(activeVisualCandidateId)?.wetness ?? 0;
}

const cinematicPost = createCinematicPost(renderer, {
  samples: 0,
  celMode: true,
  outlineStrength: 0,
  grade: getDriveCandidate(activeVisualCandidateId).grade ?? CITY_CLEAR_CINEMATIC_GRADE,
  depthSource: true,
});
const metroReflections = createMetroPlanarReflections(renderer);
let lastWetReflectionSample = null;

function syncAtmosphereControlsUi(cand = getDriveCandidate(activeVisualCandidateId)) {
  const sel = $("atmosphereProfileSelect");
  if (sel && sel.value !== cand.id) sel.value = cand.id;
  if ($("atmosphereSummaryValue")) $("atmosphereSummaryValue").textContent = cand.shortLabel ?? cand.id;
  const rainPct = Math.round(effectiveRainRate() * 100);
  const wetPct = Math.round(effectiveWetness() * 100);
  if ($("atmosphereRainRange")) $("atmosphereRainRange").value = String(rainPct);
  if ($("atmosphereRainValue")) $("atmosphereRainValue").textContent = `${rainPct}%`;
  if ($("atmosphereWetnessRange")) $("atmosphereWetnessRange").value = String(rainPct >= 0 ? wetPct : 0);
  if ($("atmosphereWetnessValue")) $("atmosphereWetnessValue").textContent = `${wetPct}%`;
  if (environment === "metro" && $("environmentLabel")) {
    $("environmentLabel").textContent = `Greater Cairo · ${cand.shortLabel ?? cand.id}`;
  }
  const dayBtn = $("daylightToggleBtn");
  if (dayBtn) {
    const inDaylight = isDaylightCandidate(cand);
    dayBtn.setAttribute("aria-pressed", String(inDaylight));
    dayBtn.textContent = "Daylight";
    dayBtn.title = inDaylight
      ? "Daylight Mode active — click or press L for 2 AM Rain"
      : "Switch to Cairo Daylight Mode (L)";
  }
  for (const btn of document.querySelectorAll("[data-atmosphere-preset]")) {
    const targetId = btn.getAttribute("data-atmosphere-preset");
    btn.setAttribute("aria-pressed", String(targetId === cand.id));
  }
}

function applyVisualCandidate(id = activeVisualCandidateId, { preserveWeatherOverrides = false, persist = false } = {}) {
  const cand = getDriveCandidate(id);
  activeVisualCandidateId = cand.id;
  if (!preserveWeatherOverrides) {
    weatherRainOverride = null;
    weatherWetnessOverride = null;
  }
  if (persist) {
    try {
      window.localStorage?.setItem(ATMOSPHERE_STORAGE_KEY, cand.id);
    } catch {}
  }
  applyDriveCandidateToShaderUniforms(cand);
  view?.applyVisualCandidate?.(buildScenarioLightingCandidate(cand, activeScenarioLighting(), scenarioLightingRoadHeading));
  const colorMode = typeof graphics !== "undefined" ? (graphics?.value?.color ?? "cinematic") : "cinematic";
  if (colorMode === "cinematic") {
    cinematicPost?.setGrade?.(cand.grade);
  }
  if (typeof lastShadowWorld !== "undefined") {
    lastShadowWorld = null;
  }
  lastWetReflectionSample = null;
  metroReflections?.clear?.();
  syncAtmosphereControlsUi(cand);
  return activeVisualCandidateId;
}

function toggleDaylightMode() {
  const cur = getDriveCandidate(activeVisualCandidateId);
  // Toggle cleanly between Cairo Golden Daylight (default) and Cairo 2 AM Rainy Night!
  const nextId = cur.isNight ? DEFAULT_DRIVE_CANDIDATE_ID : DEFAULT_NIGHT_CANDIDATE_ID;
  applyVisualCandidate(nextId, { persist: true });
  markShadowMapDirty();
}
let lastImpactWorld = null, lastImpactCount = 0, cameraImpactPulse = 0;
let reverseStopLatchUntilMs = 0, curbGuardNoticeUntilMs = 0, wasInspectionSteering = false;
let currentVehicleSpeedScale = 1.45;
let currentVehicleSpeedScope = "all";
const worlds = { metro: new World({ cityVersion: 5, densityProfile: METRO_DENSE_CITY,
  terrainProfile: CITY_FLYOVER_PROFILE, cityIntegrity: CITY_INTEGRITY,
  pedestrianRealism: NATURAL_CROWD_PROFILE,
  manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE, safeSpaceProfile: SAFE_SPACE_PROFILE,
  decisionCoPilot: SEQUENTIAL_COPILOT_PROFILE }, "metro") };
worlds.metro.config.emergencyIntelligenceProfile = EMERGENCY_INTELLIGENCE_VERSION;
worlds.metro.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
worlds.metro.command({
  type: "vehicle-speed-control",
  scale: currentVehicleSpeedScale,
  scope: currentVehicleSpeedScope,
});
const directorTimeline = new DirectorTimeline({ maxFrames: 3600 });
const directorCameras = createDirectorCameras();
directorTimeline.record(worlds.metro);
const views = new Map();
const scenePauses = new WeakMap();
let environment = "metro", cityResumeEnvironment = "metro",
  world = worlds.metro;
let learnedPolicy = null,
  useLearnedPolicy = false;
let view,
  clock = new FixedClock(),
  graphicsSuspended = false,
  paused = false,
  cameraMode = "chase",
  chaseCameraStyle = "follow",
  // The front-camera picture-in-picture is on demand (Show camera / Car's view); hiding it never changes
  // vision sampling for the front sensor, which is driven by the detector and inspection panels.
  showCamera = false,
  lastInput = "",
  lastTime = performance.now(),
  lastUI = 0,
  lastFrame = 0;
const keys = new Set();
const touchPursuit = new Map();
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const orbit = new OrbitControls(camera, renderer.domElement);
orbit.enabled = false;
orbit.enablePan = false;
orbit.enableDamping = true;
orbit.minDistance = 1.2;
orbit.maxDistance = 12;
let cameraSnap = true;
let lastPursuitShot = null;
let phone, vehiclePanel, visionPanel, visualClient, cameraScreen, peoplePanel, cityPerception, cairoChaosHud, neuralNetPanel, directorPanel;
const senseScanner = new PursuitScanner({ flexibleCadence: true });
const nnShadowScanner = new PursuitScanner();
const nnShadowPursuits = new WeakMap();
const pedestrianForecastView = createPedestrianForecastView();
const pursuitRecoveryView = createPursuitRecoveryView();
const emergencyTrajectoryView = createEmergencyTrajectoryView();
// Parallel Futures presentation: replays the engine's recorded planning traces in a separate overlay pass.
const pfView = createParallelFuturesView();
let pfMode = (() => {
  try {
    const saved = localStorage.getItem("ya-rab-pf-presentation");
    return ["cinematic", "compact", "off"].includes(saved) ? saved : "cinematic";
  } catch {
    return "cinematic";
  }
})();
let pfLastMajorSerial = 0;
let pfHoldTicksThisFrame = false;
let pfTimeOffsetS = 0;
let pfClockMs = 0;
let pfLastFrame = null;
let pfLastTimeScale = 1;
let pfLastVisualScale = 1;
let pfFrozenTickProbe = null;
let pfCameraOverrideActive = false;
const pfCameraDir = new THREE.Vector3();
// Opt-in verification recorder (window.sim.parallelFutures.startRecording): per-tick World hashes and per-frame
// presentation samples. Hashes cover only simulation state, never wall-clock or presentation fields.
let pfRecorder = null;
function pfWorldTickHash(target) {
  let h = 2166136261 >>> 0;
  const mix = (v) => {
    const n = Math.round((Number.isFinite(v) ? v : 0) * 1e4) | 0;
    h = Math.imul(h ^ n, 16777619) >>> 0;
  };
  const p = target.player;
  mix(target.tick);
  mix(p.x); mix(p.z); mix(p.heading); mix(p.speed);
  for (const a of target.actors) {
    if (a === p) continue;
    mix(a.x); mix(a.z); mix(a.heading ?? 0); mix(a.speed ?? 0);
  }
  return h.toString(16).padStart(8, "0");
}
let senseScan = null, senseWorld = null, senseForecasts = [], lastSenseScanTick = -1;
let selectedPersonId = null, focusedPersonId = null, cameraScreenVisible = false;
let visionCaseId = "cross-left", visionMode = "vision-first", pendingVisionRun = false;
let districtCaseId = "ambient", streetPursuitOpen = false, streetPursuitLevel = 3, streetPursuitStyle = "survival";
let grandCityChaseLevel = 5;
let pakoPanelOpen = false, useEvasionPreview = false, useSurveyedCurb = false;
let pakoDriverMode = "rl", customCheckpoint = false, defaultChaseReady = false;
const isDispatchStyle = style => style === "dispatch" || style === "dispatch-ppo" || style === "pako";
const isGtaStyle = style => style === "gta" || isDispatchStyle(style);
let dispatchCheckpoint = null, checkpointStatus = "";
const formatPpoSummary = policy => policy
  ? `${policy.updates} updates · ${policy.transitions >= 1000 ? `${(policy.transitions / 1000).toFixed(1)}k` : policy.transitions} steps · ε = 0.20`
  : "";
let replayLoad = null;
const labPpoCheckpoints = new Map();
const SURVIVE_PREVIEW = "survive-preview";
const newSurviveSeed = () => `survive-${crypto.randomUUID().slice(0, 12)}`;
let citySurviveRunCount = 0;
let simTimeScale = 1;
let lastSurviveLaunch = null;
let survivePreviewHoldUntilMs = 0;
let survivePreviewSettlingFrames = 0;
let progressivePursuitSteer = 0;
const formatTacticalMode = mode => typeof mode === "string" && mode
  ? mode.split("_").filter(Boolean).map(part => part === "LOS" ? "LOS" : part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()).join(" ")
  : "";
let labPpoWorker = null;
let labSession = null;
const ghostPlayback = mountRolloutPlayback(document, worlds.metro.drivingRoads);
mountForecastComparison(document);
const perspectiveGhosts = createPakoPerspective();
let lastPerspectiveReplay = null;
let packDrillWorld = null, labPackCheckpoint = null, cityPackCheckpoint = null;
let cityDriver = "vision-first", cameraStartup = null, cityCameraError = null;
const hasCityCameraDriver = (target) => target.environment === "metro" && target.config.cityVersion >= 3;
const hasMetroGraphics = (target) => target.environment === "metro" && target.config.cityVersion >= 5;
const isCity = (id) => id === "city" || id === "metro";
const isPursuing = () => environment === "pursuit" || world.pursuit?.phase === "running" ||
  Boolean(world.pursuit?.reviewUntilTick);
const placesForWorld = () => environment === "pursuit" ? [] :
  environment === "metro" && world.district?.places
    ? [...world.district.places, ...METRO_EXTRA_DESTINATIONS]
    : world.district?.places ?? (environment === "city" ? PLACES : LAB_PLACES);
const visionComparisons = new Map();
function visionComparisonKey(caseId, config = world.config) {
  return `${caseId}|${config.seed}|${config.speedLimit}`;
}
function saveVisionComparison() {
  const lab = world.visionLab;
  if (!lab || lab.phase !== "complete" || lab.error) return;
  const key = visionComparisonKey(lab.caseId);
  const values = visionComparisons.get(key) ?? { visionBrakeTimeS: null, reactiveBrakeTimeS: null };
  if (world.visualMode === "vision-first") values.visionBrakeTimeS = lab.firstVisualBrakeS;
  else values.reactiveBrakeTimeS = lab.firstReactiveBrakeS;
  visionComparisons.set(key, values);
}
let cutaway = false, sensorView = false, sensorCamera = "front", inspectionPause = null, runningGearSavedCutaway = null;
let pursuitPreview = null, overlayPreview = null;
const activeCinematic = () => world.pursuit?.response &&
  (world.pursuit.phase === "running" || (isPackPursuit(world.pursuit.variant) &&
    (world.pursuit.packLab || world.pursuit.reviewUntilTick))) ? world.pursuit : null;
function previewVisible(pursuit = activeCinematic()) {
  if (graphicsSuspended) return false;
  if (directorPanel?.open) return false;
  if (pursuit) return pursuitPreview?.run === pursuit && pursuitPreview.show;
  if (cityPerception?.open || neuralNetPanel?.open) return false;
  return showCamera;
}
function updatePreview() {
  const visible = previewVisible();
  const label = $("cameraLabel");
  if (label.hidden === visible) label.hidden = !visible;
  const button = $("cameraBtn"), title = visible ? "Hide camera" : "Show camera";
  if (button.textContent !== title) button.textContent = title;
  if (button.getAttribute("aria-pressed") !== String(visible)) button.setAttribute("aria-pressed", String(visible));
  const overlay = visible && sensorCamera === "front";
  if (overlay !== overlayPreview) {
    perceptionOverlay.setVisible(overlay);
    overlayPreview = overlay;
  }
}
let renderedFrames = 0;
let mainCalls = 0, mainTriangles = 0, totalFrameCalls = 0, totalFrameTriangles = 0;
let shadowPassFrames = 0, visionCaptureFrames = 0, frontPreviewFrames = 0, frontPreviewRenders = 0;
let lastShadowWorld = null, lastShadowFrame = -99, lastPerceptionTime = -999, lastVisionCaptureTick = -999;
function markShadowMapDirty() {
  renderer.shadowMap.needsUpdate = true;
  lastShadowFrame = -99;
  lastShadowWorld = null;
}
let shadowDeferrable = false, lastShadowDeferredFrame = -99;
let inspectionRig = null, appliedCutaway = null, appliedSensors = null;
let freeCameraShotOverride = null;
const isInspection = () => cameraMode === "inspection" || cameraMode === "running-gear";
function setChaseCameraStyle(style) {
  if (!["follow", "chasing"].includes(style)) throw new Error("Unknown chase camera style");
  chaseCameraStyle = style;
  if (cameraMode !== "chase") setCarView("chase");
  const btn = $("chaseCamBtn");
  if (btn) {
    btn.textContent = chaseCameraStyle === "chasing" ? "Chasing cam" : "Behind car";
    btn.setAttribute("aria-pressed", String(chaseCameraStyle === "chasing"));
  }
}
function setCarView(mode) {
  if (!["chase", "cockpit", "inspection", "running-gear"].includes(mode))
    throw new Error("Unknown car camera view");
  if (mode === "inspection" || mode === "running-gear") {
    if (inspectionPause === null) inspectionPause = paused;
    paused = true;
  } else if (inspectionPause !== null) {
    paused = inspectionPause;
    inspectionPause = null;
  }
  if (mode === "running-gear") {
    if (cameraMode !== "running-gear" && runningGearSavedCutaway === null) {
      runningGearSavedCutaway = cutaway;
    }
    cutaway = true;
  } else if (cameraMode === "running-gear" && runningGearSavedCutaway !== null) {
    cutaway = runningGearSavedCutaway;
    runningGearSavedCutaway = null;
  }
  cameraMode = mode;
  inspectionSteerRad = 0;
  inspectionPreviewActor = null;
  focusedPersonId = null;
  setPinnedActorId(world, null);
  if (view) {
    view.focusedPersonId = null;
    view.playerRig?.setCockpitMode?.(mode === "cockpit");
  }
  orbit.enabled = isInspection();
  camera.fov = mode === "cockpit" ? 60 : 62;
  camera.near = mode === "cockpit" ? 0.025 : 0.1;
  camera.updateProjectionMatrix();
  if (mode === "inspection" || mode === "running-gear") {
    keys.clear();
    touchPursuit.clear();
    reverseStopLatchUntilMs = 0;
    progressivePursuitSteer = 0;
  }
  cameraSnap = true;
  $("pauseBtn").textContent = paused ? "Resume" : "Pause";
}
function carAction(action, value) {
  if (action === "view") setCarView(value);
  else if (action === "player-vehicle") {
    if (Math.abs(world.player.speed) < 0.15 &&
        (world.player.path.length > 0 || world.destination || world.input.targetSpeed !== 0)) {
      world.command({ type: "stop" });
    }
    const result = world.command({ type: "player-vehicle", model: value });
    if (!result.ok || !result.changed) return result;
    keys.clear();
    touchPursuit.clear();
    touchNitroActive = false;
    reverseStopLatchUntilMs = 0;
    lastInput = "";
    freeCameraShotOverride = null;
    cameraSnap = true;
    senseWorld = senseScan = null;
    lastSenseScanTick = -1;
    senseForecasts = [];
    lastVisionCaptureTick = -999;
    world.command({ type: "visual-reset", streamId: visualClient.reset() });
    perceptionOverlay.setExternal(null);
    phone.reset();
    view.crashEffects?.clearPlayerDebris();
    view.sync(1);
    view.playerRig?.setCockpitMode?.(cameraMode === "cockpit");
    updateUI();
    return result;
  } else if (action === "cutaway") {
    runningGearSavedCutaway = null;
    cutaway = Boolean(value);
  }
  else if (action === "sensors") sensorView = Boolean(value);
  else if (action === "sensor-camera") {
    if (!["front", "rear"].includes(value))
      return { ok: false, error: "Choose the front or rear installed camera." };
    sensorCamera = value;
    updatePreview();
  }
  else if (action === "impact-bay") {
    setCarView("chase");
    activate("vehicle");
    paused = false;
    cutaway = false;
    runningGearSavedCutaway = null;
    sensorView = true;
  } else if (action === "impact-run") {
    if (environment !== "vehicle" || world.vehicleTest?.phase !== "ready")
      return { ok: false, error: "Enter the vehicle test bay and reset it before starting a contact run." };
    setCarView("chase");
    paused = false;
    cutaway = false;
    if (!world.command({ type: "vehicle-test", operation: "run" }))
      return { ok: false, error: "The controlled contact run could not start. Reset the vehicle test bay." };
  } else if (action === "heavy-impact-run") {
    if (environment !== "vehicle" || world.vehicleTest?.phase !== "ready")
      return { ok: false, error: "Enter the vehicle test bay and reset it before starting a heavy crash run." };
    setCarView("chase");
    paused = false;
    cutaway = false;
    if (!world.command({ type: "vehicle-test", operation: "run", heavy: true }))
      return { ok: false, error: "The heavy crash run could not start. Reset the vehicle test bay." };
  } else if (action === "reset-car") {
    if (environment !== "vehicle")
      return { ok: false, error: "Car repair/reset is available in the isolated vehicle test bay." };
    setCarView("chase");
    world.command({ type: "vehicle-test", operation: "reset" });
    view.sync(1);
    paused = false;
    cutaway = false;
    updateUI();
  } else if (action === "return-city") {
    sensorView = false;
    cutaway = false;
    runningGearSavedCutaway = null;
    setCarView("chase");
    activate(cityResumeEnvironment);
  } else return { ok: false, error: "Unknown car action." };
  updateUI();
  return { ok: true };
}
function newVisionScene() {
  saveVisionComparison();
  const previous = worlds.vision;
  const previousView = views.get(previous);
  previousView?.dispose();
  views.delete(previous);
  worlds.vision = new World({ ...world.config, visionCase: visionCaseId }, "vision");
  activate("vision");
  world.command({ type: "visual-mode", mode: visionMode });
  pendingVisionRun = false;
  paused = false;
}
async function visionAction(action, value) {
  if (action === "case") {
    visionCaseId = value;
    newVisionScene();
  } else if (action === "mode") {
    visionMode = value;
    newVisionScene();
  } else if (action === "return-city") {
    saveVisionComparison();
    pendingVisionRun = false;
    activate(cityResumeEnvironment);
  } else if (action === "reset") {
    newVisionScene();
  } else if (action === "enter" || action === "run") {
    if (environment !== "vision" || world.visionLab?.phase === "complete") newVisionScene();
    if (!visualClient.enabled || visualClient.restartRequired) {
      const started = await visualClient.start();
      if (!started.ok) return started;
      world.command({ type: "visual-reset", streamId: visualClient.streamId });
    }
    if (action === "run") {
      world.command({ type: "visual-reset", streamId: visualClient.reset() });
      pendingVisionRun = true;
    }
  } else return { ok: false, error: "Unknown vision action." };
  updateUI();
  return { ok: true };
}
function startLocalCamera({ fallbackOnUnavailable = false } = {}) {
  if (!cameraStartup) cameraStartup = (async () => {
    if (fallbackOnUnavailable) {
      const cap = await probeVisionCapabilities();
      if (!cap.installed) {
        cityCameraError = cap.error ?? "Local camera perception worker is not installed.";
        if (world.environment === "metro") {
          cityDriver = "sensors-only";
          if (world.visualMode !== "sensors-only") {
            world.command({ type: "visual-mode", mode: "sensors-only" });
          }
        }
        return { ok: false, fallback: true, error: cityCameraError };
      }
    }
    const result = await visualClient.start();
    if (result.ok) {
      world.command({ type: "visual-reset", streamId: result.streamId });
      cityCameraError = null;
    } else {
      cityCameraError = result.error;
      if (fallbackOnUnavailable && world.environment === "metro") {
        cityDriver = "sensors-only";
        if (world.visualMode !== "sensors-only") {
          world.command({ type: "visual-mode", mode: "sensors-only" });
        }
      }
    }
    return result;
  })().finally(() => {
    cameraStartup = null;
    updateUI();
  });
  return cameraStartup;
}

function requestCityDriver(target) {
  if (!hasCityCameraDriver(target)) return;
  if (cityDriver === "vision-first" && visualClient?.status?.status === "error") {
    cityDriver = "sensors-only";
  }
  if (target.streetChaos?.active) {
    savedCairoVisualMode = cityDriver;
    if (target.visualMode !== "sensors-only") {
      target.command({ type: "visual-mode", mode: "sensors-only" });
    }
    return;
  }
  if (target.visualMode !== cityDriver) {
    target.command({ type: "visual-mode", mode: cityDriver });
  }
  if (cityDriver === "vision-first" && (!visualClient.enabled || visualClient.restartRequired)) {
    cityCameraError = null;
    void startLocalCamera({ fallbackOnUnavailable: true });
  }
}

async function cameraAction(action) {
  if (action === "start") {
    const active = world;
    const result = await startLocalCamera();
    if (!result.ok) return result;
    if (active === world && active.environment === "metro") {
      cityDriver = "vision-first";
      if (!active.streetChaos?.active) {
        active.command({ type: "visual-mode", mode: cityDriver });
      } else {
        savedCairoVisualMode = "vision-first";
      }
    }
  } else if (action === "stop") {
    pendingVisionRun = false;
    const result = await visualClient.stop();
    world.command({ type: "visual-reset", streamId: visualClient.streamId });
    if (environment === "metro") {
      cityDriver = "sensors-only";
      if (world.streetChaos?.active) savedCairoVisualMode = "sensors-only";
      if (world.visualMode !== "sensors-only") {
        world.command({ type: "visual-mode", mode: cityDriver });
      }
    }
    perceptionOverlay.setExternal(null);
    if (!result.ok) return result;
  } else if (action === "vision-lab") {
    cameraScreen.close();
    if (environment === "metro") activate("lab");
    $("visionToggleBtn").click();
  } else return { ok: false, error: "Unknown camera action." };
  updateUI();
  return { ok: true };
}
function peopleAction(action, value) {
  if (action === "vehicle-view") {
    setCarView("chase");
  } else {
    const id = action === "motion" ? value?.id : value;
    const person = world.actors.find((actor) => actor.id === id && actor.type === "pedestrian");
    if (!person) return { ok: false, error: "That person is no longer in this scene. Select another person." };
    if (action === "select") {
      selectedPersonId = person.id;
      if (focusedPersonId) {
        focusedPersonId = person.id;
        setPinnedActorId(world, focusedPersonId);
      }
    } else if (action === "focus") {
      selectedPersonId = person.id;
      setCarView("chase");
      focusedPersonId = person.id;
      setPinnedActorId(world, focusedPersonId);
      orbit.enabled = true;
      keys.clear();
      cameraSnap = true;
    } else if (action === "motion") {
      try {
        setPinnedActorId(world, person.id);
        world.command({ type: "pedestrian-motion", id: person.id, mode: value.mode });
      } catch (error) {
        return { ok: false, error: error.message };
      }
    } else return { ok: false, error: "Unknown people action." };
  }
  view.focusedPersonId = focusedPersonId;
  updateUI();
  return { ok: true };
}
function activate(next) {
  cancelSurviveIntro();
  cancelReplayLoad();
  if (directorTimeline.mode === "review") directorTimeline.goLive(world);
  inspectionSteerRad = 0;
  inspectionPreviewActor = null;
  if (next !== "lab" && labPpoWorker) stopLabPpo("Update stopped. Completed checkpoints are retained.");
  if (next !== "lab" && $("settingsPanel")?.hasAttribute("data-pako-workspace")) settingsOpen(false);
  if (next === "metro") visionPanel?.close();
  if (next === "vehicle" && worlds.metro) {
    const desiredVehicleModel = worlds.metro.player.vehicleModel ?? JETOUR_T2_ID;
    if (worlds.vehicle && (worlds.vehicle.player.vehicleModel ?? JETOUR_T2_ID) !== desiredVehicleModel) {
      views.get(worlds.vehicle)?.dispose();
      views.delete(worlds.vehicle);
      delete worlds.vehicle;
    }
  }
  const nextConfig = next === "vehicle" && worlds.metro
    ? { ...world.config, playerVehicleModel: worlds.metro.player.vehicleModel ?? JETOUR_T2_ID }
    : next === "metro"
      ? { ...world.config, manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE, safeSpaceProfile: SAFE_SPACE_PROFILE, decisionCoPilot: SEQUENTIAL_COPILOT_PROFILE, emergencyIntelligenceProfile: EMERGENCY_INTELLIGENCE_VERSION }
      : world.config;
  const nextWorld = worlds[next] ?? new World(nextConfig, next);
  if (next === "metro") {
    nextWorld.config.emergencyIntelligenceProfile = EMERGENCY_INTELLIGENCE_VERSION;
    const curSpd = nextWorld.getVehicleSpeedControl?.();
    if (!curSpd || curSpd.scale !== currentVehicleSpeedScale || curSpd.scope !== currentVehicleSpeedScope) {
      nextWorld.command({
        type: "vehicle-speed-control",
        scale: currentVehicleSpeedScale,
        scope: currentVehicleSpeedScope,
      });
    }
  } else if (next === SURVIVE_PREVIEW) {
    const curSpd = nextWorld.getVehicleSpeedControl?.();
    if (!curSpd || curSpd.scale !== currentVehicleSpeedScale || curSpd.scope !== currentVehicleSpeedScope) {
      nextWorld.command({
        type: "vehicle-speed-control",
        scale: currentVehicleSpeedScale,
        scope: currentVehicleSpeedScope,
      });
    }
  }
  if (next === "vehicle" && !worlds.vehicle) {
    nextWorld.command({ type: "vehicle-test", operation: "reset" }, false);
  }
  const graphicsChanged = hasMetroGraphics(world) !== hasMetroGraphics(nextWorld);
  const sceneTransition = next !== environment;
  if (sceneTransition) {
    rememberPackPractice(world);
    scenePauses.set(world, paused);
  }
  setCarView("chase");
  phone?.reset();
  environment = next;
  world = worlds[next] = nextWorld;
  directorTimeline.record(world);
  graphics.show(hasMetroGraphics(world));
  if (graphicsChanged) {
    metroReflections.clear();
    resize();
  }
  senseWorld = senseScan = null;
  lastSenseScanTick = -1;
  senseForecasts = [];
  if (next !== "metro") cityPerception?.show(false);
  $("driveSenseBtn").hidden = next !== "metro";
  document.body.toggleAttribute("data-city-focus", next === "metro");
  if (isCity(next)) cityResumeEnvironment = next;
  if (sceneTransition) paused = scenePauses.get(nextWorld) ?? false;
  if (visualClient) {
    lastVisionCaptureTick = -999;
    world.command({ type: "visual-reset", streamId: visualClient.reset() });
    if (visualClient.enabled) perceptionOverlay.setExternal(null);
  }
  if (world.policy !== (useLearnedPolicy ? learnedPolicy : null))
    world.command({
      type: "policy",
      weights: useLearnedPolicy ? learnedPolicy : null,
    });
  if (!views.has(world)) {
    const createdView = new WorldView(world, { highVram, lowPower: isIntegratedApu });
    createdView.applyVisualCandidate?.(activeVisualCandidateId);
    views.set(world, createdView);
    // A view still waiting on its HDR environment and pedestrian rigs compiles once, after they settle.
    if (createdView.assetsReady) prewarmSceneShaders(createdView.scene, createdView);
    scheduleAssetPrewarm(createdView);
  }
  view = views.get(world);
  if (view.shaderAssetsReady) completeStartup(view);
  applyVisualCandidate(activeVisualCandidateId);
  markShadowMapDirty();
  if (isIntegratedApu && view.sun?.shadow) {
    const targetShadowSize = next === "metro" ? 2048 : 512;
    if (view.sun.shadow.mapSize.x !== targetShadowSize) {
      view.sun.shadow.map?.dispose?.();
      view.sun.shadow.map = null;
      view.sun.shadow.mapSize.set(targetShadowSize, targetShadowSize);
    }
  }
  view.scene.matrixWorldAutoUpdate = false;
  clock = new FixedClock();
  cameraSnap = true;
  keys.clear();
  reverseStopLatchUntilMs = 0;
  progressivePursuitSteer = 0;
  lastInput = "";
  $("environmentLabel").textContent =
    next === "pursuit" ? (world.pursuit.packLab ? "Pursuit lab" : "Pursuit replay") : next === "egypt" ? "Egyptian district replay" :
      isCity(next) ? "City" : next === "vehicle" ? "Vehicle test bay" :
      next === "vision" ? "Visual prediction lab" : "Training lab";
  const labButton = $("labBtn");
  const settingsButton = $("settingsBtn");
  labButton.textContent = isCity(next) ? "Lab" : next === SURVIVE_PREVIEW ? "Back to Lab" : "Return to city";
  if (isCity(next)) {
    $("menuGroupStudio").append(labButton);
    $("menuGroupSettings").append(settingsButton);
  } else {
    $("cityTools").before(labButton, settingsButton);
  }
  $("mapLabel").textContent = isCity(next) ? "City" : next === "vehicle" ? "Vehicle bay" : "Lab";
  $("streetPursuitBtn").hidden = next !== "metro" && next !== "lab" && !world.pursuit?.packLab;
  $("selfDrivingBtn").hidden = $("pakoBtn").hidden = $("cairoChaosBtn").hidden = next !== "metro";
  $("streetPursuitBtn").textContent = next === "lab" ? "Pursuit drills"
    : world.pursuit?.packLab ? "Back to Lab" : "Experiments";
  updatePursuitNavigation();
  $("visionToggleBtn").hidden = next === "metro";
  $("phoneStatus").textContent =
    hasCityCameraDriver(world) && cityDriver === "vision-first"
      ? "Choosing a destination starts camera-first driving."
      : isCity(next) || next === "egypt"
      ? "Type or speak a destination, or choose a place."
      : "Choose the north or south lab destination.";
  $("labScenarios").hidden = next !== "lab" && next !== SURVIVE_PREVIEW;
  $("labAiSurviveBtn").hidden = next !== "lab";
  $("labAiSurviveNextSeedBtn").hidden = next !== SURVIVE_PREVIEW;
  $("policyPanel").hidden = next !== "lab";
  $("aiToggleBtn").disabled = next === "vehicle" || next === "vision";
  $("phoneToggleBtn").disabled = next === "vehicle" || next === "vision" || next === "pursuit";
  if (next === "vehicle" || next === "vision" || next === "pursuit") {
    $("inGamePhone").hidden = true;
    $("phoneToggleBtn").setAttribute("aria-expanded", "false");
  }
  const PLACE_EN_BY_AR = {
    "الفرن البلدي": "Baladi Bakery",
    "وسط البلد": "Wust El-Balad",
    "السوق": "Central Souq",
    "المحطة": "Main Station",
    "المستشفى": "General Hospital",
    "الجامعة": "Cairo University",
    "الكورنيش": "Nile Corniche",
    "الصيدلية": "24H Pharmacy",
    "القهوة": "Baladi Ahwa",
    "الورشة": "Auto Workshop",
    "المدرسة": "District School",
    "الجامع": "Neighborhood Mosque",
  };
  $("phonePlaces").replaceChildren(
    ...placesForWorld().map((place) => {
      const button = document.createElement("button");
      const distInfo = Number.isFinite(place.x) && Number.isFinite(place.z) && next === "metro"
        ? resolveCairoDistrict(place.x, place.z)
        : null;
      button.setAttribute("aria-label", place.name);
      const arSpan = document.createElement("span");
      arSpan.className = "place-ar";
      arSpan.textContent = place.name;
      button.appendChild(arSpan);
      const enText = place.nameEn ?? PLACE_EN_BY_AR[place.name] ?? distInfo?.shortEn ?? "";
      if (enText) {
        const enSmall = document.createElement("small");
        enSmall.className = "place-en";
        enSmall.setAttribute("aria-hidden", "true");
        enSmall.textContent = enText;
        button.appendChild(enSmall);
      }
      if (place.subtitleAr || distInfo?.shortAr) {
        button.title = `${place.name} · ${place.subtitleAr ?? distInfo?.shortAr ?? ""}`;
      }
      button.onclick = () => {
        phone?.reset();
        $("phoneStatus").textContent = choosePlace(place)
          ? `Navigating to ${place.name}.`
          : "No legal route from the current heading.";
      };
      return button;
    }),
  );
  for (const name of [
    "seed",
    "traffic",
    "pedestrians",
    "chaos",
    "speedLimit",
    "difficulty",
    "scenarioInterval",
  ]) {
    if (name === "traffic" || name === "pedestrians")
      $("settingsForm").elements[name].max = hasCityCameraDriver(world)
        ? (world.config.cityVersion >= 5
            ? GRAND_CITY_POPULATION_LIMITS
            : world.config.cityVersion === 4
              ? RUSH_CITY_POPULATION_LIMITS
              : METRO_POPULATION_LIMITS)[name]
        : name === "traffic" ? 72 : 96;
    $("settingsForm").elements[name].value = world.config[name];
    if ($(name + "Output")) $(name + "Output").textContent = world.config[name];
  }
  $("pursuitPanelHost").hidden = next !== "pursuit" && !(next === "metro" && streetPursuitOpen);
  $("districtControls").hidden = next !== "egypt";
  if (next === "egypt") {
    districtCaseId = world.config.districtCase;
    $("districtCase").value = districtCaseId;
    $("districtMode").value = world.visualMode;
  }
  updateUI();
  if (cityPerception?.open || previewVisible()) {
    refreshFrontPreviewImmediate(Boolean(cityPerception?.open));
  }
  lastTime = null;
}
function reset(options = {}) {
  if (environment === SURVIVE_PREVIEW) {
    showSurvivePreview(world.pursuit.survive.seed, lastSurviveLaunch?.scenario);
    markShadowMapDirty();
    return;
  }
  if (directorTimeline.mode === "review") directorTimeline.goLive(world);
  rememberPackPractice(world);
  const preservedVehicle = environment === "metro"
    ? (world.player.vehicleModel ?? JETOUR_T2_ID)
    : null;
  const replacement = new World(environment === "metro"
    ? { cityVersion: world.config.cityVersion, densityProfile: world.config.densityProfile,
      terrainProfile: world.config.terrainProfile, cityIntegrity: world.config.cityIntegrity,
      ...((options.cityVersion ?? world.config.cityVersion) >= 5
        ? { pedestrianRealism: world.config.pedestrianRealism } : {}),
      manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE, safeSpaceProfile: SAFE_SPACE_PROFILE,
      decisionCoPilot: SEQUENTIAL_COPILOT_PROFILE,
      emergencyIntelligenceProfile: EMERGENCY_INTELLIGENCE_VERSION,
      ...options } : options, environment);
  if (environment === "metro") {
    replacement.config.emergencyIntelligenceProfile =
      options?.emergencyIntelligenceProfile ?? EMERGENCY_INTELLIGENCE_VERSION;
  }
  if (environment === "metro" && preservedVehicle === KING_LONG_MICROBUS_ID) {
    replacement.command({ type: "player-vehicle", model: KING_LONG_MICROBUS_ID });
  }
  if (environment === "metro") {
    replacement.command({
      type: "vehicle-speed-control",
      scale: currentVehicleSpeedScale,
      scope: currentVehicleSpeedScope,
    });
  }
  if (replacement.pursuit?.packLab) packDrillWorld = replacement;
  if (environment === "metro") citySurviveRunCount = 0;
  view.dispose();
  views.delete(world);
  worlds[environment] = replacement;
  activate(environment);
  markShadowMapDirty();
}
const compiledSkinnedUrls = new Set();

function prewarmPrototypesOnly(scene, activeView) {
  if (!scene || !activeView?.metroSkinnedPrototypes?.size) return;
  const tempPooled = [];
  const tempGroup = new THREE.Group();
  activeView.metroSkinnedCompiled ??= new Set();
  for (const [url, sample] of activeView.metroSkinnedPrototypes.entries()) {
    if (activeView.metroSkinnedCompiled.has(url)) continue;
    if (sample && !sample.parent) {
      tempGroup.add(sample);
      tempPooled.push(sample);
      activeView.metroSkinnedCompiled.add(url);
    }
  }
  if (activeView.metroPedestrianPool) {
    for (const list of activeView.metroPedestrianPool.values()) {
      for (const item of list ?? []) {
        if (item?.visual && !item.visual.parent) {
          tempGroup.add(item.visual);
          tempPooled.push(item.visual);
        }
      }
    }
  }
  if (!tempPooled.length) return;
  const savedChildren = [];
  for (const ch of scene.children) {
    if (!ch.isLight && ch.name !== "pursuit-layer" && ch.visible) {
      savedChildren.push(ch);
      ch.visible = false;
    }
  }
  const apuHidden = [];
  if (isIntegratedApu) {
    for (const nm of [
      "pursuit-bounce-red",
      "pursuit-bounce-blue",
      "player-street-key-light",
      "player-sculpt-fill-light",
    ]) {
      const l = scene.getObjectByName(nm);
      if (l) {
        apuHidden.push([l, l.visible]);
        l.visible = false;
      }
    }
  }
  scene.add(tempGroup);
  const prevTarget = renderer.getRenderTarget?.() ?? null;
  const prevToneMapping = renderer.toneMapping;
  try {
    tempGroup.updateMatrixWorld(true);
    if (cinematicPost?.target) {
      renderer.toneMapping = THREE.NoToneMapping;
      renderer.setRenderTarget(cinematicPost.target);
    }
    renderer.compile(scene, camera);
  } catch {
    // ignore headless/mock renderer fallback
  } finally {
    renderer.toneMapping = prevToneMapping;
    renderer.setRenderTarget?.(prevTarget);
    for (let i = tempPooled.length - 1; i >= 0; i--) {
      tempPooled[i].removeFromParent();
    }
    tempGroup.removeFromParent();
    for (let i = apuHidden.length - 1; i >= 0; i--) {
      apuHidden[i][0].visible = apuHidden[i][1];
    }
    for (let i = 0; i < savedChildren.length; i++) {
      savedChildren[i].visible = true;
    }
  }
}
// The HDR environment and skinned pedestrians arrive asynchronously and change shader defines
// (USE_ENVMAP, USE_SKINNING); compile once more when they have settled so driving never links them.
let _rendererProgramsPrewarmed = false;
function scheduleAssetPrewarm(targetView) {
  targetView.shaderAssetsReady = false;
  if (targetView.assetsReady) {
    targetView.shaderAssetsReady = true;
    return;
  }
  targetView.whenAssetsReady?.then(async () => {
    if (targetView.disposed) return;
    if (targetView !== view) {
      targetView._allPeoplePrewarmed = true;
      targetView.shaderAssetsReady = true;
      return;
    }
    if (_rendererProgramsPrewarmed) {
      uploadSceneTextures(targetView.scene);
      targetView._allPeoplePrewarmed = true;
      targetView.shaderAssetsReady = true;
      completeStartup(targetView);
      return;
    }
    _rendererProgramsPrewarmed = true;
    await prewarmSceneShadersInParallel(targetView);
    if (targetView.disposed) return;
    targetView._allPeoplePrewarmed = true;
    targetView.shaderAssetsReady = true;
    completeStartup(targetView);
  });
}
// Queue every program the scene and its hidden startup frames need, let the browser link them all concurrently
// while this thread stays free, then draw each prewarm variant once for real.
async function prewarmSceneShadersInParallel(targetView) {
  if (startup.pending && parallelShaderCompile) {
    startup.phase = "compiling";
    startup.assetsMs = performance.now();
    prewarmSceneShaders(targetView.scene, targetView);
    await whenProgramsLinked();
    if (targetView.disposed || targetView !== view) return;
    // Read each linked program's uniform and attribute tables while the GPU is idle, so the real draws below
    // queue back to back instead of waiting for a round trip per program.
    for (const program of renderer.info.programs ?? []) {
      program.getUniforms();
      program.getAttributes();
    }
  }
  renderer.compileOnly = false;
  prewarmSceneShaders(targetView.scene, targetView);
  if (startup.pending) await warmStartupFrames(STARTUP_WARM_FRAMES);
}
// Hidden frames with real draws let the driver finish its first-draw work for the frame path before the reveal;
// a GPU fence then shows the City only once that work has drained, so the first visible frames never wait on it.
const STARTUP_WARM_FRAMES = 2;
const STARTUP_WARM_TIMEOUT_MS = 8000;
function warmStartupFrames(count) {
  startup.phase = "warming";
  // Compile-only frames drew nothing into the shadow map, reflections or preview; the warm frames redraw them.
  lastPreviewRenderFrame = lastVisionCaptureTick = -999;
  metroReflections.clear();
  markShadowMapDirty();
  const target = renderedFrames + count;
  const startedMs = performance.now();
  let fence = null;
  return new Promise((resolve) => {
    const finish = () => {
      if (fence) gl.deleteSync(fence);
      resolve();
    };
    const check = () => {
      if (!startup.pending || performance.now() - startedMs > STARTUP_WARM_TIMEOUT_MS) return finish();
      if (startup.phase === "warming" && renderedFrames >= target) {
        startup.phase = "settling";
        if (typeof gl.fenceSync !== "function") return finish();
        fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush();
      }
      if (fence && gl.getSyncParameter(fence, gl.SYNC_STATUS) === gl.SIGNALED) return finish();
      setTimeout(check, 16);
    };
    setTimeout(check, 16);
  });
}
const PROGRAM_LINK_TIMEOUT_MS = 90000;
function whenProgramsLinked() {
  const startedMs = performance.now();
  const framesAtStart = renderedFrames;
  let linked = 0;
  let lastCount = -1;
  return new Promise((resolve) => {
    const poll = () => {
      const programs = renderer.info.programs ?? [];
      if (programs.length < lastCount) linked = 0;
      // Links finish roughly in submission order; stopping at the first busy one keeps this to one query per poll.
      while (linked < programs.length && programs[linked].isReady?.() !== false) linked++;
      startup.programs = programs.length;
      startup.programsReady = linked;
      setText($("loadingStatus"), startupStatusText());
      // A hidden frame must have run after every program linked, so the frame path has queued its own programs too.
      const settled = linked === programs.length && programs.length === lastCount && renderedFrames > framesAtStart + 1;
      lastCount = programs.length;
      if (settled || !startup.pending || performance.now() - startedMs > PROGRAM_LINK_TIMEOUT_MS) resolve();
      else setTimeout(poll, 16);
    };
    poll();
  });
}
function startupStatusText() {
  return startup.phase === "compiling"
    ? `Preparing the City · linking GPU shaders ${startup.programsReady}/${startup.programs} in parallel`
    : startup.phase === "warming" || startup.phase === "settling"
      ? "Preparing the City · first frame"
      : "Preparing the City · loading models";
}
function completeStartup(targetView) {
  if (!startup.pending || targetView !== view) return;
  if (startup.phase !== "warming" && startup.phase !== "settling") {
    // Compile-only frames left the shadow map, reflections and preview without draws; redraw them.
    lastPreviewRenderFrame = lastVisionCaptureTick = -999;
    metroReflections.clear();
    markShadowMapDirty();
  }
  startup.pending = false;
  startup.phase = "ready";
  startup.readyMs = performance.now();
  renderer.compileOnly = false;
  renderer.domElement.style.visibility = "";
  lastTime = null;
  clock = new FixedClock();
  cameraSnap = true;
}
const uploadedTextures = new WeakSet();
const MATERIAL_TEXTURE_SLOTS = ["map", "normalMap", "bumpMap", "roughnessMap", "metalnessMap", "emissiveMap", "alphaMap", "aoMap"];
// Push procedural atlases and detail maps to the GPU now instead of on the first frame that shows them.
function uploadSceneTextures(scene) {
  if (typeof renderer.initTexture !== "function") return;
  const upload = (texture) => {
    if (!texture?.isTexture || !texture.image || uploadedTextures.has(texture)) return;
    uploadedTextures.add(texture);
    try {
      renderer.initTexture(texture);
    } catch {
      // A texture that cannot upload ahead of time still uploads when first drawn.
    }
  };
  upload(scene.environment);
  upload(scene.background);
  scene.traverse((part) => {
    const materials = Array.isArray(part.material) ? part.material : [part.material];
    for (const material of materials) {
      if (!material) continue;
      for (const slot of MATERIAL_TEXTURE_SLOTS) upload(material[slot]);
      if (material.uniforms) for (const key in material.uniforms) upload(material.uniforms[key]?.value);
    }
  });
}
// Parked street cells are built but not in the scene, so their buffers upload on first attach.
// Draw them once, unculled, into the small preview target so entering a cell costs no GPU upload.
function uploadParkedStreetCells(scene, activeView) {
  if (isSoftwareGl) return;
  const parked = activeView.egyptStreets?.parkedMeshes?.() ?? [];
  if (!parked.length) return;
  const culled = parked.map((mesh) => mesh.frustumCulled);
  const shadowNeedsUpdate = renderer.shadowMap.needsUpdate;
  const prevTone = renderer.toneMapping;
  const proxyMeshes = [];
  const proxyGeom = new THREE.BoxGeometry(0.25, 0.25, 0.25);
  try {
    const uniqueMats = new Set();
    parked.forEach((mesh) => {
      mesh.frustumCulled = false;
      scene.add(mesh);
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) if (m) uniqueMats.add(m);
    });
    uploadSceneTextures(scene);
    renderer.shadowMap.needsUpdate = false;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.setRenderTarget(frontPreviewTarget);
    renderer.render(scene, frontCamera);
    parked.forEach((mesh, index) => {
      mesh.removeFromParent();
      mesh.frustumCulled = culled[index];
    });
    // Compile NoToneMapping + shadow-depth PSOs using tiny 12-triangle proxy boxes per unique district material
    // (168 triangles total instead of rasterizing 2M parked triangles), avoiding software/APU boot timeouts.
    if (cinematicPost?.target && uniqueMats.size > 0) {
      camera.updateMatrixWorld();
      camera.getWorldDirection(prewarmForward);
      const px = camera.position.x + prewarmForward.x * 8;
      const py = camera.position.y + prewarmForward.y * 8;
      const pz = camera.position.z + prewarmForward.z * 8;
      for (const mat of uniqueMats) {
        const pm = new THREE.Mesh(proxyGeom, mat);
        pm.position.set(px, py, pz);
        pm.castShadow = true;
        pm.receiveShadow = true;
        pm.frustumCulled = false;
        pm.updateMatrixWorld(true);
        scene.add(pm);
        proxyMeshes.push(pm);
      }
      const prevScissorTest = renderer.getScissorTest?.() ?? false;
      const prevScissor = new THREE.Vector4();
      renderer.getScissor?.(prevScissor);
      const prevAutoClear = renderer.autoClear;
      renderer.autoClear = false;
      renderer.toneMapping = THREE.NoToneMapping;
      renderer.shadowMap.needsUpdate = true;
      renderer.setRenderTarget(cinematicPost.target);
      renderer.setScissorTest?.(true);
      renderer.setScissor?.(0, 0, 1, 1);
      try {
        renderer.render(scene, camera);
      } finally {
        renderer.setScissor?.(prevScissor);
        renderer.setScissorTest?.(prevScissorTest);
        renderer.autoClear = prevAutoClear;
      }
    }
  } finally {
    for (const pm of proxyMeshes) pm.removeFromParent();
    proxyGeom.dispose();
    renderer.toneMapping = prevTone;
    renderer.shadowMap.needsUpdate = shadowNeedsUpdate;
    parked.forEach((mesh, index) => {
      if (mesh.parent === scene) mesh.removeFromParent();
      mesh.frustumCulled = culled[index];
    });
  }
}
const prewarmPlane = { id: "prewarm", x: 0, y: 0, z: 0, radius: 6, area: Math.PI * 36 };
const prewarmForward = new THREE.Vector3();
// Run one real planar-reflection pass so Ultra's live puddles and the reflection render
// target never link a program mid-drive.
function prewarmLiveReflectionPass(scene, activeView) {
  if (!supportsLiveReflections || !activeView.streetSurfaces) return;
  if (effectiveWetness() < 0.06) {
    metroReflections.clear();
    return;
  }
  camera.updateMatrixWorld();
  camera.getWorldDirection(prewarmForward);
  prewarmPlane.x = camera.position.x + prewarmForward.x * 12;
  prewarmPlane.z = camera.position.z + prewarmForward.z * 12;
  prewarmPlane.y = camera.position.y - 1.2;
  try {
    metroReflections.capture(scene, camera, [prewarmPlane], 0, [
      activeView.route, activeView.trajectoryOverlays, pedestrianForecastView.group, pursuitRecoveryView.group,
      activeView.crashEffects?.layer, activeView.celAnimation?.group, activeView.contactShadows?.mesh,
      activeView.streetSurfaces.fxGroup,
    ]);
  } catch {
    // The reflection pre-pass is an optimization; the regular compile below still runs.
  } finally {
    metroReflections.clear();
  }
}
function prewarmSceneShaders(scene, activeView) {
  if (!scene || !activeView) return;
  const saved = [];
  const tempAdded = [];
  const tempPooled = [];
  let cleanupPursuitPrewarm = null;
  let tempTrafficSample = null;
  const forceVisible = (obj) => {
    if (!obj) return;
    let cur = obj;
    while (cur && cur !== scene) {
      saved.push([cur, cur.visible, cur.count]);
      cur.visible = true;
      cur = cur.parent;
    }
    if (obj.isInstancedMesh && obj.count === 0) {
      obj.count = 1;
    }
  };
  const crashLayer = activeView.crashEffects?.layer;
  if (crashLayer) {
    crashLayer.traverse((child) => {
      if (child.isMesh || child.isLine) forceVisible(child);
    });
  }
  const surfFx = activeView.streetSurfaces?.fxGroup;
  if (surfFx) {
    surfFx.traverse((child) => {
      if (child.isMesh || child.isLine) forceVisible(child);
    });
  }
  let forecastGroup = scene.getObjectByName("pedestrian-forecast");
  if (!forecastGroup && typeof pedestrianForecastView === "object" && pedestrianForecastView?.group) {
    forecastGroup = pedestrianForecastView.group;
    if (!forecastGroup.parent) {
      scene.add(forecastGroup);
      tempAdded.push(forecastGroup);
    }
  }
  if (forecastGroup) {
    forecastGroup.traverse((child) => {
      if (child.isMesh || child.isInstancedMesh) forceVisible(child);
    });
  }
  const rigRoot = activeView.playerRig?.root;
  if (rigRoot) {
    forceVisible(rigRoot.getObjectByName("suv-windshield-cracks"));
    forceVisible(rigRoot.getObjectByName("suv-rear-window-cracks"));
    forceVisible(rigRoot.nitroFlames ?? rigRoot.getObjectByName("player-nitro-flames"));
    const sensorRays = rigRoot.getObjectByName("vehicle-sensor-rays");
    if (sensorRays) {
      sensorRays.traverse((child) => {
        if (child.isMesh || child.isLine) forceVisible(child);
      });
    }
  }
  forceVisible(scene.getObjectByName("pursuit-lightbar-halos"));
  const tempGroup = new THREE.Group();
  scene.add(tempGroup);
  tempAdded.push(tempGroup);
  // Pooled wreck flashers and smoke are parentless until a crash; compile them now.
  for (const node of activeView.streetChaosPrewarmNodes?.() ?? []) {
    tempGroup.add(node);
    tempPooled.push(node);
  }
  if (!renderer.compileOnly) uploadSceneTextures(scene);
  // three.js skips InstancedMesh objects whose count is 0 and BufferGeometry meshes whose drawRange.count is 0,
  // so idle skid marks, debris, glass, spark, cel-streak and smoke batches would otherwise compile mid-pursuit.
  const forceAncestorsVisible = (node) => {
    let cur = node;
    while (cur && cur !== scene) {
      if (!cur.visible) forceVisible(cur);
      cur = cur.parent;
    }
  };
  const savedEmgRanges = [];
  const prewarmZeroRangeNode = (child) => {
    if (child.isInstancedMesh && child.count === 0 && child.instanceMatrix) {
      forceAncestorsVisible(child);
      forceVisible(child);
    } else if ((child.isMesh || child.isLine || child.isPoints) && child.geometry?.drawRange?.count === 0) {
      const posCount = child.geometry.attributes?.position?.count ?? 0;
      if (posCount >= 3) {
        forceAncestorsVisible(child);
        forceVisible(child);
        savedEmgRanges.push([child.geometry, child.geometry.drawRange.start, child.geometry.drawRange.count]);
        child.geometry.setDrawRange(0, 3);
      }
    }
  };
  scene.traverse(prewarmZeroRangeNode);
  const recoveryGroup = pursuitRecoveryView.group;
  if (!recoveryGroup.parent) {
    scene.add(recoveryGroup);
    tempAdded.push(recoveryGroup);
  }
  recoveryGroup.traverse((child) => {
    if (child.isMesh || child.isLine) forceVisible(child);
  });
  const emgGroup = emergencyTrajectoryView?.group ?? null;
  if (emgGroup) {
    if (!emgGroup.parent) {
      scene.add(emgGroup);
      tempAdded.push(emgGroup);
    }
    forceVisible(emgGroup);
    emgGroup.traverse(prewarmZeroRangeNode);
  }
  for (const extraGrp of [activeView.crashEffects?.layer, activeView.celAnimation?.group]) {
    if (extraGrp) {
      if (!extraGrp.parent) {
        scene.add(extraGrp);
        tempAdded.push(extraGrp);
      }
      forceVisible(extraGrp);
      extraGrp.traverse(prewarmZeroRangeNode);
    }
  }
  if (activeView.pursuitView?.prewarmMaterials) {
    cleanupPursuitPrewarm = activeView.pursuitView.prewarmMaterials(tempGroup, activeView.metroModels);
  }
  const tempTrafficSamples = [];
  if (activeView.metroModels?.acquire) {
    for (const kind of ["sedan", "taxi", "suv", "van", "microbus", "truck", "tuktuk", "bus", "pickup"]) {
      try {
        const sample = activeView.metroModels.acquire({
          kind,
          phase: 0,
          width: 1.9,
          length: 4.5,
          height: 1.47,
        });
        if (sample?.visual) {
          tempGroup.add(sample.visual);
          tempTrafficSamples.push(sample);
        }
      } catch {
        // ignore unsupported kind
      }
    }
  }
  if (activeView.metroSkinnedPrototypes) {
    activeView.metroSkinnedCompiled ??= new Set();
    for (const [url, sample] of activeView.metroSkinnedPrototypes.entries()) {
      if (sample && !sample.parent) {
        tempGroup.add(sample);
        tempPooled.push(sample);
        activeView.metroSkinnedCompiled.add(url);
      }
    }
  }
  if (activeView.metroPedestrianPool) {
    for (const list of activeView.metroPedestrianPool.values()) {
      for (const item of list ?? []) {
        const vis = item?.visual;
        if (vis && !vis.parent) {
          tempGroup.add(vis);
          tempPooled.push(vis);
          vis.traverse((part) => {
            if (part.isMesh || part.isSkinnedMesh) forceVisible(part);
          });
        }
      }
    }
  }
  // Pedestrian prototypes, traffic samples and pursuit prewarm meshes joined the scene above; push their
  // textures to the GPU too (compile alone never uploads them).
  if (!renderer.compileOnly) uploadSceneTextures(scene);
  const apuHidden = [];
  if (isIntegratedApu) {
    for (const nm of [
      "pursuit-bounce-red",
      "pursuit-bounce-blue",
      "player-street-key-light",
      "player-sculpt-fill-light",
    ]) {
      const l = scene.getObjectByName(nm);
      if (l) {
        apuHidden.push([l, l.visible]);
        l.visible = false;
      }
    }
  }
  const prevTarget = renderer.getRenderTarget?.() ?? null;
  const prevToneMapping = renderer.toneMapping;
  const savedTempCull = [];
  try {
    camera.updateMatrixWorld();
    camera.getWorldDirection(prewarmForward);
    tempGroup.position.set(
      camera.position.x + prewarmForward.x * 10,
      camera.position.y + prewarmForward.y * 10,
      camera.position.z + prewarmForward.z * 10,
    );
    tempGroup.traverse((part) => {
      if (part.isMesh || part.isSkinnedMesh || part.isSprite || part.isLine) {
        savedTempCull.push([part, part.frustumCulled]);
        part.frustumCulled = false;
      }
    });
    tempGroup.updateMatrixWorld(true);
    if (renderer.compileOnly) {
      // Issue every program before any texture or geometry upload, so the browser links them on its worker
      // threads while its GPU thread ingests the City's textures and buffers.
      if (cinematicPost?.target) {
        renderer.toneMapping = THREE.NoToneMapping;
        renderer.setRenderTarget(cinematicPost.target);
      }
      renderer.compile(scene, camera);
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      setCelSensorCleanMode(true);
      activeView.celAnimation?.setSensorCleanMode?.(true);
      activeView.streetSurfaces?.setSensorCleanMode?.(true);
      try {
        renderer.setRenderTarget(frontPreviewTarget);
        renderer.compile(scene, frontCamera);
      } finally {
        activeView.streetSurfaces?.setSensorCleanMode?.(false);
        activeView.celAnimation?.setSensorCleanMode?.(false);
        setCelSensorCleanMode(false);
      }
      renderer.toneMapping = prevToneMapping;
      renderer.setRenderTarget(prevTarget);
      uploadSceneTextures(scene);
    }
    prewarmLiveReflectionPass(scene, activeView);
    if (cinematicPost?.target) {
      renderer.toneMapping = THREE.NoToneMapping;
      renderer.setRenderTarget(cinematicPost.target);
    }
    renderer.compile(scene, camera);
    // Parallel Futures overlay programs (ghost silhouettes, trails, markers) compile with the scene, so the
    // first decision freeze never links a shader.
    try {
      pfView.prewarm(renderer, camera);
    } catch {
      // headless/mock renderer
    }
    // Force ANGLE/D3D11 to materialize HLSL Pipeline State Objects via a 1x1 offscreen draw + gl.finish()
    // before shaderAssetsReady flips true, eliminating the multi-second first-frame PSO flush stall.
    if (typeof renderer.render === "function") {
      const prevScissorTest = renderer.getScissorTest?.() ?? false;
      const prevScissor = new THREE.Vector4();
      renderer.getScissor?.(prevScissor);
      const prevAutoClear = renderer.autoClear;
      renderer.autoClear = false;
      renderer.setScissorTest?.(true);
      renderer.setScissor?.(0, 0, 1, 1);
      try {
        renderer.render(scene, camera);
      } finally {
        renderer.setScissor?.(prevScissor);
        renderer.setScissorTest?.(prevScissorTest);
        renderer.autoClear = prevAutoClear;
      }
    }
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    // First vision capture and the HUD thumbnail render with sensor-clean overlays into the preview
    // target; compile that variant too so no program links while driving.
    setCelSensorCleanMode(true);
    activeView.celAnimation?.setSensorCleanMode?.(true);
    activeView.streetSurfaces?.setSensorCleanMode?.(true);
    try {
      renderer.setRenderTarget(frontPreviewTarget);
      renderer.compile(scene, frontCamera);
      if (typeof renderer.render === "function" && frontPreviewTarget) {
        renderer.render(scene, frontCamera);
      }
    } finally {
      activeView.streetSurfaces?.setSensorCleanMode?.(false);
      activeView.celAnimation?.setSensorCleanMode?.(false);
      setCelSensorCleanMode(false);
    }
    uploadParkedStreetCells(scene, activeView, tempGroup);
    // While programs are still linking in parallel, a finish() would wait for them; during startup the reveal waits
    // on a GPU fence instead, so the main thread stays free while the driver finishes these first draws.
    if (!renderer.compileOnly && !startup.pending) renderer.getContext?.()?.finish?.();
  } catch {
    // ignore headless/mock renderer fallback
  } finally {
    for (let i = savedTempCull.length - 1; i >= 0; i--) {
      savedTempCull[i][0].frustumCulled = savedTempCull[i][1];
    }
    renderer.toneMapping = prevToneMapping;
    renderer.setRenderTarget?.(prevTarget);
    for (let i = tempPooled.length - 1; i >= 0; i--) {
      tempPooled[i].removeFromParent();
    }
    for (let i = tempTrafficSamples.length - 1; i >= 0; i--) {
      const sample = tempTrafficSamples[i];
      sample.visual?.removeFromParent();
      activeView.metroModels?.release?.(sample.entry);
    }
    cleanupPursuitPrewarm?.();
    for (let i = savedEmgRanges.length - 1; i >= 0; i--) {
      const [geom, st, cnt] = savedEmgRanges[i];
      geom.setDrawRange(st, cnt);
    }
    for (let i = tempAdded.length - 1; i >= 0; i--) {
      tempAdded[i].removeFromParent();
    }
    for (let i = apuHidden.length - 1; i >= 0; i--) {
      apuHidden[i][0].visible = apuHidden[i][1];
    }
    for (let i = saved.length - 1; i >= 0; i--) {
      const [node, vis, cnt] = saved[i];
      node.visible = vis;
      if (cnt !== undefined) node.count = cnt;
    }
  }
}
const graphics = mountGraphicsSettings(document, {
  lowPower: isIntegratedApu,
  supportsLiveReflections,
  gpuTier,
  graphicsAdapter,
  onChange(next, current) {
    if (hasMetroGraphics(world) && next.renderScale !== current.renderScale) resize();
    if (next.color !== current.color && next.color === "cinematic") {
      cinematicPost?.setGrade?.(getDriveCandidate(activeVisualCandidateId).grade);
    }
  },
});
const useFleetDisplayScale = () => hasMetroGraphics(world) && isIntegratedApu &&
  graphics.value.preset === "auto";
let fleetDisplayScale = false;
let lastApuPursuitResizeState = false;
function resize() {
  if (graphicsSuspended) return;
  const bounds = renderer.domElement.getBoundingClientRect();
  viewportWidth = Math.max(1, Math.round(bounds.width));
  viewportHeight = Math.max(1, Math.round(bounds.height));
  const directorOpen = Boolean(directorPanel?.open);
  const dpr = typeof window !== "undefined" ? (window.devicePixelRatio || 1) : (devicePixelRatio || 1);
  const nativeRatio = directorOpen
    ? Math.min(dpr, 2)
    : Math.min(
        Math.round(dpr * 1000) / 1000,
        isIntegratedApu ? 1.0 : 1.5,
      );
  const width = viewportWidth, height = viewportHeight;
  fleetDisplayScale = !directorOpen && useFleetDisplayScale();
  const scale = fleetDisplayScale
    ? Math.min(48, graphics.value.renderScale)
    : graphics.value.renderScale;
  const pixelRatio = directorOpen
    ? nativeRatio
    : hasMetroGraphics(world)
      ? Math.min(nativeRatio * scale / 100, 2,
        maxDisplayEdge / Math.max(width, height), maxViewport[0] / width, maxViewport[1] / height,
        Math.sqrt(MAX_METRO_DISPLAY_PIXELS / (width * height)))
      : nativeRatio;
  renderer.setDrawingBufferSize(width, height, pixelRatio);
  cinematicPost.setSize(viewportWidth, viewportHeight, pixelRatio);
  camera.aspect = viewportWidth / viewportHeight;
  camera.updateProjectionMatrix();
  positionCameraPreview();
}
function positionCameraPreview() {
  const x = 24;
  const y = Math.ceil(viewportHeight - drivingHud.getBoundingClientRect().top + 12);
  const width = Math.max(1, Math.min(viewportWidth <= 850 ? 230 : 276, viewportWidth - x * 2,
    Math.max(100, Math.floor((viewportHeight - y - 146) * 16 / 9))));
  const height = Math.round(width * 9 / 16);
  previewViewport = { x, y, width, height };
  const label = $("cameraLabel");
  label.style.bottom = `${y + height}px`;
  label.style.width = `${width}px`;
}
addEventListener("resize", resize);
resize();
new ResizeObserver(positionCameraPreview).observe(drivingHud);
function currentCairoChaosState() {
  return environment === "metro" && world?.streetChaos ? streetChaosSnapshot(world) : null;
}
let savedCairoVisualMode = null;
function stopCairoChaos() {
  cancelSurviveIntro();
  if (environment !== "metro" || !world.streetChaos?.active) return currentCairoChaosState();
  world.command({ type: "street-chaos-stop" });
  if (savedCairoVisualMode && world.visualMode !== savedCairoVisualMode) {
    world.command({ type: "visual-mode", mode: savedCairoVisualMode });
  }
  savedCairoVisualMode = null;
  reverseStopLatchUntilMs = 0;
  lastInput = "";
  updateUI();
  return currentCairoChaosState();
}
function setCairoChaosDriver(driverMode) {
  if (environment !== "metro" || !world.streetChaos?.active) return currentCairoChaosState();
  world.command({ type: "street-chaos-driver", driverMode: driverMode === "manual" ? "manual" : "auto" });
  lastInput = "";
  updateUI();
  return currentCairoChaosState();
}
function startCairoChaos(options = {}) {
  if (environment !== "metro") activate("metro");
  endCityPursuit();
  streetPursuitOpen = pakoPanelOpen = false;
  updatePursuitNavigation();
  $("pursuitPanelHost").hidden = true;
  $("inGamePhone").hidden = true;
  $("phoneToggleBtn").setAttribute("aria-expanded", "false");
  settingsOpen(false);
  vehiclePanel?.close();
  const intensity = ["normal", "rush", "max"].includes(options.intensity)
    ? options.intensity : $("chaosIntensitySelect").value;
  const driverMode = options.driverMode === "manual" ? "manual" : "auto";
  $("chaosIntensitySelect").value = intensity;
  const wasAlreadyActive = Boolean(world.streetChaos?.active);
  if (wasAlreadyActive) world.command({ type: "street-chaos-stop" });
  if (!wasAlreadyActive) {
    savedCairoVisualMode = world.visualMode;
  }
  if (world.visualMode !== "sensors-only") {
    world.command({ type: "visual-mode", mode: "sensors-only" });
  }
  world.command({ type: "street-chaos-start", intensity, driverMode });
  markShadowMapDirty();
  paused = false;
  lastInput = "";
  updateUI();
  return currentCairoChaosState();
}
function triggerCairoChaosEvent(kind) {
  if (environment !== "metro" || !world.streetChaos?.active || !["ghorz", "lane-change", "accident"].includes(kind)) return false;
  const result = world.command({ type: "street-chaos-event", kind });
  updateUI();
  return result ?? true;
}
function autoToggle() {
  if (environment === "vehicle" || environment === "vision") return;
  if (world.pursuit?.phase === "running" && (world.pursuit.frozenDriver || (world.pursuit.cityChase && dispatchCheckpoint))) {
    if (!world.pursuit.frozenDriver && dispatchCheckpoint) {
      const release = approvedPakoPolicy();
      if (release) world.pursuit.pako = true;
      world.pursuit.frozenDriver = {
        ...dispatchCheckpoint,
        savedPolicy: dispatchCheckpoint.policy,
        status: "manual",
        lastTick: -1,
        decisions: 0,
        recoverStale: true,
        evasion: release ? release.evasionProfile === "bounded-recovery-v1" : useEvasionPreview,
        evasiveControl: SMART_ESCAPE_CONTROL,
      };
    }
    const driver = world.pursuit.frozenDriver;
    if (driver.status === "manual" && (driver.savedPolicy || dispatchCheckpoint?.policy)) {
      driver.policy = driver.savedPolicy ?? dispatchCheckpoint.policy;
      driver.status = "active";
      driver.error = driver.faultCode = null;
      driver.lastTick = -1;
      recordFrozenActuator(world, world.pursuit);
      if (environment === "metro" && pakoPanelOpen) pakoDriverMode = "rl";
      reverseStopLatchUntilMs = 0;
      lastInput = "";
      updateUI();
    } else {
      if (environment === "metro" && pakoPanelOpen) pakoDriverMode = "manual";
      takeDispatchControl();
    }
    return;
  }
  if (
    world.mode !== "auto" &&
    world.environment === "metro" &&
    world.pursuit?.phase !== "running" &&
    world.player.curbSupportId
  ) {
    curbGuardNoticeUntilMs = performance.now() + 2800;
    $("safetyStatus").textContent = "Steer back onto the road before Self Driving";
    return;
  }
  const wasManual = world.mode === "manual";
  world.command({
    type: "mode",
    mode: world.mode === "auto" ? "manual" : "auto",
  });
  if (world.mode === "auto" && !isPursuing()) {
    if (wasManual && world.environment === "metro" && world.destination) {
      const pathLen = world.player.path?.length ?? 0;
      const curIdx = Math.max(0, Math.min(pathLen - 1, world.player.cursor ?? 0));
      const wp = pathLen > 0 ? world.player.path[curIdx] : null;
      const driftM = wp ? Math.hypot(world.player.x - wp.x, world.player.z - wp.z) : Infinity;
      if (pathLen <= 1 || driftM > 3.5) {
        world.command({ type: "destination", place: world.destination });
      }
      requestCityDriver(world);
    } else {
      const defaultPlace = world.district?.showcaseRoutes[0]?.goal ?? placesForWorld()[0];
      if (!world.player.path.length && defaultPlace) choosePlace(defaultPlace);
      else requestCityDriver(world);
    }
  }
  updateUI();
}
function choosePlace(place) {
  const accepted = world.command({ type: "destination", place });
  if (accepted) requestCityDriver(world);
  return accepted;
}
phone = mountPhone({
  onDestination: choosePlace,
  getWorld: () => world,
  getPlaces: placesForWorld,
});
vehiclePanel = mountVehiclePanel({
  toolbar: $("menuGroupStudio"),
  onAction: carAction,
});
document.querySelector('[data-car-view="running-gear"]')?.setAttribute("data-car-action", "running-gear");
$("carImpactBayBtn")?.setAttribute("data-car-action", "impact-bay");
$("carReturnBtn")?.setAttribute("data-car-action", "return-city");
visionPanel = mountVisionPanel({
  toolbar: $("menuGroupStudio"),
  onAction: visionAction,
});
cameraScreen = mountCameraScreen({
  navigation: $("menuGroupStudio"),
  onAction: cameraAction,
  onVisibilityChange: (visible) => {
    cameraScreenVisible = visible;
    visualClient?.setPreviewEnabled(visible || cityPerception?.open || Boolean(neuralNetPanel?.open && neuralNetPanel.activeTab === "cv-vision"));
    if (visible) {
      directorPanel?.show(false);
      cityPerception?.show(false);
      neuralNetPanel?.show(false);
      peoplePanel?.close();
      vehiclePanel.close();
      visionPanel.close();
      settingsOpen(false);
    }
  },
});
peoplePanel = mountPeoplePanel({
  navigation: $("menuGroupStudio"),
  onAction: peopleAction,
  onClose: () => {
    if (focusedPersonId) setCarView("chase");
    setPinnedActorId(world, null);
    updateUI();
  },
});
cityPerception = mountCityPerception($, {
  onVisibility: visible => {
    if (visible) {
      directorPanel?.show(false);
      neuralNetPanel?.show(false);
      cameraScreen?.close();
      peoplePanel?.close();
      vehiclePanel?.close();
      visionPanel?.close();
      settingsOpen(false);
      $("inGamePhone").hidden = true;
      $("phoneToggleBtn").setAttribute("aria-expanded", "false");
      $("inspectorPanel").hidden = true;
      $("inspectorBtn").setAttribute("aria-expanded", "false");
    }
    document.body.toggleAttribute("data-city-sense", visible);
    visualClient?.setPreviewEnabled(visible || cameraScreenVisible || Boolean(neuralNetPanel?.open && neuralNetPanel.activeTab === "cv-vision"));
    if (!visible && environment !== "metro") {
      senseWorld = senseScan = null;
      lastSenseScanTick = -1;
      senseForecasts = [];
      pedestrianForecastView.update([]);
    }
    updatePreview();
    if (visible) {
      refreshFrontPreviewImmediate(true);
    }
  },
  onDetector: () => cameraAction(visualClient.enabled ? "stop" : "start"),
});
neuralNetPanel = mountNeuralNetworkPanel({
  button: $("neuralNetBtn"),
  panel: $("neuralNetPanel"),
  onOpenChange: visible => {
    if (visible) {
      directorPanel?.show(false);
      cityPerception?.show(false);
      settingsOpen(false);
      cameraScreen?.close();
      peoplePanel?.close();
      vehiclePanel?.close();
      visionPanel?.close();
    }
    visualClient?.setPreviewEnabled(cameraScreenVisible || Boolean(cityPerception?.open) || Boolean(visible && neuralNetPanel?.activeTab === "cv-vision"));
    if (visible) {
      updateNeuralNetworkPanel();
    }
    updatePreview();
  },
  onTabChange: tab => {
    visualClient?.setPreviewEnabled(cameraScreenVisible || Boolean(cityPerception?.open) || Boolean(neuralNetPanel?.open && tab === "cv-vision"));
    updateNeuralNetworkPanel();
  },
  onStartDetector: () => cameraAction("start"),
});
directorPanel = mountDirectorPanel({
  button: $("directorViewBtn"),
  panel: $("directorPanel"),
  directorCameras,
  timeline: directorTimeline,
  getWorld: () => world,
  onOpenChange: (visible) => {
    if (visible) {
      cityPerception?.show(false);
      neuralNetPanel?.show(false);
      settingsOpen(false);
      cameraScreen?.close();
      peoplePanel?.close();
      vehiclePanel?.close();
      visionPanel?.close();
      closeRightSidePanels("director");
    }
    resize();
    markShadowMapDirty();
    updatePreview();
    updateUI();
  },
  onStateChange: () => {
    updateUI();
  },
});
hudShell = mountHudShell({
  onStudioTarget: (id) => $(id)?.click(),
  onStudioClose: closeStudioPanels,
});
{
  let mainOrbitPointerId = null;
  let mainOrbitMoved = false;
  let mainOrbitStartX = 0;
  let mainOrbitStartY = 0;
  let mainOrbitLastX = 0;
  let mainOrbitLastY = 0;
  renderer.domElement.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 && event.button !== 2) return;
    if (directorPanel?.open || isInspection() || focusedPersonId || cameraMode !== "chase") return;
    mainOrbitPointerId = event.pointerId;
    mainOrbitMoved = false;
    mainOrbitStartX = mainOrbitLastX = event.clientX;
    mainOrbitStartY = mainOrbitLastY = event.clientY;
    renderer.domElement.setPointerCapture?.(event.pointerId);
  });
  renderer.domElement.addEventListener("pointermove", (event) => {
    if (event.pointerId !== mainOrbitPointerId) return;
    const totalMove = Math.hypot(event.clientX - mainOrbitStartX, event.clientY - mainOrbitStartY);
    if (!mainOrbitMoved && totalMove < 3) return;
    mainOrbitMoved = true;
    const dx = event.clientX - mainOrbitLastX;
    const dy = event.clientY - mainOrbitLastY;
    mainOrbitLastX = event.clientX;
    mainOrbitLastY = event.clientY;
    directorCameras.dragOrbit(-dx * 0.0072, dy * 0.0052);
    updateUI();
  });
  for (const evType of ["pointerup", "pointercancel", "lostpointercapture"]) {
    renderer.domElement.addEventListener(evType, (event) => {
      if (event.pointerId === mainOrbitPointerId) {
        mainOrbitPointerId = null;
        mainOrbitMoved = false;
      }
    });
  }
  renderer.domElement.addEventListener(
    "wheel",
    (event) => {
      if (directorPanel?.open || isInspection() || focusedPersonId || cameraMode !== "chase") return;
      event.preventDefault();
      directorCameras.wheelZoom(event.deltaY, null);
      updateUI();
    },
    { passive: false },
  );
}
if ($("reset360CamBtn")) {
  $("reset360CamBtn").onclick = (event) => {
    event.currentTarget?.blur?.();
    directorCameras.resetOrbit();
    cameraSnap = true;
    updateUI();
  };
}
function closeRightSidePanels(keep) {
  if (keep !== "car") vehiclePanel?.close();
  if (keep !== "people") peoplePanel?.close();
  if (keep !== "phone" && $("inGamePhone")) {
    $("inGamePhone").hidden = true;
    $("phoneToggleBtn")?.setAttribute("aria-expanded", "false");
  }
  if (keep !== "inspector" && $("inspectorPanel")) {
    $("inspectorPanel").hidden = true;
    $("inspectorBtn")?.setAttribute("aria-expanded", "false");
  }
  if (keep !== "pursuit" && streetPursuitOpen) {
    streetPursuitOpen = false;
    pakoPanelOpen = false;
    updatePursuitNavigation();
  }
  if (keep !== "vision") visionPanel?.close();
}
/** The existing toggle whose AI Studio section is open (drives the section rail), or null. */
function studioSection() {
  if (directorPanel?.open) return "directorViewBtn";
  if (neuralNetPanel?.open) return "neuralNetBtn";
  if (cityPerception?.open) return "driveSenseBtn";
  if ($("inspectorPanel") && !$("inspectorPanel").hidden) return "inspectorBtn";
  if (streetPursuitOpen && !pakoPanelOpen) return "streetPursuitBtn";
  return null;
}
function studioOpen(section = studioSection()) {
  const shown = (id) => Boolean($(id) && !$(id).hidden);
  return Boolean(section || cameraScreenVisible || shown("carPanel") || shown("peoplePanel") || shown("visionPanel"));
}
/** Presentation context only: which surfaces are emphasised. Never touches simulation, control or sensors. */
function syncHudShell(emergencyDiag) {
  if (!hudShell) return;
  const section = studioSection();
  hudShell.setStudioActive(section);
  hudShell.setContext(deriveUiContext({
    cinematic: pfCinematicShown || surviveIntroDirector.active,
    studio: studioOpen(section),
  }));
  if (emergencyDiag === undefined) return;
  const cairoState = world.streetChaos?.active ? world.streetChaos : null;
  hudShell.setMode(describeMode({
    environment,
    pursuing: isPursuing(),
    survive: Boolean(world.pursuit?.survive),
    crazy: Boolean(world.pursuit?.crazy),
    packLab: Boolean(world.pursuit?.packLab),
    cairo: Boolean(cairoState),
    auto: cairoState ? cairoState.driverMode !== "manual" : world.mode === "auto",
    rlActive: world.pursuit?.frozenDriver?.status === "active",
    emergency: emergencyDiag?.active ? emergencyDiag.fsmState : null,
    paused,
  }));
}
function syncParallelFuturesCinematic() {
  const shown = pfHud.visible && $("pfHud").dataset.mode !== "compact";
  if (shown === pfCinematicShown) return;
  pfCinematicShown = shown;
  syncHudShell();
}
function closeStudioPanels() {
  directorPanel?.show(false);
  neuralNetPanel?.show(false);
  cityPerception?.show(false);
  cameraScreen?.close();
  vehiclePanel?.close();
  peoplePanel?.close();
  visionPanel?.close();
  if ($("inspectorPanel")) {
    $("inspectorPanel").hidden = true;
    $("inspectorBtn")?.setAttribute("aria-expanded", "false");
  }
  if (streetPursuitOpen && !pakoPanelOpen) {
    streetPursuitOpen = false;
    updatePursuitNavigation();
  }
  updateUI();
}
$("carToggleBtn")?.addEventListener("click", () => {
  if (!$("carPanel")?.hidden) {
    neuralNetPanel?.show(false);
    cityPerception?.show(false);
    closeRightSidePanels("car");
  }
});
$("peopleToggleBtn")?.addEventListener("click", () => {
  if (!$("peoplePanel")?.hidden) {
    neuralNetPanel?.show(false);
    cityPerception?.show(false);
    closeRightSidePanels("people");
  }
});
$("phoneToggleBtn")?.addEventListener("click", () => {
  if (!$("inGamePhone")?.hidden) {
    neuralNetPanel?.show(false);
    cityPerception?.show(false);
    closeRightSidePanels("phone");
  }
});
cairoChaosHud = mountStreetChaosHud({
  button: $("cairoChaosBtn"), bar: $("chaosBar"), intensity: $("chaosIntensitySelect"),
  driver: $("chaosDriverBtn"), hazard: $("chaosHazardStatus"), reaction: $("chaosReactionStatus"),
  stats: $("chaosStatsText"), notice: $("chaosNotice"), ghorz: $("chaosTriggerGhorzBtn"), lane: $("chaosTriggerLaneBtn"),
  accident: $("chaosTriggerAccidentBtn"), stop: $("stopChaosBtn"),
}, {
  onIntensity: intensity => {
    const state = currentCairoChaosState();
    if (state?.active) startCairoChaos({ intensity, driverMode: state.driverMode });
  },
  onDriverMode: setCairoChaosDriver,
  onEvent: triggerCairoChaosEvent,
  onStop: stopCairoChaos,
});
let touchNitroActive = false;
function spawnChaseCrowdAhead(count = 20) {
  if (environment !== "metro" && environment !== SURVIVE_PREVIEW) return null;
  world.command({ type: "spawn-crowd-ahead", count, layout: "dispersed-cohorts-v1" });
  markShadowMapDirty();
  const spawned = world.lastCrowdSpawn?.spawned ?? 0;
  if (!isPursuing()) {
    showVehicleSwitchNotice(spawned > 0 ? `+${spawned} pedestrians walking ahead` : "Move to an open stretch to place pedestrians ahead", 2600);
  }
  updateUI();
  return world.lastCrowdSpawn ?? null;
}
for (const [id, control] of [["pursuitTouchLeft", "ArrowLeft"], ["pursuitTouchRight", "ArrowRight"],
  ["pursuitTouchBrake", "Space"], ["pursuitTouchThrottle", "KeyW"], ["pursuitTouchReverse", "KeyS"]]) {
  const button = $(id);
  button.addEventListener("pointerdown", event => {
    if (event.button !== 0 || graphicsSuspended) return;
    event.preventDefault();
    if (isEditing(document.activeElement)) document.activeElement.blur();
    button.setPointerCapture(event.pointerId);
    touchPursuit.set(event.pointerId, control);
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
    button.addEventListener(type, event => touchPursuit.delete(event.pointerId));
}
// These entry points were top-level toolbar buttons before the menu consolidation; opening them from the menu
// keeps their original behaviour (they do not close Car's view or the neural network panel).
const PRIMARY_MODE_BUTTON_IDS = new Set([
  "phoneToggleBtn", "selfDrivingBtn", "pakoBtn", "cairoChaosBtn", "driveSenseBtn", "neuralNetBtn", "directorViewBtn",
]);
document.querySelector(".topbar nav").addEventListener("click", (event) => {
  const btn = event.target.closest("button");
  const id = btn?.id;
  const isAtmoControl = id === "daylightToggleBtn" || btn?.hasAttribute("data-atmosphere-preset");
  if (id) $("cityTools").open = false;
  if (isAtmoControl) return;
  if (id && id !== "cameraScreenToggleBtn") cameraScreen.close();
  if (id && id !== "peopleToggleBtn") peoplePanel.close();
  if (id && !PRIMARY_MODE_BUTTON_IDS.has(id) && $("cityToolItems").contains(event.target)) {
    cityPerception.show(false);
    neuralNetPanel?.show(false);
  }
});
document.addEventListener("click", event => {
  if (!$("cityTools").contains(event.target)) $("cityTools").open = false;
});
const isEditing = (target) =>
  ["INPUT", "TEXTAREA", "SELECT"].includes(target?.tagName);
const drivingKeyCodes = new Set([
  "KeyW", "KeyA", "KeyS", "KeyD",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  "Space",
]);
let audioUnlockedByGesture = false;
const unlockAudioOnce = () => {
  if (audioUnlockedByGesture) return;
  audioUnlockedByGesture = true;
  void pursuitAudio.unlock();
};
addEventListener("pointerdown", unlockAudioOnce, { passive: true });
addEventListener("keydown", (event) => {
  unlockAudioOnce();
  const inSettings = event.target.closest?.("#settingsPanel:not([hidden]):not([data-pako-workspace])");
  const openTools = event.target.closest?.("#cityTools[open]");
  if (
    surviveIntroDirector.active &&
    !inSettings &&
    !openTools &&
    !isEditing(event.target) &&
    ["Space", "Enter", "Escape"].includes(event.code)
  ) {
    event.preventDefault();
    keys.delete(event.code);
    skipSurviveIntro();
    return;
  }
  if (
    !event.repeat &&
    pfDirector.isActive() &&
    !inSettings &&
    !openTools &&
    !isEditing(event.target) &&
    // Space is also the brake: it skips only while the World is frozen (no driving input can act then);
    // during the slow-motion lead the human still drives and Space must brake.
    (["Enter", "Escape"].includes(event.code) || (event.code === "Space" && pfLastTimeScale === 0)) &&
    !["restoring", "compact"].includes(pfDirector.phase())
  ) {
    // Skipping a Parallel Futures cinematic only shortens the presentation; time resumes from the same tick.
    event.preventDefault();
    keys.delete(event.code);
    pfDirector.skip(pfClockMs);
    return;
  }
  if (event.code === "Escape") {
    if (inSettings) {
      closeSettingsFromDrawer();
      return;
    }
    if (openTools) {
      openTools.open = false;
      openTools.querySelector("summary").focus();
      return;
    }
    settingsOpen(false);
    $("inspectorPanel").hidden = true;
    $("inspectorBtn").setAttribute("aria-expanded", "false");
  }
  if (graphicsSuspended || inSettings || openTools || isEditing(event.target)) return;
  const inPhoneForm = Boolean(event.target.closest?.("#inGamePhone:not([hidden])"));
  if (drivingKeyCodes.has(event.code) && !inPhoneForm && document.activeElement?.tagName === "BUTTON") {
    document.activeElement.blur();
  }
  if (event.code === "Space" && (inPhoneForm || event.target.closest?.("summary, a[href]"))) return;
  if (
    ["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(
      event.code,
    )
  )
    event.preventDefault();
  keys.add(event.code);
  if (event.repeat) return;
  if (event.code === "KeyP" && !isPursuing()) $("phoneToggleBtn").click();
  if (event.code === "KeyU") $("neuralNetBtn")?.click();
  if (event.code === "KeyM") $("directorViewBtn")?.click();
  if (event.code === "KeyL" && !inPhoneForm && !isEditing(event.target)) toggleDaylightMode();
  if (!inPhoneForm && !isEditing(event.target)) {
    if (event.code === "BracketLeft") {
      event.preventDefault();
      applyVehicleSpeedControl({
        scale: Math.round((currentVehicleSpeedScale - 0.15) * 100) / 100,
      });
    } else if (event.code === "BracketRight") {
      event.preventDefault();
      applyVehicleSpeedControl({
        scale: Math.round((currentVehicleSpeedScale + 0.15) * 100) / 100,
      });
    }
  }
  if (event.code === "KeyC") {
    directorCameras.resetOrbit();
    if (cameraMode === "cockpit") setChaseCameraStyle("chasing");
    else if (cameraMode === "chase" && chaseCameraStyle === "chasing")
      setChaseCameraStyle("follow");
    else setCarView("cockpit");
  }
  if (event.code === "KeyV") {
    directorCameras.resetOrbit();
    setChaseCameraStyle(chaseCameraStyle === "chasing" ? "follow" : "chasing");
  }
  const chaosManualKeys = ["KeyW", "KeyA", "KeyS", "KeyD", "ArrowUp", "ArrowLeft", "ArrowDown", "ArrowRight", "Space"];
  if (world.streetChaos?.active && chaosManualKeys.includes(event.code)) setCairoChaosDriver("manual");
  if (event.code === "KeyI") {
    if (world.streetChaos?.active)
      setCairoChaosDriver(world.streetChaos.driverMode === "manual" ? "auto" : "manual");
    else autoToggle();
  }
  if (event.code === "KeyE") usePursuitPower();
  if (event.code === "KeyG" && environment === "metro") {
    if (isPursuing()) pursuitPanel.triggerSpawnCrowdAhead({ count: 20 });
    else if (getLiveEmergencyScenarioId(world)) triggerEmergencyCrowd();
    else spawnChaseCrowdAhead(20);
  }
  if (event.code === "KeyR" && world.pursuit?.survival && !isPursuing() && streetPursuitOpen &&
      streetPursuitStyle === "survival") $("pursuitRunBtn").click();
});
addEventListener("keyup", (event) => keys.delete(event.code));
addEventListener("blur", () => {
  keys.clear();
  touchPursuit.clear();
  touchNitroActive = false;
  reverseStopLatchUntilMs = 0;
  progressivePursuitSteer = 0;
});
document.addEventListener("visibilitychange", () => {
  keys.clear();
  touchPursuit.clear();
  touchNitroActive = false;
  reverseStopLatchUntilMs = 0;
  progressivePursuitSteer = 0;
  lastTime = null;
  clock = new FixedClock();
});
let vehicleSwitchNotice = null;
function showVehicleSwitchNotice(text, durationMs = 3500) {
  vehicleSwitchNotice = text ? { text, until: performance.now() + durationMs } : null;
}
if ($("switchCarBtn")) {
  $("switchCarBtn").onclick = () => {
    if (environment !== "metro") activate("metro");
    if (world.pursuit?.phase === "running" || world.pursuit?.reviewUntilTick) {
      showVehicleSwitchNotice("End Chase before switching vehicle.");
      updateUI();
      return;
    }
    const isMicrobus = world.player.vehicleModel === KING_LONG_MICROBUS_ID;
    const nextModel = isMicrobus ? JETOUR_T2_ID : KING_LONG_MICROBUS_ID;
    if (Math.abs(world.player.speed) < 0.15 &&
        (world.player.path.length > 0 || world.destination || world.input.targetSpeed !== 0)) {
      world.command({ type: "stop" });
    }
    const result = carAction("player-vehicle", nextModel);
    if (result?.ok && result?.changed) {
      showVehicleSwitchNotice(nextModel === KING_LONG_MICROBUS_ID
        ? "Switched to King Long · Microbus"
        : "Switched to Jetour T2 · SUV");
      updateUI();
    } else if (result?.ok === false) {
      showVehicleSwitchNotice(result.error || "Stop the car first to switch vehicle.");
      updateUI();
    }
  };
}
$("aiToggleBtn").onclick = (event) => {
  event.currentTarget?.blur?.();
  autoToggle();
};
$("labBtn").onclick = () => activate(isCity(environment) || environment === SURVIVE_PREVIEW ? "lab" : cityResumeEnvironment);
function updatePursuitNavigation() {
  $("pakoBtn").setAttribute("aria-expanded", String(environment === "metro" && streetPursuitOpen && pakoPanelOpen));
  $("streetPursuitBtn").setAttribute("aria-expanded", String(environment === "metro" && streetPursuitOpen && !pakoPanelOpen));
}
$("pakoBtn").onclick = () => {
  if (environment !== "metro") return;
  visionPanel?.close();
  streetPursuitOpen = !streetPursuitOpen || !pakoPanelOpen;
  pakoPanelOpen = true;
  updatePursuitNavigation();
  settingsOpen(false);
  if (streetPursuitOpen) {
    neuralNetPanel?.show(false);
    cityPerception?.show(false);
    closeRightSidePanels("pursuit");
    cameraScreen?.close();
  }
  updateUI();
  if (streetPursuitOpen) $("pursuitLevel").focus();
};
$("selfDrivingBtn").onclick = (event) => {
  event.currentTarget?.blur?.();
  if (environment !== "metro" || world.player.curbSupportId) return;
  stopCairoChaos();
  endCityPursuit();
  cancelReplayLoad();
  streetPursuitOpen = pakoPanelOpen = false;
  updatePursuitNavigation();
  if (world.mode !== "auto") autoToggle();
  updateUI();
};
$("cairoChaosBtn").onclick = (event) => {
  event.currentTarget?.blur?.();
  if (environment !== "metro") return;
  if (world.streetChaos?.active) stopCairoChaos();
  else startCairoChaos({
    intensity: $("chaosIntensitySelect").value,
    driverMode: "auto",
  });
};
$("streetPursuitBtn").onclick = () => {
  if (environment === "lab") {
    packDrillWorld ??= new World({ seed: world.config.seed, speedLimit: 48,
      pursuitVariant: "hunt", pursuitLevel: 3 }, "pursuit");
    worlds.pursuit = packDrillWorld;
    activate("pursuit");
    return;
  }
  if (world.pursuit?.packLab) {
    activate("lab");
    return;
  }
  streetPursuitOpen = !streetPursuitOpen || pakoPanelOpen;
  pakoPanelOpen = false;
  if (!isGtaStyle(streetPursuitStyle)) streetPursuitLevel = Math.min(4, streetPursuitLevel);
  updatePursuitNavigation();
  settingsOpen(false);
  if (streetPursuitOpen) {
    neuralNetPanel?.show(false);
    cityPerception?.show(false);
    closeRightSidePanels("pursuit");
    cameraScreen?.close();
  }
  updateUI();
};
if ($("chaseCamBtn")) {
  $("chaseCamBtn").onclick = (event) => {
    event.currentTarget?.blur?.();
    setChaseCameraStyle(chaseCameraStyle === "chasing" ? "follow" : "chasing");
  };
  $("chaseCamBtn").setAttribute("aria-pressed", "false");
}
if ($("surviveIntroSkipBtn")) {
  $("surviveIntroSkipBtn").onclick = (event) => {
    event.currentTarget?.blur?.();
    skipSurviveIntro();
  };
}
$("cameraBtn").onclick = (event) => {
  event.currentTarget?.blur?.();
  const run = activeCinematic();
  if (run) pursuitPreview = { run, show: !previewVisible(run) };
  else showCamera = !showCamera;
  updatePreview();
};
$("pauseBtn").onclick = (event) => {
  event.currentTarget?.blur?.();
  const canceledImport = cancelReplayLoad();
  if (isInspection()) {
    setCarView("chase");
    paused = false;
  } else paused = canceledImport ? false : !paused;
  if (paused && world.pursuit?.phase === "running" && world.pursuit.trace) {
    const run = world.pursuit;
    flushDecisionTrace(world, run);
    run.trace.append(finishPursuitDecision(world, startPursuitDecision(world,
      { ...currentPursuitDecision(run), paused: true })));
  }
  keys.clear();
  touchPursuit.clear();
  reverseStopLatchUntilMs = 0;
  progressivePursuitSteer = 0;
  $("pauseBtn").textContent = paused ? "Resume" : "Pause";
};
function settingsOpen(open, pako = false) {
  const panel = $("settingsPanel");
  panel.hidden = !open;
  panel.toggleAttribute("data-pako-workspace", open && pako);
  panel.setAttribute("aria-label", pako ? "PAKO Lab" : "Simulation settings");
  $("settingsTitle").textContent = pako ? "PAKO Lab" : "Simulation settings";
  if (open) {
    $("metroPpoLegacyUpdate").open = !pako;
    $("pakoLabSetup").open = !pako;
  }
  $("settingsBtn").setAttribute("aria-expanded", String(open));
  if (open) {
    neuralNetPanel?.show(false);
    $("inGamePhone").hidden = true;
    $("phoneToggleBtn").setAttribute("aria-expanded", "false");
    $("inspectorPanel").hidden = true;
    $("inspectorBtn").setAttribute("aria-expanded", "false");
    if (!pako) {
      keys.clear();
      touchPursuit.clear();
      const section = $("graphicsSettings");
      if ((environment === "lab" || environment === SURVIVE_PREVIEW) && $("labSurviveArena")) {
        $("closeSettings").focus({ preventScroll: true });
        $("labSurviveArena").scrollIntoView({ block: "start" });
      } else {
        (section.hidden ? $("closeSettings") : section.querySelector("summary")).focus();
      }
    }
  }
}
function closeSettingsFromDrawer() {
  const pako = $("settingsPanel").hasAttribute("data-pako-workspace");
  settingsOpen(false);
  if (!pako) $("cityTools").querySelector("summary").focus();
}
$("settingsBtn").onclick = () => settingsOpen($("settingsPanel").hidden);
$("closeSettings").onclick = closeSettingsFromDrawer;
$("cityDriver").onchange = (event) => {
  cityDriver = event.target.value;
  if (world.mode === "auto") requestCityDriver(world);
  updateUI();
};
for (const name of [
  "traffic",
  "pedestrians",
  "chaos",
  "difficulty",
  "scenarioInterval",
])
  $("settingsForm").elements[name].oninput = (event) =>
    ($(name + "Output").textContent = event.target.value);
$("settingsForm").onsubmit = (event) => {
  event.preventDefault();
  try {
    reset({ ...Object.fromEntries(new FormData(event.target)),
      ...(environment === "egypt" ? { districtCase: districtCaseId } : {}),
      ...(environment === "pursuit" ? {
        pursuitLevel: world.pursuit.level,
        pursuitCase: world.pursuit.packLab ? world.pursuit.caseId : "ambient",
        ...(world.pursuit.packLab ? { pursuitVariant: world.pursuit.variant } : {}),
      } : {}) });
    $("settingsError").textContent = "";
  } catch (error) {
    $("settingsError").textContent = error.message;
  }
};
let pursuitWeights;
const CITY_POLICY_KEY = "ya-rab-ostorha:pursuit-hunt-v1";
let cityPracticeRun = null, savedPracticeRun = null, cityPolicyRead = false;
const CITY_RECORD_KEY = "ya-rab-ostorha:city-survival-best-v1";
const PAKO_RECORD_KEY = "ya-rab-ostorha:pako-survival-best-v1";
const pursuitAudio = new PursuitAudio();
const pfAudio = createParallelFuturesAudio(pursuitAudio);
const pfDirector = createParallelFuturesDirector({ audio: pfAudio, reducedMotion: () => Boolean(reducedMotion?.matches) });
pfDirector.setMode(pfMode);
const pfHud = mountParallelFuturesHud({
  root: $("pfHud"),
  modeSelect: $("pfPresentationMode"),
  skipButton: $("pfSkipBtn"),
  onMode: (mode) => setParallelFuturesMode(mode),
  onSkip: () => pfDirector.skip(pfClockMs),
});
pfHud.setMode(pfMode);
function setParallelFuturesMode(mode) {
  if (!["cinematic", "compact", "off"].includes(mode)) return pfMode;
  pfMode = pfDirector.setMode(mode);
  try { localStorage.setItem("ya-rab-pf-presentation", pfMode); } catch { /* storage may be unavailable */ }
  pfHud.setMode(pfMode);
  if (pfMode === "off") clearParallelFuturesView();
  return pfMode;
}
/** Parallel Futures is presented only over the live Metro v5 City view (not in timeline review or the multi-camera director). */
function pfPresentationAvailable() {
  return hasMetroGraphics(world) && directorTimeline.mode !== "review" && !directorPanel?.open;
}

function mountAtmosphereAndAudioUi() {
  const dayBtn = $("daylightToggleBtn");
  if (dayBtn) {
    dayBtn.addEventListener("click", () => {
      toggleDaylightMode();
    });
  }
  for (const presetBtn of document.querySelectorAll("[data-atmosphere-preset]")) {
    presetBtn.addEventListener("click", () => {
      const presetId = presetBtn.getAttribute("data-atmosphere-preset");
      if (presetId) {
        applyVisualCandidate(presetId, { persist: true });
        markShadowMapDirty();
      }
    });
  }
  const profileSel = $("atmosphereProfileSelect");
  const rainInput = $("atmosphereRainRange");
  const wetInput = $("atmosphereWetnessRange");
  if (profileSel) {
    profileSel.addEventListener("change", () => {
      applyVisualCandidate(profileSel.value, { persist: true });
      markShadowMapDirty();
    });
  }
  if (rainInput) {
    const onRain = () => {
      weatherRainOverride = clamp(Number(rainInput.value) / 100, 0, 1);
      syncAtmosphereControlsUi();
    };
    rainInput.addEventListener("input", onRain);
    rainInput.addEventListener("change", onRain);
  }
  if (wetInput) {
    const onWet = () => {
      weatherWetnessOverride = clamp(Number(wetInput.value) / 100, 0, 1);
      syncAtmosphereControlsUi();
    };
    wetInput.addEventListener("input", onWet);
    wetInput.addEventListener("change", onWet);
  }

  const savedVols = pursuitAudio.getVolumes?.() ?? {
    master: 0.80,
    ambience: 0.68,
    engines: 0.74,
    traffic: 0.55,
    pursuit: 0.58,
  };
  const audioBindings = [
    ["master", "audioMasterRange", "audioMasterValue"],
    ["ambience", "audioAmbienceRange", "audioAmbienceValue"],
    ["engines", "audioEnginesRange", "audioEnginesValue"],
    ["traffic", "audioTrafficRange", "audioTrafficValue"],
    ["pursuit", "audioPursuitRange", "audioPursuitValue"],
  ];
  for (const [cat, inputId, outId] of audioBindings) {
    const input = $(inputId);
    const out = $(outId);
    const initPct = Math.round(clamp(savedVols[cat] ?? 0.7, 0, 1) * 100);
    if (input) input.value = String(initPct);
    if (out) out.textContent = `${initPct}%`;
    if (cat === "master" && $("audioSummaryValue")) $("audioSummaryValue").textContent = `${initPct}%`;
    if (input) {
      const onVol = () => {
        const pct = Math.round(clamp(Number(input.value), 0, 100));
        if (out) out.textContent = `${pct}%`;
        if (cat === "master" && $("audioSummaryValue")) $("audioSummaryValue").textContent = `${pct}%`;
        unlockAudioOnce();
        pursuitAudio.setCategoryVolume?.(cat, pct / 100);
      };
      input.addEventListener("input", onVol);
      input.addEventListener("change", onVol);
    }
  }
  syncAtmosphereControlsUi();
}
mountAtmosphereAndAudioUi();

function formatVehicleSpeedScale(scale) {
  const rounded = Math.round(scale * 100) / 100;
  return Number.isInteger(rounded) ? `${rounded.toFixed(1)}` : `${rounded}`;
}

function syncVehicleSpeedUi() {
  const ctrl = world?.getVehicleSpeedControl?.() ?? {
    scale: currentVehicleSpeedScale,
    scope: currentVehicleSpeedScope,
    playerMaxSpeedMps: Number((world?.player?.maxSpeed ?? 0).toFixed(2)),
    playerMaxSpeedKmh: Math.round((world?.player?.maxSpeed ?? 0) * 3.6),
    simTimeScale: 1,
    stepDt: STEP,
  };
  const activeScale =
    environment === "metro" || environment === SURVIVE_PREVIEW
      ? ctrl.scale
      : currentVehicleSpeedScale;
  const activeScope =
    environment === "metro" || environment === SURVIVE_PREVIEW
      ? ctrl.scope
      : currentVehicleSpeedScope;
  const kmh =
    environment === "metro" || environment === SURVIVE_PREVIEW
      ? ctrl.playerMaxSpeedKmh
      : (worlds.metro?.getVehicleSpeedControl?.().playerMaxSpeedKmh ?? ctrl.playerMaxSpeedKmh);
  const readout = `${formatVehicleSpeedScale(activeScale)}× · ${kmh} km/h`;
  const scopeLabel = activeScope === "player" ? "My Car" : "All Cars";
  const summaryText = `${formatVehicleSpeedScale(activeScale)}× · ${scopeLabel}`;

  const hudOut = $("vehicleSpeedValue");
  if (hudOut && hudOut.textContent !== readout) hudOut.textContent = readout;
  const settingsOut = $("settingsVehicleSpeedValue");
  if (settingsOut && settingsOut.textContent !== readout) settingsOut.textContent = readout;
  const summaryEl = $("settingsVehicleSpeedSummary");
  if (summaryEl && summaryEl.textContent !== summaryText) summaryEl.textContent = summaryText;

  const strScale = String(activeScale);
  const hudRange = $("vehicleSpeedRange");
  if (hudRange && hudRange.value !== strScale) hudRange.value = strScale;
  const settingsRange = $("settingsVehicleSpeedRange");
  if (settingsRange && settingsRange.value !== strScale) settingsRange.value = strScale;

  const scopeBtn = $("vehicleSpeedScopeBtn");
  if (scopeBtn) {
    if (scopeBtn.textContent !== scopeLabel) scopeBtn.textContent = scopeLabel;
    if (scopeBtn.dataset.scope !== activeScope) scopeBtn.dataset.scope = activeScope;
    const pressedAll = String(activeScope === "all");
    if (scopeBtn.getAttribute("aria-pressed") !== pressedAll) {
      scopeBtn.setAttribute("aria-pressed", pressedAll);
    }
  }
  const settingsScope = $("settingsVehicleSpeedScope");
  if (settingsScope && settingsScope.value !== activeScope) {
    settingsScope.value = activeScope;
  }

  const presetBtns = document.querySelectorAll("[data-speed-preset]");
  for (let i = 0; i < presetBtns.length; i++) {
    const btn = presetBtns[i];
    const presetVal = Number(btn.getAttribute("data-speed-preset"));
    const isActive = String(Math.abs(presetVal - activeScale) < 0.015);
    if (btn.getAttribute("aria-pressed") !== isActive) {
      btn.setAttribute("aria-pressed", isActive);
    }
  }
}

function applyVehicleSpeedControl({ scale, scope, targetWorld = world } = {}) {
  const rawScale = scale !== undefined ? Number(scale) : currentVehicleSpeedScale;
  const nextScale = Math.round(
    clamp(Number.isFinite(rawScale) ? rawScale : currentVehicleSpeedScale, 0.75, 3.0) * 100,
  ) / 100;
  const nextScope =
    scope !== undefined
      ? (scope === "player" ? "player" : "all")
      : currentVehicleSpeedScope;
  currentVehicleSpeedScale = nextScale;
  currentVehicleSpeedScope = nextScope;
  if (targetWorld?.command) {
    targetWorld.command({
      type: "vehicle-speed-control",
      scale: currentVehicleSpeedScale,
      scope: currentVehicleSpeedScope,
    });
  } else if (targetWorld?.setVehicleSpeedControl) {
    targetWorld.setVehicleSpeedControl({
      scale: currentVehicleSpeedScale,
      scope: currentVehicleSpeedScope,
    });
  }
  if (worlds.metro && worlds.metro !== targetWorld && worlds.metro.command) {
    worlds.metro.command({
      type: "vehicle-speed-control",
      scale: currentVehicleSpeedScale,
      scope: currentVehicleSpeedScope,
    });
  }
  lastInput = "";
  syncVehicleSpeedUi();
  updateUI();
  return {
    ...(targetWorld?.getVehicleSpeedControl?.() ?? {
      scale: currentVehicleSpeedScale,
      scope: currentVehicleSpeedScope,
      playerMaxSpeedMps: Number((targetWorld?.player?.maxSpeed ?? 0).toFixed(2)),
      playerMaxSpeedKmh: Math.round((targetWorld?.player?.maxSpeed ?? 0) * 3.6),
      simTimeScale: 1,
      stepDt: STEP,
    }),
    simTimeScale,
  };
}

function mountVehicleSpeedControls() {
  const onRange = (event) => {
    const val = Number(event.currentTarget.value);
    if (Number.isFinite(val)) {
      applyVehicleSpeedControl({ scale: val });
    }
  };
  const hudRange = $("vehicleSpeedRange");
  if (hudRange) {
    hudRange.addEventListener("input", onRange);
    hudRange.addEventListener("change", onRange);
  }
  const settingsRange = $("settingsVehicleSpeedRange");
  if (settingsRange) {
    settingsRange.addEventListener("input", onRange);
    settingsRange.addEventListener("change", onRange);
  }
  for (const btn of document.querySelectorAll("[data-speed-preset]")) {
    btn.addEventListener("click", (event) => {
      event.currentTarget?.blur?.();
      const val = Number(btn.getAttribute("data-speed-preset"));
      if (Number.isFinite(val)) {
        applyVehicleSpeedControl({ scale: val });
      }
    });
  }
  const scopeBtn = $("vehicleSpeedScopeBtn");
  if (scopeBtn) {
    scopeBtn.addEventListener("click", (event) => {
      event.currentTarget?.blur?.();
      applyVehicleSpeedControl({
        scope: currentVehicleSpeedScope === "all" ? "player" : "all",
      });
    });
  }
  const settingsScope = $("settingsVehicleSpeedScope");
  if (settingsScope) {
    settingsScope.addEventListener("change", (event) => {
      applyVehicleSpeedControl({
        scope: event.currentTarget.value === "player" ? "player" : "all",
      });
    });
  }
  syncVehicleSpeedUi();
}
mountVehicleSpeedControls();
let heardRun = null, heardEvent = 0, scoredRun = null, bestSurvivalS = null, pakoBestS = null;
try {
  const value = localStorage.getItem(CITY_RECORD_KEY);
  if (value !== null && Number.isFinite(Number(value)) && Number(value) >= 0) bestSurvivalS = Number(value);
  const pakoBest = localStorage.getItem(PAKO_RECORD_KEY);
  if (pakoBest !== null && Number.isFinite(Number(pakoBest)) && Number(pakoBest) >= 0) pakoBestS = Number(pakoBest);
} catch (error) {
  if (!(error instanceof DOMException)) throw error;
  console.warn("City pursuit records are available in this tab only.", error);
}

function usePursuitPower() {
  if (!paused && world.pursuit?.survival) world.command({ type: "pursuit-use" });
}

function updateSurvivalFeedback() {
  const run = world.pursuit;
  const active = (run?.survival || run?.cityChase) && (run.phase === "running" || run.reviewUntilTick);
  if (heardRun !== run) {
    heardRun = run;
    heardEvent = 0;
  }
  const audible = Boolean(active && !paused && !document.hidden);
  if (active && run?.survival) for (const event of run.survival.effects) {
    if (event.id <= heardEvent) continue;
    heardEvent = event.id;
    if (audible) pursuitAudio.play(event);
  }
  if (run?.survival && !active && scoredRun !== run && ["crashed", "escaped", "captured"].includes(run.phase)) {
    scoredRun = run;
    if (run.metrics.survivalS > (bestSurvivalS ?? 0)) {
      bestSurvivalS = run.metrics.survivalS;
      try {
        localStorage.setItem(CITY_RECORD_KEY, String(bestSurvivalS));
      } catch (error) {
        if (!(error instanceof DOMException)) throw error;
        console.warn("Best City pursuit time is saved for this tab only.", error);
      }
    }
  }
}

function readCityPractice() {
  if (!cityPolicyRead) {
    cityPolicyRead = true;
    try {
      const saved = localStorage.getItem(CITY_POLICY_KEY);
      if (saved) cityPackCheckpoint = validatePackPolicy(JSON.parse(saved));
    } catch (error) {
      console.warn("Saved City pursuit policy unavailable; starting with the built-in policy.", error);
    }
  }
  return cityPackCheckpoint;
}

function rememberPackPractice(target) {
  const state = target.pursuit;
  if (!isPackPursuit(state?.variant) || state.driver !== "training" ||
      (!state.packLab && state !== cityPracticeRun) ||
      state === savedPracticeRun || !state.learner.snapshot().updates) return;
  if (state.packLab) labPackCheckpoint = state.learner.checkpoint();
  else {
    cityPackCheckpoint = state.learner.checkpoint();
    try {
      localStorage.setItem(CITY_POLICY_KEY, JSON.stringify(cityPackCheckpoint));
    } catch (error) {
      console.warn("City training is retained for this page only; the browser could not save it.", error);
    }
  }
  if (state.phase !== "running") savedPracticeRun = state;
}

function packPatrolStatus(state) {
  const patrols = [...state.patrols].filter(car => !state.gta || car.aiState !== "WRECKED");
  const ranges = patrols.map(car => distance(car, world.player));
  const nearestM = Math.min(...ranges);
  return { active: patrols.length, target: state.targetPatrols, nearestM, sectors: state.metrics.surroundSectors,
    ...(isSustainedCityPack(state) ? { nearby: ranges.filter(range => range <= 45).length } : {}) };
}

function takeDispatchControl() {
  const driver = world.pursuit?.frozenDriver;
  if (!driver || driver.status === "manual") return;
  driver.savedPolicy = driver.policy ?? driver.savedPolicy ?? null;
  driver.status = "manual";
  driver.policy = null;
  progressivePursuitSteer = 0;
  recordFrozenActuator(world, world.pursuit);
  world.command({ type: "pursuit-drive", action: PURSUIT_STOP });
  lastInput = "";
  updateUI();
}

let cityTraceSequence = 0;
function recordFrozenActuator(target, run) {
  if (target.config.cityIntegrity !== CITY_INTEGRITY || !run.frozenDriver) return;
  const active = run.frozenDriver.status === "active";
  if (Boolean(run.frozenActuatorEnabled) !== active)
    target.command({ type: "pursuit-driver-physics", active });
}
function currentPursuitDecision(run) {
  const driver = run.frozenDriver;
  if (driver && driver.status !== "manual") return driver.lastDecision;
  return { source: "manual", status: "manual", requested: run.manualAction, submitted: run.manualAction };
}

function flushDecisionTrace(target, run) {
  if (!run.pendingTrace) return;
  run.trace.append(finishPursuitDecision(target, run.pendingTrace));
  run.pendingTrace = null;
}

// The decorative sense scan only needs full rate for the open Car's View panel or a pursuit.
function senseScanInterval() {
  return hasMetroGraphics(world) && !cityPerception?.open && !world.pursuit
    ? PURSUIT_SCAN_TICKS * 2
    : PURSUIT_SCAN_TICKS;
}

function isInspectorPanelOpen() {
  const panel = $("inspectorPanel");
  return Boolean(panel && !panel.hidden);
}

function stepPursuitDriverOnly() {
  const run = world.pursuit;
  if (run?.phase !== "running") return;
  const capture = Boolean(run.trace);
  if (capture && run.pendingTrace && run.traceAction !== run.manualAction) flushDecisionTrace(world, run);
  const visual = world.visualState;
  const cameraStream = run.cityChase && visual?.available &&
    visualClient.getFreshResult(visual.streamId, visual.frameId) ? visual.streamId : null;
  const faulted = applyFrozenDispatchAction(world, run.frozenDriver, cameraStream);
  recordFrozenActuator(world, run);
  if (capture && run.pendingTrace && run.traceAction !== run.manualAction) flushDecisionTrace(world, run);
  if (capture && !run.pendingTrace) {
    run.traceAction = run.manualAction;
    run.pendingTrace = startPursuitDecision(world, currentPursuitDecision(run));
  }
  if (faulted) updateUI();
}

function stepWorld() {
  // A committed major Parallel Futures decision freezes the presentation at that exact tick: the rest of
  // this frame's ticks are not run (wall-clock pacing only; tick content is identical with presentation off).
  if (pfHoldTicksThisFrame) return;
  const run = world.pursuit;
  const capture = run?.phase === "running" && run.trace;
  if (run?.phase === "running") {
    stepPursuitDriverOnly();
  }
  world.step();
  if (pfRecorder && pfRecorder.ticks.length < pfRecorder.maxTicks) {
    const out = getLiveEmergencyDiagnostics(world);
    pfRecorder.ticks.push({
      tick: world.tick,
      hash: pfWorldTickHash(world),
      actorCount: world.actors.length,
      fsm: out?.fsmState ?? null,
      authority: out?.authority ?? 0,
    });
  }
  if (pfMode === "cinematic" && pfPresentationAvailable()) {
    const serial = getLiveParallelFuturesMajorSerial(world);
    if (serial !== pfLastMajorSerial) {
      pfLastMajorSerial = serial;
      pfHoldTicksThisFrame = true;
    }
  }
  const recordInterval = run?.phase === "running" && !directorPanel?.open ? 12 : 6;
  const recordPhaseOffset = run?.phase === "running" && !directorPanel?.open ? 3 : 0;
  if (directorPanel?.open || (world.tick + recordPhaseOffset) % recordInterval === 0) {
    directorTimeline.record(world);
  }
  const pursuitScan = world.pursuit?.phase === "running" && world.pursuit.gta?.scan;
  const inspectorPanelOpen = isInspectorPanelOpen();
  if (!pursuitScan && environment === "metro" && (cityPerception?.open || inspectorPanelOpen) &&
      (senseWorld !== world || !senseScan || world.tick < senseScan.tick || world.tick - senseScan.tick >= senseScanInterval())) {
    senseWorld = world;
    senseScan = senseScanner.sample(world);
  }
  if (run?.pako && !run.pakoScored && ["escaped", "busted", "wrecked", "timeout"].includes(run.phase)) {
    run.pakoScored = true;
    if (run.response.dispatch.escapeEligible && run.frozenDriver?.status !== "fault" &&
        run.metrics.survivalS > (pakoBestS ?? 0)) {
      pakoBestS = run.metrics.survivalS;
      try { localStorage.setItem(PAKO_RECORD_KEY, String(pakoBestS)); }
      catch (error) {
        if (!(error instanceof DOMException)) throw error;
        console.warn("PAKO best time is retained in this tab only.", error);
      }
    }
  }
  if (capture) {
    observePursuitDecision(world, run.pendingTrace);
    if (run.phase !== "running" || world.tick - run.pendingTrace.tick >= PURSUIT_SCAN_TICKS)
      flushDecisionTrace(world, run);
  }
  if (capture && run.cityChase && run.phase !== "running") updateUI();
}

function approvedPakoPolicy() {
  return dispatchCheckpoint && pakoReleasePolicies.verified.find(entry =>
    entry.sha256 === dispatchCheckpoint.sha256 && entry.observation === dispatchCheckpoint.policy.observation);
}

async function loadDispatchCheckpoint(file, source = file?.name, isCustom = true) {
  dispatchCheckpoint = null;
  checkpointStatus = file ? "Checking checkpoint…" : "";
  updateUI();
  if (!file) return false;
  try {
    if (file.size < 1 || file.size > 2_000_000) throw new RangeError("Choose a Metro PPO JSON file under 2 MB.");
    const bytes = await file.arrayBuffer();
    const policy = freezePursuitPolicy(JSON.parse(new TextDecoder().decode(bytes)));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const sha256 = [...digest].map(n => n.toString(16).padStart(2, "0")).join("");
    dispatchCheckpoint = { policy, sha256 };
    customCheckpoint = Boolean(isCustom);
    const mapCues = policy.observation === CLEARANCE_ROUTE_CONTEXT ? " · Extended map cues" :
      policy.observation === LEGACY_ROUTE_CONTEXT ? " · Static map cues" : "";
    checkpointStatus = `${source} · ${policy.updates} updates${mapCues} · SHA-256 ${sha256.slice(0, 12)}`;
  } catch (error) {
    checkpointStatus = `Checkpoint rejected: ${error.message}`;
  }
  updateUI();
  return dispatchCheckpoint !== null;
}

async function loadDefaultChasePolicy() {
  try {
    const response = await fetch("/public/threejs/pako-chase-ppo.json");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = await response.arrayBuffer();
    const raw = JSON.parse(new TextDecoder().decode(bytes));
    const policy = freezePursuitPolicy(raw);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const sha256 = [...digest].map(n => n.toString(16).padStart(2, "0")).join("");
    if (!pakoReleasePolicies.verified.some(entry => entry.sha256 === sha256 &&
        entry.observation === policy.observation)) throw new Error("Checkpoint is not on the release allowlist.");
    if (!dispatchCheckpoint) {
      dispatchCheckpoint = { policy, sha256 };
      customCheckpoint = false;
      checkpointStatus = `Built-in RL PPO · ${formatPpoSummary(policy)} · SHA-256 ${sha256.slice(0, 12)}`;
    }
    if (!labPpoCheckpoints.has(raw.observation)) labPpoCheckpoints.set(raw.observation, raw);
    prewarmPursuitControllerJit(worlds.metro, policy, raw.observation);
  } catch (error) {
    if (!dispatchCheckpoint && !checkpointStatus)
      checkpointStatus = `Built-in RL unavailable: ${error.message}. Manual Chase is available.`;
    console.warn("Default Chase PPO policy could not be preloaded:", error);
  } finally {
    defaultChaseReady = true;
    updateUI();
  }
}

function stopLabPpo(message) {
  labPpoWorker?.terminate();
  labPpoWorker = null;
  if (labSession && ["running", "paused", "starting"].includes(labSession.status)) {
    labSession.status = "stopped";
    updateLabSession(message);
  }
  showLabPpoCheckpoint(message);
}

function selectedLabPpoStage() {
  const id = $("metroPpoStage").value;
  for (const manifest of [labCurriculum, labRouteCurriculum, labClearanceCurriculum, labChaseCurriculum, labSurviveCurriculum]) {
    const stage = manifest.stages.find(row => row.id === id);
    if (stage) {
      const observation = stage.observation ?? "dispatch-scan-v3";
      return { manifest, stage, observation, checkpointKey: manifest === labSurviveCurriculum ? stage.id : observation };
    }
  }
  throw new RangeError("Choose a Metro training workload.");
}

function renderLabDownload(checkpoint) {
  const download = $("metroPpoDownload");
  if (download.hasAttribute("href")) {
    URL.revokeObjectURL(download.href);
    download.removeAttribute("href");
  }
  download.hidden = !checkpoint;
  if (checkpoint)
    download.href = URL.createObjectURL(new Blob([JSON.stringify(checkpoint) + "\n"], { type: "application/json" }));
}

function showLabPpoCheckpoint(message) {
  const { stage, checkpointKey } = selectedLabPpoStage();
  const checkpoint = labPpoCheckpoints.get(checkpointKey);
  $("pakoWorkloadNote").textContent = stage.scenario === "ai-survive"
    ? "Different Metro encirclements on each seed. Train PPO with the shield; test with trajectory search on separate seeds."
    : stage.traffic >= 36 && !stage.scenario
    ? `City chase · Level ${stage.wantedLevel} · ${stage.traffic} vehicles and ${stage.pedestrians} people. Up to ${stage.episodeSeconds} s per chase.`
    : "Development drill. It does not establish escape performance in the City.";
  $("metroPpoTrain").disabled = false;
  $("metroPpoTrain").textContent = checkpoint ? "Train another update" : "Train one update";
  $("metroPpoStop").disabled = true;
  $("metroPpoStage").disabled = $("metroPpoResume").disabled = false;
  $("metroPpoUse").disabled = !checkpoint;
  renderLabDownload(checkpoint);
  $("metroPpoStatus").textContent = message ?? (checkpoint
    ? `PPO update ${checkpoint.updates} · ${checkpoint.transitions} transitions total.`
    : "No checkpoint for this workload. Start one update to collect real Metro transitions.");
  updateLabSession();
}

function labSessionCheckpoint() {
  const { checkpointKey, stage } = selectedLabPpoStage();
  const checkpoint = labPpoCheckpoints.get(checkpointKey);
  return checkpoint?.development?.stage === stage.id ? checkpoint : null;
}

function updateLabSession(message) {
  const busy = labPpoWorker !== null, session = labSession;
  $("pakoTrain").disabled = busy;
  $("pakoEvaluate").disabled = busy || $("metroPpoResume").disabled || !labSessionCheckpoint();
  $("pakoPause").disabled = !busy || !["running", "paused"].includes(session?.status);
  $("pakoPause").textContent = session?.status === "paused" ? "Resume session" : "Pause session";
  $("pakoStop").disabled = !busy || !["running", "paused", "starting"].includes(session?.status);
  for (const id of ["pakoEpisodeLimit", "pakoTimeLimit", "pakoTrainingSpeed", "pakoWorldCount"]) $(id).disabled = busy;
  if (session) {
    const task = session.mode === "evaluate" ? "Testing" : "Training";
    const outcome = session.lastEpisode;
    const counts = `${session.episodes ?? 0} episodes · ${session.updates ?? 0} PPO updates · ${session.transitions ?? 0} transitions`;
    const active = session.activeEpisode;
    const text = message ?? `${task} ${session.status} · ${counts}${
      active ? ` · Episode ${active.index}: ${Math.floor(active.ticks / 60)} s` : ""}${
      session.worlds > 1 ? ` · ${session.activeWorlds ?? 0}/${session.worlds} simulation worlds · One worker` : ""}${
      outcome ? ` · Last: ${outcome.phase}, ${outcome.collisions} contacts` : ""}${session.error ? ` · ${session.error}` : ""}`;
    if ($("pakoSessionStatus").textContent !== text) $("pakoSessionStatus").textContent = text;
  }
  const summary = $("pakoEpisodeOutcomes");
  const outcomes = session?.outcomes;
  $("pakoWatchLast").hidden = !session?.lastEpisode;
  summary.hidden = !outcomes || !session.episodes;
  if (!summary.hidden)
    summary.textContent = `${outcomes.cleanEscapes}/${session.episodes} clean escapes · ${outcomes.captured} captured · ` +
      `${outcomes.crashed} crashed · ${outcomes.timeout} timed out · ${outcomes.escapedWithContact} escaped with contact. ` +
      `${outcomes.contacts} ego contacts · ${outcomes.pedestrianContacts} ego / ${outcomes.ambientPedestrianContacts} ambient pedestrian contacts.`;
}

function startLabSession(mode) {
  if (environment !== "lab" || labPpoWorker || $("metroPpoResume").disabled) return;
  const episodeLimit = $("pakoEpisodeLimit"), timeLimit = $("pakoTimeLimit");
  if (!episodeLimit.reportValidity() || !timeLimit.reportValidity()) return;
  const checkpoint = labSessionCheckpoint();
  const { checkpointKey } = selectedLabPpoStage();
  if (mode === "evaluate" && !checkpoint) return;
  try {
    const worker = new Worker("/public/threejs/pursuit-lab-worker.bundle.js");
    const sessionId = crypto.randomUUID();
    labPpoWorker = worker;
    labSession = { sessionId, mode, status: "starting" };
    ghostPlayback.clear(mode);
    for (const id of ["metroPpoTrain", "metroPpoUse", "metroPpoStage", "metroPpoResume"]) $(id).disabled = true;
    $("metroPpoStop").disabled = true;
    updateLabSession();
    worker.onmessage = ({ data }) => {
      if (worker !== labPpoWorker || data.type !== "session" || data.sessionId !== sessionId) return;
      try {
        if (mode === "train" && data.checkpoint) {
          freezePursuitPolicy(data.checkpoint);
          labPpoCheckpoints.set(checkpointKey, data.checkpoint);
          renderLabDownload(data.checkpoint);
        }
        const { checkpoint: discarded, actorRecording, ...status } = data;
        labSession = { ...labSession, ...status, activeEpisode: status.activeEpisode ?? null };
        if (Number.isInteger(data.worlds)) ghostPlayback.setWorldCount(data.worlds);
        if (data.lastEpisode) ghostPlayback.add(data.lastEpisode, data.lastEpisode.index ?? data.episodes, actorRecording);
        if (["completed", "stopped", "fault"].includes(data.status)) stopLabPpo(data.error);
        else updateLabSession();
      } catch (error) {
        labSession = { ...labSession, status: "fault", error: error.message };
        stopLabPpo(`Training checkpoint rejected: ${error.message}`);
      }
    };
    worker.onerror = event => {
      if (worker !== labPpoWorker) return;
      labSession = { ...labSession, status: "fault", error: event.message || "Worker unavailable." };
      stopLabPpo(labSession.error);
    };
    worker.postMessage({ type: "session-start", sessionId, mode, checkpoint, stage: $("metroPpoStage").value,
      maxEpisodes: episodeLimit.valueAsNumber, maxSeconds: timeLimit.valueAsNumber,
      speed: $("pakoTrainingSpeed").value, worlds: Number($("pakoWorldCount").value) });
  } catch (error) {
    labSession = { mode, status: "fault", error: error.message };
    stopLabPpo(error.message);
  }
}

$("pakoTrain").onclick = () => startLabSession("train");
$("pakoEvaluate").onclick = () => startLabSession("evaluate");
$("pakoWatchLast").onclick = () => {
  if (!ghostPlayback.watchLatest()) {
    $("pakoSessionStatus").textContent = "Finish a City episode before starting playback.";
  }
};
$("pakoPause").onclick = () => labPpoWorker?.postMessage({ type: "session-control", sessionId: labSession?.sessionId,
  action: labSession?.status === "paused" ? "resume" : "pause" });
$("pakoStop").onclick = () => labPpoWorker?.postMessage({ type: "session-control", sessionId: labSession?.sessionId, action: "stop" });

function startLabPpo() {
  if (environment !== "lab" || labPpoWorker) return;
  const { checkpointKey } = selectedLabPpoStage();
  try {
    const worker = new Worker("/public/threejs/pursuit-lab-worker.bundle.js");
    labPpoWorker = worker;
    $("metroPpoTrain").disabled = $("metroPpoUse").disabled = true;
    $("metroPpoStage").disabled = $("metroPpoResume").disabled = true;
    $("metroPpoStop").disabled = false;
    updateLabSession();
    $("metroPpoStatus").textContent = "Collecting Metro transitions and updating PPO…";
    worker.onerror = event => {
      if (worker === labPpoWorker) stopLabPpo(`Metro training failed: ${event.message || "worker unavailable"}.`);
    };
    worker.onmessage = ({ data }) => {
      if (worker !== labPpoWorker) return;
      if (data.error) return stopLabPpo(`Metro training failed: ${data.error}`);
      const { checkpoint, metrics } = data;
      try { freezePursuitPolicy(checkpoint); }
      catch (error) { return stopLabPpo(`Metro training did not yield a compatible checkpoint: ${error.message}`); }
      labPpoCheckpoints.set(checkpointKey, checkpoint);
      $("pakoWorldCount").value = "1";
      const outcomes = metrics.episodes?.map(episode => `${episode.phase}, ${episode.collisions} contacts`).join(" / ")
        ?? `${metrics.phase}, ${metrics.collisions} contacts`;
      stopLabPpo(`PPO update ${checkpoint.updates} · ${checkpoint.transitions} transitions total · last: ${outcomes}.`);
    };
    worker.postMessage({ stage: $("metroPpoStage").value, checkpoint: labPpoCheckpoints.get(checkpointKey) });
  } catch (error) {
    stopLabPpo(`Metro training failed: ${error.message}`);
  }
}

$("metroPpoTrain").onclick = startLabPpo;
$("metroPpoStop").onclick = () => stopLabPpo("Update stopped. Completed checkpoints are retained.");
$("metroPpoStage").onchange = () => showLabPpoCheckpoint();
$("metroPpoResume").onchange = async event => {
  const input = event.currentTarget, file = input.files[0];
  if (!file || environment !== "lab" || labPpoWorker) return;
  const { manifest, observation, checkpointKey } = selectedLabPpoStage();
  $("metroPpoTrain").disabled = $("metroPpoUse").disabled = true;
  $("metroPpoStage").disabled = input.disabled = true;
  try {
    if (file.size < 1 || file.size > 2_000_000) throw new RangeError("Choose a Metro PPO JSON file under 2 MB.");
    const checkpoint = JSON.parse(await file.text());
    freezePursuitPolicy(checkpoint);
    new PursuitPpo(null, checkpoint);
    if (checkpoint.observation !== observation)
      throw new Error("Select the workload matching this checkpoint before importing.");
    const bytes = new TextEncoder().encode(JSON.stringify(manifest));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const sha256 = [...digest].map(n => n.toString(16).padStart(2, "0")).join("");
    if (checkpoint.development?.curriculumSha256 !== sha256)
      throw new Error("Checkpoint belongs to another curriculum revision.");
    const savedWidth = checkpoint.development.worlds ?? 1;
    if (!Number.isInteger(savedWidth) || savedWidth < 1 || savedWidth > 4)
      throw new Error("Checkpoint has an invalid number of training worlds.");
    labPpoCheckpoints.set(checkpointKey, checkpoint);
    $("pakoWorldCount").value = String(savedWidth);
    showLabPpoCheckpoint(`Loaded PPO update ${checkpoint.updates} · ${checkpoint.transitions} transitions total.`);
  } catch (error) {
    showLabPpoCheckpoint(`Resume rejected: ${error.message}`);
  } finally {
    input.value = "";
    updateLabSession();
  }
};
$("metroPpoUse").onclick = async () => {
  const labPpoCheckpoint = labPpoCheckpoints.get(selectedLabPpoStage().checkpointKey);
  if (environment !== "lab" || !labPpoCheckpoint) return;
  const file = new File([JSON.stringify(labPpoCheckpoint) + "\n"], "metro-dispatch-ppo.json", { type: "application/json" });
  if (await loadDispatchCheckpoint(file, "Lab checkpoint")) {
    $("pursuitCheckpoint").value = "";
    streetPursuitStyle = "dispatch-ppo";
    if ($("settingsPanel").hasAttribute("data-pako-workspace")) {
      activate(cityResumeEnvironment);
      settingsOpen(false);
      streetPursuitOpen = pakoPanelOpen = true;
      updatePursuitNavigation();
      updateUI();
      $("pursuitLevel").focus();
    } else $("metroPpoStatus").textContent = `Checkpoint selected for City · ${checkpointStatus}. Return to City to start a chase.`;
  } else $("metroPpoStatus").textContent = checkpointStatus;
};

function setSimulationTimeScale(scale) {
  simTimeScale = clamp(Number(scale) || 1, 0.1, 2);
  if ($("labTimeScaleSelect")) $("labTimeScaleSelect").value = String(simTimeScale);
  return simTimeScale;
}

function stepSimulationTicks(n = 1) {
  if (surviveIntroDirector.active) skipSurviveIntro();
  paused = true;
  if ($("pauseBtn")) $("pauseBtn").textContent = "Resume";
  const count = Math.max(1, Math.min(60, Math.floor(Number(n) || 1)));
  for (let i = 0; i < count; i++) stepWorld();
  markShadowMapDirty();
  updateUI();
  if (cityPerception?.open || previewVisible()) {
    refreshFrontPreviewImmediate(Boolean(cityPerception?.open));
  }
  return { tick: world.tick, paused, speedMps: world.player.speed };
}

function resetSameSurviveSeed({ skipIntro = true } = {}) {
  if (environment === "metro" || (lastSurviveLaunch?.inCity && environment !== SURVIVE_PREVIEW && environment !== "lab")) {
    if (environment !== "metro") activate("metro");
    if (world.pursuit?.phase === "running" || world.pursuit?.reviewUntilTick) endCityPursuit();
    runMetroCityPursuit(world, false, false, {
      mode: "survive",
      scenario: lastSurviveLaunch?.scenario || "auto-mix",
      ...(lastSurviveLaunch?.seed ? { seed: lastSurviveLaunch.seed } : {}),
      forceSimple: true,
      skipIntro: Boolean(skipIntro),
    });
    return {
      seed: world.pursuit?.survive?.seed ?? null,
      scenarioId: world.pursuit?.survive?.scenarioId ?? null,
      tick: world.tick,
    };
  }
  return showSurvivePreview(
    lastSurviveLaunch?.seed || newSurviveSeed(),
    lastSurviveLaunch?.scenario || ($("labSurviveScenarioSelect")?.value || "auto-mix"),
    { skipIntro: Boolean(skipIntro) },
  );
}

function showSurvivePreview(seed = newSurviveSeed(), scenario = undefined, options = {}) {
  if (labPpoWorker) throw new Error("Stop the training session before previewing a seed.");
  const trimmedScenario = typeof scenario === "string" && scenario.trim() ? scenario.trim() : "";
  const resolvedScenario = trimmedScenario || "auto-mix";
  if (isEmergencyScenarioId(resolvedScenario)) {
    lastSurviveLaunch = { seed, scenario: resolvedScenario, inCity: false };
    const next = new World({ seed, cityVersion: 5, densityProfile: METRO_DENSE_CITY,
      terrainProfile: CITY_FLYOVER_PROFILE, cityIntegrity: CITY_INTEGRITY,
      pedestrianRealism: NATURAL_CROWD_PROFILE,
      manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE, safeSpaceProfile: SAFE_SPACE_PROFILE,
      emergencyIntelligenceProfile: EMERGENCY_INTELLIGENCE_VERSION,
      traffic: 24, pedestrians: 24 }, "metro");
    next.config.emergencyIntelligenceProfile = EMERGENCY_INTELLIGENCE_VERSION;
    startLiveEmergencyScenario(next, {
      scenarioId: resolvedScenario,
      seed,
      systemId: $("emergencyBaselineSelect")?.value || "selected-multistep-decision-model",
    });
    const previous = worlds[SURVIVE_PREVIEW];
    worlds[SURVIVE_PREVIEW] = next;
    settingsOpen(false);
    activate(SURVIVE_PREVIEW);
    setChaseCameraStyle("chasing");
    cancelSurviveIntro();
    cameraSnap = true;
    paused = false;
    if (previous) {
      views.get(previous)?.dispose();
      views.delete(previous);
    }
    markShadowMapDirty();
    updateUI();
    return { seed, scenarioId: resolvedScenario, tick: world.tick };
  }
  if (!dispatchCheckpoint) throw new Error(checkpointStatus || "The built-in PPO is still loading.");
  lastSurviveLaunch = { seed, scenario: resolvedScenario, inCity: false };
  const next = new World({ seed, cityVersion: 5, densityProfile: METRO_DENSE_CITY,
    terrainProfile: CITY_FLYOVER_PROFILE, cityIntegrity: CITY_INTEGRITY,
    pedestrianRealism: NATURAL_CROWD_PROFILE,
    manualDriveProfile: LIVE_MANUAL_DRIVE_PROFILE, safeSpaceProfile: SAFE_SPACE_PROFILE,
    traffic: 24, pedestrians: 24 }, "metro");
  next.command({
    type: "vehicle-speed-control",
    scale: currentVehicleSpeedScale,
    scope: currentVehicleSpeedScope,
  });
  stageAiSurviveEncirclement(next, { seed, scenario: resolvedScenario });
  next.pursuit.cityChase = true;
  const release = approvedPakoPolicy();
  if (release) next.pursuit.pako = true;
  next.pursuit.frozenDriver = {
    ...dispatchCheckpoint,
    savedPolicy: dispatchCheckpoint.policy,
    status: "active",
    lastTick: -1,
    decisions: 0,
    recoverStale: true,
    evasion: release ? release.evasionProfile === "bounded-recovery-v1" : useEvasionPreview,
    evasiveControl: SMART_ESCAPE_CONTROL,
  };
  recordFrozenActuator(next, next.pursuit);
  const previous = worlds[SURVIVE_PREVIEW];
  worlds[SURVIVE_PREVIEW] = next;
  settingsOpen(false);
  activate(SURVIVE_PREVIEW);
  setChaseCameraStyle("chasing");
  const surviveVisionUiOpen = Boolean(
    cameraScreenVisible ||
      cityPerception?.open ||
      (neuralNetPanel?.open && neuralNetPanel.activeTab === "cv-vision"),
  );
  if (surviveVisionUiOpen && (!visualClient.enabled || visualClient.restartRequired) && !cameraStartup) {
    void startLocalCamera({ fallbackOnUnavailable: true });
  }
  paused = false;
  survivePreviewHoldUntilMs = 0;
  survivePreviewSettlingFrames = 0;
  if (options?.skipIntro) {
    cancelSurviveIntro();
    cameraSnap = true;
  } else {
    startSurviveIntro(world, { durationMs: options?.introDurationMs ?? 2650 });
  }
  if ($("labSurviveScenarioSelect")) {
    $("labSurviveScenarioSelect").value = resolvedScenario === "auto-mix" ? "" : resolvedScenario;
  }
  if (previous) {
    views.get(previous)?.dispose();
    views.delete(previous);
  }
  $("metroPpoStage").value = "ai-survive";
  showLabPpoCheckpoint();
  markShadowMapDirty();
  updateUI();
  return {
    seed: world.pursuit?.survive?.seed ?? seed,
    scenarioId: world.pursuit?.survive?.scenarioId ?? null,
    tick: world.tick,
  };
}

for (const id of ["labAiSurviveBtn", "labSurviveScenarioBtn", "labSurviveNextBtn"]) {
  $(id).onclick = () => {
    try { showSurvivePreview(newSurviveSeed(), $("labSurviveScenarioSelect")?.value || undefined); }
    catch (error) { $("tripLabel").textContent = `AI Survive preview: ${error.message}`; }
  };
}
$("labAiSurviveNextSeedBtn").onclick = () => {
  try {
    showSurvivePreview(
      newSurviveSeed(),
      lastSurviveLaunch?.scenario || ($("labSurviveScenarioSelect")?.value || undefined),
    );
  } catch (error) {
    $("tripLabel").textContent = `AI Survive preview: ${error.message}`;
  }
};
if ($("labTimeScaleSelect")) {
  $("labTimeScaleSelect").onchange = (event) => {
    setSimulationTimeScale(event.currentTarget.value);
  };
}
if ($("labStepTickBtn")) {
  $("labStepTickBtn").onclick = () => {
    stepSimulationTicks(1);
  };
}
if ($("labResetSeedBtn")) {
  $("labResetSeedBtn").onclick = () => {
    try { resetSameSurviveSeed(); }
    catch (error) { $("tripLabel").textContent = `AI Survive preview: ${error.message}`; }
  };
}
$("labSurviveTrainPresetBtn").onclick = () => {
  $("metroPpoLab").open = true;
  $("pakoLabSetup").open = true;
  $("metroPpoStage").value = "ai-survive";
  showLabPpoCheckpoint();
  $("pakoTrain").focus();
};

function runMetroCityPursuit(active, learn, useLabPolicy, challenge = false) {
  const crazy = challenge === true;
  const survive = challenge === "survive" || challenge?.mode === "survive";
  const rawScenario = survive
    ? (typeof challenge === "object" && typeof challenge?.scenario === "string" && challenge.scenario.trim()
        ? challenge.scenario.trim()
        : ($("pursuitSurviveScenario")?.value?.trim() || ""))
    : "";
  const surviveScenario = survive ? (rawScenario || "auto-mix") : undefined;
  const skipIntro = Boolean(survive && typeof challenge === "object" && challenge?.skipIntro);
  const explicitSeed =
    survive && typeof challenge === "object" && typeof challenge?.seed === "string" && challenge.seed.trim()
      ? challenge.seed.trim().slice(0, 64)
      : null;
  const simple = pakoPanelOpen || Boolean(survive && challenge?.forceSimple);
  const grandChase = simple && active.config.cityVersion >= 5;
  if ((crazy || survive) && (!grandChase || !active.config.densityProfile))
    throw new Error("This challenge requires Grand Metro City.");
  const level = crazy || survive ? 5 : grandChase ? grandCityChaseLevel : streetPursuitLevel;
  const microbus = active.player.vehicleModel === KING_LONG_MICROBUS_ID;
  if (microbus && !simple) throw new Error("Use Chase for the microbus. Experimental pursuit modes require the SUV.");
  if (survive && isEmergencyScenarioId(surviveScenario)) {
    stopCairoChaos();
    const baseSeed = active.config.seed.slice(0, 48);
    const emgSeed = explicitSeed || `${baseSeed}:warraq:${++citySurviveRunCount}`;
    const selectedSys =
      (typeof challenge === "object" && challenge?.systemId) ||
      $("emergencyBaselineSelect")?.value ||
      "selected-multistep-decision-model";
    startLiveEmergencyScenario(active, {
      scenarioId: surviveScenario,
      seed: emgSeed,
      systemId: selectedSys,
      initialWeaveInput: !(typeof challenge === "object" && challenge?.initialWeaveInput === false),
    });
    lastSurviveLaunch = { seed: emgSeed, scenario: surviveScenario, inCity: true };
    streetPursuitOpen = false;
    pakoPanelOpen = false;
    updatePursuitNavigation();
    $("pursuitPanelHost").hidden = true;
    cancelSurviveIntro();
    setChaseCameraStyle("chasing");
    paused = false;
    cameraSnap = true;
    clock = new FixedClock();
    lastTime = null;
    markShadowMapDirty();
    updateUI();
    return true;
  }
  const simpleRl = simple && (survive || pakoDriverMode !== "manual");
  if (simpleRl && !dispatchCheckpoint) throw new Error(checkpointStatus || "The built-in PPO is still loading.");
  const release = simpleRl ? approvedPakoPolicy() : null;
  const style = simple ? release ? "pako" : simpleRl ? "dispatch-ppo" : "dispatch" : streetPursuitStyle;
  rememberPackPractice(active);
  const rushCity = (active.config.cityVersion ?? 0) >= 4;
  const pako = rushCity && style === "pako";
  const arcade = rushCity && style === "survival";
  const gta = rushCity && isGtaStyle(style);
  const frozen = rushCity && (style === "dispatch-ppo" || pako);
  if (frozen && !dispatchCheckpoint) throw new Error("Load a compatible Metro PPO checkpoint to start.");
  if (!arcade && !gta && useLabPolicy && !labPackCheckpoint) throw new Error("Complete a learning run in the Lab first.");
  const checkpoint = arcade || gta ? null : useLabPolicy ? labPackCheckpoint : readCityPractice();
  stopCairoChaos();
  let surviveSeed = null;
  if (survive) {
    resetSurviveObservations(active);
    if (explicitSeed) {
      surviveSeed = explicitSeed;
    } else {
      const baseSeed = active.config.seed.slice(0, 56);
      const runIndex = citySurviveRunCount++;
      surviveSeed =
        surviveScenario === "cul-de-sac-trap" && microbus
          ? `${baseSeed}:survive:${runIndex + 8}`
          : runIndex === 0
            ? `${baseSeed}:survive`
            : `${baseSeed}:survive:${runIndex + 1}`;
    }
  }
  active.command({ type: "street-pursuit-start", level,
    ...(gta ? { variant: "gta", ...(isDispatchStyle(style)
      ? { config: survive ? buildAiSurvivePursuitConfig({ seed: surviveSeed, ...(surviveScenario ? { scenario: surviveScenario } : {}) }) :
        { ruleset: "dispatch-v1", damageFeedback: DISPATCH_DAMAGE_FEEDBACK,
        ...(simple ? {
          wantedLevelMax: 5,
          maxActivePatrols: crazy ? 6 : 14,
          curbSupport: METRO_CITY_CURBS,
          chasePresence: AGGRESSIVE_CHASE_PRESENCE,
          tacticalPursuit: TACTICAL_PURSUIT_MODE,
          policeFairness: "city-fair-v1",
          chaseWeavingProfile: "asphalt-weave-v1",
          ...(grandChase ? { chasePaceProfile: HIGH_TEMPO_CHASE_PROFILE } : {}),
          ...(grandChase && level >= 3 ? {
            cityPackPressure: CITY_SUSTAINED_PACK,
            ...(level >= 4 ? { pursuitAggression: RELENTLESS_RAM_PURSUIT } : {}),
            ...(crazy ? { crazyMode: METRO_CRAZY_ASSAULT } : {}),
            ...(release && level >= 4 ? { routeMemory: OBSERVED_CORRIDOR_RETREAT } : {}),
          } : {}),
          patrolTrafficPreview: PATROL_TRAFFIC_PREVIEW,
          patrolChainYield: PATROL_LATERAL_YIELD,
        } : {}),
        ...(!simple && style === "dispatch" && useSurveyedCurb ? { curbSupport: METRO_CURB_SUPPORT } : {}) } } : {}) }
      : arcade ? { variant: "survival", config: { giantPhysics: SURVIVAL_GIANT_PHYSICS } }
        : rushCity ? { variant: "hunt", learn: !useLabPolicy && learn,
      ...(checkpoint ? { checkpoint, ...(!useLabPolicy ? { localPolicy: true } : {}) } : {}) } : {}) });
  if (simple && ![...active.pursuit.patrols].some(patrol => patrol.aiState !== "WRECKED")) {
    active.command({ type: "street-pursuit-stop" });
    throw new Error("No patrol could deploy here. Move to a clear street and try again.");
  }
  if (simple) {
    active.pursuit.cityChase = true;
    const chaseVisionUiOpen = Boolean(
      cameraScreenVisible ||
        cityPerception?.open ||
        (neuralNetPanel?.open && neuralNetPanel.activeTab === "cv-vision"),
    );
    if (chaseVisionUiOpen && (!visualClient.enabled || visualClient.restartRequired) && !cameraStartup) {
      void startLocalCamera({ fallbackOnUnavailable: true });
    }
  }
  if (pako) active.pursuit.pako = true;
  if (frozen) active.pursuit.frozenDriver = { ...dispatchCheckpoint, savedPolicy: dispatchCheckpoint.policy, status: "active",
    lastTick: -1, decisions: 0, recoverStale: simple || useEvasionPreview,
    evasion: pako ? release.evasionProfile === "bounded-recovery-v1" : useEvasionPreview,
    ...(simple ? { evasiveControl: SMART_ESCAPE_CONTROL } : {}) };
  else if (simple && rushCity && pakoDriverMode === "manual" && dispatchCheckpoint) {
    const manualRelease = approvedPakoPolicy();
    if (manualRelease) active.pursuit.pako = true;
    active.pursuit.frozenDriver = {
      policy: null,
      savedPolicy: dispatchCheckpoint.policy,
      sha256: dispatchCheckpoint.sha256,
      status: "manual",
      lastTick: -1,
      decisions: 0,
      recoverStale: true,
      evasion: manualRelease ? manualRelease.evasionProfile === "bounded-recovery-v1" : useEvasionPreview,
      evasiveControl: SMART_ESCAPE_CONTROL,
    };
  }
  recordFrozenActuator(active, active.pursuit);
  if (isDispatchStyle(style)) active.pursuit.trace =
    new PursuitDecisionTrace(`city-${Date.now()}-${++cityTraceSequence}`);
  if (arcade || simple) void pursuitAudio.unlock();
  if (survive) {
    lastSurviveLaunch = {
      seed: surviveSeed,
      scenario: surviveScenario,
      inCity: true,
    };
    streetPursuitOpen = false;
    pakoPanelOpen = false;
    updatePursuitNavigation();
    $("pursuitPanelHost").hidden = true;
    setChaseCameraStyle("chasing");
    if (skipIntro) {
      cancelSurviveIntro();
    } else {
      startSurviveIntro(active, { durationMs: challenge?.introDurationMs ?? 2650 });
    }
  }
  cityPracticeRun = active.pursuit.driver === "training" ? active.pursuit : null;
  paused = false;
  progressivePursuitSteer = 0;
  lastInput = "";
  if (survive) cameraSnap = true;
  clock = new FixedClock();
  lastTime = null;
  markShadowMapDirty();
  updateUI();
  return true;
}

const pursuitStrobe = mountPursuitStrobe({ container: document.body });
const pursuitPanel = mountPursuitPanel({
  container: $("pursuitPanelHost"),
  onCheckpoint: file => loadDispatchCheckpoint(file, file?.name, true),
  onDriverMode: mode => {
    pakoDriverMode = mode === "manual" ? "manual" : "rl";
    updateUI();
  },
  onCameraStyle: style => {
    setChaseCameraStyle(style);
    updateUI();
  },
  onSpawnCrowdAhead: ({ count = 20 } = {}) => spawnChaseCrowdAhead(count),
  onStopChase: () => {
    if (environment === "metro") {
      const wasSurvive = Boolean(world.pursuit?.survive);
      endCityPursuit();
      if (wasSurvive) {
        streetPursuitOpen = false;
        pakoPanelOpen = false;
        updatePursuitNavigation();
      }
      updateUI();
    } else if (environment === SURVIVE_PREVIEW) {
      activate("lab");
      updateUI();
    } else if (world.pursuit) reset(world.config);
  },
  onNitro: active => {
    touchNitroActive = Boolean(active);
  },
  onEvasion: enabled => { useEvasionPreview = enabled; },
  onCurbSupport: enabled => { useSurveyedCurb = enabled; },
  onRun: async (learn, useLabPolicy, challenge = false) => {
    const active = world;
    if (active.environment === "metro") {
      return runMetroCityPursuit(active, learn, useLabPolicy, challenge);
    }
    if (active.pursuit?.packLab) {
      active.command({ type: "pursuit-run", learn, ...(learn && labPackCheckpoint ? { checkpoint: labPackCheckpoint } : {}) });
      paused = false;
      lastInput = "";
      settingsOpen(false);
      markShadowMapDirty();
      updateUI();
      return true;
    }
    if (!active.pursuit || active.pursuit.phase !== "ready" || active.pursuit.loadingPolicy) return;
    active.pursuit.loadingPolicy = true;
    try {
      if (!pursuitWeights) {
        const response = await fetch("/public/threejs/pursuit.policy.json");
        if (!response.ok) throw new Error("Learned policy is unavailable");
        pursuitWeights = await response.json();
      }
      if (world !== active) return;
      active.command({ type: "pursuit-policy", weights: pursuitWeights });
      active.pursuit.policyNote = null;
    } catch (error) {
      active.pursuit.policyNote = `${error.message}. Using the deterministic planner.`;
      pursuitWeights = null;
    } finally {
      active.pursuit.loadingPolicy = false;
    }
    if (world !== active) return;
    active.command({ type: "pursuit-run" });
    paused = false;
    settingsOpen(false);
    updateUI();
  },
  onRestart: () => {
    if (environment === "metro") {
      endCityPursuit();
      updateUI();
    } else if (world.pursuit) reset(world.config);
  },
  onOpenLab: () => {
    const level = pakoPanelOpen && world.config.cityVersion >= 5 ? grandCityChaseLevel : streetPursuitLevel;
    activate("lab");
    settingsOpen(true, true);
    $("metroPpoLab").open = true;
    $("metroPpoStage").value = `chase-level-${level}`;
    $("pakoTrainingSpeed").value = "fast";
    showLabPpoCheckpoint();
    $("pakoTrain").focus();
    $("pakoTrain").scrollIntoView({ block: "nearest" });
  },
  onExportTrace: () => {
    const run = world.pursuit;
    if (!run?.trace) return;
    if (run.pendingTrace) flushDecisionTrace(world, run);
    const url = URL.createObjectURL(new Blob([run.trace.toJSONL()], { type: "application/x-ndjson" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${run.trace.episodeId}.jsonl`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  onLevel: (level) => {
    if (environment === "metro") {
      if (pakoPanelOpen && world.config.cityVersion >= 5) grandCityChaseLevel = level;
      else streetPursuitLevel = level;
      updateUI();
    } else if (world.pursuit) reset({ ...world.config, pursuitLevel: level });
  },
  onStyle: (style) => {
    if (style !== "survival" && style !== "hunt" && !isGtaStyle(style)) return;
    streetPursuitStyle = style;
    if (!isGtaStyle(style)) streetPursuitLevel = Math.min(4, streetPursuitLevel);
    updateUI();
  },
  onUse: usePursuitPower,
  onSound: () => {
    pursuitAudio.muted = !pursuitAudio.muted;
    if (pursuitAudio.muted) pursuitAudio.quiet();
    else void pursuitAudio.unlock();
    updateUI();
  },
  onCase: (caseId) => {
    if (!world.pursuit?.packLab) throw new Error("Pursuit drills are only available in the Lab.");
    reset({ ...world.config, pursuitCase: caseId });
  },
});

function endCityPursuit() {
  cancelSurviveIntro();
  const run = world.pursuit;
  if (run?.phase !== "running" && !run?.reviewUntilTick) return;
  const stopping = run.trace && !run.pendingTrace ? startPursuitDecision(world, currentPursuitDecision(run)) : null;
  world.command({ type: "street-pursuit-stop" });
  if (run.trace) {
    if (run.pendingTrace) flushDecisionTrace(world, run);
    else run.trace.append(finishPursuitDecision(world, stopping));
  }
  touchPursuit.clear();
  reverseStopLatchUntilMs = 0;
  progressivePursuitSteer = 0;
  rememberPackPractice(world);
  lastInput = "";
}
for (const item of DISTRICT_CASES) {
  if (item.id === "ambient") continue;
  const option = document.createElement("option");
  option.value = item.id;
  option.textContent = item.label;
  $("districtCase").append(option);
}
function resetDistrict() {
  const previous = worlds.egypt;
  const replacement = new World({ ...world.config, districtCase: districtCaseId }, "egypt");
  replacement.command({ type: "visual-mode", mode: world.visualMode });
  views.get(previous)?.dispose();
  views.delete(previous);
  worlds.egypt = replacement;
  activate("egypt");
}
$("districtCase").onchange = (event) => {
  const previous = districtCaseId;
  districtCaseId = event.target.value;
  try {
    resetDistrict();
    $("settingsError").textContent = "";
  } catch (error) {
    districtCaseId = previous;
    event.target.value = previous;
    $("settingsError").textContent = error.message;
  }
};
$("districtResetBtn").onclick = () => {
  try {
    resetDistrict();
    $("settingsError").textContent = "";
  } catch (error) {
    $("settingsError").textContent = error.message;
  }
};
$("districtRunBtn").onclick = async () => {
  try {
    if (world.visualMode === "vision-first") {
      const started = await cameraAction("start");
      if (!started.ok) throw new Error(started.error);
      await new Promise((resolve, reject) => {
        const startedAt = performance.now(), expected = visualClient.streamId;
        const wait = () => {
          if (world.environment !== "egypt" || visualClient.streamId !== expected)
            reject(new Error("The encounter was replaced while starting its camera."));
          else if (visualClient.status.result?.streamId === expected) resolve();
          else if (performance.now() - startedAt > 15000)
            reject(new Error("A fresh camera observation is required before the encounter."));
          else setTimeout(wait, 50);
        };
        wait();
      });
    }
    world.command({ type: "district-run" });
    paused = false;
    settingsOpen(false);
    $("settingsError").textContent = "";
  } catch (error) {
    $("settingsError").textContent = error.message;
  }
};
$("districtMode").onchange = (event) => world.command({ type: "visual-mode", mode: event.target.value });
$("districtReturnBtn").onclick = () => activate(cityResumeEnvironment);
$("stressBtn").onclick = () => {
  const form = $("settingsForm");
  for (const [key, value] of Object.entries({
    traffic: Number(form.elements.traffic.max),
    pedestrians: Number(form.elements.pedestrians.max),
    chaos: 1,
  })) {
    form.elements[key].value = value;
    $(key + "Output").textContent = value;
  }
  try {
    reset({ ...Object.fromEntries(new FormData(form)),
      ...(environment === "egypt" ? { districtCase: districtCaseId } : {}) });
    $("settingsError").textContent = "";
  } catch (error) {
    $("settingsError").textContent = error.message;
  }
};
$("replayBtn").onclick = () => {
  let blob;
  try {
    blob = createReplayBlob(world.replay());
  } catch (error) {
    $("replayProgress").textContent = `Could not save replay: ${error.message}`;
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `ostorha-${world.config.seed}-${world.tick}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 500);
};
function cancelReplayLoad() {
  if (!replayLoad) return false;
  paused = replayLoad.wasPaused;
  replayLoad = null;
  $("replayProgress").textContent = "Replay import canceled.";
  return true;
}

$("replayFile").onchange = async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  event.target.value = "";
  const load = { wasPaused: replayLoad?.wasPaused ?? paused };
  replayLoad = load;
  paused = true;
  const progress = $("replayProgress");
  progress.textContent = "Reading replay...";
  let committing = false;
  try {
    const replay = await readReplayFile(file);
    if (replayLoad !== load) return;
    const sliceMs = 22;
    let deadline = performance.now() + sliceMs, previousPercent = -1;
    const steps = World.reconstruct(replay, () => performance.now() >= deadline);
    let result = steps.next();
    while (!result.done) {
      const percent = Math.floor((result.value.tick / replay.totalTicks) * 100);
      if (percent !== previousPercent) {
        progress.textContent = `Replaying: ${percent}%`;
        previousPercent = percent;
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (replayLoad !== load) return;
      deadline = performance.now() + sliceMs;
      result = steps.next();
    }
    const restored = result.value,
      previous = worlds[restored.environment];
    committing = true;
    replayLoad = null;
    views.get(previous)?.dispose();
    views.delete(previous);
    if (restored.environment === "metro") citySurviveRunCount = 0;
    worlds[restored.environment] = restored;
    activate(restored.environment);
    progress.textContent = "Replay restored from recorded commands.";
  } catch (error) {
    if (replayLoad === load || committing)
      progress.textContent = `Could not load replay: ${error.message}`;
  } finally {
    if (replayLoad === load || committing) {
      replayLoad = null;
      paused = load.wasPaused;
    }
  }
};
for (const button of document.querySelectorAll("[data-scenario]"))
  button.onclick = () =>
    world.command({ type: "scenario", kind: button.dataset.scenario });

async function trainingRequest(action) {
  try {
    const response = await fetch(`/api/training/${action}`, { method: "POST" });
    if (!response.ok && response.status !== 409)
      throw new Error(`HTTP ${response.status}`);
    await updateTrainingStatus();
  } catch (error) {
    $("trainingStatus").textContent =
      `Could not start training: ${error.message}`;
  }
}
async function updateTrainingStatus() {
  try {
    const response = await fetch("/api/training", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    $("downloadPolicy").hidden = !data.weightsReady;
    $("trainPolicyBtn").disabled = data.running;
    $("stopTrainingBtn").disabled = !data.running;
    if (data.running) {
      $("trainingStatus").textContent =
        `Training · ${data.episodes ?? 0} saved episodes. You can stop and resume.`;
    } else if (data.report) {
      const a = data.report.baseline,
        b = data.report.trained;
      $("trainingStatus").textContent =
        `${data.episodes} episodes · ${data.report.evaluationSeeds} unseen seeds: arrivals ${a.arrivals}/${data.report.evaluationSeeds} baseline vs ${b.arrivals}/${data.report.evaluationSeeds} trained · mean time ${a.seconds.toFixed(1)} s vs ${b.seconds.toFixed(1)} s · interventions ${a.interventions.toFixed(1)} vs ${b.interventions.toFixed(1)}. Policy stays off until applied.`;
    } else {
      $("trainingStatus").textContent = data.episodes
        ? `${data.episodes} saved episodes. Train to resume and compare.`
        : "No weights saved yet.";
    }
  } catch (error) {
    $("trainingStatus").textContent =
      `Training service unavailable: ${error.message}`;
  }
}
$("trainPolicyBtn").onclick = () => trainingRequest("start");
$("stopTrainingBtn").onclick = () => trainingRequest("stop");
$("applyPolicyBtn").onclick = async () => {
  if (useLearnedPolicy) {
    useLearnedPolicy = false;
    world.command({ type: "policy", weights: null });
    $("applyPolicyBtn").textContent = "Apply weights";
    return;
  }
  try {
    const response = await fetch("/output/policy-lab.json", {
      cache: "no-store",
    });
    if (!response.ok) throw new Error("No saved weights");
    learnedPolicy = await response.json();
    world.command({ type: "policy", weights: learnedPolicy });
    useLearnedPolicy = true;
    $("applyPolicyBtn").textContent = "Disable policy";
  } catch (error) {
    $("trainingStatus").textContent =
      `Could not load weights: ${error.message}`;
  }
};
updateTrainingStatus();
setInterval(updateTrainingStatus, 2500);

function stepInspectionSteering(delta) {
  if (!isInspection() || Math.abs(world.player.speed ?? 0) > 1e-6 || isEditing(document.activeElement) || focusedPersonId) {
    wasInspectionSteering = false;
    inspectionSteerRad = 0;
    inspectionPreviewActor = null;
    return;
  }
  const steerDir = Number(keys.has("KeyA") || keys.has("ArrowLeft")) -
    Number(keys.has("KeyD") || keys.has("ArrowRight"));
  if (steerDir === 0 && (!wasInspectionSteering || Math.abs(inspectionSteerRad) <= 1e-5)) {
    wasInspectionSteering = false;
    return;
  }
  wasInspectionSteering = steerDir !== 0 || Math.abs(inspectionSteerRad) > 1e-5;
  const dt = Math.min(Math.max(delta || 1 / 60, 1 / 240), 0.05);
  const maxSteer = world.player.spec?.maxSteer ?? VEHICLE.maxSteer;
  const steerRate = Math.max(1.4, world.player.spec?.steerRate ?? 1.8);
  const targetSteer = steerDir * maxSteer;
  const currentSteer = inspectionSteerRad;
  const maxStep = steerRate * dt;
  const nextSteer = Math.abs(targetSteer - currentSteer) <= maxStep
    ? targetSteer
    : currentSteer + Math.sign(targetSteer - currentSteer) * maxStep;
  const prevPose = inspectionPreviewActor ?? { ...world.player };
  inspectionSteerRad = nextSteer;
  const nextPreview = { ...world.player, steer: nextSteer };
  nextPreview.vehicle = advanceVehicleState(
    prevPose,
    nextPreview,
    { targetSpeed: 0, steer: nextSteer },
    dt,
    { tick: world.tick, surface: world.player.vehicle?.surface ?? null },
  );
  nextPreview.previous = null;
  inspectionPreviewActor = nextPreview;
  updateUI();
}

function input() {
  const editing = isEditing(document.activeElement) || isInspection() || Boolean(focusedPersonId),
    pressed = (code) => !editing && (keys.has(code) ||
      (touchPursuit.size && [...touchPursuit.values()].includes(code)));
  // With the car facing +Z, the driving cameras' screen right is -X.
  // Keep the plant and recorded actions unchanged; map keys at the boundary.
  const cameraSteer = Number(pressed("KeyA") || pressed("ArrowLeft")) -
    Number(pressed("KeyD") || pressed("ArrowRight"));
  const nitroHeld = touchNitroActive || pressed("ShiftLeft") || pressed("ShiftRight") || pressed("KeyN");
  const chaosManualPressed = ["KeyW", "KeyA", "KeyS", "KeyD", "ArrowUp", "ArrowLeft", "ArrowDown", "ArrowRight", "Space"].some(pressed);
  if (world.streetChaos?.active) {
    if (chaosManualPressed && world.streetChaos.driverMode !== "manual") setCairoChaosDriver("manual");
    else if (!chaosManualPressed && world.streetChaos.driverMode !== "manual") return;
  }
  if (world.pursuit?.reviewUntilTick) {
    progressivePursuitSteer = 0;
    return;
  }
  if (isPursuing()) {
    if (paused) {
      progressivePursuitSteer = 0;
      return;
    }
    const frozen = world.pursuit.frozenDriver;
    if (frozen && frozen.status !== "manual") {
      progressivePursuitSteer = 0;
      if (!chaosManualPressed) return;
      takeDispatchControl();
    }
    if (chaosManualPressed && world.mode === "auto") world.command({ type: "mode", mode: "manual" });
    if (world.mode !== "manual") {
      progressivePursuitSteer = 0;
      return;
    }
    progressivePursuitSteer = stepProgressivePursuitSteer(
      progressivePursuitSteer,
      cameraSteer,
      world.player.speed ?? 0,
      STEP,
    );
    const pursuitSteer = Number(progressivePursuitSteer.toFixed(4));
    const forward = pressed("KeyW") || pressed("ArrowUp");
    const reverse = pressed("KeyS") || pressed("ArrowDown");
    const brakeHeld = pressed("Space");
    const nowMs = performance.now();
    const signedSpeed = world.player.signedSpeed ?? world.player.speed ?? 0;
    let action;
    if (brakeHeld || (forward && reverse)) {
      if (forward && reverse && signedSpeed > 0.35) {
        reverseStopLatchUntilMs = nowMs + 200;
      } else if (brakeHeld) {
        reverseStopLatchUntilMs = 0;
      }
      action = { steer: pursuitSteer, throttle: 0, brake: 1, gear: 1, nitro: 0 };
    } else if (reverse) {
      if (signedSpeed > 0.35) {
        reverseStopLatchUntilMs = nowMs + 200;
        action = { steer: pursuitSteer, throttle: 0, brake: 1, gear: 1, nitro: 0 };
      } else if (nowMs < reverseStopLatchUntilMs) {
        action = { steer: pursuitSteer, throttle: 0, brake: 1, gear: 1, nitro: 0 };
      } else {
        reverseStopLatchUntilMs = 0;
        action = { steer: pursuitSteer, throttle: 1, brake: 0, gear: -1, nitro: 0 };
      }
    } else if (forward || nitroHeld) {
      reverseStopLatchUntilMs = 0;
      const nitro = nitroHeld && (world.player.nitroCharge ?? 1) > 0.02 ? 1 : 0;
      action = {
        steer: pursuitSteer,
        throttle: 1,
        brake: 0,
        gear: 1,
        nitro,
      };
    } else {
      reverseStopLatchUntilMs = 0;
      action = { steer: pursuitSteer, throttle: 0, brake: 0, gear: 1, nitro: 0 };
    }
    const command = { type: "pursuit-drive", action };
    const signature = JSON.stringify(command);
    if (signature !== lastInput) {
      world.command(command);
      lastInput = signature;
    }
    return;
  }
  progressivePursuitSteer = 0;
  const brakeHeld = pressed("Space");
  if (environment === "vision") {
    if (brakeHeld && !world.visionLab.error) {
      pendingVisionRun = false;
      world.command({ type: "stop" });
    }
    return;
  }
  const forward = pressed("KeyW") || pressed("ArrowUp");
  const reverse = pressed("KeyS") || pressed("ArrowDown");
  const manualSteer = cameraSteer * (world.player.spec?.maxSteer ?? VEHICLE.maxSteer);
  const nowMs = performance.now();
  const currentSpeed = world.player.signedSpeed ?? world.player.speed ?? 0;
  let command;
  if ((forward && reverse) || brakeHeld) {
    if (forward && reverse && currentSpeed > 0.3) {
      reverseStopLatchUntilMs = nowMs + 200;
    } else if (brakeHeld) {
      reverseStopLatchUntilMs = 0;
    }
    command = { type: "drive", targetSpeed: 0, steer: manualSteer, brakeHeld: true };
  } else if (reverse) {
    if (currentSpeed > 0.3) {
      reverseStopLatchUntilMs = nowMs + 200;
      command = { type: "drive", targetSpeed: 0, steer: manualSteer, brakeHeld: true };
    } else if (nowMs < reverseStopLatchUntilMs) {
      command = { type: "drive", targetSpeed: 0, steer: manualSteer, brakeHeld: true };
    } else {
      reverseStopLatchUntilMs = 0;
      const revSpeed = -(world.player.spec?.liveManualReverseSpeed ?? world.player.spec?.reverseSpeed ?? VEHICLE.reverseSpeed);
      command = { type: "drive", targetSpeed: revSpeed, steer: manualSteer };
    }
  } else if (forward) {
    reverseStopLatchUntilMs = 0;
    const nitro = nitroHeld && (world.player.nitroCharge ?? 1) > 0.02;
    const nitroLimits = nitro ? nitroBoostLimits(world.player) : null;
    const forwardSpeed = world.player.maxSpeed * (nitro ? nitroLimits.maxSpeed / Math.max(1e-6, world.player.maxSpeed) : 1);
    command = {
      type: "drive",
      targetSpeed: forwardSpeed,
      steer: manualSteer,
      ...(nitro ? { nitro: 1 } : {}),
    };
  } else {
    reverseStopLatchUntilMs = 0;
    command = { type: "drive", targetSpeed: 0, steer: manualSteer, coasting: true };
  }
  const signature = JSON.stringify(command);
  const coPilotBusy =
    getSequentialCoPilotDiagnostics(world)?.active === true ||
    getLiveEmergencyDiagnostics(world)?.active === true;
  const manualTakeoverPressed = ["KeyW", "KeyA", "KeyS", "KeyD", "ArrowUp", "ArrowLeft", "ArrowDown", "ArrowRight", "Space"].some(pressed);
  if (signature !== lastInput && (!coPilotBusy || manualTakeoverPressed)) {
    world.command(command);
    lastInput = signature;
  }
  if (manualTakeoverPressed && world.mode === "auto")
    world.command({ type: "mode", mode: "manual" });
}
const streetEncounterLabels = {
  "curb-pickup": "Taxi or microbus pickup",
  "traffic-wave": "Stop-and-go traffic",
  "side-street-tuktuk": "Tuk-tuk at a side street",
  "curb-crossing": "Pedestrian crossing",
  roadworks: "Street maintenance",
};
const reasons = {
  ready: "Ready",
  driving: "Road clear",
  idle: "Stopped",
  reversing: "Reversing",
  coasting: "Coasting",
  braking: "Braking",
  yielding: "Maintaining clearance",
  junction: "Waiting at junction",
  "red-light": "Red light",
  occupied: "Safety brake",
  "pedestrian-aeb": "Pedestrian emergency brake",
  "road-boundary": "Road boundary",
  "evasive-shift": "Steering around obstacle",
  "accident-bypass": "Bypassing street incident",
  "defensive-yield": "Yielding to cut-in traffic",
  "district-road-limit": "Cruising within street limit",
  "district-following": "Following traffic ahead",
  "district-merge": "Merging at intersection",
  "curb-speed-limit": "Riding clear curb safely",
  contact: "Recovering from contact",
  "vehicle-contact": "Contact — steer or reverse clear",
  "stopped-obstacle": "Stopped for obstacle",
  "camera-evidence-mismatch": "Starting local camera detector",
  "visual-prediction": "Visual forecast: braking for a crossing trajectory",
  "observed-approach-slow": "Camera: slowing before a crossing",
  "observed-approach-caution": "Approaching detected obstacle",
  "observed-vehicle-view-caution": "Slowing for vehicle ahead",
  "observed-corridor-occupancy-slow": "Slowing for occupied lane",
  "observed-person-crossing-conflict": "Camera: braking for a crossing",
  "observed-motion-crossing-conflict": "Camera: braking for a crossing",
  "awaiting-visual-clearance": "Waiting for clear camera view",
  "committed-visual-stop": "Holding for camera hazard",
  "camera-cap-release": "Accelerating as view clears",
  "camera-evidence-hold": "Checking camera corridor",
  "camera-geometry-unsupported": "Slowing over ramp crest",
  "camera-and-mapped-caution": "Slowing for road & camera caution",
  "camera-evidence-unavailable": "Waiting for a fresh camera frame",
  "camera-support-stale": "Camera evidence too old",
  "camera-recovering": "Camera recovering",
  "awaiting-fresh-visual-clearance": "Waiting to see the crossing clear",
  "copilot-stage1-evade": "Decision Co-Pilot [1/3]: Fast lateral evade (rear guard)",
  "copilot-stage2-stabilize": "Decision Co-Pilot [2/3]: Counter-steer & capture lane",
  "copilot-stage3-deescalate": "Decision Co-Pilot [3/3]: Calm slowdown in safe lane",
  "conventional-aeb-stop": "Conventional AEB: Panic stop",
  "no-route": "No legal route",
  arrived: "Arrived",
};
function formatSafetyReason(rawReason) {
  if (typeof rawReason !== "string" || !rawReason.trim() || rawReason === "undefined") {
    return "Ready";
  }
  const baseKey = rawReason.split(":")[0].trim();
  if (Object.hasOwn(reasons, rawReason)) return reasons[rawReason];
  if (Object.hasOwn(reasons, baseKey)) return reasons[baseKey];
  const words = baseKey.replace(/[-_]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Ready";
}
function setText(el, val) {
  if (!el) return;
  const str = String(val ?? "");
  if (el.textContent !== str) el.textContent = str;
}
function setAttr(el, name, val) {
  if (!el) return;
  const str = String(val ?? "");
  if (el.getAttribute(name) !== str) el.setAttribute(name, str);
}
function setHidden(el, hidden) {
  if (!el) return;
  const next = Boolean(hidden);
  if (el.hidden !== next) el.hidden = next;
}
function updateUI() {
  const drivingPursuit = world.pursuit?.phase === "running" ? world.pursuit : null;
  const dispatchDriving = drivingPursuit?.gta?.config.ruleset === "dispatch-v1";
  const cairoState = currentCairoChaosState();
  const cairoManual = cairoState?.active && cairoState.driverMode === "manual";
  const touchDriving = (drivingPursuit?.survival || dispatchDriving || cairoManual) &&
    world.mode === "manual" && !graphicsSuspended && !paused && !isInspection() && !focusedPersonId;
  const pursuitTouch = $("pursuitTouch");
  setHidden(pursuitTouch, !touchDriving);
  const touchLabel = cairoManual ? "Cairo Traffic driving controls"
    : dispatchDriving ? "Pursuit driving controls" : "Arcade steering";
  setAttr(pursuitTouch, "aria-label", touchLabel);
  const hideTouchThrottle = !(dispatchDriving || cairoManual);
  setHidden($("pursuitTouchReverse"), hideTouchThrottle);
  setHidden($("pursuitTouchThrottle"), hideTouchThrottle);
  setHidden($("touchNitro"), !dispatchDriving);
  if (!touchDriving) {
    touchPursuit.clear();
    touchNitroActive = false;
  }
  saveVisionComparison();
  if (pursuitPreview && pursuitPreview.run !== activeCinematic()) pursuitPreview = null;
  updatePreview();
  setText($("pauseBtn"), paused ? "Resume" : "Pause");
  setAttr($("pauseBtn"), "aria-pressed", String(paused));
  cairoChaosHud?.update(cairoState ? {
    ...cairoState,
    egoSpeedMps: world.player.speed,
    egoReason: world.player.reason,
  } : null);
  setAttr($("chaosDriverBtn"), "data-chaos-driver", cairoState?.driverMode === "manual" ? "auto" : "manual");
  document.body.classList.toggle("cairo-active", Boolean(cairoState?.active));
  document.body.classList.toggle("chase-active", isPursuing());
  const phoneDisabled = environment === "vehicle" || environment === "vision" || environment === "pursuit" || isPursuing();
  if ($("phoneToggleBtn") && $("phoneToggleBtn").disabled !== phoneDisabled) {
    $("phoneToggleBtn").disabled = phoneDisabled;
  }
  if (isPursuing() && !$("inGamePhone").hidden) {
    setHidden($("inGamePhone"), true);
    setAttr($("phoneToggleBtn"), "aria-expanded", "false");
  }
  setHidden($("cairoChaosBtn"), environment !== "metro");
  setText($("speedVal"), Math.round(Math.abs(world.player.speed) * 3.6));
  syncVehicleSpeedUi();
  const signedPlayerSpeed = world.player.signedSpeed ?? world.player.speed ?? 0;
  const rawGear = world.player.vehicle?.controls?.gear;
  const gearLabel = rawGear === "D" || rawGear === "N" || rawGear === "R"
    ? rawGear
    : rawGear === -1
      ? "R"
      : rawGear === 1
        ? (signedPlayerSpeed > 0.05 ? "D" : "N")
        : signedPlayerSpeed < -0.05
          ? "R"
          : (world.player.speed ?? 0) > 0.05
            ? "D"
            : "N";
  const gearBadge = $("gearBadge");
  if (gearBadge) {
    setText(gearBadge, gearLabel);
    if (gearBadge.dataset.gear !== gearLabel) gearBadge.dataset.gear = gearLabel;
  }
  const frozen = drivingPursuit?.frozenDriver;
  const canResumeRl = Boolean(
    drivingPursuit &&
    ((frozen?.status === "manual" && (frozen.savedPolicy || dispatchCheckpoint?.policy)) ||
      (!frozen && drivingPursuit.cityChase && dispatchCheckpoint?.policy)),
  );
  const selfDriveDisabled = Boolean(world.player.curbSupportId);
  if ($("selfDrivingBtn") && $("selfDrivingBtn").disabled !== selfDriveDisabled) {
    $("selfDrivingBtn").disabled = selfDriveDisabled;
  }
  setText($("aiToggleBtn"), frozen?.status === "active" ? "RL AI · Take over"
    : canResumeRl ? "Manual drive · RL AI"
    : frozen?.status === "fault" ? "RL AI stopped · Take over"
    : frozen?.status === "waiting-for-scan" ? "RL AI · Waiting for scan"
    : world.mode === "auto" ? "Autonomous drive" : "Manual drive");
  setAttr($("aiToggleBtn"), "aria-pressed", String(frozen ? frozen.status === "active" : world.mode === "auto"));
  setText($("drivingHelp"), frozen
    ? "W A S D drive · Shift nitro · L day/night · G +20 people · V exterior cam · C cycle cams · I takes over"
    : "W A S D drive · Shift nitro · Space brake · L day/night · G +20 people · V exterior cam · C cycle cams · I auto");
  if ($("chaseCamBtn")) {
    setText($("chaseCamBtn"), chaseCameraStyle === "chasing" ? "Chasing cam" : "Behind car");
    setAttr($("chaseCamBtn"), "aria-pressed", String(chaseCameraStyle === "chasing"));
  }
  setHidden($("reset360CamBtn"), !directorCameras.orbit.userActive);
  const coldBootVisionStarting = Boolean(
    environment === "metro" &&
    !isPursuing() &&
    !world.streetChaos?.active &&
    world.mode === "auto" &&
    cityDriver === "vision-first" &&
    (cameraStartup || (visualClient?.enabled && visualClient.status?.status !== "ready")) &&
    ["camera-evidence-unavailable", "driving", "ready", "district-road-limit"].includes(world.player.reason),
  );
  const resolvedSafetyReason =
    signedPlayerSpeed < -0.05 && ["driving", "ready"].includes(world.player.reason)
      ? "Reversing"
      : formatSafetyReason(world.player.reason);
  const curbGuardNoticeActive =
    performance.now() < curbGuardNoticeUntilMs &&
    Boolean(world.player.curbSupportId) &&
    world.mode !== "auto" &&
    !isPursuing();
  setText($("safetyStatus"), graphicsSuspended ? "Graphics lost · waiting for restoration"
    : paused
    ? "Simulation paused"
    : curbGuardNoticeActive
    ? "Steer back onto the road before Self Driving"
    : frozen?.status === "fault" ? `PPO stopped: ${frozen.error} · Take over with I`
    : frozen?.status === "waiting-for-scan" ? "Braking while waiting for a fresh pursuit scan"
    : frozen?.status === "active" && frozen.cameraBrake ? "Camera forecast: braking for a person"
    : world.destination && !world.player.path.length &&
        !(environment === "metro" && world.pursuit?.resumeTrip && !world.pursuit.tripResumed)
      ? "Destination reached"
      : coldBootVisionStarting
        ? "Starting local camera detector…"
        : resolvedSafetyReason);
  const controlBasis = frozen?.status === "active" ? "Frozen PPO"
    : isPursuing() ? world.mode === "auto" ? "Virtual ranging" : "Manual" : "Control";
  const cameraControlReason = isPursuing() && world.player.reason === "driving" ? "Driving" :
    resolvedSafetyReason;
  setText($("cameraDecision"),
    `${controlBasis}: ${cameraControlReason}${world.player.blockedBy ? ` · ${world.player.blockedBy}` : ""}`);
  setText($("tripLabel"), world.destination
    ? `${world.destination.name ?? "Destination"} · ${world.player.path.length ? "En route" : "Arrived"}`
    : "Choose a destination on the phone");
  setText($("diagnostics"),
    `Seed: ${world.config.seed} · Tick ${world.tick} | ${world.capacity.traffic} vehicles / ${world.capacity.pedestrians} pedestrians | ${Math.round(world.metrics.distance)} m | Safety interventions: ${world.metrics.interventions} | Player wait: ${world.metrics.waitSeconds.toFixed(1)} s`);
  setText($("scenarioStatus"), world.scenario
    ? `${{ crossing: "Pedestrian crossing", "side-traffic": "Side street tuk-tuk", barrier: "Road barrier" }[world.scenario.kind]} · ${world.scenario.applied ? "Active" : "Deferred: no free space"}`
    : "Seeded scenarios run on a replayable schedule");
  const encounter = world.cityEncounters?.events.findLast(event => event.phase === "applied");
  setHidden($("cityDriverSettings"), !hasCityCameraDriver(world));
  if ($("cityDriver") && $("cityDriver").value !== cityDriver) $("cityDriver").value = cityDriver;
  if (hasCityCameraDriver(world)) setText($("cityDriverStatus"),
    cityDriver === "sensors-only" ? "Camera does not control speed in this comparison." :
    cityCameraError ? `${cityCameraError} Retry from Camera, or use Sensors only.` :
    cameraStartup ? "Starting the local detector. The car waits for fresh frames." :
    "The local detector starts when you choose a destination or switch to autopilot.");
  setHidden($("streetEncounterStatus"), environment !== "metro");
  setText($("streetEncounterStatus"), world.config.chaos === 0
    ? "Scheduled street events are off."
    : encounter ? `Latest: ${streetEncounterLabels[encounter.kind]} · ${world.metrics.scenarios} street events so far.`
    : "Street events vary with the seed, traffic and location.");
  setText($("graphicsAdapter"), graphicsAdapter ?? "Adapter not reported by this browser");
  setText($("loadingStatus"), view.status.failed.length
    ? `${view.status.failed.length} models failed to load · fallback shapes shown`
    : `${environment === "lab" ? "Test lab" : "City"} · ${world.config.seed} · ${world.capacity.traffic} vehicles · ${world.capacity.pedestrians} pedestrians`);
  inspector.update(world, perceptionOverlay.latest, {
    checkpointAvailable: Boolean(dispatchCheckpoint),
    decisionEnsemble: tacticalDecisionEnsemble,
  });
  const emergencyDiag = updateEmergencyHud();
  syncHudShell(emergencyDiag);
  updateNeuralNetworkPanel();
  vehiclePanel?.update({
    world,
    actor: isInspection() && inspectionPreviewActor ? inspectionPreviewActor : world.player,
    rig: view.playerRig,
    mode: cameraMode, cutaway, sensors: sensorView, sensorCamera,
  });
  const switchCarBtn = $("switchCarBtn");
  if (switchCarBtn) {
    const inMetro = environment === "metro";
    const targetWorld = inMetro ? world : worlds.metro;
    const isMicrobus = targetWorld?.player?.vehicleModel === KING_LONG_MICROBUS_ID;
    const chaseActive = inMetro && (world.pursuit?.phase === "running" || Boolean(world.pursuit?.reviewUntilTick));
    setText(switchCarBtn, isMicrobus ? "Switch car · SUV" : "Switch car · Microbus");
    if (switchCarBtn.disabled !== chaseActive) switchCarBtn.disabled = chaseActive;
    const nextSwitchTitle = chaseActive
      ? "End Chase before switching vehicle"
      : !inMetro
        ? "Return to City and switch vehicle"
        : isMicrobus
          ? "Switch from King Long microbus to Jetour T2 SUV"
          : "Switch from Jetour T2 SUV to King Long microbus";
    if (switchCarBtn.title !== nextSwitchTitle) switchCarBtn.title = nextSwitchTitle;
  }
  visionPanel?.update({
    world, vision: world.visualState,
    availability: visualClient?.status ?? { available: false, status: "disabled" },
    mode: visionMode, caseId: visionCaseId,
    running: world.visionLab?.phase === "running" || pendingVisionRun,
    comparison: visionComparisons.get(visionComparisonKey(visionCaseId)) ?? null,
  });
  if (cameraScreenVisible && visualClient) updateCameraScreen();
  const peoplePanelOpen = $("peoplePanel") && !$("peoplePanel").hidden;
  if (peoplePanelOpen || focusedPersonId) {
    const people = world.actors.filter((actor) => actor.type === "pedestrian")
      .sort((a, b) => Math.hypot(a.x - world.player.x, a.z - world.player.z)
        - Math.hypot(b.x - world.player.x, b.z - world.player.z) || a.id.localeCompare(b.id));
    if (!people.some((person) => person.id === selectedPersonId)) selectedPersonId = people[0]?.id ?? null;
    if (focusedPersonId && !people.some((person) => person.id === focusedPersonId)) setCarView("chase");
    peoplePanel?.update({
      environment, people, selectedId: selectedPersonId,
      focused: Boolean(focusedPersonId), paused,
    });
  }
  if (environment === "vision")
    setText($("loadingStatus"), world.visionLab.error
      ?? `Visual prediction · ${world.visionLab.phase} · live camera pixels`);
  setText($("cameraLabel")?.firstChild, sensorCamera === "rear" ? "Rear camera " : "Front camera ");
  const driveSenseCaption = $("driveSenseCameraCaption") ?? document.querySelector("#driveSense .drive-sense-views figure:nth-child(2) figcaption");
  if (driveSenseCaption) {
    setText(driveSenseCaption, sensorCamera === "rear" ? "Rear camera" : "Front camera");
  }
  if (environment === "metro") {
    const roadReading = onRoadLimit(world, world.player);
    const { roadId, width } = roadReading;
    const result = world.pursuit;
    const pako = result?.phase === "running" ? result.cityChase === true || result.pako === true : pakoPanelOpen;
    const gta = result?.phase === "running" ? result.variant === "gta" : pako || isGtaStyle(streetPursuitStyle);
    if (result && result.phase !== "running") rememberPackPractice(world);
    const dispatch = result?.phase === "running" && usesRushPace(result.variant);
    const limit = dispatch ? rushRoadLimit(roadReading) : roadReading.limit;
    const road = world.drivingRoads.find(entry => entry.id === roadId);
    const roadIdentity = resolveCairoRoad(roadId);
    const districtInfo = resolveCairoDistrict(world.player.x, world.player.z);
    const street = road?.zone === "avenue" ? "Avenue" : width > 0 && width <= 3.8 ? "Alley" : "Neighborhood";
    const pace = Number.isFinite(limit) ? ` · limit ${Math.round(Math.min(limit, world.player.maxSpeed) * 3.6)} km/h` : "";
    let livePeopleCount = world._cachedPedestrianCount;
    if (livePeopleCount === undefined || world._cachedPedestrianActorsLen !== world.actors.length) {
      livePeopleCount = 0;
      for (let i = 0; i < world.actors.length; i++) {
        if (world.actors[i].type === "pedestrian") livePeopleCount++;
      }
      world._cachedPedestrianCount = livePeopleCount;
      world._cachedPedestrianActorsLen = world.actors.length;
    }
    const streetNameAr = roadIdentity?.nameAr ?? districtInfo.shortAr;
    setHidden($("districtHudBadge"), false);
    setText($("districtHudAr"), `${districtInfo.shortAr} · ${streetNameAr}`);
    setText($("districtHudEn"), `${districtInfo.shortEn}${roadIdentity?.nameEn ? ` · ${roadIdentity.nameEn}` : ""}`);
    setText($("loadingStatus"), `${districtInfo.shortEn} · ${street}${pace} · ${world.capacity.traffic} vehicles · ${livePeopleCount} people`);
    setText($("mapLabel"), isPursuing()
      ? `${districtInfo.shortAr} · مطاردة`
      : `${districtInfo.shortAr} · ${roadIdentity?.nameAr ?? streetNameAr}`);
    if (isPursuing())
      setText($("tripLabel"), world.pursuit.route
        ? `Pursuit · ${world.pursuit.route.id.replace(/^metro-exit-/, "").replaceAll("-", " ")}`
        : world.pursuit.survive ? `${world.pursuit.survive.brokenOut ? "AI Survive · Broke out" : "AI Survive · Encircled"}${world.pursuit.frozenDriver?.status === "active" && world.pursuit.frozenDriver.tacticalMode ? ` · ${formatTacticalMode(world.pursuit.frozenDriver.tacticalMode)}` : ""}`
        : world.pursuit.crazy ? "Crazy Mode · live City streets"
        : world.pursuit.cityChase ? "Chase · live City streets"
        : world.pursuit.gta?.config.ruleset === "dispatch-v1" ? "Metro Dispatch · live City streets"
        : world.pursuit.gta ? "GTA Chase · live City streets"
        : world.pursuit.survival ? "Pursuit · live City streets" : "Pursuit · checking exits");
    else if (world.destination && !world.player.path.length && world.pursuit?.resumeTrip && !world.pursuit.tripResumed)
      setText($("tripLabel"), "Trip paused · choose a destination");
    setHidden($("pursuitPanelHost"), !streetPursuitOpen);
    const rushCity = (world.config.cityVersion ?? 0) >= 4;
    const selectedLevel = pako && world.config.cityVersion >= 5 ? grandCityChaseLevel : streetPursuitLevel;
    const metroSnapshot = result && (!pako || result.cityChase || result.pako) ? pursuitSnapshot(world) : null;
    const metroPatrolStatus = dispatch || result?.reviewUntilTick || result?.gta ? packPatrolStatus(result) : null;
    pursuitStrobe.update(metroSnapshot ? { ...metroSnapshot, patrolStatus: metroPatrolStatus } : null);
    const chaseWorldState = metroSnapshot
      ? {
          ...metroSnapshot,
          patrolStatus: metroPatrolStatus,
          paused,
          player: world.player,
          nitroCharge: world.player.nitroCharge,
          nitroActive: world.player.nitroActive,
          nitroSuppressedByPedestrian: world.player.nitroSuppressedByPedestrian,
          crowdAheadCount: world.crowdAheadCount ?? 0,
        }
      : {
          phase: "ready",
          player: world.player,
          nitroCharge: world.player.nitroCharge,
          nitroActive: world.player.nitroActive,
          nitroSuppressedByPedestrian: world.player.nitroSuppressedByPedestrian,
          crowdAheadCount: world.crowdAheadCount ?? 0,
        };
    pursuitPanel.update(streetPursuitOpen ? {
      ...(metroSnapshot ?? { phase: "ready", metrics: {} }),
      street: true, mode: world.mode, paused,
      cinematic: Boolean(result?.response) || (!result && rushCity),
      arcade: rushCity,
      cityPursuitStyle: rushCity ? streetPursuitStyle : null,
      pako, pakoAvailable: Boolean(approvedPakoPolicy()), pakoBestS,
      pakoDriverMode, chaseCameraStyle, customCheckpoint, ppoSummary: formatPpoSummary(dispatchCheckpoint?.policy),
      cityPackPressureAvailable: world.config.cityVersion >= 5 && selectedLevel >= 3,
      crazyAvailable: pako && Boolean(world.config.densityProfile),
      surviveAvailable: pako && Boolean(world.config.densityProfile),
      microbus: world.player.vehicleModel === KING_LONG_MICROBUS_ID,
      checkpointStatus, checkpointReady: dispatchCheckpoint !== null,
      surface: world.player?.vehicle?.surface ?? null,
      frozenDriver: result?.frozenDriver,
      trace: result?.trace,
      bestSurvivalS, soundMuted: pursuitAudio.muted, soundError: pursuitAudio.error,
      pack: !gta && rushCity && (!dispatch || isPackPursuit(result.variant)),
      labPolicyAvailable: Boolean(labPackCheckpoint),
      speedMps: world.player.speed,
      nitroCharge: world.player.nitroCharge,
      nitroActive: world.player.nitroActive,
      nitroSuppressedByPedestrian: world.player.nitroSuppressedByPedestrian,
      crowdAheadCount: world.crowdAheadCount ?? 0,
      dispatchWaves: rushCity,
      patrolStatus: metroPatrolStatus,
      appliedSpeedMps: world.player.districtSources?.finalMps,
      appliedSource: world.player.districtSources?.appliedSource,
      level: result?.phase === "running" ? result.level : selectedLevel,
    } : null, chaseWorldState);
  } else if (environment === SURVIVE_PREVIEW) {
    const { pursuit: run } = world, { survive } = run;
    const rawTactical = run.frozenDriver?.status === "active" ? run.frozenDriver.tacticalMode : null;
    const tacticalText = rawTactical ? formatTacticalMode(rawTactical)
      : run.frozenDriver?.status === "manual" ? "Manual drive" : "";
    const outcome = run.frozenDriver?.status === "fault" ? run.frozenDriver.error
      : survive.brokenOut ? `Breakout in ${survive.breakoutTimeS.toFixed(1)} s`
      : run.phase === "running" ? `${survive.initialEncirclers} surrounding vehicles` : run.phase;
    $("tripLabel").textContent = `AI Survive preview · ${outcome}${tacticalText ? ` · ${tacticalText}` : ""}`;
    const livePeopleCount = world.actors.reduce((sum, actor) => sum + (actor.type === "pedestrian" ? 1 : 0), 0);
    $("loadingStatus").textContent = `Seed ${survive.seed} · ${Math.round(survive.maxDisplacementM)} / ${survive.pocketRadiusM} m${rawTactical ? ` · ${rawTactical}` : run.frozenDriver?.status === "manual" ? " · MANUAL" : ""} · ${livePeopleCount} people`;
    const surviveSnapshot = pursuitSnapshot(world);
    const survivePatrolStatus = packPatrolStatus(run);
    pursuitStrobe.update(surviveSnapshot ? { ...surviveSnapshot, patrolStatus: survivePatrolStatus } : null);
    pursuitPanel.update(null, surviveSnapshot ? {
      ...surviveSnapshot,
      patrolStatus: survivePatrolStatus,
      paused,
      player: world.player,
      nitroCharge: world.player.nitroCharge,
      nitroActive: world.player.nitroActive,
      nitroSuppressedByPedestrian: world.player.nitroSuppressedByPedestrian,
      crowdAheadCount: world.crowdAheadCount ?? 0,
    } : null);
  } else if (world.district) {
    const state = world.districtCase;
    $("loadingStatus").textContent = state && state.id !== "ambient"
      ? `Isolated district encounter · ${state.id} · ${state.phase} · ${world.capacity.traffic} traffic / ${world.capacity.pedestrians} people`
      : `Egyptian district · ${world.config.seed} · ${world.capacity.traffic} traffic / ${world.capacity.pedestrians} people`;
    const source = world.player.districtSources;
    $("districtStatus").textContent = state?.error ?? (
      world.mode === "auto" && world.visualMode === "vision-first" && !visualClient.enabled
      ? "Camera unavailable. Open Camera and Start detector for predictive driving; map caution is not vision."
      : source
      ? `Applied: ${source.appliedSource} · ${source.finalMps.toFixed(2)} m/s. Camera and static-map caution are separate.`
      : "Choose a destination or an isolated encounter. Camera inference starts only by an explicit action.");
    $("districtRunBtn").disabled = !state || state.id === "ambient" || state.phase !== "ready";
  }
  if (environment === "vehicle") {
    $("loadingStatus").textContent = view.status.failed.length
      ? "Car model failed to load. Reload the page to retry."
      : `Vehicle test bay · ${world.vehicleTest?.phase ?? "ready"} · isolated contact fixture`;
    $("scenarioStatus").textContent = "Vehicle-only fixture. Normal city safety remains unchanged.";
  }
  if (environment === "pursuit") {
    $("tripLabel").textContent = world.pursuit.route?.id
      ? `Exit ${world.pursuit.route.id}` : "Pursuit";
    $("loadingStatus").textContent = world.pursuit.policyNote ??
      `Pursuit · ${world.config.seed} · level ${world.pursuit.level}`;
    const packLab = world.pursuit.packLab;
    const snap = pursuitSnapshot(world);
    const patrolStatus = packLab ? packPatrolStatus(world.pursuit) : null;
    pursuitStrobe.update({ ...snap, patrolStatus });
    pursuitPanel.update({ ...snap, mode: world.mode, paused,
      ...(packLab ? { cinematic: true, arcade: true, cases: PACK_DRILLS,
        speedMps: world.player.speed, patrolStatus } : {}) });
  } else if (environment !== "metro" && environment !== SURVIVE_PREVIEW) {
    pursuitStrobe.update(null);
    pursuitPanel.update(null);
  }
  if (vehicleSwitchNotice) {
    if (performance.now() < vehicleSwitchNotice.until && !isPursuing()) {
      setText($("tripLabel"), vehicleSwitchNotice.text);
      if (viewportWidth <= 1050) setText($("safetyStatus"), vehicleSwitchNotice.text);
    } else {
      vehicleSwitchNotice = null;
    }
  }
  const nowMapMs = performance.now();
  const minMapIntervalMs = isPursuing() ? 360 : 220;
  if (lastMapWorld !== world || nowMapMs - lastMapDrawMs >= minMapIntervalMs) {
    lastMapWorld = world;
    lastMapDrawMs = nowMapMs;
    drawMinimap();
  }
  if (startup.pending) setText($("loadingStatus"), startupStatusText());
}
let lastMapDrawMs = -999;
let lastMapWorld = null;
const map = $("minimap").getContext("2d");
function drawMinimap() {
  const metroMap = world.environment === "metro";
  const pxWorld = world.player?.x ?? 0;
  const pzWorld = world.player?.z ?? 0;
  const scale = metroMap
    ? ((world.config.cityVersion ?? 0) >= 5 ? 0.78 : 1.35)
    : environment === "pursuit" ? 1.55 :
    environment === "egypt" ? 1.4 : environment === "city" ? .93 : 2.25;
  const cx = 110 - (metroMap ? pxWorld * scale : 0);
  const cz = 110 - (metroMap ? pzWorld * scale : 0);
  map.clearRect(0, 0, 220, 220);

  // Warm #DRIVE 1970s sandstone/parchment rally road-atlas ground
  map.fillStyle = CEL_UI_TOKENS.minimapGround;
  map.fillRect(0, 0, 220, 220);

  // Subtle printed cartographic survey gridlines
  map.strokeStyle = "rgba(108, 92, 70, 0.16)";
  map.lineWidth = 1;
  const gridStep = 44;
  const gxOff = ((cx % gridStep) + gridStep) % gridStep;
  const gzOff = ((cz % gridStep) + gridStep) % gridStep;
  map.beginPath();
  for (let gx = gxOff; gx < 220; gx += gridStep) {
    map.moveTo(gx, 0);
    map.lineTo(gx, 220);
  }
  for (let gz = gzOff; gz < 220; gz += gridStep) {
    map.moveTo(0, gz);
    map.lineTo(220, gz);
  }
  map.stroke();

  const line = (points, color, width) => {
    map.strokeStyle = color;
    map.lineWidth = width;
    map.lineCap = "round";
    map.lineJoin = "round";
    map.beginPath();
    points.forEach((p, i) =>
      map[i ? "lineTo" : "moveTo"](cx + p.x * scale, cz + p.z * scale),
    );
    map.stroke();
  };

  // Pass 1: crisp dark charcoal road casing (#222328)
  map.lineCap = "round";
  for (const road of world.roads) {
    let rx1, rz1, rx2, rz2;
    if (isDiagonalRoad(road)) {
      rx1 = road.x1;
      rz1 = road.z1;
      rx2 = road.x2;
      rz2 = road.z2;
    } else if (road.axis === "z") {
      rx1 = rx2 = road.fixed;
      rz1 = road.min;
      rz2 = road.max;
    } else {
      rx1 = road.min;
      rx2 = road.max;
      rz1 = rz2 = road.fixed;
    }
    map.strokeStyle = CEL_UI_TOKENS.minimapAvenueEdge;
    map.lineWidth = road.width * scale + (road.zone === "avenue" ? 2.6 : 1.9);
    map.beginPath();
    map.moveTo(cx + rx1 * scale, cz + rz1 * scale);
    map.lineTo(cx + rx2 * scale, cz + rz2 * scale);
    map.stroke();
  }

  // Pass 2: bold charcoal avenues (#36383f) & slate secondary streets (#4a4c54)
  for (const road of world.roads) {
    let rx1, rz1, rx2, rz2;
    if (isDiagonalRoad(road)) {
      rx1 = road.x1;
      rz1 = road.z1;
      rx2 = road.x2;
      rz2 = road.z2;
    } else if (road.axis === "z") {
      rx1 = rx2 = road.fixed;
      rz1 = road.min;
      rz2 = road.max;
    } else {
      rx1 = road.min;
      rx2 = road.max;
      rz1 = rz2 = road.fixed;
    }
    map.strokeStyle = road.zone === "avenue" ? CEL_UI_TOKENS.minimapAvenue : CEL_UI_TOKENS.minimapStreet;
    map.lineWidth = road.width * scale;
    map.beginPath();
    map.moveTo(cx + rx1 * scale, cz + rz1 * scale);
    map.lineTo(cx + rx2 * scale, cz + rz2 * scale);
    map.stroke();

    if (road.zone === "avenue") {
      map.save();
      map.setLineDash([4, 4]);
      map.strokeStyle = "rgba(244, 236, 218, 0.30)";
      map.lineWidth = 0.85;
      map.beginPath();
      map.moveTo(cx + rx1 * scale, cz + rz1 * scale);
      map.lineTo(cx + rx2 * scale, cz + rz2 * scale);
      map.stroke();
      map.restore();
    }
  }

  const hideStaleCairoRoute = Boolean(world.streetChaos?.active && world.streetChaos.driverMode === "manual");
  if (world.player.path.length && !hideStaleCairoRoute) {
    const startCursor = Math.max(0, Math.min(world.player.path.length - 1, world.player.cursor ?? 0));
    const aheadSlice = world.player.path.slice(startCursor);
    if (aheadSlice.length) {
      const routePts = [{ x: world.player.x, z: world.player.z }, ...aheadSlice];
      line(routePts, "#1e1c1a", 5.6);
      line(routePts, "#e05528", 3.6);
    }
  }
  const pursuitPreviewRoute = environment === "metro" && world.pursuit?.phase === "running"
    ? world.pursuit?.frozenDriver?.lastDecision?.planner?.routePreview
    : null;
  if (Array.isArray(pursuitPreviewRoute) && pursuitPreviewRoute.length >= 2) {
    line(pursuitPreviewRoute, "#1e1c1a", 5.6);
    line(pursuitPreviewRoute, "#e05528", 3.6);
  }
  const driverPreview = environment === "metro" ? getDriverTrajectoryPreview?.(world.player) : null;
  if (driverPreview?.hazards?.length) {
    for (const haz of driverPreview.hazards) {
      if (haz.points?.length >= 2) line(haz.points, CEL_UI_TOKENS.minimapHazard, 2.0);
    }
  }
  const escapeGoal = environment === "metro" && world.pursuit?.phase === "running"
    ? world.pursuit?.gta?.escapeGoal
    : null;
  if (escapeGoal) {
    const gx = cx + escapeGoal.x * scale, gz = cz + escapeGoal.z * scale;
    const clampedX = Math.max(10, Math.min(210, gx));
    const clampedZ = Math.max(10, Math.min(210, gz));
    map.save();
    if (!pursuitPreviewRoute || pursuitPreviewRoute.length < 2) {
      map.setLineDash([4, 4]);
      map.strokeStyle = "rgba(224, 85, 40, 0.88)";
      map.lineWidth = 1.8;
      map.beginPath();
      map.moveTo(110, 110);
      map.lineTo(clampedX, clampedZ);
      map.stroke();
      map.setLineDash([]);
    }
    map.fillStyle = CEL_UI_TOKENS.minimapRoute;
    map.beginPath();
    map.arc(clampedX, clampedZ, 4.6, 0, Math.PI * 2);
    map.fill();
    map.strokeStyle = CEL_UI_TOKENS.minimapPlayer;
    map.lineWidth = 1.6;
    map.stroke();
    map.restore();
  }
  if (environment === "metro" && (world.config.cityVersion ?? 0) >= 5) {
    map.fillStyle = CEL_UI_TOKENS.minimapParked;
    for (const st of world.statics) {
      if (st.kind !== "parked-vehicle") continue;
      if (Math.abs(st.x - pxWorld) > 220 || Math.abs(st.z - pzWorld) > 220) continue;
      const sx = cx + st.x * scale, sz = cz + st.z * scale;
      if (sx < -4 || sx > 224 || sz < -4 || sz > 224) continue;
      map.fillRect(sx - 1.1, sz - 1.1, 2.2, 2.2);
    }
  }
  const showPedestriansOnMinimap = Boolean(
    ($("peoplePanel") && !$("peoplePanel").hidden) || focusedPersonId || selectedPersonId,
  );
  const accidentIds = world.streetChaos?.accidentActorIds;
  const pulse = .5 + .5 * Math.sin(performance.now() * .009);
  for (const actor of world.actors) {
    if (actor === world.player) continue;
    if (Math.abs(actor.x - pxWorld) > 220 || Math.abs(actor.z - pzWorld) > 220) continue;
    const wreck = Boolean(world.streetChaos?.active &&
      (actor.chaosAccident || accidentIds?.has?.(actor.id) || accidentIds?.includes?.(actor.id)));
    if (actor.type === "pedestrian" && !wreck && !showPedestriansOnMinimap) continue;
    const mx = cx + actor.x * scale, mz = cz + actor.z * scale;
    if (mx < -8 || mx > 228 || mz < -8 || mz > 228) continue;
    if (actor.kind === "truck" && !wreck) {
      map.save();
      map.translate(mx, mz);
      map.rotate(-(actor.heading ?? 0));
      map.fillStyle = CEL_UI_TOKENS.minimapTruck;
      map.fillRect(-2.15, -3.9, 4.3, 7.8);
      map.strokeStyle = CEL_UI_TOKENS.minimapPlayerStroke;
      map.lineWidth = 1.1;
      map.strokeRect(-2.15, -3.9, 4.3, 7.8);
      map.restore();
      continue;
    }
    if (actor.pursuitRole === "police" && !wreck) {
      map.save();
      map.beginPath();
      map.arc(mx, mz, 3.5, 0, Math.PI * 2);
      map.fillStyle = pulse > 0.5 ? CEL_UI_TOKENS.minimapPolice : (CEL_UI_TOKENS.minimapPoliceAlt ?? "#dc2626");
      map.fill();
      map.strokeStyle = "#fffaf0";
      map.lineWidth = 1.35;
      map.stroke();
      map.restore();
      continue;
    }
    map.fillStyle = wreck ? (pulse > .5 ? "#dc2626" : "#f0a830")
      : actor.type === "pedestrian" ? CEL_UI_TOKENS.minimapPedestrian : CEL_UI_TOKENS.minimapTraffic;
    map.beginPath();
    map.arc(mx, mz, wreck ? 2.6 + pulse * 1.1 : actor.type === "pedestrian" ? 1.2 : 2.0, 0, Math.PI * 2);
    map.fill();
    if (actor.type !== "pedestrian") {
      map.strokeStyle = CEL_UI_TOKENS.minimapAvenueEdge;
      map.lineWidth = 0.9;
      map.stroke();
    }
  }

  // Draw bold #DRIVE white/amber-rimmed rally navigator player chevron on top of all traffic
  if (world.player) {
    const px = cx + world.player.x * scale;
    const pz = cz + world.player.z * scale;
    map.save();
    map.translate(px, pz);
    map.rotate(-(world.player.heading ?? 0));
    map.lineJoin = "round";
    map.beginPath();
    map.moveTo(0, 7.4);
    map.lineTo(-5.4, -5.0);
    map.lineTo(0, -2.3);
    map.lineTo(5.4, -5.0);
    map.closePath();
    map.strokeStyle = "#181614";
    map.lineWidth = 3.4;
    map.stroke();
    map.fillStyle = "#fffaf0";
    map.fill();
    map.strokeStyle = "#f0a830";
    map.lineWidth = 1.65;
    map.stroke();
    map.beginPath();
    map.arc(0, 0.7, 1.55, 0, Math.PI * 2);
    map.fillStyle = "#e05528";
    map.fill();
    map.restore();
  }

  // Tactile atlas inner frame hairline
  map.strokeStyle = "rgba(34, 35, 40, 0.34)";
  map.lineWidth = 2;
  map.strokeRect(1, 1, 218, 218);
}
const drawMap = drawMinimap;
const bridge = createBridge({
  renderer,
  readState: () => ({
    speedKmh: Math.abs(world.player.speed) * 3.6,
    mode: world.mode,
    safety: world.player.reason,
    position: { x: world.player.x, z: world.player.z },
    onRoad: bodyOnRoad(world.player, world.roads),
    sensorsM: world.sensors.filteredM,
    destination: world.destination?.name ?? null,
    actors: world.actors
      .filter(
        (a) =>
          a !== world.player &&
          Math.hypot(a.x - world.player.x, a.z - world.player.z) < 40,
      )
      .map((a) => ({ id: a.id, type: a.type, x: a.x, z: a.z, speed: a.speed })),
  }),
});
const perceptionOverlay = createPerceptionOverlay({
  canvas: $("cameraOverlay"),
  status: $("cvStatus"),
});
const inspector = createDecisionInspector();
let tacticalDecisionEnsemble = new TacticalDecisionEnsemble(2026);
setSharedSequentialDecisionEnsemble(tacticalDecisionEnsemble);
let emergencyModelsLoaded = false;
function prewarmDrivingHotPaths() {
  try {
    if (typeof emergencyLiveSessionModule.prewarmEmergencyController === "function") {
      emergencyLiveSessionModule.prewarmEmergencyController();
    }
  } catch {
    // Best-effort V8 JIT prewarm; never interrupts live startup
  }
}
async function loadDefaultEmergencyModels() {
  try {
    const [ppoResp, wmResp, fpnResp] = await Promise.all([
      fetch("/public/threejs/emergency-intervention-ppo-v1.json"),
      fetch("/public/threejs/emergency-world-model-v1.json"),
      fetch("/public/threejs/parallel-futures-prior-v1.json").catch(() => null),
    ]);
    const loaded = {};
    if (ppoResp.ok) {
      loaded.temporalPolicy = EmergencyTemporalActorCritic.fromJSON(await ppoResp.json());
    }
    if (wmResp.ok) {
      loaded.residualWorldModel = LearnedResidualWorldModel.fromJSON(await wmResp.json());
    }
    if (fpnResp?.ok) {
      try {
        loaded.futuresPrior = loadFuturesPrior(await fpnResp.json());
      } catch {
        // An incompatible prior leaves Parallel Futures guided by the GRU prior and its coverage set only.
      }
    }
    setDefaultEmergencyModels(loaded);
    prewarmDrivingHotPaths();
    emergencyModelsLoaded = Boolean(loaded.temporalPolicy && loaded.residualWorldModel);
  } catch {
    prewarmDrivingHotPaths();
  }
}

function updateEmergencyHud() {
  const hud = $("emergencyHudBar");
  if (!hud) return null;
  const diag = getLiveEmergencyDiagnostics(world);
  if (!diag?.active) {
    setHidden(hud, true);
    return diag ?? null;
  }
  setHidden(hud, false);
  const titleEl = $("emergencyHudTitle");
  const stateEl = $("emergencyHudState");
  const authEl = $("emergencyHudAuthority");
  const stratEl = $("emergencyHudStrategy");
  const outcomeEl = $("emergencyHudOutcome");
  const sysSel = $("emergencyBaselineSelect");
  setText(titleEl, `${diag.title} · ${diag.titleAr}`);
  if (stateEl) {
    // Human-readable label for play; the original FSM identifier stays in data-state, the tooltip and the trace.
    setText(stateEl, emergencyStateLabel(diag.fsmState));
    setAttr(stateEl, "data-state", diag.fsmState);
    setAttr(stateEl, "title", diag.fsmState);
  }
  setText(authEl, `AI ${Math.round((diag.authority ?? 0) * 100)}%`);
  if (outcomeEl) {
    const outcome = diag.pedestrianContacts > 0
      ? { text: `Pedestrian contact (${diag.pedestrianContacts})`, tone: "danger" }
      : emergencyOutcomeLabel(diag.outcome);
    setText(outcomeEl, outcome.text);
    setAttr(outcomeEl, "data-tone", outcome.tone);
  }
  syncEmergencyCrowdButton();
  if (stratEl) {
    const outTag = diag.pedestrianContacts > 0
      ? "Pedestrian contact!"
      : diag.outcome
      ? diag.outcome.collisionFree
        ? "Safe"
        : diag.outcome.chainReactionTriggered
          ? "Chain Reaction!"
          : "Contact!"
      : "Live";
    setText(stratEl, `${humanizeIdentifier(diag.selectedStrategyId)} (${diag.selectedStrategyId}) · Replans ${diag.replanCount} · ${outTag}`);
  }
  if (sysSel && sysSel.value !== diag.systemId) {
    sysSel.value = diag.systemId;
  }
  return diag;
}

const EMERGENCY_CROWD_LABEL = "+20 Pedestrians Ahead";
let emergencyCrowdFlash = null;
let emergencyCrowdFlashTimer = null;
function syncEmergencyCrowdButton() {
  const btn = $("emergencyCrowdBtn");
  if (!btn) return;
  const count = world?.crowdAheadCount ?? 0;
  setText(btn, emergencyCrowdFlash?.text ?? (count > 0 ? `${EMERGENCY_CROWD_LABEL} (${count})` : EMERGENCY_CROWD_LABEL));
  if (emergencyCrowdFlash?.spawned) btn.dataset.justSpawned = "true";
  else delete btn.dataset.justSpawned;
}
/** Adds 20 walking City pedestrians ahead of the car during a live emergency scenario. */
function triggerEmergencyCrowd() {
  const result = spawnChaseCrowdAhead(20);
  const spawned = result?.spawned ?? 0;
  emergencyCrowdFlash = { text: spawned > 0 ? `${spawned} Walking Ahead!` : "No Open Road Ahead", spawned: spawned > 0 };
  clearTimeout(emergencyCrowdFlashTimer);
  emergencyCrowdFlashTimer = setTimeout(() => {
    emergencyCrowdFlash = null;
    syncEmergencyCrowdButton();
  }, 1600);
  syncEmergencyCrowdButton();
  return result;
}
$("emergencyCrowdBtn")?.addEventListener("click", () => triggerEmergencyCrowd());

const scenarioLightingPanel = mountScenarioLightingPanel(document, {
  fields: SCENARIO_LIGHTING_FIELDS,
  onInput(key, value) {
    if (!scenarioLightingTarget) return;
    updateScenarioLighting(scenarioLightingTarget, { ...scenarioLightingFor(scenarioLightingTarget), [key]: value });
  },
  onReset() {
    if (!scenarioLightingTarget) return;
    scenarioLightingPanel.sync(updateScenarioLighting(scenarioLightingTarget, null));
  },
});

/** Applies or removes the scenario lighting when the live scenario or its settings change. */
function syncScenarioLighting() {
  const scenarioId = hasMetroGraphics(world) ? getLiveEmergencyScenarioId(world) : null;
  const target = hasScenarioLighting(scenarioId) ? scenarioId : null;
  const roadHeading = target ? getLiveEmergencyRoadHeading(world) ?? 0 : 0;
  if (target === scenarioLightingTarget &&
      (!target || (view === scenarioLightingView && roadHeading === scenarioLightingRoadHeading &&
        scenarioLightingAppliedRevision === scenarioLightingRevision))) {
    return;
  }
  const entering = target !== scenarioLightingTarget;
  scenarioLightingTarget = target;
  scenarioLightingRoadHeading = roadHeading;
  scenarioLightingView = view;
  scenarioLightingAppliedRevision = scenarioLightingRevision;
  applyVisualCandidate(activeVisualCandidateId, { preserveWeatherOverrides: true });
  markShadowMapDirty();
  if (entering) scenarioLightingPanel.sync(activeScenarioLighting());
}

if ($("emergencyReplayBtn")) {
  $("emergencyReplayBtn").onclick = () => {
    const sysId = $("emergencyBaselineSelect")?.value || "selected-multistep-decision-model";
    replayLiveEmergencyWithSystem(world, sysId);
    paused = false;
    cameraSnap = true;
    markShadowMapDirty();
    updateUI();
  };
}
if ($("emergencyBaselineSelect")) {
  $("emergencyBaselineSelect").onchange = (e) => {
    const sysId = e.currentTarget.value || "selected-multistep-decision-model";
    if (getLiveEmergencyDiagnostics(world)?.active) {
      replayLiveEmergencyWithSystem(world, sysId);
      paused = false;
      cameraSnap = true;
      markShadowMapDirty();
      updateUI();
    }
  };
}
if ($("emergencyTraceBtn")) {
  $("emergencyTraceBtn").onclick = () => {
    const panel = $("inspectorPanel");
    if (panel) {
      panel.hidden = false;
      $("inspectorBtn")?.setAttribute("aria-expanded", "true");
      updateUI();
      $("emergencyTraceSection")?.scrollIntoView?.({ block: "start" });
    }
  };
}
if ($("emergencyStopBtn")) {
  $("emergencyStopBtn").onclick = () => {
    stopLiveEmergencyScenario(world);
    emergencyTrajectoryView.clear();
    updateUI();
  };
}

let tacticalDecisionCheckpointLoaded = false;
async function loadDefaultTacticalDecisionModel() {
  try {
    const resp = await fetch("/public/threejs/tactical-decision-model-v1.json");
    if (!resp.ok) return;
    const json = await resp.json();
    tacticalDecisionEnsemble = TacticalDecisionEnsemble.fromJSON(json);
    setSharedSequentialDecisionEnsemble(tacticalDecisionEnsemble);
    tacticalDecisionCheckpointLoaded = true;
  } catch {
    // Keep initialized in-memory specialist ensemble if offline or unavailable
  }
}
visualClient = createVisualClient({
  renderer,
  onFrame: () => {
    if (cameraScreenVisible) updateCameraScreen();
    if (cityPerception?.open && world) {
      const activePursuit = world.pursuit?.phase === "running" ? world.pursuit : null;
      if (!activePursuit && environment === "metro" && (senseWorld !== world || !senseScan)) {
        senseWorld = world;
        senseScan = senseScanner.sample(world);
      }
      const activeScan = activePursuit?.gta?.scan || senseScan;
      senseForecasts = cityPerception.update({
        scan: activeScan,
        tick: world.tick,
        evidence: currentCameraEvidence(),
        paused,
      });
    }
  },
  onStatus: (status) => {
    const rawErr = String(status.error ?? "");
    const isAbort = /abort/i.test(rawErr);
    if (isAbort) {
      $("cvStatus").textContent = "Pixel detector standby";
      if (neuralNetPanel?.open && neuralNetPanel.activeTab === "cv-vision") {
        updateNeuralNetworkPanel();
      }
      return;
    }
    if (status.status === "error" || status.status === "stale") {
      perceptionOverlay.setExternal(null);
      $("cvStatus").textContent = status.error ?? "Camera observations are stale";
    }
    if (status.status === "error" && environment === "metro") {
      cityCameraError = status.error ?? "Local camera detector failed.";
      cityDriver = "sensors-only";
      if (savedCairoVisualMode === "vision-first") savedCairoVisualMode = "sensors-only";
      if (world.visualMode !== "sensors-only") {
        world.command({ type: "visual-mode", mode: "sensors-only" });
      }
      updateUI();
    }
    if (neuralNetPanel?.open && neuralNetPanel.activeTab === "cv-vision") {
      updateNeuralNetworkPanel();
    }
  },
  onResult: (result) => {
    if (result.streamId !== visualClient.streamId || directorTimeline.mode === "review") return;
    const referenceNowS = Math.max(world.tick / 60, world.visualPredictor?.nowS ?? 0);
    if (
      !Number.isFinite(result.simulationTimeS) ||
      referenceNowS - result.simulationTimeS > 0.75 ||
      (world.visualPredictor?.streamId === result.streamId &&
        Number.isSafeInteger(world.visualPredictor?.lastFrameId) &&
        result.frameId <= world.visualPredictor.lastFrameId)
    ) {
      return;
    }
    world.command({ type: "visual-observation", result });
    perceptionOverlay.setExternal?.(result);
    if (pendingVisionRun && environment === "vision") {
      world.command({ type: "vision-run" });
      pendingVisionRun = false;
    }
    if (neuralNetPanel?.open && neuralNetPanel.activeTab === "cv-vision") {
      updateNeuralNetworkPanel();
    }
  },
});
function currentCameraEvidence() {
  let result = visualClient.status.result;
  const visual = world.visualState;
  if (result && visual?.available && visual.streamId === result.streamId
      && Number.isSafeInteger(visual.frameId) && visual.frameId < result.frameId)
    result = visualClient.getResult(visual.streamId, visual.frameId) ?? result;
  const matchingMotion = result && visual?.streamId === result.streamId
    && visual.frameId === result.frameId;
  return {
    frame: result ? visualClient.getFrame(result.streamId, result.frameId) : visualClient.latestFrame,
    result, visual: matchingMotion ? visual : null, availability: visualClient.status,
    enabled: visualClient.enabled, ego: { speedMps: world.player.speed },
    applied: { reason: world.player.reason, ...(world.district
      ? { districtSources: world.player.districtSources } : {}) },
  };
}
function updateCameraScreen() {
  cameraScreen.update(currentCameraEvidence());
}
function sampleShadowPpoObservation(policy) {
  let shadowPursuit = nnShadowPursuits.get(world);
  if (!shadowPursuit) {
    shadowPursuit = {
      phase: "running",
      gta: {
        config: { ruleset: "dispatch-v1", curbSupport: METRO_CITY_CURBS },
        scan: null,
        publicRouteGoal: null,
      },
    };
    nnShadowPursuits.set(world, shadowPursuit);
  }
  const liveScan = world.pursuit?.phase === "running" && world.pursuit.gta?.scan ? world.pursuit.gta.scan : null;
  if (liveScan) {
    shadowPursuit.gta.scan = liveScan;
  } else if (
    !shadowPursuit.gta.scan ||
    world.tick < shadowPursuit.gta.scan.tick ||
    world.tick - shadowPursuit.gta.scan.tick >= PURSUIT_SCAN_TICKS
  ) {
    shadowPursuit.gta.scan = nnShadowScanner.sample(world);
  }
  shadowPursuit.gta.publicRouteGoal =
    world.destination && Number.isFinite(world.destination.x) && Number.isFinite(world.destination.z)
      ? {
          id: world.destination.id ?? world.destination.name ?? "destination",
          x: world.destination.x,
          z: world.destination.z,
        }
      : null;
  const shadowPlayer = {
    ...world.player,
    gtaSlipMps: Number.isFinite(world.player.gtaSlipMps)
      ? world.player.gtaSlipMps
      : Number.isFinite(world.player.chaseSlipRad)
        ? world.player.chaseSlipRad
        : 0,
    health: Number.isFinite(world.player.health) ? world.player.health : 100,
    maxHealth: Number.isFinite(world.player.maxHealth) && world.player.maxHealth > 0 ? world.player.maxHealth : 100,
  };
  const shadowSensors = {
    ...world.sensors,
    imu: {
      ...(world.sensors?.imu ?? {}),
      yawRateRadS: Number.isFinite(world.sensors?.imu?.yawRateRadS) ? world.sensors.imu.yawRateRadS : 0,
    },
  };
  const shadowWorld = { ...world, player: shadowPlayer, sensors: shadowSensors, pursuit: shadowPursuit };
  return getDispatchObservation(shadowWorld, policy.observation);
}
function updateNeuralNetworkPanel() {
  if (!neuralNetPanel?.open || !world?.player) return;
  const tab = neuralNetPanel.activeTab;
  if (tab === "ppo") {
    const activeDriver =
      world.pursuit?.phase === "running" &&
      world.pursuit.frozenDriver?.status === "active" &&
      world.pursuit.frozenDriver.policy
        ? world.pursuit.frozenDriver
        : null;
    const policy = activeDriver?.policy ?? dispatchCheckpoint?.policy ?? null;
    if (!policy) {
      neuralNetPanel.update(buildPpoNetworkFrame({ policy: null, obs: null, mode: "standby" }));
      return;
    }
    try {
      const obs = activeDriver
        ? (getLastDriverObservation(activeDriver) ?? sampleShadowPpoObservation(policy))
        : sampleShadowPpoObservation(policy);
      const sha = activeDriver?.sha256 ?? dispatchCheckpoint?.sha256 ?? "";
      neuralNetPanel.update(
        buildPpoNetworkFrame({
          policy,
          obs,
          mode: activeDriver ? "active-control" : world.mode === "manual" ? "manual-shadow" : "shadow",
          decision: activeDriver?.lastDecision ?? null,
          checkpointLabel: sha ? `SHA ${sha.slice(0, 8)}` : "",
        }),
      );
    } catch {
      // Non-district isolated bays may omit route topology; retain last valid frame.
    }
    return;
  }
  if (tab === "q-policy") {
    const packCheckpoint =
      world.pursuit?.learner?.checkpoint?.() ?? cityPackCheckpoint ?? labPackCheckpoint ?? pursuitWeights ?? null;
    const decision = world.pursuit?.decision ?? null;
    neuralNetPanel.update(
      buildQPolicyNetworkFrame({
        packCheckpoint: packCheckpoint?.algorithm === "pack-tabular-q-learning" ? packCheckpoint : null,
        stateKey: typeof decision?.key === "string" ? decision.key : null,
        selectedIndex: Number.isInteger(decision?.index) ? decision.index : null,
        world,
      }),
    );
    return;
  }
  if (tab === "cv-vision" && visualClient) {
    const evidence = currentCameraEvidence();
    neuralNetPanel.update(
      buildVisionNetworkFrame({
        evidence,
        visualState: environment === "vision" ? world.visualState : evidence.visual,
        egoSpeedMps: world.player.speed,
      }),
    );
    return;
  }
  if (tab === "emergency-gru") {
    neuralNetPanel.update(buildEmergencyGruNetworkFrame(world));
  }
}
const offset = new THREE.Vector3(),
  target = new THREE.Vector3(),
  forward = new THREE.Vector3();
function mountedCameraPose(player, mode) {
  const pose = view.playerRig?.getCameraPose(mode);
  if (!pose) return false;
  offset.set(pose.position.x, pose.position.y, pose.position.z);
  target.set(pose.target.x, pose.target.y, pose.target.z);
  player.localToWorld(offset);
  player.localToWorld(target);
  return true;
}
const previewDetailMeshCache = new WeakMap();
const sceneOverlayNodeCache = new WeakMap();
const rigOverlayNodeCache = new WeakMap();
function getPreviewFineDetailMeshes(activeView) {
  let cached = previewDetailMeshCache.get(activeView);
  if (!cached) {
    cached = [
      activeView.scene.getObjectByName("egypt-asphalt-repairs"),
      activeView.scene.getObjectByName("street-manholes-and-cracks"),
    ].filter(Boolean);
    previewDetailMeshCache.set(activeView, cached);
  }
  return cached;
}
function getSceneOverlayNodes(activeView) {
  let cached = sceneOverlayNodeCache.get(activeView);
  if (!cached || (activeView.pursuitView && !cached.pursuitHalos)) {
    cached = {
      pursuitHalos: activeView.scene.getObjectByName("pursuit-lightbar-halos") ?? null,
      bounceRed: activeView.scene.getObjectByName("pursuit-bounce-red") ?? null,
      bounceBlue: activeView.scene.getObjectByName("pursuit-bounce-blue") ?? null,
      streetPt: activeView.scene.getObjectByName("player-street-key-light") ?? null,
      sculptPt: activeView.scene.getObjectByName("player-sculpt-fill-light") ?? null,
    };
    sceneOverlayNodeCache.set(activeView, cached);
  }
  return cached;
}
function getRigOverlayNodes(rig) {
  if (!rig?.root) return null;
  let cached = rigOverlayNodeCache.get(rig.root);
  if (!cached) {
    cached = {
      debugRays: rig.root.getObjectByName("vehicle-sensor-rays") ?? null,
      wsCracks:
        rig.root.getObjectByName("suv-windshield-cracks") ??
        rig.root.getObjectByName("king-long-windshield-cracks") ??
        null,
      rwCracks:
        rig.root.getObjectByName("suv-rear-window-cracks") ??
        rig.root.getObjectByName("king-long-hatch-cracks") ??
        null,
      roadPools: rig.root.getObjectByName("suv-road-light-pools") ?? null,
      nitroFlames: rig.nitroFlames ?? rig.root.getObjectByName("player-nitro-flames") ?? null,
    };
    rigOverlayNodeCache.set(rig.root, cached);
  }
  return cached;
}
const celAnimationOptions = { paused: false, inspection: false, cutaway: false, cockpit: false };
let pfSilhouetteKind = null;
let pfOverlayFrameSerial = -1;
let pfViewDirty = false;
/**
 * Ego anchor for the camera and reintegration: the rendered car during live decisions; for an inspector replay
 * the replayed trace's own decision state (the car has since moved on).
 */
function parallelFuturesEgoPose(playerObj) {
  const trace = pfDirector.currentTrace();
  if (trace && pfLastFrame?.mode === "replay") {
    const e = trace.initialState.ego;
    const y = (view.sampleRoadElevationAt ?? world.terrainElevationAt)?.(e.x, e.z);
    return { x: e.x, y: Number.isFinite(y) ? y : playerObj?.position.y ?? 0, z: e.z, heading: e.heading };
  }
  return playerObj
    ? { x: playerObj.position.x, y: playerObj.position.y, z: playerObj.position.z, heading: world.player.heading }
    : { x: world.player.x, y: 0, z: world.player.z, heading: world.player.heading };
}
addEventListener("pf:replay", (event) => {
  const { traceId = null, kind = "long" } = event.detail ?? {};
  window.sim?.parallelFutures?.replay(traceId, kind === "short" ? "short" : "long");
});
const pfOverlayFailures = new Map();
// The presentation layer must never stop the simulation or the rest of the frame; failures are surfaced once.
function reportParallelFuturesOverlayFailure(error) {
  const message = String(error?.message ?? error);
  const count = (pfOverlayFailures.get(message) ?? 0) + 1;
  pfOverlayFailures.set(message, count);
  if (count === 1) console.error(`Parallel Futures overlay failed: ${message}`, error);
  try {
    pfViewDirty = true;
    clearParallelFuturesView();
  } catch {
    // the view itself may be broken; keep the frame running
  }
}
function clearParallelFuturesView() {
  if (!pfViewDirty) return;
  pfViewDirty = false;
  pfView.clear();
}
/**
 * Parallel Futures overlay pass: drawn after the graded post pass with the same camera, so the frozen world
 * is desaturated while hypothetical futures stay vivid. It is never part of view.scene, so sensor camera
 * passes and reflections cannot see it. Ghosts come only from the director's recorded trace.
 */
function renderParallelFuturesOverlay(nowMs, playerObj) {
  pfOverlayFrameSerial = renderedFrames;
  const frame = pfDirector.isActive() ? pfDirector.frame(nowMs) : null;
  const trace = frame?.active ? pfDirector.currentTrace() : null;
  pfLastFrame = frame;
  pfHud.update({ frame, trace, replay: frame?.mode === "replay" });
  syncParallelFuturesCinematic();
  if (!trace || !frame?.active || pfMode === "off" && frame.mode !== "replay") {
    clearParallelFuturesView();
    return;
  }
  pfViewDirty = true;
  const kind = world.player?.vehicleModel === KING_LONG_MICROBUS_ID ? "king-long" : "suv";
  if (kind !== pfSilhouetteKind) {
    pfView.setVehicleSilhouette(kind);
    pfSilhouetteKind = kind;
  }
  pfView.setDepthSource(cinematicPost.getDepthSource?.() ?? null);
  const visible = pfView.update(trace, frame, {
    elevationAt: view.sampleRoadElevationAt ?? world.terrainElevationAt,
    camera,
    viewportWidth,
    viewportHeight,
    egoPose: parallelFuturesEgoPose(playerObj),
  });
  if (!visible) return;
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, viewportWidth, viewportHeight);
  pfView.render(renderer, camera);
}
let frameSceneOverlayNodes = null, frameRigOverlayNodes = null;
// Hides debug/route/forecast overlays, runs fn, then restores each node's own visibility.
// `sensorClean = true` enables un-stylized `uCelSensorClean = 1.0` strictly for YOLOX-Tiny CV passes;
// `sensorClean = false` keeps `uCelSensorClean = 0.0` so human UI thumbnails match the #DRIVE viewport.
function withCleanSensorOverlays(fn, { sensorClean = true } = {}) {
  const rigOverlayNodes = frameRigOverlayNodes ?? getRigOverlayNodes(view?.playerRig);
  const sceneOverlayNodes = frameSceneOverlayNodes ?? (view ? getSceneOverlayNodes(view) : null);
  const rigRoot = sensorCamera === "front" ? view.playerRig?.root : null;
  const debugRays = rigOverlayNodes?.debugRays ?? null;
  const wsCracks = rigOverlayNodes?.wsCracks ?? null;
  const rwCracks = rigOverlayNodes?.rwCracks ?? null;
  const roadPools = rigOverlayNodes?.roadPools ?? null;
  const nitroFlames = rigOverlayNodes?.nitroFlames ?? null;
  const fxLayer = view.crashEffects?.layer;
  const surfFx = view.streetSurfaces?.fxGroup;
  const pursuitHalos = sceneOverlayNodes?.pursuitHalos ?? null;
  const apuRed = isIntegratedApu ? sceneOverlayNodes?.bounceRed : null;
  const apuBlue = isIntegratedApu ? sceneOverlayNodes?.bounceBlue : null;
  const apuStreet = isIntegratedApu ? sceneOverlayNodes?.streetPt : null;
  const apuSculpt = isIntegratedApu ? sceneOverlayNodes?.sculptPt : null;
  const rigVis = rigRoot?.visible;
  const raysVis = debugRays?.visible;
  const wsVis = wsCracks?.visible;
  const rwVis = rwCracks?.visible;
  const poolsVis = roadPools?.visible;
  const nitroVis = nitroFlames?.visible;
  const fxVis = fxLayer?.visible;
  const surfFxVis = surfFx?.visible;
  const halosVis = pursuitHalos?.visible;
  const apuRedVis = apuRed?.visible;
  const apuBlueVis = apuBlue?.visible;
  const apuStreetVis = apuStreet?.visible;
  const apuSculptVis = apuSculpt?.visible;
  const rVis = view.route.visible;
  const trajOverlay = view.trajectoryOverlays ?? null;
  const trajVis = trajOverlay?.visible;
  const forecastVis = pedestrianForecastView.group.visible;
  const recoveryVis = pursuitRecoveryView.group.visible;
  const emgTrajVis = emergencyTrajectoryView.group.visible;
  const celAnimGroup = view.celAnimation?.group ?? null;
  const celAnimVis = celAnimGroup?.visible;
  const contactShadowsMesh = view.contactShadows?.mesh ?? null;
  const contactShadowsVis = contactShadowsMesh?.visible;
  const prevSensorToneMapping = renderer.toneMapping;
  const prevSensorExposure = renderer.toneMappingExposure;
  const displayNightWeight = !sensorClean
    ? (getDriveCandidate(activeVisualCandidateId)?.nightWeight ?? 0)
    : 0;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = sensorClean ? 0.98 : 0.98 + 0.56 * displayNightWeight;
  setCelSensorCleanMode(sensorClean);
  if (sensorClean) {
    view.setSensorObservationMode?.(true);
    view.celAnimation?.setSensorCleanMode?.(true);
    if (celAnimGroup) celAnimGroup.visible = false;
    if (contactShadowsMesh) contactShadowsMesh.visible = false;
    if (fxLayer) fxLayer.visible = false;
    if (surfFx) surfFx.visible = false;
    if (pursuitHalos) pursuitHalos.visible = false;
    view.streetSurfaces?.setSensorCleanMode?.(true);
    if (apuStreet) apuStreet.visible = false;
    if (apuSculpt) apuSculpt.visible = false;
  }
  if (rigRoot) rigRoot.visible = false;
  if (debugRays) debugRays.visible = false;
  if (wsCracks) wsCracks.visible = false;
  if (rwCracks) rwCracks.visible = false;
  if (roadPools) roadPools.visible = false;
  if (nitroFlames) nitroFlames.visible = false;
  if (apuRed) apuRed.visible = false;
  if (apuBlue) apuBlue.visible = false;
  view.route.visible = false;
  if (trajOverlay) trajOverlay.visible = false;
  pedestrianForecastView.group.visible = false;
  pursuitRecoveryView.group.visible = false;
  emergencyTrajectoryView.group.visible = false;
  try {
    return fn();
  } finally {
    renderer.toneMapping = prevSensorToneMapping;
    renderer.toneMappingExposure = prevSensorExposure;
    if (rigRoot) rigRoot.visible = rigVis;
    if (debugRays) debugRays.visible = raysVis;
    if (wsCracks) wsCracks.visible = wsVis;
    if (rwCracks) rwCracks.visible = rwVis;
    if (roadPools) roadPools.visible = poolsVis;
    if (nitroFlames) nitroFlames.visible = nitroVis;
    if (fxLayer) fxLayer.visible = fxVis;
    if (pursuitHalos) pursuitHalos.visible = halosVis;
    if (apuRed) apuRed.visible = apuRedVis;
    if (apuBlue) apuBlue.visible = apuBlueVis;
    if (apuStreet) apuStreet.visible = apuStreetVis;
    if (apuSculpt) apuSculpt.visible = apuSculptVis;
    if (sensorClean) {
      view.streetSurfaces?.setSensorCleanMode?.(false);
      view.celAnimation?.setSensorCleanMode?.(false);
      view.setSensorObservationMode?.(false);
      if (celAnimGroup) celAnimGroup.visible = celAnimVis;
      if (contactShadowsMesh) contactShadowsMesh.visible = contactShadowsVis;
      if (surfFx) surfFx.visible = surfFxVis;
    }
    setCelSensorCleanMode(false);
    view.route.visible = rVis;
    if (trajOverlay) trajOverlay.visible = trajVis;
    pedestrianForecastView.group.visible = forecastVis;
    pursuitRecoveryView.group.visible = recoveryVis;
    emergencyTrajectoryView.group.visible = emgTrajVis;
  }
}

function renderFrontPreviewTargetPass() {
  if (!view || graphicsSuspended) return;
  frontPreviewRenders++;
  const prevTarget = renderer.getRenderTarget();
  const prevScissor = renderer.getScissorTest();
  renderer.setScissorTest(false);
  withCleanSensorOverlays(
    () => {
      const fineMeshes = getPreviewFineDetailMeshes(view);
      const fineVis = new Array(fineMeshes.length);
      for (let i = 0; i < fineMeshes.length; i++) {
        fineVis[i] = fineMeshes[i].visible;
        fineMeshes[i].visible = false;
      }
      view.streetSurfaces?.setPreviewThumbnailMode?.(true);
      try {
        renderer.setRenderTarget(frontPreviewTarget);
        renderer.render(view.scene, frontCamera);
      } finally {
        renderer.setRenderTarget(prevTarget);
        view.streetSurfaces?.setPreviewThumbnailMode?.(false);
        for (let i = 0; i < fineMeshes.length; i++) fineMeshes[i].visible = fineVis[i];
      }
    },
    { sensorClean: false },
  );
  renderer.setScissorTest(prevScissor);
  lastPreviewTargetWorld = world;
  lastPreviewSensorCam = sensorCamera;
  lastPreviewRenderFrame = renderedFrames;
}

function refreshFrontPreviewImmediate(captureForSense = false) {
  if (!view || !world?.player || graphicsSuspended) return;
  const playerObj = view.sync(1);
  if (!playerObj) return;
  forward.set(Math.sin(playerObj.rotation.y), 0, Math.cos(playerObj.rotation.y));
  if (mountedCameraPose(playerObj, sensorCamera === "rear" ? "sensor-rear" : "sensor")) {
    frontCamera.position.copy(offset);
    frontCamera.lookAt(target);
  } else {
    frontCamera.position.copy(playerObj.position).addScaledVector(forward, 1.5);
    frontCamera.position.y += 1.25;
    frontCamera.lookAt(target.copy(frontCamera.position).addScaledVector(forward, 20));
  }
  frontCamera.updateMatrixWorld(true);
  const canCaptureSense = Boolean(captureForSense && visualClient && mountedCameraPose(playerObj, "sensor"));
  if (canCaptureSense) {
    visionCamera.position.copy(offset);
    visionCamera.lookAt(target);
    visionCamera.updateMatrixWorld(true);
  }
  view.prepareFrame({
    cameras: canCaptureSense ? [frontCamera, visionCamera] : [frontCamera],
    compactCrowd: false,
  });
  frameSceneOverlayNodes = getSceneOverlayNodes(view);
  frameRigOverlayNodes = getRigOverlayNodes(view.playerRig);
  renderFrontPreviewTargetPass();
  if (canCaptureSense) {
    const simSecNow = (world.tick ?? 0) / 60;
    const callsBefore = renderer.info.render.calls;
    withCleanSensorOverlays(
      () => {
        const playerRoot = view.playerRig?.root;
        const pVis = playerRoot?.visible;
        if (playerRoot) playerRoot.visible = false;
        try {
          visualClient.capture(view.scene, visionCamera, world.player, simSecNow, world.terrainElevationAt);
        } finally {
          if (playerRoot) playerRoot.visible = pVis;
        }
      },
      { sensorClean: true },
    );
    if (renderer.info.render.calls > callsBefore) {
      lastVisionCaptureTick = world.tick;
      visionCaptureFrames++;
    }
  }
}
let lastFrameWorkMs = 0;
const trailingNearScratch = [], trailingMergedScratch = [], trailingDispatchSet = new Set();
const pursuitCameraInput = {};
const cinematicPostState = {
  speedNorm: 0, turnNorm: 0, impactPulse: 0, nitroIntensity: 0, speedLines: 0, timeS: 0,
  reducedMotion: false, color: "cinematic", lensEffects: true, edgeSmoothing: false, enabled: true,
};
function renderCinematicPostPass() {
  cinematicPost.render(view.scene, camera, cinematicPostState);
}
const reflectionExcluded = new Array(11).fill(null);
// Frames between scene re-renders of the HUD camera thumbnail. The corner inset alone refreshes slowly;
// the full camera screen keeps the faster cadence.
function previewRefreshCadence(grandMetro) {
  if (!grandMetro) return 4;
  const fast = Math.abs(world.player?.speed ?? 0) > 20 || cameraImpactPulse > 0.2 || Boolean(world.pursuit);
  if (!cameraScreenVisible) return isIntegratedApu ? (fast ? 96 : 30) : (fast ? 18 : 12);
  return fast ? 8 : 6;
}
const frameCameras = [null, null, null];
const framePrepareArgs = { cameras: frameCameras, compactCrowd: false };
let lastPreviewTargetWorld = null;
let lastPreviewSensorCam = null;
let lastPreviewRenderFrame = -999;
let deferredPursuitStepPending = false;
let frameSkipScenePass = false;
let avgDisplayDeltaS = 1 / 60;
function frame(time) {
  requestAnimationFrame(frame);
  if (graphicsSuspended || startup.phase === "assets" || startup.phase === "settling") return;
  frameSkipScenePass = false;
  const frameStartMs = performance.now();
  renderer.info.reset();
  const delta = lastTime === null ? 1 / 60 : Math.max(0, (time - lastTime) / 1000);
  lastTime = time;
  // Parallel Futures presentation (cinematic time). The director only scales how many fixed ticks run per
  // display frame; from a committed major decision until restore no tick runs at all.
  pfHoldTicksThisFrame = false;
  // Presentation time advances while the game runs, and also while paused for an inspector replay.
  if (!document.hidden && (!paused || pfLastFrame?.mode === "replay")) pfClockMs += Math.min(100, delta * 1000);
  const pfNowMs = pfClockMs;
  let pfSimScale = 1;
  let pfVisualScale = 1;
  if (pfPresentationAvailable()) {
    const pfFeedSnap = !paused ? getLiveParallelFuturesFeed(world) : null;
    if (pfFeedSnap) pfDirector.observe(pfFeedSnap, pfNowMs);
    pfVisualScale = pfDirector.timeScale(pfNowMs);
    pfSimScale = pfVisualScale;
    // Once a recorded decision is being presented, the World stays at that decision's tick until the
    // restore phase (or a skip) hands time back; only the pre-decision lead runs in slow motion.
    if (pfDirector.isActive() && pfDirector.currentTrace() && pfDirector.phase() !== "restoring" && pfVisualScale < 1) {
      pfSimScale = 0;
    }
  } else if (pfDirector.isActive()) {
    pfDirector.skip(pfNowMs);
  }
  if (pfSimScale === 0 && pfLastTimeScale !== 0) pfFrozenTickProbe = { tick: world.tick, sinceMs: pfNowMs, alphaStart: clock.alpha };
  if (pfSimScale > 0 && pfLastTimeScale === 0 && pfFrozenTickProbe) {
    // Resume from the frame we were showing so the restore is continuous.
    clock.accumulator = Math.min(0.999, pfFrozenTickProbe.alphaShown ?? clock.alpha) * STEP;
    pfFrozenTickProbe = null;
  }
  pfLastTimeScale = pfSimScale;
  pfLastVisualScale = pfVisualScale;
  if (!paused && !document.hidden) pfTimeOffsetS += delta * (1 - pfVisualScale);
  const perspective = environment === "lab" ? ghostPlayback.perspective() : null;
  const replayCity = perspective && views.get(worlds.metro);
  const inTimelineReview = directorTimeline.mode === "review";
  if (!replayCity && !inTimelineReview && !surviveIntroDirector.active && !startup.pending) {
    stepInspectionSteering(delta);
    input();
  }
  const survivalReview = world.pursuit?.survival && world.pursuit.reviewUntilTick;
  const tickBeforeAdvance = world.tick;
  const crazyBudget = world.pursuit?.phase === "running" && Boolean(world.pursuit.crazy?.parking);
  // A slow frame must not queue extra simulation ticks for the next frame (a backlog spiral).
  const heavyActorCount = world.actors?.length ?? 0;
  if (heavySimFrames) {
    if (lastFrameWorkMs < HEAVY_FRAME_EXIT_MS || !hasMetroGraphics(world)) heavySimFrames = false;
  } else if (hasMetroGraphics(world) &&
      ((world.pursuit?.phase === "running" && lastFrameWorkMs > HEAVY_FRAME_ENTER_MS) ||
        (heavyActorCount >= 180 && lastFrameWorkMs > HEAVY_FRAME_ENTER_MS - 1))) {
    heavySimFrames = true;
  }
  const baseBacklogLimit = crazyBudget
    ? CRAZY_BACKLOG_SECONDS
    : world.environment === "metro"
      ? METRO_BACKLOG_SECONDS
      : Infinity;
  const backlogLimit = heavySimFrames ? Math.min(baseBacklogLimit, HEAVY_BACKLOG_SECONDS) : baseBacklogLimit;
  if (clock.maxBacklogSeconds !== backlogLimit) clock.maxBacklogSeconds = backlogLimit;
  if (inTimelineReview) {
    directorTimeline.advance(world, delta);
  } else if (!paused && !document.hidden && !startup.pending) {
    if (
      surviveIntroDirector.active ||
      (environment === SURVIVE_PREVIEW &&
        (survivePreviewSettlingFrames > 0 || performance.now() < survivePreviewHoldUntilMs))
    ) {
      if (survivePreviewSettlingFrames > 0) survivePreviewSettlingFrames--;
      clock = new FixedClock({ maxBacklogSeconds: backlogLimit });
    } else {
      const liveSpeedScale = directorTimeline.playing ? Math.max(0.05, directorTimeline.speed) : 0;
      const timeScale = simTimeScale !== 1 ? simTimeScale : 1;
      if (liveSpeedScale > 0) {
        const activeRun = world.environment === "metro" && world.pursuit?.phase === "running" ? world.pursuit : null;
        const pDriver = activeRun?.frozenDriver;
        const pScan = activeRun?.gta?.scan;
        const aiScanReady = Boolean(
          activeRun &&
          timeScale <= 1 &&
          pDriver &&
          (pDriver.status === "active" || pDriver.status === "waiting-for-scan") &&
          pScan &&
          pDriver.lastTick !== pScan.tick,
        );
        if (delta > 0.008 && delta < 0.026) {
          avgDisplayDeltaS = avgDisplayDeltaS * 0.82 + delta * 0.18;
        } else if (delta >= 0.026 && avgDisplayDeltaS < 0.0176) {
          // A 2-vsync skip (~33.3 ms) on a 60 Hz display is a single hitch, not a 50 Hz display refresh period.
          avgDisplayDeltaS = avgDisplayDeltaS * 0.96 + (1 / 60) * 0.04;
        }
        const sub60Display = avgDisplayDeltaS >= 0.0178;
        const rawEffAdvanceS = delta * (survivalReview && !reducedMotion.matches ? .33 : 1) * liveSpeedScale * timeScale;
        const effAdvanceS = world.environment === "metro" && timeScale <= 1 ? Math.min(rawEffAdvanceS, 0.036) : rawEffAdvanceS;
        let frameSteps;
        let skipScenePassThisFrame = false;
        if (activeRun && timeScale <= 1 && isIntegratedApu) {
          if (clock.maxBacklogSeconds < 0.14) clock.maxBacklogSeconds = 0.14;
          const availTicks = Math.floor((clock.accumulator + effAdvanceS + 1e-6) / STEP);
          if (aiScanReady && !deferredPursuitStepPending) {
            const aiT0 = performance.now();
            stepPursuitDriverOnly();
            if (performance.now() - aiT0 >= 6.0 || (!frameSkipScenePass && lastFrameWorkMs > 7.8)) {
              skipScenePassThisFrame = renderedFrames > 4 && !cameraSnap;
            }
            deferredPursuitStepPending = true;
            frameSteps = 0;
          } else if (deferredPursuitStepPending) {
            deferredPursuitStepPending = false;
            skipScenePassThisFrame = renderedFrames > 4 && !cameraSnap;
            frameSteps = availTicks >= 4 ? 4 : (sub60Display || availTicks >= 3 ? 3 : 2);
          } else {
            // Keep single 60 Hz 2-vsync hitches (availTicks === 2) at 1 step on rendered frames so rendered frames
            // never self-oscillate, draining that extra tick silently on the next deferredPursuitStepPending frame;
            // also pace alternating scene passes if unified-memory bandwidth contention pushed lastFrameWorkMs > 7.8ms.
            const needTwoSteps = sub60Display || availTicks >= 3;
            if (needTwoSteps || (!frameSkipScenePass && lastFrameWorkMs > 7.8)) {
              skipScenePassThisFrame = renderedFrames > 4 && !cameraSnap;
            }
            frameSteps = needTwoSteps ? 2 : 1;
          }
        } else {
          deferredPursuitStepPending = false;
          if (world.environment === "metro" && isIntegratedApu && !frameSkipScenePass && lastFrameWorkMs > 9.5) {
            skipScenePassThisFrame = renderedFrames > 6 && !cameraSnap;
          }
          const allowTwoSteps = !heavySimFrames && (timeScale > 1 || !isIntegratedApu || sub60Display);
          frameSteps = world.environment === "metro" ? (allowTwoSteps ? 2 : 1) : Infinity;
        }
        frameSkipScenePass = skipScenePassThisFrame;
        if (pfSimScale > 0) {
          clock.advance(
            effAdvanceS * pfSimScale,
            stepWorld,
            frameSteps,
          );
        }
      }
    }
  }
  const stepsRanThisFrame = Math.max(0, world.tick - tickBeforeAdvance);
  if (replayCity) {
    if (!lastPerspectiveReplay) {
      $("environmentLabel").textContent = "Recorded Metro playback";
      document.body.setAttribute("data-pako-perspective", "");
    }
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, viewportWidth, viewportHeight);
    lastPerspectiveReplay = perspectiveGhosts.draw(renderer, replayCity, perspective, viewportWidth, viewportHeight);
    mainCalls = totalFrameCalls = renderer.info.render.calls;
    mainTriangles = totalFrameTriangles = renderer.info.render.triangles;
    renderedFrames++;
    lastFrameWorkMs = performance.now() - frameStartMs;
    return;
  }
  if (lastPerspectiveReplay) {
    lastPerspectiveReplay = null;
    document.body.removeAttribute("data-pako-perspective");
    if (environment === "lab") $("environmentLabel").textContent = "Training lab";
    cameraSnap = true;
  }
  updateSurvivalFeedback();
  const activePursuitPreSync = world.pursuit?.phase === "running" ? world.pursuit : null;
  view.setPursuitRoutePreview?.(
    activePursuitPreSync?.frozenDriver?.status === "active"
      ? (activePursuitPreSync.frozenDriver.lastDecision?.planner?.routePreview ?? null)
      : null,
  );
  // While Parallel Futures holds simulation time, ease the rendered interpolation to the decision tick so
  // the visible world settles instead of stopping abruptly.
  let pfSyncAlpha = clock.alpha;
  if (pfSimScale === 0 && pfFrozenTickProbe) {
    const settle = Math.min(1, (pfNowMs - pfFrozenTickProbe.sinceMs) / 260);
    pfSyncAlpha = pfFrozenTickProbe.alphaStart + (1 - pfFrozenTickProbe.alphaStart) * (settle * settle * (3 - 2 * settle));
    pfFrozenTickProbe.alphaShown = pfSyncAlpha;
  }
  const player = view.sync(isInspection() || inTimelineReview ? 1 : pfSyncAlpha);
  if (isInspection() && inspectionPreviewActor) {
    view.playerRig?.update(inspectionPreviewActor, 1);
  }
  if (!reducedMotion?.matches && !paused && !inTimelineReview) {
    updateCelShaderTime(time * 0.001 - pfTimeOffsetS);
  }
  const skipHeavyScanFx = Boolean(isIntegratedApu && world.pursuit?.phase === "running" &&
    (deferredPursuitStepPending || stepsRanThisFrame >= 2 ||
      (stepsRanThisFrame > 0 && ((world.tick % 6 === 0) || Math.floor(world.tick / 6) !== Math.floor(tickBeforeAdvance / 6)))));
  if (view.celAnimation && !skipHeavyScanFx) {
    const celOptions = celAnimationOptions;
    celOptions.paused = paused || inTimelineReview || surviveIntroDirector.active || Boolean(reducedMotion?.matches) || pfVisualScale === 0;
    celOptions.inspection = isInspection();
    celOptions.cutaway = cutaway;
    celOptions.cockpit = cameraMode === "cockpit";
    view.celAnimation.update(world, view.playerRig?.root ?? null, delta * pfVisualScale, celOptions);
    view.playerRig?.root?.updateMatrixWorld?.(true);
    view.celAnimation.group?.updateMatrixWorld?.(true);
  }
  const cinematic = activeCinematic();
  const preview = previewVisible(cinematic);
  // Keep the full scene and camera cadence; the static sun's depth map
  // does not need to be rebuilt up to 60 times a second in a dense City.
  const simSecNow = world.tick / 60;
  const visionIntervalTicks = 6;
  const visionUiOpen = Boolean(cameraScreenVisible || cityPerception?.open ||
    (neuralNetPanel?.open && neuralNetPanel.activeTab === "cv-vision"));
  const activePursuitRunning = world.pursuit?.phase === "running";
  const highSpeedDriving = Math.abs(world.player?.speed ?? 0) > 20;
  const shadowFrames = (world.config.cityVersion ?? 0) >= 5
    ? (isIntegratedApu
        ? (activePursuitRunning ? 120 : highSpeedDriving ? 64 : 36)
        : (activePursuitRunning || highSpeedDriving ? 32 : 24))
    : (world.config.cityVersion ?? 0) >= 4
      ? (isIntegratedApu ? 24 : 16)
      : 1;
  const pursuitAiScanThisFrame = Boolean(
    activePursuitRunning &&
    (deferredPursuitStepPending ||
      stepsRanThisFrame >= 2 ||
      (stepsRanThisFrame > 0 &&
        ((world.tick % 6 === 0) ||
          Math.floor(world.tick / 6) !== Math.floor(tickBeforeAdvance / 6) ||
          (Number.isFinite(world.pursuit?.gta?.scan?.tick) && world.pursuit.gta.scan.tick > tickBeforeAdvance)))),
  );
  let visionIntervalScale = 1, visionAllowed = true;
  if (environment === "metro" && !visionUiOpen) {
    const grandMetroVision = hasMetroGraphics(world);
    if (world.mode === "manual") {
      // Manual driving never consumes CV output while every CV panel is closed.
      visionAllowed = false;
    } else if (world.pursuit) {
      // A pursuit is driven by the range scanner and world sensors; the background camera pass (and its
      // synchronous GPU readback) is skipped while it runs.
      visionAllowed = false;
    } else if (grandMetroVision && world.mode === "auto") {
      // The background camera only needs to stay inside the 750 ms freshness window: every 0.3 s while cruising.
      visionIntervalScale = 3;
      const scanTick = world.pursuit?.gta?.scan?.tick;
      const planRanThisFrame = stepsRanThisFrame > 0 && Number.isFinite(scanTick) && scanTick >= tickBeforeAdvance;
      const impactThisFrame = (world.player?.vehicle?.damage?.impactCount ?? 0) > lastImpactCount;
      // Never stack the camera pass on a planner scan, impact, sun-shadow refresh or thumbnail render.
      const sinceShadow = renderedFrames - lastShadowFrame;
      const shadowDueNow = world === lastShadowWorld && sinceShadow >= shadowFrames && sinceShadow < shadowFrames + 3;
      const thumbnailCadence = previewRefreshCadence(true);
      const thumbnailDueNow = Boolean(previewVisible(cinematic)) && sensorCamera !== "front" &&
        renderedFrames - lastPreviewRenderFrame >= thumbnailCadence - 1 &&
        renderedFrames - lastPreviewRenderFrame < thumbnailCadence + 3;
      if (planRanThisFrame || impactThisFrame || shadowDueNow || thumbnailDueNow) visionAllowed = false;
    }
  }
  const wantVisionSample = Boolean(
    !startup.pending && directorTimeline.mode !== "review" && visionAllowed &&
    (visualClient.enabled || cameraScreenVisible || cityPerception.open || (neuralNetPanel?.open && neuralNetPanel.activeTab === "cv-vision")) &&
      (world.tick < lastVisionCaptureTick || world.tick - lastVisionCaptureTick >= visionIntervalTicks * visionIntervalScale),
  );
  const currentImpactsPre = world.player?.vehicle?.damage?.impactCount ?? 0;
  const deferShadowOnHeavyTick =
    pursuitAiScanThisFrame ||
    (environment === "metro" &&
      world === lastShadowWorld &&
      renderedFrames - lastShadowFrame < shadowFrames + 16 &&
      (stepsRanThisFrame > 0 ||
        currentImpactsPre > lastImpactCount ||
        lastFrameWorkMs > 11.0));
  const shadowForced = (environment !== "metro" || world !== lastShadowWorld ||
    isInspection() || cameraSnap || appliedCutaway !== cutaway) && !pursuitAiScanThisFrame;
  shadowDeferrable = false;
  if (shadowForced ||
      (!wantVisionSample && !deferShadowOnHeavyTick && renderedFrames - lastShadowFrame >= shadowFrames)) {
    renderer.shadowMap.needsUpdate = true;
    lastShadowWorld = world;
    lastShadowFrame = renderedFrames;
    shadowPassFrames++;
    shadowDeferrable = !shadowForced && lastShadowDeferredFrame !== renderedFrames - 1;
  }
  if (view.playerRig) {
    view.playerRig.setCockpitMode?.(cameraMode === "cockpit");
    if (inspectionRig !== view.playerRig || appliedCutaway !== cutaway || appliedSensors !== sensorView) {
      view.playerRig.setInspection({ cutaway, sensors: sensorView });
      inspectionRig = view.playerRig;
      appliedCutaway = cutaway;
      appliedSensors = sensorView;
    }
  }
  forward.set(Math.sin(player.rotation.y), 0, Math.cos(player.rotation.y));
  const personRoot = focusedPersonId ? view.roots.get(focusedPersonId)?.root : null;
  const pursuitShot = cinematic && !personRoot && cameraMode === "chase" ? cinematic : null;
  const grandCityMetro = hasMetroGraphics(world);
  if (!directorPanel?.open && fleetDisplayScale !== useFleetDisplayScale()) resize();
  const recoveryDriver = (cinematic && !personRoot ? cinematic : pursuitShot)?.frozenDriver;
  const recovery = recoveryDriver?.lastDecision?.planner?.recovery;
  const recoveryCue = grandCityMetro && recoveryDriver?.status === "active" && !cutaway && !sensorView &&
    recovery && world.tick - recovery.tick <= PURSUIT_SCAN_TICKS ? recovery : null;
  const currentImpacts = world.player?.vehicle?.damage?.impactCount ?? 0;
  if (world !== lastImpactWorld) {
    lastImpactWorld = world;
    lastImpactCount = currentImpacts;
    cameraImpactPulse = 0;
  } else if (currentImpacts > lastImpactCount) {
    cameraImpactPulse = 1;
    lastImpactCount = currentImpacts;
    if (environment === "metro" && !world.pursuit?.survival && !paused && !document.hidden) {
      const intensity = Math.min(1, (world.player.vehicle?.damage?.lastImpact?.closingSpeedMps ?? 4) / 14);
      pursuitAudio.play({ type: "impact", intensity });
    }
  } else {
    cameraImpactPulse *= Math.exp(-5.5 * Math.max(0, Math.min(delta || 0, 0.1)));
    if (cameraImpactPulse < 1e-4) cameraImpactPulse = 0;
  }
  const applyMainPursuitCamera = (snapOverride = null) => {
    const packActive = Boolean(pursuitShot && isPackPursuit(pursuitShot.variant));
    const prevSpeed = world.player.previous?.speed ?? world.player.speed ?? 0;
    const accelMps2 = world.sensors?.imu?.longitudinalAccelMps2
      ?? ((world.player.speed ?? 0) - prevSpeed) * 60;
    const surfKind = world.player.vehicle?.surface?.kind ?? "asphalt";
    const baseRough = surfKind === "cobble" ? 0.78 : surfKind === "sand" ? 0.62 : surfKind === "water" ? 0.28 : 0.16;
    const activeScrape = world.player.vehicle?.interaction?.scraping;
    const scrapeIntensity = activeScrape?.active ? (activeScrape.intensity ?? 0) : 0;
    const surfaceRoughness = Math.min(1, Math.max(baseRough + (world.player.curbSupportId ? 0.42 : 0), scrapeIntensity * 0.85));
    const nearbyTrailingVehicles = trailingNearScratch;
    nearbyTrailingVehicles.length = 0;
    if (world.actorIndex) {
      const found = world.actorIndex.near(world.player, 20);
      for (let i = 0; i < found.length; i++) {
        const actor = found[i];
        if (actor !== world.player && actor.type === "vehicle") nearbyTrailingVehicles.push(actor);
      }
    }
    let trailingSet = nearbyTrailingVehicles;
    if (pursuitShot?.gta?.config.ruleset === "dispatch-v1" && pursuitShot.patrols.size > 0) {
      trailingDispatchSet.clear();
      for (const patrol of pursuitShot.patrols) trailingDispatchSet.add(patrol);
      for (let i = 0; i < nearbyTrailingVehicles.length; i++) trailingDispatchSet.add(nearbyTrailingVehicles[i]);
      trailingMergedScratch.length = 0;
      for (const vehicle of trailingDispatchSet) trailingMergedScratch.push(vehicle);
      trailingSet = trailingMergedScratch;
    }
    const input = pursuitCameraInput;
    input.position = player.position;
    input.heading = player.rotation.y;
    input.speedMps = Math.abs(world.player.speed);
    input.streetWidthM = onRoadLimit(world, world.player).width;
    input.staticIndex = world.staticIndex;
    input.terrainElevationAt = world.terrainElevationAt;
    input.deltaS = delta;
    input.snap = snapOverride !== null ? snapOverride : (cameraSnap || pursuitShot !== lastPursuitShot);
    input.pack = packActive;
    input.packLab = Boolean(pursuitShot?.packLab && pursuitShot.patrols.size >= 3);
    input.cityChase = Boolean(pursuitShot?.cityChase);
    input.cameraStyle = packActive ? "auto" : chaseCameraStyle;
    input.showChasePack = isSustainedCityPack(pursuitShot);
    input.showRecovery = Boolean(recoveryCue);
    input.trailingVehicles = trailingSet.length ? trailingSet : null;
    input.impactReview = Boolean(pursuitShot && (pursuitShot.metrics.terminalCause === "pedestrian-impact" || Boolean(survivalReview && !reducedMotion.matches)));
    input.cinematicMotion = grandCityMetro && !packActive;
    input.accelMps2 = accelMps2;
    input.slipRad = world.player.chaseSlipRad ?? world.player.arcadeSlip ?? 0;
    input.surfaceRoughness = surfaceRoughness;
    input.impactPulse = Math.max(cameraImpactPulse, scrapeIntensity * 0.28);
    pursuitCamera.update(camera, input);
    if (world.terrainElevationAt) {
      const minCamY = 0.12 + world.terrainElevationAt(camera.position.x, camera.position.z) + 1.15;
      if (camera.position.y < minCamY) camera.position.y = minCamY;
    }
  };
  if (freeCameraShotOverride) {
    camera.up.set(0, 1, 0);
    camera.position.set(
      freeCameraShotOverride.pos.x,
      freeCameraShotOverride.pos.y,
      freeCameraShotOverride.pos.z,
    );
    camera.lookAt(
      freeCameraShotOverride.lookAt.x,
      freeCameraShotOverride.lookAt.y,
      freeCameraShotOverride.lookAt.z,
    );
  } else if (surviveIntroDirector.active) {
    const nowPerfMs = performance.now();
    let handoffTarget = null;
    if (surviveIntroDirector.isHandoffPhase(nowPerfMs) && (pursuitShot || (grandCityMetro && cameraMode === "chase"))) {
      if (Math.abs(camera.fov - DEFAULT_CAMERA_FOV) > 1e-4) {
        camera.fov = DEFAULT_CAMERA_FOV;
        camera.updateProjectionMatrix();
      }
      applyMainPursuitCamera(true);
      introHandoffPos.copy(camera.position);
      camera.getWorldDirection(introHandoffLookAt);
      introHandoffLookAt.multiplyScalar(12).add(introHandoffPos);
      handoffTarget = {
        position: introHandoffPos,
        lookAt: introHandoffLookAt,
        fov: camera.fov,
      };
    }
    const introFrame = surviveIntroDirector.update(camera, player, world, nowPerfMs, handoffTarget);
    syncSurviveIntroBanner(introFrame.active ? introFrame : null);
    if (!introFrame.active && !handoffTarget) {
      if (Math.abs(camera.fov - DEFAULT_CAMERA_FOV) > 1e-4) {
        camera.fov = DEFAULT_CAMERA_FOV;
        camera.updateProjectionMatrix();
      }
      cameraSnap = true;
    }
  } else if (personRoot) {
    camera.up.set(0, 1, 0);
    const person = world.actors.find((actor) => actor.id === focusedPersonId);
    target.copy(personRoot.position);
    target.y += (person.body?.heightM ?? 1.78) * 0.55;
    if (cameraSnap) {
      camera.position.copy(target);
      camera.position.add(new THREE.Vector3(3.2, 1, -4.2));
    } else {
      offset.subVectors(target, orbit.target);
      camera.position.add(offset);
    }
    orbit.target.copy(target);
    orbit.update();
  } else if (cameraMode !== "chase" && mountedCameraPose(player, cameraMode)) {
    camera.up.set(0, 1, 0);
    if (isInspection()) {
      if (cameraSnap) {
        camera.position.copy(offset);
        orbit.target.copy(target);
      }
      orbit.update();
    } else {
      camera.position.copy(offset);
      camera.lookAt(target);
    }
  } else if (directorCameras.orbit.userActive && cameraMode === "chase") {
    directorCameras.updateMainOrbitCamera(camera, player, world);
  } else if (pursuitShot || (grandCityMetro && cameraMode === "chase")) {
    applyMainPursuitCamera();
  } else {
    camera.up.set(0, 1, 0);
    const openPursuit = world.pursuit?.variant === "rush" && world.pursuit.phase === "running" &&
      onRoadLimit(world, world.player).width >= 10;
    offset.copy(player.position).addScaledVector(forward, openPursuit ? -19.8 : -10.5);
    if (openPursuit) {
      offset.x += forward.z * 3.2;
      offset.z -= forward.x * 3.2;
    }
    offset.y += openPursuit ? 8.5 : 5;
    camera.position.lerp(offset, cameraSnap ? 1 : 1 - Math.exp(-delta * 6));
    target.copy(player.position).addScaledVector(forward, openPursuit ? -3 : 5);
    target.y += 1;
    camera.lookAt(target);
  }
  // Parallel Futures camera choreography (cinematic time): blended from/to the pose computed above.
  if (pfPresentationAvailable() && pfDirector.isActive() && !freeCameraShotOverride && !surviveIntroDirector.active && !isInspection()) {
    camera.getWorldDirection(pfCameraDir);
    const pfChasePose = {
      position: { x: camera.position.x, y: camera.position.y, z: camera.position.z },
      lookAt: { x: camera.position.x + pfCameraDir.x * 12, y: camera.position.y + pfCameraDir.y * 12, z: camera.position.z + pfCameraDir.z * 12 },
      fov: camera.fov,
      aspect: camera.aspect,
    };
    const pfPose = pfDirector.cameraPose(pfNowMs, parallelFuturesEgoPose(player), pfChasePose);
    if (pfPose) {
      camera.up.set(0, 1, 0);
      camera.position.set(pfPose.position.x, pfPose.position.y, pfPose.position.z);
      camera.lookAt(pfPose.lookAt.x, pfPose.lookAt.y, pfPose.lookAt.z);
      if (Number.isFinite(pfPose.fov) && Math.abs(camera.fov - pfPose.fov) > 1e-3) {
        camera.fov = pfPose.fov;
        camera.updateProjectionMatrix();
      }
      pfCameraOverrideActive = true;
    }
  } else if (pfCameraOverrideActive) {
    pfCameraOverrideActive = false;
    if (Math.abs(camera.fov - DEFAULT_CAMERA_FOV) > 1e-4) {
      camera.fov = DEFAULT_CAMERA_FOV;
      camera.updateProjectionMatrix();
    }
  }
  lastPursuitShot = pursuitShot;
  // The high chase eye needs more depth precision for layered paving.
  const near = isPackPursuit(pursuitShot?.variant) && camera.position.distanceToSquared(player.position) >= 144
    ? 2.4 : 0.1;
  if (camera.near !== near) {
    camera.near = near;
    camera.updateProjectionMatrix();
  }
  cameraSnap = false;
  if (mountedCameraPose(player, sensorCamera === "rear" ? "sensor-rear" : "sensor")) {
    frontCamera.position.copy(offset);
    frontCamera.lookAt(target);
  } else {
    frontCamera.position.copy(player.position).addScaledVector(forward, 1.5);
    frontCamera.position.y += 1.25;
    frontCamera.lookAt(target.copy(frontCamera.position).addScaledVector(forward, 20));
  }
  frontCamera.updateMatrixWorld(true);
  const captureVision =
    (visualClient.enabled || cameraScreenVisible || cityPerception.open || (neuralNetPanel?.open && neuralNetPanel.activeTab === "cv-vision")) &&
    mountedCameraPose(player, "sensor");
  if (captureVision) {
    visionCamera.position.copy(offset);
    visionCamera.lookAt(target);
    visionCamera.updateMatrixWorld(true);
  }
  view.selectedPersonId = $("peopleToggleBtn").getAttribute("aria-expanded") === "true" ? selectedPersonId : null;
  const directorActive = Boolean(directorPanel?.open);
  const preparedDirectorCams = directorActive
    ? directorCameras.prepareCameras(
        player,
        world,
        view.playerRig,
        directorPanel.collectTileRects(),
        viewportWidth,
        viewportHeight,
      )
    : null;
  const extraPreviewCam = !directorActive && preview ? frontCamera : null;
  const extraVisionCam = captureVision && wantVisionSample && cameraMode !== "chase" ? visionCamera : null;
  const compactCrowd = Boolean(isIntegratedApu &&
    ["auto", "performance"].includes(graphics.value.preset));
  let prepareArgs = framePrepareArgs;
  if (directorActive && preparedDirectorCams?.length) {
    prepareArgs = {
      cameras: [...preparedDirectorCams.map((entry) => entry.camera), extraVisionCam],
      compactCrowd,
    };
  } else {
    frameCameras[0] = camera;
    frameCameras[1] = extraPreviewCam;
    frameCameras[2] = extraVisionCam;
    framePrepareArgs.compactCrowd = compactCrowd;
    framePrepareArgs.skipResidency = Boolean(pursuitAiScanThisFrame && renderedFrames > 4);
  }
  if (!(frameSkipScenePass && view._residencyPrimedOnce && !directorActive)) {
    view.prepareFrame(prepareArgs);
  }
  const simVisualTimeS = time * 0.001 - pfTimeOffsetS;
  updateCelShaderTime(simVisualTimeS);
  syncScenarioLighting();
  view.updateNoirEnvironment?.({
    camera,
    cameraMode,
    timeS: simVisualTimeS,
    rainOverride: weatherRainOverride,
    wetnessOverride: weatherWetnessOverride,
  });
  const cityAudioRolling =
    (environment === "metro" || environment === SURVIVE_PREVIEW || environment === "pursuit") &&
    !paused &&
    !document.hidden &&
    !inTimelineReview;
  if (!(isIntegratedApu && pursuitAiScanThisFrame)) {
    pursuitAudio.update(world, cityAudioRolling, {
      rainRate: effectiveRainRate(),
      wetness: effectiveWetness(),
      cameraMode: cameraMode === "cockpit" ? "driver" : cameraMode,
      cameraPos: camera.position,
      cameraHeading: Math.atan2(-camera.matrixWorld.elements[8], -camera.matrixWorld.elements[10]),
    });
  }
  const minDirtyShadowFrames = isIntegratedApu ? (activePursuitRunning ? 120 : 48) : 12;
  if (view._shadowFrustumDirty && !pursuitAiScanThisFrame && renderedFrames - lastShadowFrame >= minDirtyShadowFrames) {
    view._shadowFrustumDirty = false;
    renderer.shadowMap.needsUpdate = true;
    lastShadowWorld = world;
    lastShadowFrame = renderedFrames;
    shadowPassFrames++;
    shadowDeferrable = false;
  }
  const sceneOverlayNodes = getSceneOverlayNodes(view);
  const rigOverlayNodes = getRigOverlayNodes(view.playerRig);
  frameSceneOverlayNodes = sceneOverlayNodes;
  frameRigOverlayNodes = rigOverlayNodes;
  let didVisionCaptureThisFrame = false;
  let reflectionCapturedThisFrame = false;
  if (captureVision && wantVisionSample) {
    const callsBeforeCap = renderer.info.render.calls;
    withCleanSensorOverlays(() => {
      const playerRoot = view.playerRig?.root;
      const pVis = playerRoot?.visible;
      if (playerRoot) playerRoot.visible = false;
      try {
        visualClient.capture(view.scene, visionCamera, world.player, simSecNow, world.terrainElevationAt);
      } finally {
        if (playerRoot) playerRoot.visible = pVis;
      }
    });
    if (renderer.info.render.calls > callsBeforeCap) {
      lastVisionCaptureTick = world.tick;
      visionCaptureFrames++;
      didVisionCaptureThisFrame = true;
      if (visualClient.previewFrame) {
        const slot = visionPreviewRing[visionPreviewRingCursor];
        visionPreviewRingCursor = (visionPreviewRingCursor + 1) % VISION_PREVIEW_RING_SIZE;
        slot.streamId = visualClient.previewFrame.streamId;
        slot.frameId = visualClient.previewFrame.frameId;
        slot.frame = visualClient.previewFrame;
      }
    }
  }
  renderer.setScissorTest(false);
  renderer.setViewport(0, 0, viewportWidth, viewportHeight);
  const routeVisible = view.route.visible;
  const activePursuit = world.pursuit?.phase === "running" ? world.pursuit : null;
  const showForecastGhosts = (environment === "metro" || environment === SURVIVE_PREVIEW) && !isInspection();
  const wantForecastUpdate =
    showForecastGhosts &&
    Boolean(
      cityPerception?.open ||
      sensorView ||
      cameraScreenVisible ||
      isInspectorPanelOpen(),
    );
  if (wantForecastUpdate) {
    const pursuitScan = activePursuit?.gta?.scan;
    if (!pursuitScan && (senseWorld !== world || !senseScan || (!paused && (world.tick < senseScan.tick || world.tick - senseScan.tick >= senseScanInterval())))) {
      senseWorld = world;
      senseScan = senseScanner.sample(world);
    }
    const mountedNow = pedestrianForecastView.group.parent !== view.scene;
    if (mountedNow) view.scene.add(pedestrianForecastView.group);
    const activeScan = pursuitScan || senseScan;
    const scanChanged = activeScan && activeScan.tick !== lastSenseScanTick;
    const shadowUpdatedThisFrame = lastShadowFrame === renderedFrames;
    if (mountedNow || scanChanged || (cityPerception.open && !shadowUpdatedThisFrame && time - lastPerceptionTime > 150)) {
      if (cityPerception.open) lastPerceptionTime = time;
      lastSenseScanTick = activeScan?.tick ?? -1;
      const evidence = (cityPerception.open || visualClient.enabled) ? currentCameraEvidence() : null;
      const matchedPair = !cityPerception.open && evidence ? pairCameraEvidence(evidence) : null;
      senseForecasts = cityPerception.open
        ? cityPerception.update({ scan: activeScan, tick: world.tick, evidence, paused })
        : pedestrianForecasts({ scan: activeScan, tick: world.tick, pair: matchedPair, paused });
      pedestrianForecastView.update(senseForecasts, view.sampleRoadElevationAt ?? world.terrainElevationAt);
      pedestrianForecastView.group.updateMatrixWorld(true);
    }
  }
  pedestrianForecastView.group.visible =
    Boolean(cityPerception.open || sensorView || cameraScreenVisible) &&
    showForecastGhosts &&
    senseForecasts.length > 0;
  if (grandCityMetro && view.metroSkinnedPrototypes?.size > (view.metroSkinnedCompiled?.size ?? 0) &&
      renderedFrames % 15 === 0) {
    // actorDiagnostics() builds sorted lists; only ask while a prototype is still uncompiled.
    const ad = view.actorDiagnostics?.();
    if ((ad?.loadingPeopleAssets ?? 0) === 0 && (ad?.unwarmedPeopleAssets ?? 0) > 0) {
      prewarmPrototypesOnly(view.scene, view);
      view._allPeoplePrewarmed = true;
    }
  }
  const withChaseSuvCull =
    cameraMode === "chase" && !cutaway && !sensorView && view.playerRig?.withExteriorChaseCulling
      ? view.playerRig.withExteriorChaseCulling
      : (fn) => fn();
  if (directorActive && preparedDirectorCams?.length) {
    const beforeCalls = renderer.info.render.calls;
    const beforeTris = renderer.info.render.triangles;
    const prevToneMapping = renderer.toneMapping;
    const baseExposure = renderer.toneMappingExposure;
    const dirNightWeight = grandCityMetro
      ? (getDriveCandidate(activeVisualCandidateId)?.nightWeight ?? 0)
      : 0;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0 + 0.68 * dirNightWeight;
    try {
      withChaseSuvCull(() => {
        directorCameras.renderMultiView(renderer, view.scene, preparedDirectorCams, {
          hideRigForFrontRear: !cutaway,
          playerRigRoot: view.playerRig?.root ?? null,
          viewportWidth,
          viewportHeight,
        });
      });
    } finally {
      renderer.toneMapping = prevToneMapping;
      renderer.toneMappingExposure = baseExposure;
    }
    mainCalls = renderer.info.render.calls - beforeCalls;
    mainTriangles = renderer.info.render.triangles - beforeTris;
    directorPanel.update({
      clearance: measurePlayerClearance(world),
      speedMps: world.player.speed,
      safetyLabel: $("safetyStatus")?.textContent ?? "Ready",
      cameraEntries: preparedDirectorCams,
    });
  } else if (grandCityMetro) {
    const camDiag = cameraMode === "chase" ? pursuitCamera.diagnostics() : null;
    const settings = graphics.value;
    const streetSurfaces = view.streetSurfaces;
    const baseExposure = renderer.toneMappingExposure;
    const apuBounceRed = isIntegratedApu ? sceneOverlayNodes.bounceRed : null;
    const apuBounceBlue = isIntegratedApu ? sceneOverlayNodes.bounceBlue : null;
    const apuStreetPt = isIntegratedApu ? sceneOverlayNodes.streetPt : null;
    const apuSculptPt = isIntegratedApu ? sceneOverlayNodes.sculptPt : null;
    const prevRedVis = apuBounceRed?.visible;
    const prevBlueVis = apuBounceBlue?.visible;
    const prevStreetPtVis = apuStreetPt?.visible;
    const prevSculptPtVis = apuSculptPt?.visible;
    if (apuBounceRed) apuBounceRed.visible = false;
    if (apuBounceBlue) apuBounceBlue.visible = false;
    if (apuStreetPt) apuStreetPt.visible = false;
    if (apuSculptPt) apuSculptPt.visible = false;
    try {
      const reflectionPlanes = streetSurfaces?.reflectionPlanes;
      const currentWetness = effectiveWetness();
      if (currentWetness < 0.06 || isIntegratedApu) {
        lastWetReflectionSample = null;
        metroReflections.clear();
      } else if (settings.reflections === "live" && supportsLiveReflections && reflectionPlanes?.length) {
        const allowCaptureNow = !activePursuitRunning || renderedFrames % 4 === 0 || !lastWetReflectionSample;
        if (allowCaptureNow) {
          const reflectionCapturesBefore = metroReflections.captureCount();
          const excluded = reflectionExcluded;
          excluded[0] = view.route; excluded[1] = view.trajectoryOverlays;
          excluded[2] = pedestrianForecastView.group; excluded[3] = pursuitRecoveryView.group;
          excluded[4] = view.crashEffects?.layer; excluded[5] = view.celAnimation?.group;
          excluded[6] = view.contactShadows?.mesh; excluded[7] = streetSurfaces.fxGroup;
          excluded[8] = rigOverlayNodes?.debugRays; excluded[9] = sceneOverlayNodes.pursuitHalos;
          // Small props and distant silhouettes add little to a rippled puddle; leave them out of the pass.
          excluded[10] = view.cityProps?.root ?? null;
          const silhouetteMeshes = view.metroSilhouettes?.meshList;
          let excludedCount = 11;
          if (view.rainAtmosphere?.root) excluded[excludedCount++] = view.rainAtmosphere.root;
          if (silhouetteMeshes) for (let i = 0; i < silhouetteMeshes.length; i++) excluded[excludedCount++] = silhouetteMeshes[i];
          excluded.length = excludedCount;
          const reflection = metroReflections.capture(view.scene, camera, reflectionPlanes, time, excluded);
          lastWetReflectionSample = reflection;
          streetSurfaces.setLiveReflection(reflection);
          reflectionCapturedThisFrame = metroReflections.captureCount() > reflectionCapturesBefore;
          // A fresh reflection pass already costs a scene render; move the sun-shadow refresh to the next frame.
          if (shadowDeferrable && renderer.shadowMap.needsUpdate && reflectionCapturedThisFrame) {
            renderer.shadowMap.needsUpdate = false;
            shadowPassFrames--;
            lastShadowFrame = renderedFrames - 99;
            lastShadowDeferredFrame = renderedFrames;
          }
        } else {
          streetSurfaces.setLiveReflection(lastWetReflectionSample);
        }
      } else {
        lastWetReflectionSample = null;
        metroReflections.clear();
      }
      view.metroMaterialDetail?.setEnabled(settings.detail === "fine");
      const scenarioExposure = scenarioExposureScale();
      renderer.toneMappingExposure = baseExposure * settings.exposure / 100 * scenarioExposure;
      pursuitRecoveryView.group.visible = pursuitRecoveryView.update(
        view.scene, recoveryCue, world.player, view.sampleRoadElevationAt ?? world.terrainElevationAt);
      const emgLiveDiag = getLiveEmergencyDiagnostics(world);
      if (emgLiveDiag?.active) {
        emergencyTrajectoryView.update(
          view.scene,
          emgLiveDiag.displayFrame,
          view.sampleRoadElevationAt ?? world.terrainElevationAt,
        );
      } else {
        emergencyTrajectoryView.clear();
      }
      const activeNitroIntensity = world.player.nitroIntensity ?? (world.player.nitroActive ? 1 : 0);
      const effSpeedNorm = camDiag ? camDiag.speedNorm : Math.min(1, Math.abs(world.player.speed ?? 0) / 19);
      const postState = cinematicPostState;
      postState.speedNorm = effSpeedNorm;
      postState.turnNorm = camDiag ? camDiag.turnNorm : 0;
      postState.impactPulse = cameraImpactPulse;
      postState.nitroIntensity = activeNitroIntensity;
      postState.speedLines = 1;
      postState.timeS = time * 0.001;
      postState.reducedMotion = Boolean(reducedMotion?.matches);
      postState.color = settings.color;
      postState.exposureScale = settings.exposure / 100 * scenarioExposure;
      postState.celMode = true;
      postState.outlineStrength = 0;
      postState.lensEffects = settings.lensEffects;
      postState.edgeSmoothing = settings.edgeSmoothing;
      postState.driverRain = cameraMode === "cockpit" ? effectiveRainRate() : 0;
      postState.reuseSceneTarget = Boolean(frameSkipScenePass && !directorActive);
      postState.enabled = true;
      const pfPost = pfDirector.isActive() ? pfDirector.postState(pfNowMs) : null;
      postState.timeFreeze = pfPost?.timeFreeze ?? 0;
      postState.temporalDistortion = pfPost?.temporalDistortion ?? 0;
      postState.focusUv = pfPost?.focusUv ?? null;
      withChaseSuvCull(renderCinematicPostPass);
      try {
        renderParallelFuturesOverlay(pfNowMs, player);
      } catch (error) {
        reportParallelFuturesOverlayFailure(error);
      }
    } finally {
      pursuitRecoveryView.group.visible = false;
      renderer.toneMappingExposure = baseExposure;
      view.metroMaterialDetail?.setEnabled(false);
      streetSurfaces?.setLiveReflection(null);
      if (apuBounceRed) apuBounceRed.visible = prevRedVis;
      if (apuBounceBlue) apuBounceBlue.visible = prevBlueVis;
      if (apuStreetPt) apuStreetPt.visible = prevStreetPtVis;
      if (apuSculptPt) apuSculptPt.visible = prevSculptPtVis;
    }
    const postStats = cinematicPost.stats();
    mainCalls = postStats.sceneCalls + postStats.postCalls;
    mainTriangles = postStats.sceneTriangles + 1;
  } else {
    const postState = cinematicPostState;
    postState.speedNorm = Math.min(1, Math.abs(world.player?.speed ?? 0) / 19);
    postState.turnNorm = 0;
    postState.impactPulse = cameraImpactPulse;
    postState.nitroIntensity = world.player?.nitroIntensity ?? (world.player?.nitroActive ? 1 : 0);
    postState.speedLines = environment === "metro" ? 0 : undefined;
    postState.timeS = time * 0.001;
    postState.reducedMotion = Boolean(reducedMotion?.matches);
    postState.color = "cinematic";
    postState.exposureScale = (graphics.value?.exposure ?? 100) / 100;
    postState.celMode = environment === "metro";
    postState.outlineStrength = 0;
    postState.lensEffects = true;
    postState.edgeSmoothing = Boolean(graphics.value?.edgeSmoothing);
    postState.reuseSceneTarget = false;
    postState.enabled = true;
    withChaseSuvCull(renderCinematicPostPass);
    const postStats = cinematicPost.stats();
    mainCalls = postStats.sceneCalls + postStats.postCalls;
    mainTriangles = postStats.sceneTriangles + 1;
  }
  pedestrianForecastView.group.visible = false;
  if (pfOverlayFrameSerial !== renderedFrames) {
    pfLastFrame = null;
    clearParallelFuturesView();
    pfHud.update({});
    syncParallelFuturesCinematic();
  }
  if (pfRecorder && pfRecorder.frames.length < pfRecorder.maxFrames) {
    pfRecorder.frames.push({
      clockMs: pfNowMs,
      phase: pfDirector.phase(),
      active: pfDirector.isActive(),
      traceId: pfDirector.currentTrace()?.traceId ?? null,
      selectedId: pfLastFrame?.active ? pfLastFrame.selectedId : null,
      visibleFutures: pfLastFrame?.active ? pfLastFrame.candidates.reduce((n, c) => n + (c.visible ? 1 : 0), 0) : 0,
      simScale: pfSimScale,
      visualScale: pfVisualScale,
      tick: world.tick,
      overlayDrawn: pfViewDirty,
      camera: [camera.position.x, camera.position.y, camera.position.z, camera.fov],
      timeFreeze: cinematicPostState.timeFreeze ?? 0,
    });
  }
  renderedFrames++;
  // The HUD inset needs work only while it can actually be seen: enabled, a real viewport and a visible page.
  const previewOnScreen = Boolean(preview && !document.hidden &&
    (previewViewport?.width ?? 0) >= 8 && (previewViewport?.height ?? 0) >= 8);
  if (previewOnScreen) {
    frontPreviewFrames++;
    const { x, y, width, height } = previewViewport;
    const activePreviewTarget = frontPreviewTarget;
    let displayedFrame = null;
    if (visualClient?.enabled && sensorCamera === "front" && visualClient.previewFrame) {
      const latestRes = visualClient.status?.result;
      const matchedSlot = latestRes
        ? visionPreviewRing.find(
            (slot) => slot.streamId === latestRes.streamId && slot.frameId === latestRes.frameId && slot.frame,
          )
        : null;
      displayedFrame = matchedSlot ? matchedSlot.frame : visualClient.previewFrame;
    } else if (didVisionCaptureThisFrame && sensorCamera === "front" && visualClient?.previewFrame) {
      displayedFrame = visualClient.previewFrame;
    }
    const shadowJustUpdated = lastShadowFrame === renderedFrames - 1;
    // Render stylized #DRIVE lighting, sky dome, fog, and ACESFilmicToneMapping into frontPreviewTarget
    // so FRONT CAMERA visually matches the main viewport (never blitting raw uCelSensorClean=1 buffer).
    const previewCadence = previewRefreshCadence(grandCityMetro);
    const forceFreshPreview =
      (!grandCityMetro && environment !== "metro") ||
      lastPreviewTargetWorld !== world ||
      lastPreviewSensorCam !== sensorCamera ||
      renderedFrames - lastPreviewRenderFrame >= previewCadence;
    const heavyPassThisFrame = shadowJustUpdated || reflectionCapturedThisFrame || pursuitAiScanThisFrame;
    if (
      forceFreshPreview &&
      (!heavyPassThisFrame ||
        lastPreviewTargetWorld !== world ||
        lastPreviewSensorCam !== sensorCamera ||
        renderedFrames - lastPreviewRenderFrame >= previewCadence + 3)
    ) {
      renderFrontPreviewTargetPass();
    }
    previewBlitMat.map = activePreviewTarget.texture;
    renderer.setScissorTest(true);
    renderer.setScissor(x, y, width, height);
    renderer.setViewport(x, y, width, height);
    renderer.clearDepth();
    renderer.render(previewBlitScene, previewBlitCam);
    perceptionOverlay.setDisplayedFrame(displayedFrame);
    perceptionOverlay.setViewport(previewViewport);
    if (time - lastFrame > 1000 && !startup.pending) {
      const asyncB64 = displayedFrame
        ? visualClient.getFrame(displayedFrame.streamId, displayedFrame.frameId)?.imageJpegBase64 ?? null
        : null;
      bridge.sendFrame(activePreviewTarget, asyncB64);
      lastFrame = time;
    }
    renderer.setScissorTest(false);
  }
  view.route.visible = routeVisible;
  totalFrameCalls = renderer.info.render.calls;
  totalFrameTriangles = renderer.info.render.triangles;
  const metroShadowJustUpdated = environment === "metro" && lastShadowFrame === renderedFrames - 1;
  if (time - lastUI > 180 && !metroShadowJustUpdated && !pursuitAiScanThisFrame && (environment !== "metro" || lastPerceptionTime !== time)) {
    updateUI();
    lastUI = time;
  } else if (neuralNetPanel?.open && stepsRanThisFrame > 0) {
    updateNeuralNetworkPanel();
  }
  lastFrameWorkMs = performance.now() - frameStartMs;
}
renderer.domElement.addEventListener("webglcontextlost", event => {
  event.preventDefault();
  graphicsSuspended = true;
  keys.clear();
  touchPursuit.clear();
  touchNitroActive = false;
  reverseStopLatchUntilMs = 0;
  lastInput = "";
  lastTime = null;
  clock = new FixedClock();
  world.command({ type: "visual-reset", streamId: visualClient.reset() });
  perceptionOverlay.setExternal(null);
  pursuitAudio.quiet();
  updateUI();
});
renderer.domElement.addEventListener("webglcontextrestored", () => {
  graphicsSuspended = false;
  lastTime = null;
  lastPreviewRenderFrame = lastVisionCaptureTick = -999;
  lastShadowWorld = null;
  metroReflections.clear();
  cameraSnap = true;
  resize();
  updateUI();
});
activate("metro");
if (isIntegratedApu && view?.scene) {
  const initNodes = getSceneOverlayNodes(view);
  if (initNodes.streetPt) initNodes.streetPt.visible = false;
  if (initNodes.sculptPt) initNodes.sculptPt.visible = false;
}
void loadDefaultChasePolicy();
void loadDefaultTacticalDecisionModel();
void loadDefaultEmergencyModels();
if (view.assetsReady) prewarmSceneShaders(view.scene, view);
requestAnimationFrame(frame);
// Reproducible diagnostics used by browser smoke tests and Python adapters.
window.sim = {
  get defaultChaseReady() { return defaultChaseReady; },
  get tacticalDecisionReady() { return tacticalDecisionCheckpointLoaded; },
  get emergencyModelsReady() { return emergencyModelsLoaded; },
  vehicleSpeed: {
    get: () => ({
      ...(world?.getVehicleSpeedControl?.() ?? {
        scale: currentVehicleSpeedScale,
        scope: currentVehicleSpeedScope,
        playerMaxSpeedMps: Number((world?.player?.maxSpeed ?? 0).toFixed(2)),
        playerMaxSpeedKmh: Math.round((world?.player?.maxSpeed ?? 0) * 3.6),
        simTimeScale: 1,
        stepDt: STEP,
      }),
      simTimeScale,
    }),
    set: ({ scale, scope } = {}) => applyVehicleSpeedControl({
      ...(scale !== undefined ? { scale } : {}),
      ...(scope !== undefined ? { scope } : {}),
    }),
  },
  emergencyIntelligence: {
    get ready() { return emergencyModelsLoaded; },
    startScenario: (opts = {}) => {
      if (environment !== "metro") activate("metro");
      stopCairoChaos();
      const res = startLiveEmergencyScenario(world, opts);
      cancelSurviveIntro();
      setChaseCameraStyle("chasing");
      paused = Boolean(opts.paused);
      cameraSnap = true;
      clock = new FixedClock();
      lastTime = null;
      markShadowMapDirty();
      updateUI();
      return res;
    },
    replayWithSystem: (systemId) => {
      const res = replayLiveEmergencyWithSystem(world, systemId);
      paused = false;
      cameraSnap = true;
      clock = new FixedClock();
      lastTime = null;
      markShadowMapDirty();
      updateUI();
      return res;
    },
    stopScenario: () => {
      const res = stopLiveEmergencyScenario(world);
      emergencyTrajectoryView.clear();
      updateUI();
      return res;
    },
    stepTicks: (ticks = 1) => {
      const n = Math.max(1, Math.min(600, Math.floor(ticks)));
      for (let i = 0; i < n; i++) world.step();
      markShadowMapDirty();
      updateUI();
      return getLiveEmergencyDiagnostics(world);
    },
    pauseForInspection: () => {
      paused = true;
      updateUI();
      return true;
    },
    scrubTraceFrame: (index = -1) => {
      if (index >= 0) paused = true;
      const frameObj = setLiveEmergencyTraceScrubIndex(world, index);
      updateUI();
      return frameObj;
    },
    diagnostics: () => getLiveEmergencyDiagnostics(world),
    defaultMetroProfile: () => world?.config?.emergencyIntelligenceProfile ?? null,
    resetMetro: () => {
      stopLiveEmergencyScenario(world);
      reset({});
      paused = true;
      updateUI();
      return world?.config?.emergencyIntelligenceProfile ?? null;
    },
    setVehicleModel: (model = null) => {
      stopLiveEmergencyScenario(world);
      const targetModel =
        model === "king-long" || model === KING_LONG_MICROBUS_ID
          ? KING_LONG_MICROBUS_ID
          : JETOUR_T2_ID;
      if (world?.player) {
        world.player.speed = 0;
        world.player.gtaSlipMps = 0;
        if (world.player.vehicle) world.player.vehicle.contact = null;
        world.input = { targetSpeed: 0, steer: 0 };
        world.command?.({ type: "drive", targetSpeed: 0, steer: 0 }, false);
        const road0 = world.drivingRoads?.[0] ?? world.roads?.[0] ?? null;
        if (road0 && !bodyOnRoad(world.player, world.roads)) {
          const mid = ((road0.min ?? 0) + (road0.max ?? 0)) * 0.5;
          world.player.x = road0.axis === "z" ? road0.fixed : mid;
          world.player.z = road0.axis === "z" ? mid : road0.fixed;
          world.player.heading = road0.axis === "z" ? 0 : Math.PI * 0.5;
        }
      }
      const res = world.command({ type: "player-vehicle", model: targetModel });
      updateUI();
      return {
        ok: Boolean(res?.ok !== false),
        vehicleModel: world.player.vehicleModel ?? JETOUR_T2_ID,
        lengthM: world.player.length,
      };
    },
  },
  parallelFutures: {
    get mode() { return pfMode; },
    setMode: (mode) => setParallelFuturesMode(mode),
    skip: () => pfDirector.skip(pfClockMs),
    feed: () => getLiveParallelFuturesFeed(world),
    director: () => pfDirector.diagnostics(),
    view: () => pfView.diagnostics(),
    frame: () => pfLastFrame,
    currentTrace: () => pfDirector.currentTrace(),
    hud: () => ({ visible: Boolean($("pfHud") && !$("pfHud").hidden), text: $("pfHud")?.innerText ?? "" }),
    overlayFailures: () => Object.fromEntries(pfOverlayFailures),
    /** Presentation timing: how many fixed ticks the director currently lets run per display frame. */
    presentation: () => ({
      clockMs: pfClockMs,
      simScale: pfLastTimeScale,
      visualScale: pfLastVisualScale,
      worldTick: world.tick,
      frozenAtTick: pfFrozenTickProbe?.tick ?? null,
      timeOffsetS: pfTimeOffsetS,
      cameraOverride: pfCameraOverrideActive,
      camera: {
        x: camera.position.x, y: camera.position.y, z: camera.position.z, fov: camera.fov,
      },
      available: pfPresentationAvailable(),
    }),
    /** Re-presents a recorded planning trace (inspector replay); refuses traces that fail validation. */
    replay: (traceId = null, kind = "long") => {
      const feedNow = getLiveParallelFuturesFeed(world);
      const pool = [...(feedNow?.majorEvents ?? []).map((e) => e.trace), feedNow?.latestTrace].filter(Boolean);
      const trace = traceId ? pool.find((t) => t.traceId === traceId) : pool.at(-1);
      if (!trace || !validatePlanningTrace(trace).ok) return false;
      return pfDirector.replay(trace, pfClockMs, { kind });
    },
    /** Verification recorder: per-tick World hashes (simulation state only) and per-frame presentation samples. */
    startRecording: ({ maxFrames = 20000, maxTicks = 40000 } = {}) => {
      pfRecorder = { frames: [], ticks: [], maxFrames, maxTicks, startedTick: world.tick };
      return true;
    },
    peekRecording: () => (pfRecorder ? { frames: pfRecorder.frames.length, ticks: pfRecorder.ticks.length } : null),
    stopRecording: () => {
      const recording = pfRecorder;
      pfRecorder = null;
      return recording;
    },
    tickHash: () => pfWorldTickHash(world),
  },
  decisionLab: {
    get checkpointLoaded() { return tacticalDecisionCheckpointLoaded; },
    recognizeCurrentWorld: () => recognizeWorldEnvironment(world),
    evaluateCurrentCounterfactuals: () => evaluateDecisionCounterfactuals(world, {
      policyFn: (rec) => tacticalDecisionEnsemble.predict(rec),
    }),
    runRandomizedAudit: (scenariosPerFamily = 4) => auditDecisionPolicy({
      policyFn: (rec) => tacticalDecisionEnsemble.predict(rec),
      startSeed: DECISION_SEED_SPLITS.browserAuditStartSeed,
      scenariosPerFamily,
      captureTraceCount: 8,
    }),
    stageHighwayWeaveDilemma: (opts = {}) => {
      if (environment !== "metro") activate("metro");
      const controlledStep = Number.isInteger(opts?.autoAdvanceTicks);
      paused = controlledStep;
      const res = stageLiveHighwayWeaveDilemma(world, opts);
      markShadowMapDirty();
      updateUI();
      return res;
    },
    advanceStagedDilemma: (ticks = 36) => {
      const res = advanceStagedDilemma(world, ticks);
      markShadowMapDirty();
      updateUI();
      return res;
    },
    getCoPilotDiagnostics: () => getSequentialCoPilotDiagnostics(world),
    getInspectorTrace: () => inspector.getLatestTrace(),
  },
  get ghostReplay() { return lastPerspectiveReplay; },
  get cityPerception() { return cityPerception.report; },
  neuralNetworkDiagnostics: () => neuralNetPanel?.diagnostics() ?? null,
  directorDiagnostics: () => directorCameras.diagnostics(directorTimeline.diagnostics()),
  safeSpaceDiagnostics: () => ({
    profile: world?.config?.safeSpaceProfile ?? null,
    ...measurePlayerClearance(world),
  }),
  get pursuitTraining() { return labSession && { ...labSession }; },
  pursuitAudio: () => ({
    ...pursuitAudio.cues,
    muted: pursuitAudio.muted,
    audible: Boolean(pursuitAudio.audible),
    ...(typeof pursuitAudio.diagnostics === "function" ? pursuitAudio.diagnostics() : {}),
  }),
  audioDiagnostics: () => (typeof pursuitAudio.diagnostics === "function" ? pursuitAudio.diagnostics() : null),
  setAudioCategoryVolume: (cat, val) => pursuitAudio.setCategoryVolume?.(cat, val),
  getAudioVolumes: () => pursuitAudio.getVolumes?.() ?? null,
  setWeatherOverrides: ({ rainRate, wetness } = {}) => {
    weatherRainOverride = Number.isFinite(rainRate) ? clamp(rainRate, 0, 1) : null;
    weatherWetnessOverride = Number.isFinite(wetness) ? clamp(wetness, 0, 1) : null;
    syncAtmosphereControlsUi();
    return { rainRate: effectiveRainRate(), wetness: effectiveWetness() };
  },
  egyptNoirDiagnostics: () => {
    const px = world?.player?.x ?? 0;
    const pz = world?.player?.z ?? 0;
    const dist = resolveCairoDistrict(px, pz);
    const roadReading = environment === "metro" ? onRoadLimit(world, world.player) : null;
    const roadInfo = roadReading?.roadId ? resolveCairoRoad(roadReading.roadId) : null;
    const streetsDiag = view?.egyptStreets?.diagnostics ?? null;
    const allPlans = [
      ...(streetsDiag?.sites ?? []),
      ...(streetsDiag?.infill?.plans ?? []),
    ];
    let plannedBrickTops = 0;
    let plannedRebarRoofs = 0;
    let plannedPigeonTowers = 0;
    let plannedPartyWalls = 0;
    for (let i = 0; i < allPlans.length; i++) {
      const c = allPlans[i];
      if (!c) continue;
      if (c.unfinishedTopFloor) plannedBrickTops++;
      if (c.rebarStarters) plannedRebarRoofs++;
      if (c.pigeonTower) plannedPigeonTowers++;
      if (c.bareSideWall) plannedPartyWalls++;
    }
    const peds = (world?.actors ?? []).filter((a) => a && a.type === "pedestrian");
    const silhouetteHistogram = {};
    let hijabCount = 0;
    let galabeyaCount = 0;
    let hoodCount = 0;
    let umbrellaCount = 0;
    let shortsCount = 0;
    for (let i = 0; i < peds.length; i++) {
      const wDiag = getPedestrianWardrobeDiagnostics(peds[i]);
      silhouetteHistogram[wDiag.silhouette] = (silhouetteHistogram[wDiag.silhouette] ?? 0) + 1;
      if (wDiag.hasHijab) hijabCount++;
      if (wDiag.hasGalabeya) galabeyaCount++;
      if (wDiag.hasHood) hoodCount++;
      if (wDiag.hasUmbrella) umbrellaCount++;
      if (!wDiag.fullLengthLegs) shortsCount++;
    }
    return {
      activeCandidate: activeVisualCandidateId,
      rainRate: effectiveRainRate(),
      wetness: effectiveWetness(),
      district: { id: dist.id, nameAr: dist.nameAr, nameEn: dist.nameEn },
      road: roadInfo ? { id: roadInfo.id, nameAr: roadInfo.nameAr, nameEn: roadInfo.nameEn } : null,
      totalDistricts: CAIRO_DISTRICTS.length,
      totalNamedRoads: CAIRO_ROADS_AR.length,
      totalStorefrontSigns: CAIRO_STOREFRONT_SIGNAGE.length,
      totalNavigationPlaces: placesForWorld().length,
      architecture: {
        registeredBuildings: streetsDiag?.siteIds?.length ?? 0,
        urbanInfillBuildings: streetsDiag?.infill?.count ?? 0,
        plannedBrickTops,
        plannedRebarRoofs,
        plannedPigeonTowers,
        plannedPartyWalls,
        residentCounts: streetsDiag?.counts ? { ...streetsDiag.counts } : null,
      },
      pedestrianWardrobe: {
        totalPedestrians: peds.length,
        distinctSilhouettes: Object.keys(silhouetteHistogram).length,
        hijabCount,
        galabeyaCount,
        hoodCount,
        umbrellaCount,
        shortsCount,
        histogram: silhouetteHistogram,
      },
      atmosphere: view?.atmosphereDiagnostics?.() ?? null,
      shader: getCelShaderDiagnostics(),
      audio: typeof pursuitAudio.diagnostics === "function" ? pursuitAudio.diagnostics() : null,
    };
  },
  crashDiagnostics: () => view?.crashDiagnostics?.() ?? null,
  streetSurfaceDiagnostics: () => view?.streetSurfaceDiagnostics?.() ?? null,
  spawnCrowdAhead: (count = 20) => spawnChaseCrowdAhead(count),
  startCairoChaos: (options = {}) => startCairoChaos(options),
  stopCairoChaos: () => stopCairoChaos(),
  triggerCairoChaosEvent: (kind) => triggerCairoChaosEvent(kind),
  cairoChaosState: () => currentCairoChaosState(),
  setSensorCamera: (dir) => carAction("sensor-camera", dir),
  setFreeCameraShot: (shot) => {
    freeCameraShotOverride = shot && shot.pos && shot.lookAt ? shot : null;
    cameraSnap = true;
  },
  nitroStatus: () => ({
    charge: world?.player?.nitroCharge ?? 1,
    active: Boolean(world?.player?.nitroActive),
    intensity: world?.player?.nitroIntensity ?? 0,
    suppressedByPedestrian: Boolean(world?.player?.nitroSuppressedByPedestrian),
    crowdAheadCount: world?.crowdAheadCount ?? 0,
    lastCrowdSpawn: world?.lastCrowdSpawn ?? null,
  }),
  forecastDiagnostics: () => {
    if ((environment === "metro" || environment === SURVIVE_PREVIEW) && !senseForecasts?.length) {
      const pursuitScan = world?.pursuit?.phase === "running" ? world.pursuit?.gta?.scan : null;
      if (!pursuitScan && (senseWorld !== world || !senseScan)) {
        senseWorld = world;
        senseScan = senseScanner.sample(world);
      }
      const activeScan = pursuitScan || senseScan;
      if (activeScan) {
        senseForecasts = pedestrianForecasts({ scan: activeScan, tick: world.tick, pair: null, paused });
      }
    }
    let visibleInstances = 0;
    pedestrianForecastView?.group?.traverse?.((c) => {
      if (c.isInstancedMesh && c.visible) visibleInstances += c.count ?? 0;
    });
    const detail = pedestrianForecastView?.diagnostics?.() ?? null;
    return {
      count: senseForecasts?.length ?? 0,
      visibleMeshes: visibleInstances,
      groupParented: pedestrianForecastView?.group?.parent === view?.scene,
      maxActiveGhosts: detail?.maxActiveGhosts ?? 0,
      maxSupportedGhosts: detail?.maxSupportedGhosts ?? 3,
    };
  },
  cockpitDiagnostics: () => view?.playerRig?.cockpitDiagnostics?.() ?? null,
  cameraMode: () => cameraMode,
  inspectionPreview: () => inspectionPreviewActor,
  playerInspectionState: () => ({ cutaway, sensors: sensorView, mode: cameraMode }),
  carActionForTest: (action, val) => carAction(action, val),
  focusPersonForTest: (id, motionMode) => {
    peopleAction("focus", id);
    if (motionMode) peopleAction("motion", { id, mode: motionMode });
  },
  clearPersonFocusForTest: () => {
    setCarView("chase");
    setPinnedActorId(world, null);
  },
  routeAndTrajectoryDiagnostics: () => {
    const rd = view?.routeDiagnostics?.() ?? null;
    const fd = pedestrianForecastView?.diagnostics?.() ?? null;
    // Probe that sensor overlays cleanly hide route, trajectoryOverlays, forecasts, and recovery
    let sensorOverlaysClean = true;
    const prevR = view?.route ? view.route.visible : false;
    const prevT = view?.trajectoryOverlays ? view.trajectoryOverlays.visible : false;
    const prevF = pedestrianForecastView.group.visible;
    const prevRec = pursuitRecoveryView.group.visible;
    if (view?.route) view.route.visible = true;
    if (view?.trajectoryOverlays) view.trajectoryOverlays.visible = true;
    pedestrianForecastView.group.visible = true;
    pursuitRecoveryView.group.visible = true;
    try {
      // Simulate the exact visibility mask applied by withCleanSensorOverlays
      view.route.visible = false;
      if (view.trajectoryOverlays) view.trajectoryOverlays.visible = false;
      pedestrianForecastView.group.visible = false;
      pursuitRecoveryView.group.visible = false;
      sensorOverlaysClean = !view.route.visible &&
        !(view.trajectoryOverlays?.visible) &&
        !pedestrianForecastView.group.visible &&
        !pursuitRecoveryView.group.visible;
    } finally {
      if (view?.route) view.route.visible = prevR;
      if (view?.trajectoryOverlays) view.trajectoryOverlays.visible = prevT;
      pedestrianForecastView.group.visible = prevF;
      pursuitRecoveryView.group.visible = prevRec;
    }
    return {
      routeVertexCount: rd?.vertexCount ?? 0,
      trailingBehindM: rd?.trailingBehindM ?? 0,
      egoArcActive: Boolean(rd?.egoArcActive),
      hazardCount: rd?.hazardCount ?? 0,
      maxSupportedGhostHorizons: fd?.maxSupportedGhosts ?? 3,
      sensorOverlaysClean,
    };
  },
  cinematicDiagnostics: () => ({
    camera: pursuitCamera.diagnostics(),
    post: cinematicPost.diagnostics(),
    atmosphere: view?.atmosphereDiagnostics?.() ?? null,
  }),
  listVisualCandidates: () =>
    listDriveCandidates().map((c) => ({ id: c.id, label: c.label, shortLabel: c.shortLabel })),
  getVisualCandidate: () => activeVisualCandidateId,
  setVisualCandidate: (id) => applyVisualCandidate(id),
  scenarioLighting: {
    diagnostics: () => ({
      activeScenarioId: scenarioLightingTarget,
      roadHeading: scenarioLightingTarget ? scenarioLightingRoadHeading : null,
      settings: activeScenarioLighting(),
      exposureScale: scenarioExposureScale(),
      panelVisible: $("emergencyLightingOptions") ? !$("emergencyLightingOptions").hidden : false,
      atmosphere: view?.atmosphereDiagnostics?.() ?? null,
      sunOffset: view?.sunOffset ? [view.sunOffset.x, view.sunOffset.y, view.sunOffset.z] : null,
      sunColorHex: view?.sun?.color?.getHex?.() ?? null,
    }),
    defaults: (scenarioId) => scenarioLightingDefaults(scenarioId),
    set: (scenarioId, partial = {}) => {
      const next = updateScenarioLighting(scenarioId, { ...scenarioLightingFor(scenarioId), ...partial });
      if (scenarioId === scenarioLightingTarget) scenarioLightingPanel.sync(next);
      return next;
    },
    reset: (scenarioId) => {
      const next = updateScenarioLighting(scenarioId, null);
      if (scenarioId === scenarioLightingTarget) scenarioLightingPanel.sync(next);
      return next;
    },
  },
  driveVisualDiagnostics: () => ({
    styleId: DRIVE_STYLE_ID,
    activeCandidate: activeVisualCandidateId,
    ...getCelShaderDiagnostics(),
    outlinePassActive: Boolean(cinematicPost.diagnostics().outlinePassActive),
    celMode: Boolean(cinematicPost.diagnostics().celMode),
    post: cinematicPost.diagnostics(),
  }),
  celRemasterDiagnostics: () => {
    const shaderDiag = getCelShaderDiagnostics();
    const postDiag = cinematicPost.diagnostics();
    return {
      ...shaderDiag,
      outlinePassActive: Boolean(postDiag.outlinePassActive),
      celMode: Boolean(postDiag.celMode),
      speedLinesActive: Boolean(postDiag.speedLinesActive),
      hasSkyClouds: Boolean(view?.skyDome?.getObjectByName?.("cairo-anime-clouds")),
      hasSunDisc: Boolean(view?.skyDome?.getObjectByName?.("cairo-anime-sun-disc")),
      animation: view?.celAnimation?.diagnostics?.() ?? null,
    };
  },
  graphicsDiagnostics: () => ({
    gpuAdapter: graphicsAdapter,
    settings: { ...graphics.value },
    supportsLiveReflections,
    reflection: metroReflections.diagnostics(),
  }),
  readCameraPreviewPixels() {
    const { width, height } = frontPreviewTarget;
    const pixels = new Uint8Array(width * height * 4);
    renderer.readRenderTargetPixels(frontPreviewTarget, 0, 0, width, height, pixels);
    return { width, height, pixels };
  },
  cameraFrame(streamId, frameId) {
    return visualClient.getFrame(streamId, frameId);
  },
  cameraResult(streamId, frameId) {
    return visualClient.getResult(streamId, frameId);
  },
  get environment() {
    return environment;
  },
  get world() {
    return world;
  },
  get view() {
    return view;
  },
  get frontCamera() {
    return frontCamera;
  },
  get paused() {
    return paused;
  },
  get vehicleRig() {
    return view.playerRig;
  },
  get vision() {
    return {
      status: visualClient.status, streamId: visualClient.streamId,
      transport: visualClient.timings,
      frame: visualClient.status.result
        ? visualClient.getFrame(visualClient.status.result.streamId, visualClient.status.result.frameId)
        : visualClient.latestFrame,
      state: world.visualState, evaluation: world.visionLab,
    };
  },
  get people() {
    const record = view.roots.get(selectedPersonId);
    return { selectedId: selectedPersonId, focusedId: focusedPersonId,
      rig: record?.pedestrianRig?.diagnostics() ?? null };
  },
  get chaseCameraStyle() { return chaseCameraStyle; },
  setChaseCameraStyle(style) { setChaseCameraStyle(style); },
  carAction(action, value) { return carAction(action, value); },
  prewarmShaders() { prewarmSceneShaders(view?.scene, view); },
  get assetsReady() { return Boolean(view?.shaderAssetsReady); },
  get startupDiagnostics() {
    return {
      phase: startup.phase,
      parallelShaderCompile: Boolean(parallelShaderCompile),
      assetsMs: startup.assetsMs === null ? null : Math.round(startup.assetsMs - startup.startMs),
      readyMs: startup.readyMs === null ? null : Math.round(startup.readyMs - startup.startMs),
      programs: startup.programs,
      programsReady: startup.programsReady,
      quality: {
        environmentMap: Boolean(view?.scene?.environment),
        shadowMapSize: view?.sun?.shadow?.mapSize?.x ?? null,
        shadowMapType: renderer.shadowMap.type,
        toneMapping: renderer.toneMapping,
        pixelRatio: renderer.getPixelRatio(),
        skinnedPrototypes: view?.metroSkinnedPrototypes?.size ?? 0,
        failedAssets: view?.status?.failed?.length ?? 0,
      },
    };
  },
  // Zero-allocation counters for frame-by-frame benchmark polling; the same object is returned each call.
  fastFrameMetrics() {
    const streets = view?.egyptStreets?.diagnostics;
    const snapshot = fastFrameMetricsSnapshot;
    snapshot.renderedFrames = renderedFrames;
    snapshot.lastFrameWorkMs = lastFrameWorkMs;
    snapshot.mainCalls = mainCalls;
    snapshot.mainTriangles = mainTriangles;
    snapshot.programs = renderer.info.programs ? renderer.info.programs.length : 0;
    snapshot.textures = renderer.info.memory?.textures ?? 0;
    snapshot.vramCachedCells = streets?.vramCachedCells ?? streets?.cachedCells ?? 0;
    snapshot.prewarmCanceled = streets?.prewarmCanceled ?? 0;
    return snapshot;
  },
  renderDiagnostics() {
    const streets = view?.egyptStreets?.diagnostics;
    return {
      assetsReady: Boolean(view?.shaderAssetsReady),
      gpuTier,
      programs: renderer.info.programs ? renderer.info.programs.length : 0,
      textures: renderer.info.memory?.textures ?? 0,
      vramCachedCells: streets?.vramCachedCells ?? streets?.cachedCells ?? 0,
      prewarmCanceled: streets?.prewarmCanceled ?? 0,
      celDiagnostics: getCelShaderDiagnostics(),
      renderedFrames, graphicsSuspended, cameraMode, chaseCameraStyle, cameraFov: camera.fov, cutaway, sensorView, sensorCamera,
      width: renderer.domElement.width, height: renderer.domElement.height,
      pixelRatio: renderer.getPixelRatio(),
      renderCalls: totalFrameCalls,
      triangles: totalFrameTriangles,
      autoReset: renderer.info.autoReset,
      shadowPassFrames,
      visionCaptureFrames,
      frontPreviewFrames,
      frontPreviewRenders,
      previewActive: Boolean(previewVisible()),
      cameraScreenVisible,
      mainCalls, mainTriangles,
      lastFrameWorkMs,
      residentGeometries: renderer.info.memory.geometries,
      actors: view.actorDiagnostics(),
      backend: glVersionString,
      renderer: glRendererString,
      graphicsAdapter,
      discardedSimSeconds: clock.discardedSeconds,
      cameraPosition: camera.position.toArray(),
      cameraViewProjection: diagnosticsViewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).toArray(),
      sensorCameraPosition: frontCamera.position.toArray(),
      sensorCameraDirection: frontCamera.getWorldDirection(diagnosticsDirection).toArray(),
      vehicle: view.playerRig?.diagnostics ?? null,
    };
  },
  pause(value = true) {
    paused = value;
    updateUI();
  },
  step(count = 1) {
    for (let i = 0; i < count; i++) stepWorld();
    markShadowMapDirty();
    updateUI();
    if (cityPerception?.open || previewVisible()) {
      refreshFrontPreviewImmediate(Boolean(cityPerception?.open));
    }
  },
  snapshot: () => world.snapshot(),
  audit: () => world.audit(),
  replay: () => world.replay(),
  command: (command) => {
    const res = world.command(command);
    if (command?.type === "vehicle-speed-control") {
      const ctrl = world?.getVehicleSpeedControl?.();
      if (ctrl) {
        currentVehicleSpeedScale = ctrl.scale;
        currentVehicleSpeedScope = ctrl.scope;
      }
      syncVehicleSpeedUi();
      updateUI();
    }
    if (
      command?.type === "street-pursuit-start" ||
      command?.type === "player-vehicle" ||
      command?.type === "spawn-crowd-ahead" ||
      command?.type === "street-chaos-start"
    ) {
      markShadowMapDirty();
      syncVehicleSpeedUi();
    }
    return res;
  },
  get surviveIntro() { return surviveIntroDirector.state(); },
  skipSurviveIntro: () => skipSurviveIntro(),
  scenarioControl: {
    listScenarios: () => listAiSurviveScenarios(),
    launchScenario: ({ scenario, seed, inCity, skipIntro = false } = {}) => {
      const runInCity = inCity === true || (inCity !== false && environment === "metro");
      const resolvedScenario = typeof scenario === "string" && scenario.trim() ? scenario.trim() : "auto-mix";
      if (runInCity) {
        if (environment !== "metro") activate("metro");
        if (world.pursuit?.phase === "running" || world.pursuit?.reviewUntilTick) endCityPursuit();
        runMetroCityPursuit(world, false, false, {
          mode: "survive",
          scenario: resolvedScenario,
          ...(seed ? { seed } : {}),
          forceSimple: true,
          skipIntro: Boolean(skipIntro),
        });
        markShadowMapDirty();
        return {
          seed: world.pursuit?.survive?.seed ?? null,
          scenarioId: world.pursuit?.survive?.scenarioId ?? null,
          tick: world.tick,
        };
      }
      const res = showSurvivePreview(seed || newSurviveSeed(), resolvedScenario, {
        skipIntro: Boolean(skipIntro),
      });
      markShadowMapDirty();
      return res;
    },
    resetSameSeed: (opts = {}) => resetSameSurviveSeed({ skipIntro: opts?.skipIntro ?? true }),
    setTimeScale: (scale) => setSimulationTimeScale(scale),
    stepTicks: (n = 1) => stepSimulationTicks(n),
    auditPhysics: () => auditScenarioPhysics(world),
    getRecognition: () => ({
      recognizedHazard: world.pursuit?.frozenDriver?.recognizedHazard ?? null,
      tacticalMode: world.pursuit?.frozenDriver?.tacticalMode ?? null,
      forwardCorridorSealed: Boolean(world.pursuit?.frozenDriver?.situation?.forwardCorridorSealed),
      chicaneActive: Boolean(world.pursuit?.frozenDriver?.situation?.chicanePlan?.active),
      situation: world.pursuit?.frozenDriver?.situation ?? null,
    }),
  },
  activate,
  reset,
};
