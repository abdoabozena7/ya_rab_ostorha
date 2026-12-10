import { PLACES } from "../core/places.js";
import { CEL_PALETTE, DRIVE_MATERIAL_PROFILES } from "./cel-art-direction.js";
import { applyCelMaterial } from "./cel-shader.js";

const SIGN_BADGE_ACCENTS = [
  "#dba23a", // Highway Rally Ochre
  "#c85a38", // Cairo Terracotta Route
  "#4c7c66", // Mediterranean Wayfinding Sage
  "#b87c4c", // Warm Brushed Copper
];

export function addPlaceSigns(THREE, scene, world) {
  const byId = new Map(PLACES.map((place) => [place.id, place]));
  const propSpec = { rimStrength: 0.06, creaseInk: 0.0, shadowDepth: 0.30 };
  let signIndex = 0;

  for (const site of world.statics.filter(
    (item) => item.kind === "place-sign",
  )) {
    const place = byId.get(site.placeId);
    const accentHex = SIGN_BADGE_ACCENTS[signIndex++ % SIGN_BADGE_ACCENTS.length];
    let texture;
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      const canvas = document.createElement("canvas");
      canvas.width = 512;
      canvas.height = 128;
      const context = canvas.getContext("2d");

      // Authentic Cairo municipal blue/green enamel wayfinding plate with crisp white border & RTL Arabic type
      const isGreenRoute = signIndex % 3 === 0;
      const enamelBg = isGreenRoute ? "#1b6644" : "#1c4982";
      const enamelInner = isGreenRoute ? "#155236" : "#163b69";
      context.fillStyle = "#f2f1ec";
      context.fillRect(0, 0, 512, 128);
      context.fillStyle = "#181a1f";
      context.fillRect(4, 4, 504, 120);
      context.fillStyle = enamelBg;
      context.fillRect(9, 9, 494, 110);
      context.fillStyle = "#f2f1ec";
      context.fillRect(16, 16, 480, 96);
      context.fillStyle = enamelInner;
      context.fillRect(20, 20, 472, 88);

      context.fillStyle = accentHex;
      context.fillRect(25, 25, 10, 78);
      context.fillRect(477, 25, 10, 78);

      context.direction = "rtl";
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.font = "bold 56px 'Segoe UI', Tahoma, Arial, sans-serif";
      context.fillStyle = "rgba(0, 0, 0, 0.50)";
      context.fillText(place.name, 256, 68);
      context.fillStyle = "#f8f7f2";
      context.fillText(place.name, 256, 64);

      texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
    } else {
      texture = new THREE.DataTexture(new Uint8Array([28, 73, 130, 255]), 1, 1);
      texture.needsUpdate = true;
    }
    const group = new THREE.Group();
    group.position.set(site.x, 0, site.z);

    const makePoleMat = () => applyCelMaterial(
      new THREE.MeshStandardMaterial({
        color: CEL_PALETTE.shopboardEspressoHex,
        roughness: DRIVE_MATERIAL_PROFILES.prop.roughness,
        metalness: 0.14,
      }),
      propSpec,
    );
    const makeStoneMat = () => applyCelMaterial(
      new THREE.MeshStandardMaterial({
        color: CEL_PALETTE.sidewalkWarmSandstone,
        roughness: DRIVE_MATERIAL_PROFILES.sidewalkStone.roughness,
        metalness: 0.02,
      }),
      propSpec,
    );
    const makeCapMat = () => applyCelMaterial(
      new THREE.MeshStandardMaterial({
        color: CEL_PALETTE.curbTrafficOchre,
        roughness: 0.52,
        metalness: 0.18,
      }),
      propSpec,
    );
    const makeFaceMat = () => applyCelMaterial(
      new THREE.MeshStandardMaterial({
        map: texture,
        roughness: 0.44,
        metalness: 0.06,
      }),
      propSpec,
    );

    // Matte espresso-iron backing frame + upper/lower highway-ochre enamel rails
    const casing = new THREE.Mesh(new THREE.BoxGeometry(5.08, 1.32, 0.095), makePoleMat());
    casing.rotation.y = site.facingY;
    casing.position.set(0, 3.5, 0);
    casing.castShadow = casing.receiveShadow = true;
    casing.userData.owned = true;
    group.add(casing);

    const topRail = new THREE.Mesh(new THREE.BoxGeometry(5.14, 0.058, 0.12), makeCapMat());
    topRail.rotation.y = site.facingY;
    topRail.position.set(0, 4.185, 0);
    topRail.castShadow = topRail.receiveShadow = true;
    topRail.userData.owned = true;
    group.add(topRail);

    const bottomRail = new THREE.Mesh(new THREE.BoxGeometry(5.12, 0.045, 0.115), makeCapMat());
    bottomRail.rotation.y = site.facingY;
    bottomRail.position.set(0, 2.82, 0);
    bottomRail.castShadow = bottomRail.receiveShadow = true;
    bottomRail.userData.owned = true;
    group.add(bottomRail);

    const nx = Math.sin(site.facingY);
    const nz = Math.cos(site.facingY);
    for (const [facing, dir] of [
      [site.facingY, 1],
      [site.facingY + Math.PI, -1],
    ]) {
      const face = new THREE.Mesh(new THREE.PlaneGeometry(5, 1.25), makeFaceMat());
      face.rotation.y = facing;
      face.position.set(nx * 0.054 * dir, 3.5, nz * 0.054 * dir);
      face.receiveShadow = true;
      face.userData.owned = true;
      group.add(face);
    }

    const plinth = new THREE.Mesh(
      new THREE.CylinderGeometry(0.20, 0.25, 0.26, 8),
      makeStoneMat(),
    );
    plinth.position.y = 0.13;
    plinth.castShadow = plinth.receiveShadow = true;
    plinth.userData.owned = true;
    group.add(plinth);

    const collar = new THREE.Mesh(
      new THREE.CylinderGeometry(0.145, 0.17, 0.07, 8),
      makeCapMat(),
    );
    collar.position.y = 0.295;
    collar.castShadow = collar.receiveShadow = true;
    collar.userData.owned = true;
    group.add(collar);

    const pole = new THREE.Mesh(
      new THREE.CylinderGeometry(0.122, 0.145, 3.5, 8),
      makePoleMat(),
    );
    pole.position.y = 1.75;
    pole.castShadow = pole.receiveShadow = true;
    pole.userData.owned = true;
    group.add(pole);
    scene.add(group);
  }
}
