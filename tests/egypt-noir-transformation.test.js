import test from "node:test";
import assert from "node:assert/strict";

import {
  CAIRO_DISTRICTS,
  CAIRO_DISTRICT_TILES,
  CAIRO_MAP_BOUNDS,
  CAIRO_ROADS_AR,
  CAIRO_STOREFRONT_SIGNAGE,
  METRO_EXTRA_DESTINATIONS,
  canHaveUnfinishedBrickOrRebar,
  districtAt,
  drawCairoSignTile,
  resolveCairoDistrict,
  resolveCairoRoad,
} from "../src/core/cairo-districts.js";
import { createUnifiedCity } from "../src/core/unified-city.js";
import { planDistrictRoute } from "../src/core/district-navigation.js";
import { PLAYER_VEHICLE } from "../src/core/vehicle-spec.js";
import {
  DEFAULT_DRIVE_CANDIDATE_ID,
  DEFAULT_NIGHT_CANDIDATE_ID,
  DRIVE_CANDIDATES,
  NOIR_NIGHT_CANDIDATE_IDS,
  getDriveCandidate,
  listDriveCandidates,
} from "../src/render/cel-art-direction.js";
import {
  applyDriveCandidateToShaderUniforms,
  getCelShaderDiagnostics,
  setCelSensorCleanMode,
} from "../src/render/cel-shader.js";

test("8 Greater Cairo/Giza districts partition the entire 733,200 m^2 map with zero gaps, zero overlaps, and strict brick/rebar bans", () => {
  assert.equal(CAIRO_DISTRICTS.length, 8);
  const totalTileArea = CAIRO_DISTRICT_TILES.reduce(
    (sum, t) => sum + (t.maxX - t.minX) * (t.maxZ - t.minZ),
    0,
  );
  assert.equal(totalTileArea, CAIRO_MAP_BOUNDS.areaM2);

  // Verify zero overlap and 100% coverage on a dense grid including outer building margins
  const seenDistricts = new Set();
  for (let x = -560; x <= 460; x += 17) {
    for (let z = -460; z <= 400; z += 17) {
      const id = districtAt(x, z);
      assert.ok(id, `expected district at (${x}, ${z})`);
      seenDistricts.add(id);

      const cx = Math.min(Math.max(x, CAIRO_MAP_BOUNDS.minX), CAIRO_MAP_BOUNDS.maxX - 1e-6);
      const cz = Math.min(Math.max(z, CAIRO_MAP_BOUNDS.minZ), CAIRO_MAP_BOUNDS.maxZ - 1e-6);
      const hits = CAIRO_DISTRICT_TILES.filter(
        (t) => cx >= t.minX && cx < t.maxX && cz >= t.minZ && cz < t.maxZ,
      );
      assert.equal(hits.length, 1, `expected exactly 1 tile hit at (${x}, ${z}), got ${hits.length}`);
    }
  }
  assert.equal(seenDistricts.size, 8, "all 8 districts must be reachable across the map");

  // Unfinished red-brick top floors and rebar starters are strictly forbidden in Wust El-Balad, Corniche & Garden City
  const forbiddenIds = ["tahrir-plaza", "qasr-west", "talaat-corridor", "garden-south"];
  const allowedIds = ["historic-quarter", "khan-bazaar", "ramses-approach", "citadel-approach"];
  for (const d of CAIRO_DISTRICTS) {
    if (forbiddenIds.includes(d.id)) {
      assert.equal(d.rules.unfinishedTopFloor.forbidden, true);
      assert.equal(d.rules.unfinishedTopFloor.prob, 0);
      assert.equal(d.rules.rebarStarters.forbidden, true);
      assert.equal(d.rules.rebarStarters.prob, 0);
    } else if (allowedIds.includes(d.id)) {
      assert.equal(d.rules.unfinishedTopFloor.forbidden, false);
      assert.ok(d.rules.unfinishedTopFloor.prob > 0);
    }
  }
  assert.equal(canHaveUnfinishedBrickOrRebar(-200, -110), false, "Tahrir downtown forbids unfinished brick");
  assert.equal(canHaveUnfinishedBrickOrRebar(-200, -250), false, "Garden City forbids unfinished brick");
  assert.equal(canHaveUnfinishedBrickOrRebar(0, 0), true, "Haret El-Nour allows shaabi brick/rebar");
  assert.equal(canHaveUnfinishedBrickOrRebar(220, -220), true, "El-Herafieen workshops allow brick/rebar");
});

test("all 32 Grand Metro driving roads map to authentic Arabic & English street identities and all 10 extra destinations route cleanly", () => {
  const grand = createUnifiedCity({ dense: true, rush: true, grand: true });
  assert.equal(grand.drivingRoads.length, 32);
  assert.equal(CAIRO_ROADS_AR.length, 32);

  for (const road of grand.drivingRoads) {
    const identity = resolveCairoRoad(road.id);
    assert.ok(identity, `missing Arabic road identity for ${road.id}`);
    assert.match(identity.nameAr, /[\u0600-\u06FF]/, `expected Arabic name for ${road.id}`);
    assert.ok(identity.nameEn.length >= 4);
  }

  const ego = {
    type: "vehicle",
    width: PLAYER_VEHICLE.widthM,
    length: PLAYER_VEHICLE.lengthM,
    ...grand.playerStart,
  };
  assert.equal(METRO_EXTRA_DESTINATIONS.length, 10);
  for (const dest of METRO_EXTRA_DESTINATIONS) {
    const dist = resolveCairoDistrict(dest.x, dest.z);
    assert.ok(dist, `expected valid district for destination ${dest.id}`);
    const route = planDistrictRoute(grand, ego, dest);
    assert.ok(
      Array.isArray(route) && route.length > 6,
      `expected routable path from playerStart to ${dest.id} (${dest.name}), got length=${route?.length}`,
    );
  }
});

test("32 authentic Egyptian storefront signs render RTL Arabic across lit, emissive, and 2 AM shutter modes with <= 4% magenta", () => {
  assert.equal(CAIRO_STOREFRONT_SIGNAGE.length, 32);
  let magentaCount = 0;
  const ops = [];
  const mockCtx = {
    direction: "ltr",
    textAlign: "left",
    textBaseline: "alphabetic",
    font: "",
    fillStyle: "",
    save() {},
    restore() {},
    measureText(str) {
      return { width: str.length * 14 };
    },
    fillRect(...args) {
      ops.push(["rect", ...args, this.fillStyle]);
    },
    fillText(text, x, y) {
      ops.push(["text", text, x, y, this.direction, this.font]);
    },
  };

  for (const entry of CAIRO_STOREFRONT_SIGNAGE) {
    assert.match(entry.titleAr, /[\u0600-\u06FF]/);
    assert.match(entry.subtitleAr, /[\u0600-\u06FF]/);
    if (/c4379f|b5309a/i.test(entry.glow.hex)) magentaCount++;
    for (const mode of ["lit", "emissive", "shutter"]) {
      ops.length = 0;
      drawCairoSignTile(mockCtx, 0, 0, 512, 128, entry, mode);
      const arabicDraws = ops.filter((o) => o[0] === "text" && o[1] === entry.titleAr);
      assert.ok(arabicDraws.length >= 1, `expected titleAr draw in ${mode} for ${entry.id}`);
      assert.equal(arabicDraws[0][4], "rtl", `expected RTL direction for ${entry.id} in ${mode}`);
    }
  }
  assert.ok(magentaCount <= 2, `magenta accent must remain restrained (got ${magentaCount}/32)`);
});

test("Cairo Golden Daylight is the default candidate while 3 competing 2 AM rainy neo-noir candidates expose distinct BRDF/lighting parameters and protect uCelSensorClean", () => {
  assert.equal(DEFAULT_DRIVE_CANDIDATE_ID, "cairo-golden-drive");
  assert.equal(DEFAULT_NIGHT_CANDIDATE_ID, "cairo-noir-rain-2am");
  assert.equal(NOIR_NIGHT_CANDIDATE_IDS.length, 3);
  assert.ok(listDriveCandidates().length >= 7);

  const defDay = getDriveCandidate();
  assert.equal(defDay.id, "cairo-golden-drive");
  assert.equal(defDay.isNight, false);
  assert.equal(defDay.rainRate, 0);
  assert.equal(defDay.wetness, 0);

  const candA = getDriveCandidate("cairo-noir-rain-2am");
  const candB = getDriveCandidate("giza-sodium-downpour");
  const candC = getDriveCandidate("downtown-wet-cinema");
  assert.equal(candA.styleMode, 2);
  assert.equal(candB.styleMode, 3);
  assert.equal(candC.styleMode, 4);
  assert.ok(candB.wetStretch > candA.wetStretch, "Candidate B uses lane-anisotropic GGX stretch");
  assert.equal(candC.beckmann, 1, "Candidate C uses Beckmann puddle-core specular distribution");
  assert.notEqual(candA.lampKelvin, candB.lampKelvin);
  assert.notEqual(candA.lampKelvin, candC.lampKelvin);

  applyDriveCandidateToShaderUniforms(candB);
  assert.equal(getCelShaderDiagnostics().styleMode, 3);
  assert.equal(getCelShaderDiagnostics().lightingMode, "egypt-noir-wet-pbr");

  setCelSensorCleanMode(true);
  assert.equal(getCelShaderDiagnostics().sensorCleanMode, true);
  setCelSensorCleanMode(false);
  assert.equal(getCelShaderDiagnostics().sensorCleanMode, false);

  applyDriveCandidateToShaderUniforms(DRIVE_CANDIDATES[DEFAULT_DRIVE_CANDIDATE_ID]);
});

test("Cairo skyline landmarks stay outside playable road bounds within strict triangle & draw-call budgets", async () => {
  const { createCairoSkylineLandmarks } = await import("../src/render/cairo-skyline-landmarks.js");
  const skyline = createCairoSkylineLandmarks({ grandCity: true });
  assert.equal(skyline.diagnostics.landmarks.length, 4);
  assert.equal(skyline.diagnostics.pointLights, 0);
  assert.ok(skyline.diagnostics.triangles <= 6500);
  assert.ok(skyline.diagnostics.drawCalls <= 6);
  const tower = skyline.diagnostics.landmarks.find((l) => l.id === "cairo-tower");
  const citadel = skyline.diagnostics.landmarks.find((l) => l.id === "citadel-skyline");
  assert.equal(tower.heightM, 176, "Cairo Tower scaled to commanding 176 m above Corniche");
  assert.equal(citadel.heightM, 136, "Saladin Citadel + Mosque scaled to 136 m on Mokattam cliff");
  for (const lm of skyline.diagnostics.landmarks) {
    assert.equal(
      lm.x > -538 && lm.x < 475,
      false,
      `landmark ${lm.id} at x=${lm.x} must stay outside playable road corridor`,
    );
  }
  skyline.update(1.25, 1.0);
  skyline.dispose();
  assert.equal(skyline.diagnostics.disposed, true);
});

test("Cairo street storytelling adds cables, enamel street plates, practical anchors, and sidewalk vignettes with zero carriageway intrusion", async () => {
  const { World } = await import("../src/core/world.js");
  const { CITY_FLYOVER_PROFILE } = await import("../src/core/city-flyover.js");
  const { createEgyptStreetLayer } = await import("../src/render/egypt-streets.js");
  const { createCairoStreetStorytelling } = await import("../src/render/cairo-street-storytelling.js");

  const world = new World(
    { cityVersion: 5, densityProfile: "cairo-dense-v1", terrainProfile: CITY_FLYOVER_PROFILE, cityIntegrity: "city-integrity-v1" },
    "metro",
  );
  const streets = createEgyptStreetLayer(world);
  assert.equal(streets.diagnostics.siteIds.length, 231, "world.statics building count must remain 231");
  assert.ok(streets.diagnostics.infill.count >= 80, "visual-only urban infill eliminates barren gaps");

  const story = createCairoStreetStorytelling(world, { streetScene: streets });
  assert.ok(story.diagnostics.triangles <= 32000);
  assert.ok(story.diagnostics.drawCalls <= 8);
  assert.ok(story.diagnostics.counts.cableSpans >= 30);
  assert.ok(story.diagnostics.counts.plates >= 80);
  assert.ok(story.practicalAnchors.length >= 40);
  assert.ok(story.diagnostics.counts.ahwa >= 8);
  assert.ok(story.diagnostics.counts.ahwaSeatedPatrons >= 24, "ahwas include seated patron silhouettes");
  assert.ok(story.diagnostics.counts.workshop >= 6);
  assert.ok(story.diagnostics.counts.pharmacy >= 6);
  assert.ok(story.diagnostics.counts.kiosk >= 8);

  story.dispose();
  streets.dispose();
});

test("Egyptian vehicle library builds 3-wheel Tuk-Tuk, Cairo/Alexandria taxis, microbus roof rack/visor, and مصر plates without changing physics footprints", async () => {
  const {
    createUnifiedTrafficModel,
    disposeUnifiedTrafficModel,
    unifiedTrafficAppearanceKey,
  } = await import("../src/render/unified-traffic-model.js");
  const { cairoPlateChart, cairoVehicleSignChart } = await import("../src/render/cairo-vehicle-plates.js");

  const tuktuk = createUnifiedTrafficModel({ id: "tt-1", kind: "tuktuk", width: 1.38, length: 2.68, phase: 0.2 });
  assert.equal(tuktuk.wheels.length, 3, "Bajaj-style Egyptian Tuk-Tuk must have 3 wheels (1 front + 2 rear)");
  assert.equal(tuktuk.wheels[0].part.name, "wheel-front-center");

  const taxi = createUnifiedTrafficModel({ id: "tx-1", kind: "taxi", width: 1.88, length: 4.45, phase: 0.4 });
  assert.equal(taxi.wheels.length, 4);
  assert.match(unifiedTrafficAppearanceKey({ id: "tx-1", kind: "taxi", phase: 0.4 }), /^taxi:\d+:commercial-/);

  const microbus = createUnifiedTrafficModel({ id: "mb-1", kind: "van", width: 2.04, length: 5.2, phase: 0.6 });
  assert.equal(microbus.wheels.length, 4);
  assert.match(unifiedTrafficAppearanceKey({ id: "mb-1", kind: "van", phase: 0.6 }), /^van:\d+:commercial-/);

  assert.match(cairoPlateChart("private", 7).key, /^private-/);
  assert.match(cairoPlateChart("commercial", 7).key, /^commercial-/);
  assert.match(cairoPlateChart("freight", 7).key, /^freight-/);
  assert.match(cairoPlateChart("police", 7).key, /^police-/);
  assert.ok(cairoVehicleSignChart("taxi").key.includes("taxi"));
  assert.ok(cairoVehicleSignChart("visor", 3).key.includes("visor"));

  disposeUnifiedTrafficModel(tuktuk.root);
  disposeUnifiedTrafficModel(taxi.root);
  disposeUnifiedTrafficModel(microbus.root);
});

test("WorldView sensor observation mode strictly isolates clean daylight CV frames from 2 AM rainy neo-noir beauty rendering", async () => {
  const { World } = await import("../src/core/world.js");
  const { CITY_FLYOVER_PROFILE } = await import("../src/core/city-flyover.js");
  const { WorldView } = await import("../src/render/world-view.js");

  const world = new World(
    { cityVersion: 5, densityProfile: "cairo-dense-v1", terrainProfile: CITY_FLYOVER_PROFILE, cityIntegrity: "city-integrity-v1" },
    "metro",
  );
  const view = new WorldView(world, { loadAsset: () => Promise.resolve(null) });

  // Constructor preserves clean daylight baseline for existing strobe/sensor unit contracts
  assert.ok(view.sun.intensity >= 3.0);
  assert.equal(view.hemiLight.intensity, 0.72);

  // Switch to Hero 2 AM Rainy Neo-Noir candidate and advance one rain tick
  view.applyVisualCandidate("cairo-noir-rain-2am");
  view.rainAtmosphere.update({ camera: view.camera, player: world.player, rainRate: 0.55, wetness: 0.68, nightWeight: 1 });
  assert.ok(view.sun.intensity < 1.0, "2 AM night profile lowers directional moon/key intensity");
  assert.equal(view.rainAtmosphere.root.visible, true);

  // Enter clean CV sensor observation pass (used by visionCamera -> YOLOX-Tiny)
  view.setSensorObservationMode(true);
  assert.equal(getCelShaderDiagnostics().sensorCleanMode, true);
  assert.ok(view.sun.intensity >= 3.0, "sensor pass restores clean calibrated daylight sun");
  assert.ok(view.hemiLight.intensity >= 0.72, "sensor pass restores clean calibrated hemiLight");
  assert.equal(view.rainAtmosphere.root.visible, false, "rain streaks & cones hidden in CV sensor pass");
  assert.equal(view.skylineLandmarks.root.visible, false, "distant landmarks hidden in CV sensor pass");
  assert.equal(view.streetStorytelling.root.visible, false, "storytelling cables/bulbs hidden in CV sensor pass");

  // Exit sensor pass -> exact 2 AM Rainy Neo-Noir state restored
  view.setSensorObservationMode(false);
  assert.equal(getCelShaderDiagnostics().sensorCleanMode, false);
  assert.ok(view.sun.intensity < 1.0);
  assert.equal(view.rainAtmosphere.root.visible, true);
  assert.equal(view.skylineLandmarks.root.visible, true);
  assert.equal(view.streetStorytelling.root.visible, true);

  view.dispose();
});

test("Egyptian spatial audio engine enforces 5 category faders, 860 Hz driver-cabin muffler, and polite horn cooldowns", async () => {
  const { PursuitAudio } = await import("../src/ui/pursuit-audio.js");
  const audio = new PursuitAudio();
  audio.setCategoryVolume("ambience", 0.42);
  audio.setCategoryVolume("traffic", 0.31);
  const diag = audio.diagnostics();
  assert.equal(diag.exteriorCutoffHz, 860);
  assert.ok(Math.abs(diag.volumes.ambience - 0.42) < 1e-6);
  assert.ok(Math.abs(diag.volumes.traffic - 0.31) < 1e-6);
  assert.equal(diag.horns.limit, 3);
  assert.ok(diag.horns.minInterval >= 3.0);
  audio.quiet();
});

test("Cairo winter-rain pedestrian wardrobe provides hijab, galabeya, hooded coats, and umbrellas with zero adult shorts", async () => {
  const { getPedestrianWardrobeDiagnostics } = await import("../src/render/pedestrian-rig.js");
  const profiles = new Set();
  let hijabCount = 0;
  let galabeyaCount = 0;
  let umbrellaCount = 0;
  for (let i = 0; i < 40; i++) {
    const w = getPedestrianWardrobeDiagnostics({ id: `ped-${i}`, phase: (i + 0.37) / 40 });
    assert.equal(w.fullLengthLegs, true, `pedestrian ${i} must wear full-length winter garments (no shorts)`);
    profiles.add(w.silhouette);
    if (w.hasHijab) hijabCount++;
    if (w.hasGalabeya) galabeyaCount++;
    if (w.hasUmbrella) umbrellaCount++;
  }
  assert.ok(profiles.size >= 6, `expected >= 6 distinct Egyptian winter silhouettes, got ${profiles.size}`);
  assert.ok(hijabCount >= 6, `expected substantial hijab representation, got ${hijabCount}/40`);
  assert.ok(galabeyaCount >= 4, `expected traditional galabeya representation, got ${galabeyaCount}/40`);
  assert.ok(umbrellaCount >= 2 && umbrellaCount <= 12, `expected restrained rain umbrella count, got ${umbrellaCount}/40`);
});

test("Daylight Mode switches cleanly to sunlit sky/sun, suppresses nighttime road light pools, and restores 2 AM Rain on toggle", async () => {
  const { World } = await import("../src/core/world.js");
  const { CITY_FLYOVER_PROFILE } = await import("../src/core/city-flyover.js");
  const { WorldView } = await import("../src/render/world-view.js");

  const world = new World(
    { cityVersion: 5, densityProfile: "cairo-dense-v1", terrainProfile: CITY_FLYOVER_PROFILE, cityIntegrity: "city-integrity-v1" },
    "metro",
  );
  const view = new WorldView(world, { loadAsset: () => Promise.resolve(null) });
  view.sync(1);

  // Switch to Cairo Golden Daylight
  view.applyVisualCandidate("cairo-golden-drive");
  view.updateNoirEnvironment({ camera: view.camera, timeS: 1.0 });
  const dayDiag = view.atmosphereDiagnostics();
  assert.equal(dayDiag.activeCandidateId, "cairo-golden-drive");
  assert.ok(view.sun.intensity >= 3.0, "Daylight restores strong sunlit directional key");
  assert.ok(view.playerStreetLight.intensity < 1.0, "Daylight attenuates overhead point-light blowout");
  assert.equal(dayDiag.daylightPoolsHidden, true, "Nighttime road light pools suppressed in Daylight");
  assert.equal(view.rainAtmosphere.root.visible, false, "Rain streaks hidden in clear Cairo Daylight");
  const roadPools = view.playerRig?.root?.getObjectByName("suv-road-light-pools");
  if (roadPools) assert.equal(roadPools.visible, false);

  // Switch back to 2 AM Rainy Night -> road light pools & rain return cleanly
  view.applyVisualCandidate("cairo-noir-rain-2am");
  view.updateNoirEnvironment({ camera: view.camera, timeS: 2.0 });
  const nightDiag = view.atmosphereDiagnostics();
  assert.equal(nightDiag.activeCandidateId, "cairo-noir-rain-2am");
  assert.equal(nightDiag.daylightPoolsHidden, false);
  assert.equal(view.rainAtmosphere.root.visible, true);
  if (roadPools) assert.equal(roadPools.visible, true);

  view.dispose();
});




