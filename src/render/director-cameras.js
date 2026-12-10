import * as THREE from "three";
import { clamp } from "../core/config.js";

export const DIRECTOR_CAMERA_SPECS = Object.freeze([
  Object.freeze({
    id: "orbit-360",
    label: "360° Free Orbit",
    badge: "DRAG 360°",
    baseFov: 54,
    minFov: 15,
    maxFov: 84,
    far: 1500,
    interactiveOrbit: true,
  }),
  Object.freeze({
    id: "overhead-tactical",
    label: "Overhead Space Check",
    badge: "TOP 90°",
    baseFov: 38,
    minFov: 14,
    maxFov: 68,
    far: 1500,
    interactiveOrbit: false,
  }),
  Object.freeze({
    id: "bumper-tele-zoom",
    label: "3.2× Clearance Zoom",
    badge: "3.2× TELE",
    baseFov: 20,
    minFov: 8,
    maxFov: 42,
    far: 1500,
    interactiveOrbit: false,
  }),
  Object.freeze({
    id: "front-sensor",
    label: "Front Hood Wide",
    badge: "1.0× FRONT",
    baseFov: 76,
    minFov: 26,
    maxFov: 96,
    far: 1500,
    interactiveOrbit: false,
  }),
  Object.freeze({
    id: "side-flank-zoom",
    label: "Side Passing Zoom",
    badge: "1.8× FLANK",
    baseFov: 34,
    minFov: 13,
    maxFov: 62,
    far: 1500,
    interactiveOrbit: false,
  }),
  Object.freeze({
    id: "rear-tail",
    label: "Rear Tail Wide",
    badge: "1.0× REAR",
    baseFov: 68,
    minFov: 24,
    maxFov: 92,
    far: 1500,
    interactiveOrbit: false,
  }),
]);

function zoomedFovDeg(baseFovDeg, zoom, minFov, maxFov) {
  const safeZoom = clamp(Number.isFinite(zoom) ? zoom : 1, 0.5, 4.5);
  const halfRad = (baseFovDeg * Math.PI) / 360;
  const scaledDeg = (2 * Math.atan(Math.tan(halfRad) / safeZoom) * 180) / Math.PI;
  return clamp(scaledDeg, minFov, maxFov);
}

function normalizeDeg360(rad) {
  const deg = ((rad * 180) / Math.PI) % 360;
  return deg < 0 ? deg + 360 : deg;
}

export function createDirectorCameras() {
  const camerasById = new Map();
  const perCameraZoom = new Map();
  for (const spec of DIRECTOR_CAMERA_SPECS) {
    camerasById.set(spec.id, new THREE.PerspectiveCamera(spec.baseFov, 16 / 9, 0.1, spec.far ?? 1500));
    perCameraZoom.set(spec.id, 1);
  }

  const orbit = {
    userActive: false,
    azimuthRad: 0,
    totalAzimuthRad: 0,
    elevationRad: 0.34,
    distanceM: 9.8,
    zoom: 1,
  };

  let open = false;
  let layout = "grid-6"; // "grid-6" | "hero-6" | "single-360"
  let primaryCameraId = "orbit-360";
  let masterZoom = 1;
  let lastPrepared = [];

  const tmpForward = new THREE.Vector3();
  const tmpRight = new THREE.Vector3();
  const tmpPos = new THREE.Vector3();
  const tmpTarget = new THREE.Vector3();
  const tmpMat = new THREE.Matrix4();

  function groundMinimumY(world, x, z, clearanceM = 0.55) {
    const elev = world?.terrainElevationAt ? world.terrainElevationAt(x, z) : 0;
    return 0.12 + elev + clearanceM;
  }

  function dragOrbit(deltaAzimuthRad, deltaElevationRad = 0) {
    if (!Number.isFinite(deltaAzimuthRad) && !Number.isFinite(deltaElevationRad)) return;
    const dAz = Number.isFinite(deltaAzimuthRad) ? deltaAzimuthRad : 0;
    const dEl = Number.isFinite(deltaElevationRad) ? deltaElevationRad : 0;
    orbit.userActive = true;
    orbit.azimuthRad += dAz;
    orbit.totalAzimuthRad += Math.abs(dAz);
    orbit.elevationRad = clamp(orbit.elevationRad + dEl, 0.06, 1.48);
  }

  function wheelZoom(deltaY, cameraId = null) {
    if (!Number.isFinite(deltaY) || deltaY === 0) return;
    if (cameraId && cameraId !== "orbit-360" && perCameraZoom.has(cameraId)) {
      const next = clamp(perCameraZoom.get(cameraId) * Math.exp(-deltaY * 0.0012), 0.5, 4.0);
      perCameraZoom.set(cameraId, Math.round(next * 100) / 100);
      return;
    }
    orbit.userActive = true;
    orbit.distanceM = clamp(orbit.distanceM * Math.exp(deltaY * 0.0011), 3.2, 48);
  }

  function setCameraZoom(cameraId, zoomValue) {
    if (!perCameraZoom.has(cameraId)) return;
    perCameraZoom.set(cameraId, Math.round(clamp(Number(zoomValue) || 1, 0.5, 4.0) * 100) / 100);
  }

  function adjustCameraZoom(cameraId, stepDelta) {
    if (!perCameraZoom.has(cameraId)) return 1;
    const next = clamp((perCameraZoom.get(cameraId) ?? 1) + stepDelta, 0.5, 4.0);
    const rounded = Math.round(next * 100) / 100;
    perCameraZoom.set(cameraId, rounded);
    return rounded;
  }

  function setMasterZoom(value) {
    masterZoom = Math.round(clamp(Number(value) || 1, 0.5, 4.0) * 100) / 100;
    return masterZoom;
  }

  function resetOrbit() {
    orbit.userActive = false;
    orbit.azimuthRad = 0;
    orbit.totalAzimuthRad = 0;
    orbit.elevationRad = 0.34;
    orbit.distanceM = 9.8;
    orbit.zoom = 1;
  }

  function resetAllZooms() {
    masterZoom = 1;
    for (const spec of DIRECTOR_CAMERA_SPECS) perCameraZoom.set(spec.id, 1);
    orbit.distanceM = 9.8;
  }

  function updateMainOrbitCamera(targetCam, playerObj, world) {
    const px = playerObj.position.x;
    const py = playerObj.position.y;
    const pz = playerObj.position.z;
    const heading = playerObj.rotation.y;
    const worldAz = heading + Math.PI + orbit.azimuthRad;
    const horiz = Math.cos(orbit.elevationRad) * orbit.distanceM;
    const vert = Math.sin(orbit.elevationRad) * orbit.distanceM;

    const cx = px + Math.sin(worldAz) * horiz;
    const cz = pz + Math.cos(worldAz) * horiz;
    const cy = Math.max(py + 0.95 + vert, groundMinimumY(world, cx, cz, 0.55));

    targetCam.up.set(0, 1, 0);
    targetCam.position.set(cx, cy, cz);
    targetCam.lookAt(px, py + 1.05, pz);
    targetCam.updateMatrixWorld(true);
  }

  function positionSpecCamera(spec, cam, playerObj, world, playerRig) {
    const px = playerObj.position.x;
    const py = playerObj.position.y;
    const pz = playerObj.position.z;
    const heading = playerObj.rotation.y;
    const sinH = Math.sin(heading);
    const cosH = Math.cos(heading);
    tmpForward.set(sinH, 0, cosH);
    tmpRight.set(cosH, 0, -sinH);

    const effZoom = clamp(masterZoom * (perCameraZoom.get(spec.id) ?? 1), 0.5, 4.5);
    const fov = zoomedFovDeg(spec.baseFov, effZoom, spec.minFov, spec.maxFov);
    if (Math.abs(cam.fov - fov) > 1e-4) {
      cam.fov = fov;
      cam.updateProjectionMatrix();
    }

    cam.up.set(0, 1, 0);

    if (spec.id === "orbit-360") {
      updateMainOrbitCamera(cam, playerObj, world);
      return effZoom;
    }

    if (spec.id === "overhead-tactical") {
      const altM = 26.5;
      const leadM = 1.8;
      const cx = px + sinH * leadM;
      const cz = pz + cosH * leadM;
      cam.up.set(sinH, 0, cosH);
      cam.position.set(cx, py + altM, cz);
      cam.lookAt(cx, py + 0.5, cz);
      cam.updateMatrixWorld(true);
      return effZoom;
    }

    if (spec.id === "bumper-tele-zoom") {
      // Positioned forward of A-pillar & outboard of right fender so C-pillar/roof never occlude the telephoto frame
      tmpPos
        .set(px, py + 1.16, pz)
        .addScaledVector(tmpForward, 1.18)
        .addScaledVector(tmpRight, 1.46);
      tmpPos.y = Math.max(tmpPos.y, groundMinimumY(world, tmpPos.x, tmpPos.z, 0.45));
      tmpTarget
        .set(px, py + 0.88, pz)
        .addScaledVector(tmpForward, 14.8)
        .addScaledVector(tmpRight, 0.22);
      cam.position.copy(tmpPos);
      cam.lookAt(tmpTarget);
      cam.updateMatrixWorld(true);
      return effZoom;
    }

    if (spec.id === "front-sensor") {
      const mount = playerRig?.getCameraPose?.("sensor");
      const isCabOver = Boolean(mount && mount.position.z >= 1.25);
      if (isCabOver && playerObj?.localToWorld) {
        tmpPos.set(mount.position.x, 1.52, 2.24);
        tmpTarget.set(mount.position.x, 1.04, 24.24);
        playerObj.localToWorld(tmpPos);
        playerObj.localToWorld(tmpTarget);
      } else if (playerObj?.localToWorld) {
        // Pulled back/up above the cowl (ahead of z<=0.886 windshield) so the sculpted white SUV hood
        // and front fenders occupy the bottom ~14% of FRONT HOOD WIDE without windshield occlusion.
        tmpPos.set(0, 1.66, 0.92);
        tmpTarget.set(0, 1.12, 22.92);
        playerObj.localToWorld(tmpPos);
        playerObj.localToWorld(tmpTarget);
      } else {
        tmpPos.set(px, py + 1.66, pz).addScaledVector(tmpForward, 0.92);
        tmpTarget.set(px, py + 1.12, pz).addScaledVector(tmpForward, 22.92);
      }
      cam.position.copy(tmpPos);
      cam.lookAt(tmpTarget);
      cam.updateMatrixWorld(true);
      return effZoom;
    }

    if (spec.id === "side-flank-zoom") {
      tmpPos
        .set(px, py + 1.90, pz)
        .addScaledVector(tmpRight, 7.45)
        .addScaledVector(tmpForward, 0.85);
      tmpPos.y = Math.max(tmpPos.y, groundMinimumY(world, tmpPos.x, tmpPos.z, 0.45));
      tmpTarget
        .set(px, py + 0.92, pz)
        .addScaledVector(tmpForward, 0.35)
        .addScaledVector(tmpRight, -0.35);
      cam.position.copy(tmpPos);
      cam.lookAt(tmpTarget);
      cam.updateMatrixWorld(true);
      return effZoom;
    }

    // rear-tail
    const rearMount = playerRig?.getCameraPose?.("sensor-rear");
    if (rearMount) {
      tmpPos.set(rearMount.position.x, rearMount.position.y, rearMount.position.z);
      tmpTarget.set(rearMount.target.x, rearMount.target.y, rearMount.target.z);
      playerObj.localToWorld(tmpPos);
      playerObj.localToWorld(tmpTarget);
    } else {
      tmpPos.set(px, py + 1.52, pz).addScaledVector(tmpForward, -2.55);
      tmpTarget.copy(tmpPos).addScaledVector(tmpForward, -22);
    }
    cam.position.copy(tmpPos);
    cam.lookAt(tmpTarget);
    cam.updateMatrixWorld(true);
    return effZoom;
  }

  function prepareCameras(playerObj, world, playerRig, tileRects, viewportWidth, viewportHeight) {
    const out = [];
    for (let i = 0; i < tileRects.length; i++) {
      const rect = tileRects[i];
      const spec = DIRECTOR_CAMERA_SPECS.find((s) => s.id === rect.id);
      const cam = camerasById.get(rect.id);
      if (!spec || !cam || rect.width < 4 || rect.height < 4) continue;
      const w = Math.max(1, Math.round(rect.width));
      const h = Math.max(1, Math.round(rect.height));
      const x = Math.round(rect.left);
      const y = Math.round(viewportHeight - (rect.top + rect.height));
      const aspect = w / h;
      if (Math.abs(cam.aspect - aspect) > 1e-4) {
        cam.aspect = aspect;
        cam.updateProjectionMatrix();
      }
      const effectiveZoom = positionSpecCamera(spec, cam, playerObj, world, playerRig);
      tmpMat.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      out.push({
        id: spec.id,
        label: spec.label,
        badge: spec.badge,
        camera: cam,
        zoom: Number(effectiveZoom.toFixed(2)),
        tileZoom: perCameraZoom.get(spec.id) ?? 1,
        fov: Number(cam.fov.toFixed(2)),
        viewport: { x, y, width: w, height: h },
        position: cam.position.toArray().map((v) => Number(v.toFixed(3))),
        viewProjection: tmpMat.toArray(),
      });
    }
    lastPrepared = out;
    return out;
  }

  const prevClearColor = new THREE.Color();

  function renderMultiView(
    renderer,
    scene,
    preparedEntries,
    { hideRigForFrontRear, playerRigRoot, viewportWidth, viewportHeight } = {},
  ) {
    if (!preparedEntries.length) return;
    const fullW = Math.max(1, Math.round(viewportWidth || renderer.domElement?.clientWidth || 1));
    const fullH = Math.max(1, Math.round(viewportHeight || renderer.domElement?.clientHeight || 1));
    const targetDpr = Math.min((typeof window !== "undefined" && window.devicePixelRatio) || 1, 2);
    if (
      typeof renderer.getPixelRatio === "function" &&
      typeof renderer.setDrawingBufferSize === "function" &&
      Math.abs(renderer.getPixelRatio() - targetDpr) > 1e-3
    ) {
      renderer.setDrawingBufferSize(fullW, fullH, targetDpr);
    }
    const prevAutoClear = renderer.autoClear;
    const prevToneMapping = renderer.toneMapping;
    const prevToneMappingExposure = renderer.toneMappingExposure;
    renderer.getClearColor(prevClearColor);
    const prevClearAlpha = renderer.getClearAlpha();
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, fullW, fullH);
    renderer.setClearColor(0x1b1917, 1);
    renderer.clear(true, true, false);
    renderer.setClearColor(prevClearColor, prevClearAlpha);
    renderer.autoClear = false;
    renderer.setScissorTest(true);
    try {
      for (let i = 0; i < preparedEntries.length; i++) {
        const entry = preparedEntries[i];
        const { x, y, width, height } = entry.viewport;
        if (width <= 0 || height <= 0) continue;
        if (entry.camera.far < 1200) {
          entry.camera.far = 1500;
          entry.camera.updateProjectionMatrix();
        }
        renderer.setViewport(x, y, width, height);
        renderer.setScissor(x, y, width, height);
        renderer.clearDepth();
        const hideBody = Boolean(
          hideRigForFrontRear &&
            playerRigRoot &&
            entry.id === "rear-tail",
        );
        const prevVis = playerRigRoot?.visible;
        if (hideBody) playerRigRoot.visible = false;
        try {
          renderer.render(scene, entry.camera);
        } finally {
          if (hideBody && playerRigRoot) playerRigRoot.visible = prevVis;
        }
      }
    } finally {
      renderer.setScissorTest(false);
      renderer.setViewport(0, 0, fullW, fullH);
      renderer.autoClear = prevAutoClear;
      renderer.toneMapping = prevToneMapping;
      renderer.toneMappingExposure = prevToneMappingExposure;
    }
  }

  return {
    specs: DIRECTOR_CAMERA_SPECS,
    cameraIds: DIRECTOR_CAMERA_SPECS.map((s) => s.id),
    orbit,
    get open() {
      return open;
    },
    set open(val) {
      open = Boolean(val);
    },
    get layout() {
      return layout;
    },
    setLayout(next) {
      if (["grid-6", "hero-6", "single-360"].includes(next)) layout = next;
      return layout;
    },
    get primaryCameraId() {
      return primaryCameraId;
    },
    setPrimaryCameraId(id) {
      if (camerasById.has(id)) primaryCameraId = id;
      return primaryCameraId;
    },
    get masterZoom() {
      return masterZoom;
    },
    setMasterZoom,
    setCameraZoom,
    adjustCameraZoom,
    getCameraZoom: (id) => perCameraZoom.get(id) ?? 1,
    dragOrbit,
    wheelZoom,
    resetOrbit,
    resetAllZooms,
    updateMainOrbitCamera,
    prepareCameras,
    renderMultiView,
    diagnostics(timelineDiag = null) {
      return {
        open,
        layout,
        primaryCameraId,
        masterZoom,
        activeCameraCount: open ? lastPrepared.length : 1,
        orbit: {
          userActive: orbit.userActive,
          azimuthRad: Number(orbit.azimuthRad.toFixed(4)),
          azimuthDeg: Number(normalizeDeg360(orbit.azimuthRad).toFixed(2)),
          totalAzimuthRad: Number(orbit.totalAzimuthRad.toFixed(4)),
          totalAzimuthDeg: Number(((orbit.totalAzimuthRad * 180) / Math.PI).toFixed(2)),
          elevationDeg: Number(((orbit.elevationRad * 180) / Math.PI).toFixed(2)),
          distanceM: Number(orbit.distanceM.toFixed(2)),
        },
        cameras: lastPrepared.map(({ id, label, badge, zoom, tileZoom, fov, viewport, position }) => ({
          id,
          label,
          badge,
          zoom,
          tileZoom,
          fov,
          viewport,
          position,
        })),
        ...(timelineDiag ? { timeline: timelineDiag } : {}),
      };
    },
  };
}
