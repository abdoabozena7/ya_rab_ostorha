import * as THREE from "three";
import { STEP, clamp } from "../core/config.js";
import { terrainGradientAt as sampleTerrainGradient } from "../core/city-surfaces.js";
import { createPedestrianBody } from "../core/pedestrian-body.js";
import { getActorTerrain } from "../core/world.js";
import { applyCelMaterial } from "./cel-shader.js";
import { prewarmPedestrianImpactSupport } from "./pedestrian-impact.js";

const PEDESTRIAN_CEL_OPTIONS = Object.freeze({
  rimStrength: 0.14,
  creaseInk: 0.0,
  shadowDepth: 0.52,
  broadSurface: false,
});
const CAIRO_WARDROBE_TOP_HEX = Object.freeze([
  0x566575, 0x75434c, 0x58634d, 0x9b8064,
  0x4e6a85, 0xc0b29b, 0x67554b, 0x767781,
]);
const PEDESTRIAN_TROUSER_HEX = Object.freeze([
  0x727d85, 0x617d96, 0x797b54, 0xa98a67,
  0x796d68, 0x8a5562, 0xb8aa90, 0x8c8993,
]);
const HIJAB_HEX = [0xd8ccb1, 0x693343, 0x293a55, 0x6d795f, 0x8b7467, 0xab777e];
const GALABEYA_HEX = [0x646163, 0x876d58, 0x627b91, 0xc3b599];
const UMBRELLA_HEX = [0x30415b, 0x623749, 0x376364, 0x36383b];
const WOMEN_WINTER = [
  "hijab-long-coat", "hooded-field-coat", "hijab-cardigan", "hijab-long-skirt", "wool-peacoat",
  "hijab-long-coat", "hijab-cardigan", "hooded-puffer", "hijab-long-skirt",
];
const MEN_WINTER = [
  "galabeya-scarf", "hooded-field-coat", "wool-peacoat", "hooded-puffer",
  "quilted-jacket", "galabeya-taqiyah", "sweater-and-trousers",
];
const BODY_ATLAS_RE = /^[mf]\d+_body$/i;
const HEAD_ATLAS_RE = /^[mf]\d+_head$/i;
const HAIR_ATLAS_RE = /^[mf]\d+_opacity$/i;
const LOWER_WARDROBE_RE = /pant|trouser|jean|skirt|slacks|short|leg|calf/i;
const TOP_WARDROBE_RE = /shirt|polo|jacket|coat|top|vest|blouse|sweater|hoodie|tunic|dress|suit|cloth|torso|forearm|sleeve/i;
const SKIP_WARDROBE_RE = /head|face|hand|eye|lash|brow|hair|beard|teeth|mouth|shoe|boot|sneaker|sole|glass|watch|opacity/i;
const wardrobePatterns = new WeakMap(), wardrobeMaterials = new WeakMap(), fabricMaterials = new Map();

function hashWardrobeSeed(text) {
  let h = 2166136261;
  const s = String(text ?? "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function getPedestrianWardrobeDiagnostics(actorOrSeed) {
  const actor = actorOrSeed && typeof actorOrSeed === "object" ? actorOrSeed : { id: actorOrSeed };
  const id = String(actor.id ?? ""), kind = actor.kind ?? "";
  const ordinal = id.match(/(?:^|[-_:])(\d+)$/)?.[1];
  const index = Number.isSafeInteger(Number(ordinal)) ? Number(ordinal) : null;
  const seed = `${id}:${actor.phase ?? ""}:${kind}`;
  const roll = (slot, count) => hashWardrobeSeed(`${slot}:${seed}`) % count;
  const female = kind ? /(?:^|[-_])(?:woman|female)(?:[-_]|$)/i.test(kind) : (index ?? roll("sex", 2)) % 2 === 1;
  const profiles = female ? WOMEN_WINTER : MEN_WINTER;
  // City IDs alternate male and female, so nearby consecutive spawns don't all roll the same coat.
  const sequence = index === null ? roll("silhouette", profiles.length)
    : /^(?:person-)?\d+$/.test(id) ? Math.floor(index / 2) : index;
  const silhouette = profiles[sequence % profiles.length];
  const hasHijab = silhouette.startsWith("hijab");
  const hasHood = silhouette.startsWith("hooded");
  const hasGalabeya = silhouette.startsWith("galabeya");
  const hasUmbrella = index === null ? roll("umbrella", 15) < 2 : index % 15 === 4 || index % 15 === 11;
  const colorway = roll("fabric", CAIRO_WARDROBE_TOP_HEX.length);
  const topHex = hasGalabeya ? GALABEYA_HEX[roll("robe", GALABEYA_HEX.length)] : CAIRO_WARDROBE_TOP_HEX[colorway];
  const trouserHex = PEDESTRIAN_TROUSER_HEX[(colorway + 3) % PEDESTRIAN_TROUSER_HEX.length];
  const hijabHex = hasHijab ? HIJAB_HEX[roll("hijab", HIJAB_HEX.length)] : null;
  const trimHex = hijabHex ?? (silhouette === "galabeya-taqiyah" ? 0xcebea1 : trouserHex);
  const umbrellaHex = hasUmbrella ? UMBRELLA_HEX[roll("parasol", UMBRELLA_HEX.length)] : null;
  return { silhouette, hasHijab, hasGalabeya, hasHood, hasUmbrella, fullLengthLegs: true,
    fullLengthSleeves: true, topHex, trouserHex, hijabHex, trimHex, umbrellaHex };
}

function cachedMaterial(source, key, create) {
  let variants = wardrobeMaterials.get(source);
  if (!variants) wardrobeMaterials.set(source, variants = new Map());
  if (!variants.has(key)) {
    const material = source.clone();
    delete material.userData.celShaded;
    if (typeof material.roughness === "number") material.roughness = .82;
    if (typeof material.metalness === "number") material.metalness = Math.min(material.metalness, .03);
    if (typeof material.envMapIntensity === "number") material.envMapIntensity = Math.min(material.envMapIntensity, .18);
    create(material);
    variants.set(key, applyCelMaterial(material, PEDESTRIAN_CEL_OPTIONS));
  }
  return variants.get(key);
}

function winterBodyMaterial(source, { topHex, trouserHex }) {
  return cachedMaterial(source, `${topHex}:${trouserHex}`, mat => {
    mat.normalMap = null; // Its normal map also contains the original short hems.
    mat.customProgramCacheKey = () => "cairo-winter-body";
    const top = new THREE.Color(topHex), lower = new THREE.Color(trouserHex);
    mat.onBeforeCompile = shader => {
      shader.uniforms.uCairoTop = { value: top };
      shader.uniforms.uCairoTrousers = { value: lower };
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nattribute vec2 cairoCloth;\nvarying vec2 vCairoCloth;")
        .replace("#include <begin_vertex>", "#include <begin_vertex>\nvCairoCloth = cairoCloth;");
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", "#include <common>\nvarying vec2 vCairoCloth;\nuniform vec3 uCairoTop, uCairoTrousers;")
        .replace("#include <color_fragment>", `#include <color_fragment>
          diffuseColor.rgb = mix(diffuseColor.rgb, mix(uCairoTop, uCairoTrousers, vCairoCloth.y), vCairoCloth.x);`);
    };
  });
}

function coveredHeadMaterial(source, cutZ) {
  return cachedMaterial(source, `covered-${cutZ}`, mat => {
    mat.customProgramCacheKey = () => "cairo-covered-head";
    mat.onBeforeCompile = shader => {
      shader.uniforms.uCairoFaceCut = { value: cutZ };
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nvarying float vCairoRestZ;")
        .replace("#include <begin_vertex>", "#include <begin_vertex>\nvCairoRestZ = position.z;");
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", "#include <common>\nvarying float vCairoRestZ;\nuniform float uCairoFaceCut;")
        .replace("#include <clipping_planes_fragment>", "#include <clipping_planes_fragment>\nif (vCairoRestZ < uCairoFaceCut) discard;");
    };
  });
}

function winterPattern(body, head) {
  const source = body.geometry;
  let pattern = wardrobePatterns.get(source);
  if (pattern) return pattern;
  const joints = new Map(body.skeleton.bones.map(({ name }, index) => [name.replace(/^Bip01_/, ""), index]));
  const joint = name => joints.get(name);
  if (["Head", "Neck", "Pelvis", "Spine1", "L_Thigh", "R_Thigh", "L_Calf", "R_Calf",
    "L_UpperArm", "L_Forearm", "R_Forearm", "L_Hand", "R_Hand"].some(name => joint(name) === undefined)) return null;
  const toRest = body.bindMatrix.clone().invert();
  const at = name => new THREE.Vector3().setFromMatrixPosition(
    body.skeleton.boneInverses[joint(name)].clone().invert().premultiply(toRest));
  const skull = at("Head"), neck = at("Neck"), hips = at("Pelvis"), shoulder = at("L_UpperArm");
  const position = source.getAttribute("position"), mask = new Float32Array(position.count * 2);
  const top = new THREE.Box3().setFromBufferAttribute(head.geometry.getAttribute("position")).max.y;
  const bottom = new THREE.Box3().setFromBufferAttribute(position).min.y;
  const height = top - bottom;
  const wrists = ["L", "R"].map(side => {
    const hand = at(`${side}_Hand`), elbow = at(`${side}_Forearm`);
    return { hand, elbow, axis: hand.clone().sub(elbow).normalize() };
  });
  const p = new THREE.Vector3();
  for (let i = 0; i < position.count; i++) {
    p.fromBufferAttribute(position, i);
    const { hand, elbow, axis } = wrists[p.x < 0 ? 1 : 0];
    const beyondWrist = Math.abs(p.x) > Math.abs(elbow.x)
      ? (p.x - hand.x) * axis.x + (p.y - hand.y) * axis.y + (p.z - hand.z) * axis.z : -height;
    const cuff = 1 - THREE.MathUtils.smoothstep(beyondWrist, -.010 * height, .003 * height);
    const aboveShoe = THREE.MathUtils.smoothstep(p.y, bottom + .038 * height, bottom + .063 * height);
    mask[i * 2] = cuff * aboveShoe;
    mask[i * 2 + 1] = 1 - THREE.MathUtils.smoothstep(p.y, hips.y - .012 * height, hips.y + .016 * height);
  }
  const geometry = source.clone().setAttribute("cairoCloth", new THREE.BufferAttribute(mask, 2));
  const summerCut = /^m002_body$/i.test(body.material.name) &&
    ["L_Foot", "R_Foot", "R_UpperArm"].every(name => joint(name) !== undefined);
  const tailoring = summerCut ? ["L", "R"].map(side => ({
    side, thigh: at(`${side}_Thigh`), knee: at(`${side}_Calf`), ankle: at(`${side}_Foot`),
    upper: at(`${side}_UpperArm`), elbow: at(`${side}_Forearm`), wrist: at(`${side}_Hand`),
  })) : null;
  pattern = { geometry, height, top, bottom, joint, skull, neck, hips, shoulder, tailoring, shapes: new Map() };
  wardrobePatterns.set(source, pattern);
  return pattern;
}

function winterLayers(pattern, silhouette) {
  if (pattern.shapes.has(silhouette)) return pattern.shapes.get(silhouette);
  const { height: h, top, bottom, joint, skull, neck, hips, shoulder } = pattern;
  const positions = [], colors = [], indices = [], joints = [], weights = [];
  const steps = 12;
  const y = n => bottom + n * h;
  const frontWidth = (shoulder.x + .105) * .59;
  const torsoZ = shoulder.z * .35;
  const on = name => [[joint(name), 1]];
  const hem = (sway, bend = 0) => angle => {
    const left = .5 + .39 * Math.sin(angle);
    return [[joint("L_Thigh"), sway * left], [joint("R_Thigh"), sway * (1 - left)],
      [joint("Pelvis"), 1 - sway - bend], [joint(left >= .5 ? "L_Calf" : "R_Calf"), bend]];
  };
  // A row is [height, half-width, half-depth, center Z, joint weights, panel opening, shade, center X].
  function loft(rows, channel = 0, profile = null) {
    const first = positions.length / 3;
    for (const [ry, rx, rz, z, skin, open = 0, shade = 1, x = 0] of rows) {
      for (let i = 0; i <= steps; i++) {
        const angle = open + (2 * Math.PI - 2 * open) * i / steps;
        const ux = Math.sin(angle) * rx, uz = Math.cos(angle) * rz;
        if (profile) positions.push(...profile(ry, ux, uz));
        else positions.push(x + ux, ry, z + uz);
        colors.push(channel === 0 ? shade : 0, channel === 1 ? shade : 0, channel === 2 ? shade : 0);
        const influence = typeof skin === "function" ? skin(angle) : skin;
        for (let n = 0; n < 4; n++) {
          joints.push(influence[n]?.[0] ?? 0);
          weights.push(influence[n]?.[1] ?? 0);
        }
      }
    }
    for (let row = 0; row < rows.length - 1; row++) {
      for (let i = 0; i < steps; i++) {
        const a = first + row * (steps + 1) + i, b = a + steps + 1;
        indices.push(a, a + 1, b, a + 1, b + 1, b);
      }
    }
  }
  const robe = silhouette.startsWith("galabeya"), skirt = silhouette === "hijab-long-skirt";
  const puffer = silhouette === "hooded-puffer" || silhouette === "quilted-jacket";
  const hijab = silhouette.startsWith("hijab"), hood = silhouette.startsWith("hooded");
  const peacoat = silhouette === "wool-peacoat", longCoat = silhouette === "hijab-long-coat";
  const cardigan = silhouette === "hijab-cardigan" || skirt;
  if (pattern.tailoring) {
    // The original polo sculpt has projecting shorts and short cuffs; skin the missing
    // fabric over those hems instead of relying on recoloring a calf or forearm alone.
    for (const { side, thigh, knee, ankle, upper, elbow, wrist } of pattern.tailoring) {
      if (!robe) loft([
        [.073, .027, .034], [.125, .033, .044], [.198, .041, .051],
        [.250, .049, .060], [.289, .054, .061], [.324, .048, .062], [.370, .040, .048],
      ].map(([t, width, depth]) => {
        const ry = y(t);
        const line = ry < knee.y ? ankle : thigh;
        const along = (ry - knee.y) / (line.y - knee.y);
        const thighWeight = THREE.MathUtils.smoothstep(ry, knee.y - .047 * h, knee.y + .061 * h);
        const skin = [[joint(`${side}_Thigh`), thighWeight], [joint(`${side}_Calf`), 1 - thighWeight]];
        return [ry, width * h, depth * h, THREE.MathUtils.lerp(knee.z, line.z, along), skin, 0, 1,
          THREE.MathUtils.lerp(knee.x, line.x, along)];
      }), 2);
      const span = elbow.distanceTo(wrist), axis = wrist.clone().sub(elbow).normalize();
      const across = new THREE.Vector3().crossVectors(axis, new THREE.Vector3(0, 0, 1)).normalize();
      const depthAxis = new THREE.Vector3().crossVectors(across, axis);
      const upperRatio = span / upper.distanceTo(elbow);
      const point = new THREE.Vector3();
      loft([
        [-.53, .029, .031], [-.34, .036, .039], [-.12, .034, .037], [.13, .030, .033],
        [.48, .027, .030], [.86, .027, .027], [.98, .023, .024],
      ].map(([t, width, depth]) => {
        const elbowWeight = THREE.MathUtils.smoothstep(t, -.27, .14);
        return [t, width * h, depth * h, 0,
          [[joint(`${side}_UpperArm`), 1 - elbowWeight], [joint(`${side}_Forearm`), elbowWeight]], 0, t === .98 ? .88 : 1];
      }), 0, (t, x, z) => {
        if (t < 0) point.lerpVectors(elbow, upper, -t * upperRatio);
        else point.lerpVectors(elbow, wrist, t);
        return point.addScaledVector(across, x).addScaledVector(depthAxis, z).toArray();
      });
    }
  }
  if (robe || skirt) {
    loft([
      [y(.102), frontWidth * (skirt ? 1.27 : 1.04), h * .102, torsoZ, hem(.80, .12), 0, .87],
      [y(.21), frontWidth * (skirt ? 1.20 : 1.02), h * .098, torsoZ, hem(.76, .09), 0],
      [y(.37), frontWidth * 1.08, h * .090, torsoZ, hem(.56), 0],
      [hips.y, frontWidth * 1.10, h * .092, torsoZ, on("Pelvis"), 0],
      [y(robe ? .72 : .56), frontWidth * .91, h * .075, torsoZ, on("Spine1"), 0],
    ], skirt ? 2 : 0);
  }
  if (longCoat || cardigan || peacoat || hood || puffer) {
    const hemY = longCoat ? .29 : peacoat ? .39 : skirt ? .48 : cardigan ? .43 : puffer ? .48 : .44;
    const rows = [
      [y(hemY), frontWidth * (puffer ? 1.10 : 1.16), h * .084, torsoZ, hem(hemY < .43 ? .57 : .36),
        longCoat || cardigan ? .21 : 0, .86],
      [y(.52), frontWidth * 1.10, h * .091, torsoZ, on("Pelvis"), cardigan ? .20 : 0, puffer ? .79 : 1],
      [y(.58), frontWidth * (puffer ? 1.11 : .93), h * .082, torsoZ, on("Spine1"), cardigan ? .16 : 0],
    ];
    if (puffer) rows.push(
      [y(.61), frontWidth * 1.06, h * .078, torsoZ, on("Spine1"), 0, .76],
      [y(.65), frontWidth * 1.16, h * .095, torsoZ, on("Spine1")],
      [y(.69), frontWidth * 1.10, h * .083, torsoZ, on("Spine1"), 0, .87],
    );
    rows.push([y(.75), frontWidth * .85, h * .074, torsoZ, on("Spine1"), cardigan ? .18 : 0]);
    loft(rows);
  }
  if (hood || hijab) {
    const w = h * (hood ? .068 : .060), d = h * (hood ? .083 : .072);
    loft([
      [skull.y - h * .028, w * .82, d * .81, skull.z - h * .015, on("Head"), .96, .88],
      [skull.y + h * .044, w, d, skull.z - h * .010, on("Head"), .71],
      [top - h * .025, w * .80, d * .83, skull.z, on("Head"), .10],
      [top + h * .007, w * .39, d * .48, skull.z + h * .006, on("Head")],
      [top + h * .010, .003, .003, skull.z + h * .008, on("Head")],
    ], hijab ? 1 : 0);
  } else if (silhouette === "galabeya-taqiyah") {
    loft([
      [top - h * .044, h * .055, h * .061, skull.z + h * .007, on("Head"), 0, .83],
      [top - h * .013, h * .052, h * .060, skull.z + h * .007, on("Head")],
      [top + h * .005, h * .029, h * .032, skull.z + h * .007, on("Head")],
      [top + h * .007, .003, .003, skull.z + h * .007, on("Head")],
    ], 1);
  }
  if (silhouette !== "galabeya-taqiyah") {
    const scarf = hijab || silhouette === "galabeya-scarf", collar = scarf || hood || puffer || peacoat;
    loft([
      [neck.y - h * (scarf ? .112 : .070), h * (scarf ? .103 : .072), h * (scarf ? .093 : .074), torsoZ, on("Spine1"), 0, .86],
      [neck.y - h * .025, h * (collar ? .069 : .043), h * .063, neck.z + h * .018, on("Neck")],
      [neck.y + h * (hijab ? .038 : .013), h * (collar ? .053 : .041), h * .052, neck.z + h * .017, on("Head"), 0, .95],
    ], scarf || !collar ? 1 : 0);
  }
  const geometry = new THREE.BufferGeometry().setIndex(indices)
    .setAttribute("position", new THREE.Float32BufferAttribute(positions, 3))
    .setAttribute("color", new THREE.Float32BufferAttribute(colors, 3))
    .setAttribute("skinIndex", new THREE.Uint16BufferAttribute(joints, 4))
    .setAttribute("skinWeight", new THREE.Float32BufferAttribute(weights, 4));
  geometry.computeVertexNormals();
  pattern.shapes.set(silhouette, geometry);
  return geometry;
}

function winterFabric({ topHex, trimHex, trouserHex, hasHood }) {
  const key = `${topHex}:${trimHex}:${trouserHex}:${hasHood}`;
  if (!fabricMaterials.has(key)) {
    const material = new THREE.MeshStandardMaterial({
      color: topHex, vertexColors: true, side: THREE.DoubleSide, roughness: hasHood ? .64 : .86,
    });
    material.customProgramCacheKey = () => "cairo-winter-layers";
    const trim = new THREE.Color(trimHex), lower = new THREE.Color(trouserHex);
    material.onBeforeCompile = shader => {
      shader.uniforms.uCairoTrim = { value: trim };
      shader.uniforms.uCairoSkirt = { value: lower };
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", "#include <common>\nuniform vec3 uCairoTrim, uCairoSkirt;")
        .replace("#include <color_fragment>", "diffuseColor.rgb = vColor.r * diffuse + vColor.g * uCairoTrim + vColor.b * uCairoSkirt;");
    };
    fabricMaterials.set(key, applyCelMaterial(material, PEDESTRIAN_CEL_OPTIONS));
  }
  return fabricMaterials.get(key);
}

let umbrellaCanopyGeometry, umbrellaShaftGeometry;
const umbrellaMaterials = new Map();
const up = new THREE.Vector3(0, 1, 0);

function makeUmbrella(visual, hand, head) {
  if (!umbrellaCanopyGeometry) {
    const p = [0, .24, 0], c = [1, 1, 1], index = [];
    for (let row = 0; row < 2; row++) for (let i = 0; i < 8; i++) {
      const a = i * Math.PI / 4, r = row ? 1 : .58;
      p.push(r * Math.sin(a), row ? 0 : .18, r * Math.cos(a));
      const shade = i % 2 ? .88 : 1;
      c.push(shade, shade, shade);
    }
    for (let i = 0; i < 8; i++) {
      const next = (i + 1) % 8, a = 1 + i, b = 1 + next;
      index.push(0, a, b, a, a + 8, b + 8, a, b + 8, b);
    }
    umbrellaCanopyGeometry = new THREE.BufferGeometry().setIndex(index)
      .setAttribute("position", new THREE.Float32BufferAttribute(p, 3))
      .setAttribute("color", new THREE.Float32BufferAttribute(c, 3));
    umbrellaCanopyGeometry.computeVertexNormals();
    umbrellaShaftGeometry = new THREE.CylinderGeometry(1, 1, 1, 6);
  }
  const canopy = new THREE.Mesh(umbrellaCanopyGeometry, umbrellaShaftMaterial);
  const shaft = new THREE.Mesh(umbrellaShaftGeometry, umbrellaShaftMaterial);
  canopy.name = "cairo-umbrella-canopy";
  shaft.name = "cairo-umbrella-shaft";
  // The umbrella is not part of human stature, contact support or shadow casters.
  canopy.boundingBox = new THREE.Box3();
  shaft.boundingBox = new THREE.Box3();
  canopy.raycast = shaft.raycast = () => {};
  visual.add(canopy, shaft);
  const palm = new THREE.Vector3(), crown = new THREE.Vector3(), direction = new THREE.Vector3();
  return {
    style(hex) {
      if (!umbrellaMaterials.has(hex)) umbrellaMaterials.set(hex, applyCelMaterial(new THREE.MeshPhysicalMaterial({
        color: hex, roughness: .42, clearcoat: .25, clearcoatRoughness: .42, side: THREE.DoubleSide, vertexColors: true,
      }), PEDESTRIAN_CEL_OPTIONS));
      canopy.material = umbrellaMaterials.get(hex);
    },
    pose(height) {
      visual.worldToLocal(hand.getWorldPosition(palm));
      visual.worldToLocal(head.getWorldPosition(crown));
      canopy.position.copy(crown);
      canopy.position.x = THREE.MathUtils.lerp(crown.x, palm.x, .58);
      canopy.position.y += height * .205;
      canopy.position.z = THREE.MathUtils.lerp(crown.z, palm.z, .28);
      const radius = height * .286;
      canopy.scale.setScalar(radius);
      direction.copy(canopy.position).sub(palm);
      const length = direction.length() + radius * .235;
      direction.normalize();
      canopy.quaternion.setFromUnitVectors(up, direction);
      shaft.position.copy(palm).addScaledVector(direction, length * .5);
      shaft.scale.set(height * .004, length, height * .004);
      shaft.quaternion.copy(canopy.quaternion);
    },
    set visible(value) { canopy.visible = shaft.visible = value; },
    dispose() { canopy.removeFromParent(); shaft.removeFromParent(); },
  };
}

const umbrellaShaftMaterial = new THREE.MeshStandardMaterial({ color: 0x55585a, roughness: .67 });

function stylePedestrianVisual(visual) {
  const parts = [];
  let body, head;
  visual.traverse(part => {
    if (!part.isMesh || !part.material) return;
    parts.push({ part, source: part.material, visible: part.visible });
    if (part.isSkinnedMesh && BODY_ATLAS_RE.test(part.material.name)) body = part;
    if (part.isSkinnedMesh && HEAD_ATLAS_RE.test(part.material.name)) head = part;
  });
  const pattern = body && head ? winterPattern(body, head) : null;
  let layers, umbrella, state, lastId, lastKind, lastPhase;
  if (pattern) {
    body.geometry = pattern.geometry;
    layers = new THREE.SkinnedMesh(pattern.geometry, body.material);
    layers.name = "cairo-winter-layers";
    layers.castShadow = body.castShadow;
    layers.receiveShadow = body.receiveShadow;
    body.add(layers);
    layers.bind(body.skeleton, body.bindMatrix);
  }
  return {
    update(actor) {
      if (!state || actor?.id !== lastId || actor?.kind !== lastKind || !Object.is(actor?.phase, lastPhase)) {
        lastId = actor?.id; lastKind = actor?.kind; lastPhase = actor?.phase;
        state = getPedestrianWardrobeDiagnostics(actor);
        visual.userData.cairoWardrobe = state;
        const covered = state.hasHijab || state.hasHood;
        for (const { part, source, visible } of parts) {
          if (part === body && pattern) part.material = winterBodyMaterial(source, state);
          else if (part === head && pattern && covered) part.material = coveredHeadMaterial(source, pattern.skull.z);
          else {
            part.visible = visible && !(pattern && (covered || state.silhouette === "galabeya-taqiyah")
              && HAIR_ATLAS_RE.test(source.name));
            const recolor = material => {
              if (!material?.color) return material;
              const label = `${material.name} ${part.name}`;
              const tint = SKIP_WARDROBE_RE.test(label) ? null : LOWER_WARDROBE_RE.test(label) ? state.trouserHex
                : TOP_WARDROBE_RE.test(label) ? state.topHex : null;
              return cachedMaterial(material, tint, mat => {
                if (tint !== null) mat.color.setHex(tint);
                else if (!mat.map && HEAD_ATLAS_RE.test(mat.name)) mat.color.setHex(0xd6a584);
              });
            };
            part.material = Array.isArray(source) ? source.map(recolor) : recolor(source);
          }
        }
        if (layers) {
          layers.geometry = winterLayers(pattern, state.silhouette);
          layers.material = winterFabric(state);
          layers.boundingBox = layers.boundingSphere = null;
        }
        if (state.hasUmbrella && pattern) {
          umbrella ??= makeUmbrella(visual, body.skeleton.bones[pattern.joint("R_Hand")],
            body.skeleton.bones[pattern.joint("Head")]);
          umbrella.style(state.umbrellaHex);
        }
      }
      if (umbrella) umbrella.visible = state.hasUmbrella && !actor?.impact;
    },
    pose() {
      if (state.hasUmbrella) umbrella?.pose(pattern.height);
    },
    dispose() {
      layers?.removeFromParent();
      umbrella?.dispose();
    },
  };
}

const finite = (value, fallback = 0) =>
  Number.isFinite(value) ? value : fallback;
const cycle = (value) => ((value % 1) + 1) % 1;
const smooth = (value) => {
  const t = clamp(value, 0, 1);
  return t * t * (3 - 2 * t);
};
const clipNames = ["idle", "walk", "run"];
const components = ["getX", "getY", "getZ", "getW"];
const footSamples = new WeakMap();
const phaseDelta = (a, b) => Math.min(Math.abs(a - b), 1 - Math.abs(a - b));

function footSamplesFor(part) {
  const { geometry, skeleton } = part;
  const bones = [];
  for (let i = 0; i < skeleton.bones.length; i++) if (/foot|toe/i.test(skeleton.bones[i].name)) bones.push(i);
  const mask = bones.join(",");
  let variants = footSamples.get(geometry);
  if (!variants) footSamples.set(geometry, variants = new Map());
  let vertices = variants.get(mask);
  if (vertices) return vertices;
  const indices = geometry.getAttribute("skinIndex");
  const weights = geometry.getAttribute("skinWeight");
  vertices = [];
  const footBones = new Set(bones);
  if (indices && weights) for (let i = 0; i < indices.count; i++) {
    let weight = 0;
    for (const component of components) if (footBones.has(indices[component](i))) weight += weights[component](i);
    if (weight > 0.5) vertices.push(i);
  }
  variants.set(mask, vertices);
  return vertices;
}

function normalizePedestrianBody(actor, cache) {
  const raw = actor?.body;
  if (
    raw &&
    Number.isFinite(raw.walkSpeedMps) && raw.walkSpeedMps > 0 &&
    Number.isFinite(raw.jogSpeedMps) && raw.jogSpeedMps > raw.walkSpeedMps &&
    Number.isFinite(raw.heightM) && raw.heightM > 0 &&
    Number.isFinite(raw.widthM) && raw.widthM > 0 &&
    Number.isFinite(raw.depthM) && raw.depthM > 0 &&
    Number.isFinite(raw.massKg) && raw.massKg > 0 &&
    Number.isFinite(raw.radiusM) && raw.radiusM > 0 &&
    Number.isFinite(raw.maxAccelerationMps2) &&
    Number.isFinite(raw.maxDecelerationMps2) &&
    Number.isFinite(raw.maxTurnRateRadS)
  ) {
    return raw;
  }
  // Keep the fallback keyed to createPedestrianBody's appearance and gait inputs.
  const kind = actor?.kind, phase = actor?.phase, walkSpeed = actor?.walkSpeed;
  if (!cache.defaults || cache.kind !== kind || !Object.is(cache.phase, phase) || !Object.is(cache.walkSpeed, walkSpeed)) {
    cache.kind = kind;
    cache.phase = phase;
    cache.walkSpeed = walkSpeed;
    cache.defaults = createPedestrianBody(actor);
  }
  const { defaults, merged } = cache;
  if (!raw || typeof raw !== "object") return defaults;
  for (const key in merged) {
    if (!Object.hasOwn(defaults, key) && !Object.prototype.propertyIsEnumerable.call(raw, key)) delete merged[key];
  }
  Object.assign(merged, defaults, raw);
  for (const key in defaults) {
    if (typeof defaults[key] === "number" && (!Number.isFinite(merged[key]) || merged[key] <= 0))
      merged[key] = defaults[key];
  }
  if (merged.jogSpeedMps <= merged.walkSpeedMps)
    merged.jogSpeedMps = Math.max(defaults.jogSpeedMps, merged.walkSpeedMps + 0.5);
  return merged;
}

function footGeometry(visual) {
  const feet = [], skeletons = new Set();
  visual.traverse((part) => {
    if (part.isMesh && part.geometry?.attributes.position) prewarmPedestrianImpactSupport(part);
    if (!part.isSkinnedMesh) return;
    skeletons.add(part.skeleton);
    const vertices = footSamplesFor(part);
    if (vertices.length) feet.push({ part, vertices, matrix: new THREE.Matrix4() });
  });
  return { feet, skeletons };
}

export function createPedestrianRig(visual, animations, initialActor = {}, options = {}) {
  if (!visual?.isObject3D)
    throw new TypeError("A fitted articulated pedestrian visual is required");
  const clips = {};
  for (const name of clipNames) {
    const clip = animations?.find((item) => item.name.toLowerCase() === name);
    if (!clip?.tracks.length || !Number.isFinite(clip.duration) || clip.duration <= 0)
      throw new TypeError(`The installed pedestrian asset has no usable ${name} clip`);
    clips[name] = clip;
  }
  let walkStrideM = visual.userData.walkStride * visual.scale.x;
  let runStrideM = visual.userData.runStride * visual.scale.x;
  if (
    !Number.isFinite(walkStrideM) || walkStrideM <= 0 ||
    !Number.isFinite(runStrideM) || runStrideM <= 0
  )
    throw new TypeError("Pedestrian source strides and fitted scale are required");
  const { feet, skeletons } = footGeometry(visual);
  if (!feet.length)
    throw new TypeError("The pedestrian asset must have articulated skinned feet");
  const wardrobe = stylePedestrianVisual(visual);
  const boneCount = new Set([...skeletons].flatMap((skeleton) => skeleton.bones)).size;
  const footVertices = feet.reduce((sum, foot) => sum + foot.vertices.length, 0);
  const chestBone = visual.getObjectByName("Bip01_Spine1") ?? visual.getObjectByName("Bip01_Spine") ?? null;
  const leftArmBone = visual.getObjectByName("Bip01_L_UpperArm") ?? null;
  const rightArmBone = visual.getObjectByName("Bip01_R_UpperArm") ?? null;
  const mixer = new THREE.AnimationMixer(visual);
  const actions = Object.fromEntries(Object.entries(clips).map(([name, clip]) => {
    const action = mixer.clipAction(clip).play();
    action.setEffectiveTimeScale(0);
    return [name, action];
  }));
  const vertex = new THREE.Vector3(), parentInverse = new THREE.Matrix4();
  const savedChestPos = new THREE.Vector3();
  const savedChestQuat = new THREE.Quaternion();
  const savedLeftArmQuat = new THREE.Quaternion();
  const savedRightArmQuat = new THREE.Quaternion();
  const chestUpScratch = new THREE.Vector3();
  const chestParentQuat = new THREE.Quaternion();
  const chestParentInvQuat = new THREE.Quaternion();
  const chestVisualQuat = new THREE.Quaternion();
  const chestVisualInvQuat = new THREE.Quaternion();
  const chestDeltaQuat = new THREE.Quaternion();
  const chestDeltaEuler = new THREE.Euler(0, 0, 0, "XYZ");
  const armParentQuat = new THREE.Quaternion();
  const armParentInvQuat = new THREE.Quaternion();
  const armDeltaQuat = new THREE.Quaternion();
  const armDeltaEuler = new THREE.Euler(0, 0, 0, "XYZ");
  let hasAppliedChestPose = false;
  let hasAppliedLeftArmPose = false;
  let hasAppliedRightArmPose = false;
  const gradScratch = { elevationM: 0, dhdx: 0, dhdz: 0 };
  let baselineY = visual.position.y;
  let lastScaleX = visual.scale.x;
  let actor = initialActor, disposed = false, first = true;
  let lastTimeS = 0, lastFixedTimeS = 0, lastDistanceM = 0;
  let motionWeight = 0, runBlend = 0, idleTime = 0, strideSettleOffset = 0;
  let leanAngle = 0, bankAngle = 0, breathOffsetM = 0, torsoYawAngle = 0;
  const weights = { idle: 0, walk: 0, run: 0 };
  const bodyCache = { defaults: null, kind: undefined, phase: undefined, walkSpeed: undefined, merged: Object.create(null) };
  const lastPose = { idle: 0, walk: 0, run: 0, motion: 0, blend: 0, lean: 0, bank: 0, moveGate: 0,
    slopeX: NaN, slopeZ: NaN, heading: NaN, x: NaN, y: NaN, z: NaN, pitch: NaN, yaw: NaN, roll: NaN };
  let poseFrame = 0, previousCadence = 1;
  const reading = {
    actorId: "", ready: true, source: String(visual.userData.source ?? "local articulated human"),
    idleTime: 0, body: {}, motion: {}, gait: {}, posture: {},
    clips: { idle: { durationS: clips.idle.duration }, walk: { durationS: clips.walk.duration }, run: { durationS: clips.run.duration } },
    ground: { minFootYM: 0, maxFootYM: 0, offsetM: 0, footVertices }, skeletons: skeletons.size, bones: boneCount,
  };

  function resolveSlopeGradient(rx, rz, groundOptions) {
    if (groundOptions && typeof groundOptions === "object" &&
        Number.isFinite(groundOptions.dhdx) && Number.isFinite(groundOptions.dhdz)) {
      return groundOptions;
    }
    const gradFn = typeof groundOptions === "function"
      ? groundOptions
      : (groundOptions?.terrainGradientAt ?? options?.terrainGradientAt ?? null);
    const terrainObj = groundOptions?.terrain ?? options?.terrain ?? getActorTerrain(actor);
    if (typeof gradFn === "function") {
      const sample = terrainObj && gradFn.length >= 3
        ? gradFn(terrainObj, rx, rz, gradScratch)
        : gradFn(rx, rz, gradScratch);
      if (sample && Number.isFinite(sample.dhdx) && Number.isFinite(sample.dhdz)) {
        return sample;
      }
    }
    if (terrainObj) {
      const sample = sampleTerrainGradient(terrainObj, rx, rz, gradScratch);
      return sample;
    }
    if (options && Number.isFinite(options.dhdx) && Number.isFinite(options.dhdz)) {
      return options;
    }
    gradScratch.dhdx = gradScratch.dhdz = 0;
    return gradScratch;
  }

  function update(nextActor = actor, alpha = 1, groundOptions = null) {
    if (disposed) return;
    const prevActorId = actor?.id ?? null;
    const nextActorId = nextActor?.id ?? null;
    const actorIdChanged = !first && (
      (prevActorId !== null || nextActorId !== null)
        ? nextActorId !== prevActorId
        : nextActor !== actor
    );
    actor = nextActor;
    wardrobe.update(actor);
    const scaleX = visual.scale.x;
    const scaleChanged = !first && Math.abs(scaleX - lastScaleX) > 1e-6;
    if (Number.isFinite(scaleX) && scaleX > 0) {
      const nextWalkStrideM = visual.userData.walkStride * scaleX;
      const nextRunStrideM = visual.userData.runStride * scaleX;
      if (Number.isFinite(nextWalkStrideM) && nextWalkStrideM > 0) walkStrideM = nextWalkStrideM;
      if (Number.isFinite(nextRunStrideM) && nextRunStrideM > 0) runStrideM = nextRunStrideM;
      lastScaleX = scaleX;
    }
    if (actorIdChanged || scaleChanged) baselineY = visual.position.y;
    const body = normalizePedestrianBody(actor, bodyCache);
    const blend = clamp(finite(alpha, 1), 0, 1);
    const distanceM = Math.max(0, finite(actor.distance));
    const fixedTimeS = Math.max(0, finite(actor.motionTimeS));
    const previous = actor.previous;
    const stepDistanceM = previous
      ? Math.hypot(actor.x - previous.x, actor.z - previous.z) : 0;
    const travelled = Math.max(0, distanceM - finite(stepDistanceM) * (1 - blend));
    const timeS = Math.max(0, fixedTimeS - (previous ? (1 - blend) * STEP : 0));
    const speedMps = Math.max(0, finite(actor.speed));
    const renderedSpeed = previous
      ? Math.max(0, finite(previous.speed, speedMps) * (1 - blend) + speedMps * blend)
      : speedMps;
    const targetMotion = smooth(renderedSpeed / 0.35);
    const targetRun = smooth((renderedSpeed - body.walkSpeedMps - 0.1) /
      Math.max(0.35, body.jogSpeedMps - body.walkSpeedMps - 0.1));
    const rawTurnRate = finite(actor.turnRateRadS, finite(actor.turnRate, 0));
    const targetLean = renderedSpeed > 1.9 ? 0.045 * smooth((renderedSpeed - 1.9) / 0.65) : 0;
    const targetBank = clamp(-rawTurnRate * 0.018 * clamp(renderedSpeed / 0.8, 0.2, 1), -0.055, 0.055);
    const explicitDt = Number.isFinite(actor.dt) && actor.dt > 0 ? actor.dt : 0;
    const phase = cycle(finite(actor.phase));
    const nonFiniteBlend = !Number.isFinite(motionWeight) || !Number.isFinite(runBlend);
    const rewound = fixedTimeS < lastFixedTimeS - 1e-9 ||
      distanceM < lastDistanceM - 1e-9;
    if (first || rewound || actorIdChanged || nonFiniteBlend) {
      motionWeight = targetMotion;
      runBlend = targetRun;
      leanAngle = targetLean;
      bankAngle = targetBank;
      idleTime = explicitDt > 0 && Math.abs(renderedSpeed) < 0.12
        ? explicitDt * (0.85 + phase * 0.3)
        : 0;
      strideSettleOffset = 0;
      lastTimeS = timeS;
    } else {
      const elapsedS = explicitDt > 0
        ? explicitDt
        : Math.max(0, timeS - lastTimeS);
      const mwRate = targetMotion < motionWeight && actor.motionMode !== "stop" ? 9.5 : 12;
      motionWeight += (targetMotion - motionWeight) * (1 - Math.exp(-elapsedS * mwRate));
      runBlend += (targetRun - runBlend) * (1 - Math.exp(-elapsedS * 10));
      leanAngle += (targetLean - leanAngle) * (1 - Math.exp(-elapsedS * 12));
      bankAngle += (targetBank - bankAngle) * (1 - Math.exp(-elapsedS * 12));
      if (Math.abs(motionWeight - targetMotion) < 1e-5) motionWeight = targetMotion;
      if (Math.abs(runBlend - targetRun) < 1e-5) runBlend = targetRun;
      if (Math.abs(leanAngle - targetLean) < 1e-5) leanAngle = targetLean;
      if (Math.abs(bankAngle - targetBank) < 1e-5) bankAngle = targetBank;
      if (Math.abs(renderedSpeed) < 0.12) {
        const idleDt = explicitDt > 0
          ? explicitDt
          : (actor.motionMode !== "stop" ? elapsedS : 0);
        if (idleDt > 0) {
          idleTime += idleDt * (0.85 + phase * 0.3);
        }
        if (motionWeight > 0.02 && actor.motionMode !== "stop" && elapsedS > 0) {
          const baseWalkP = cycle(travelled / walkStrideM + phase + strideSettleOffset);
          const halfRem = baseWalkP % 0.5;
          const nearestStanceDelta = halfRem <= 0.25 ? -halfRem : 0.5 - halfRem;
          strideSettleOffset += nearestStanceDelta * (1 - Math.exp(-elapsedS * 6));
        } else if (motionWeight <= 1e-4) {
          strideSettleOffset = 0;
        }
      } else if (elapsedS > 0 && strideSettleOffset !== 0) {
        strideSettleOffset *= Math.exp(-elapsedS * 10);
        if (Math.abs(strideSettleOffset) < 1e-5) strideSettleOffset = 0;
      }
      lastTimeS = Math.max(lastTimeS, timeS);
    }
    motionWeight = clamp(finite(motionWeight, targetMotion), 0, 1);
    runBlend = clamp(finite(runBlend, targetRun), 0, 1);
    leanAngle = finite(leanAngle, 0);
    bankAngle = clamp(finite(bankAngle, 0), -0.055, 0.055);
    const forcePose = first || rewound || actorIdChanged || scaleChanged || nonFiniteBlend;
    first = false;
    lastFixedTimeS = fixedTimeS;
    lastDistanceM = distanceM;
    const rawWalkPhase = cycle(travelled / walkStrideM + phase);
    const rawRunPhase = cycle(travelled / runStrideM + phase);
    const activeWalkPhase = strideSettleOffset !== 0
      ? cycle(rawWalkPhase + strideSettleOffset)
      : rawWalkPhase;
    const walkPhase = rawWalkPhase;
    const runPhase = rawRunPhase;
    const idleDuration = clips.idle.duration;
    const idleClipTime = idleTime > 0 ? (idleTime + phase * idleDuration) % idleDuration : phase * Math.min(1, idleDuration);
    weights.idle = 1 - motionWeight;
    weights.walk = motionWeight * (1 - runBlend);
    weights.run = motionWeight * runBlend;
    const rx = previous && Number.isFinite(previous.x) && Number.isFinite(actor.x)
      ? previous.x + (actor.x - previous.x) * blend : finite(actor.x);
    const rz = previous && Number.isFinite(previous.z) && Number.isFinite(actor.z)
      ? previous.z + (actor.z - previous.z) * blend : finite(actor.z);
    const gradient = resolveSlopeGradient(rx, rz, groundOptions);
    const dhdx = finite(gradient.dhdx), dhdz = finite(gradient.dhdz);
    const slopeMag = Math.hypot(dhdx, dhdz);
    const useSlopeLift = slopeMag > 0.04;
    const cameraDistance = groundOptions?.distanceToCameraM ?? options.distanceToCameraM;
    const cadence = !Number.isFinite(cameraDistance) || cameraDistance < 24 ? 1 : cameraDistance < 55 ? 2 : cameraDistance < 95 ? 4 : 8;
    const becomingNear = cadence < previousCadence;
    previousCadence = cadence;
    const heading = finite(actor.heading);
    const moveGate = renderedSpeed > 0.2
      ? smooth((renderedSpeed - 0.2) / 0.45) * motionWeight
      : 0;
    const postureChanged = Math.abs(leanAngle - lastPose.lean) > 1e-4 ||
      Math.abs(bankAngle - lastPose.bank) > 1e-4 ||
      Math.abs(moveGate - lastPose.moveGate) > 1e-4;
    const settled = (motionWeight !== lastPose.motion && (motionWeight === 0 || motionWeight === 1)) ||
      (runBlend !== lastPose.blend && (runBlend === 0 || runBlend === 1)) ||
      (moveGate !== lastPose.moveGate && (moveGate === 0 || moveGate === 1));
    const poseChanged = settled || postureChanged || Math.abs(motionWeight - lastPose.motion) > 1e-4 ||
      Math.abs(runBlend - lastPose.blend) > 1e-4 ||
      (weights.idle > 1e-4 && phaseDelta(idleClipTime / idleDuration, lastPose.idle) > 1e-4) ||
      (weights.walk > 1e-4 && phaseDelta(activeWalkPhase, lastPose.walk) > 1e-4) ||
      (weights.run > 1e-4 && phaseDelta(runPhase, lastPose.run) > 1e-4);
    const groundChanged = Math.abs(dhdx - lastPose.slopeX) > 1e-4 || Math.abs(dhdz - lastPose.slopeZ) > 1e-4 ||
      (useSlopeLift && Math.abs(heading - lastPose.heading) > 1e-4) ||
      visual.position.x !== lastPose.x || visual.position.y !== lastPose.y || visual.position.z !== lastPose.z ||
      visual.rotation.x !== lastPose.pitch || visual.rotation.y !== lastPose.yaw || visual.rotation.z !== lastPose.roll;
    const due = (poseFrame++ + Math.floor(phase * 997)) % cadence === 0;
    if (forcePose || becomingNear || groundChanged || (due && poseChanged)) {
      if (hasAppliedChestPose && chestBone) {
        chestBone.position.copy(savedChestPos);
        chestBone.quaternion.copy(savedChestQuat);
        hasAppliedChestPose = false;
      }
      if (hasAppliedLeftArmPose && leftArmBone) {
        leftArmBone.quaternion.copy(savedLeftArmQuat);
        hasAppliedLeftArmPose = false;
      }
      if (hasAppliedRightArmPose && rightArmBone) {
        rightArmBone.quaternion.copy(savedRightArmQuat);
        hasAppliedRightArmPose = false;
      }
      for (const name of clipNames) {
        const action = actions[name];
        action.setEffectiveWeight(weights[name]);
        action.time = name === "idle" ? idleClipTime : (name === "walk" ? activeWalkPhase : runPhase) * clips[name].duration;
      }
      // Clip time is assigned from accepted travel; the mixer never advances a treadmill clock.
      mixer.update(0);
      breathOffsetM = idleTime > 0 && weights.idle > 0.01
        ? Math.sin(idleTime * 2.2) * 0.006 * weights.idle
        : 0;
      const strideSwing = moveGate > 1e-6
        ? (Math.sin(activeWalkPhase * Math.PI * 2) * (1 - runBlend) +
            Math.sin(runPhase * Math.PI * 2) * runBlend) * moveGate
        : 0;
      torsoYawAngle = 0.048 * strideSwing;
      const torsoSwayRoll = 0.014 * strideSwing;
      const walkPoiseLean = 0.015 * moveGate * (1 - runBlend);
      const effectiveLean = leanAngle + walkPoiseLean;
      const effectiveBank = bankAngle + torsoSwayRoll;
      const needUpperBodyPose =
        Math.abs(breathOffsetM) > 1e-9 ||
        Math.abs(effectiveLean) > 1e-9 ||
        Math.abs(torsoYawAngle) > 1e-9 ||
        Math.abs(effectiveBank) > 1e-9 ||
        Math.abs(strideSwing) > 1e-9;
      if (needUpperBodyPose) {
        visual.updateMatrixWorld(true);
        visual.getWorldQuaternion(chestVisualQuat);
        chestVisualInvQuat.copy(chestVisualQuat).invert();
        if (
          chestBone?.parent &&
          (Math.abs(breathOffsetM) > 1e-9 ||
            Math.abs(effectiveLean) > 1e-9 ||
            Math.abs(torsoYawAngle) > 1e-9 ||
            Math.abs(effectiveBank) > 1e-9)
        ) {
          savedChestPos.copy(chestBone.position);
          savedChestQuat.copy(chestBone.quaternion);
          hasAppliedChestPose = true;
          chestBone.parent.getWorldQuaternion(chestParentQuat);
          chestParentInvQuat.copy(chestParentQuat).invert();
          if (Math.abs(breathOffsetM) > 1e-9) {
            chestUpScratch
              .set(0, breathOffsetM / Math.max(0.1, Number.isFinite(scaleX) && scaleX > 0 ? scaleX : 1), 0)
              .applyQuaternion(chestVisualQuat)
              .applyQuaternion(chestParentInvQuat);
            chestBone.position.add(chestUpScratch);
          }
          if (Math.abs(effectiveLean) > 1e-9 || Math.abs(torsoYawAngle) > 1e-9 || Math.abs(effectiveBank) > 1e-9) {
            chestDeltaEuler.set(effectiveLean, torsoYawAngle, effectiveBank);
            chestDeltaQuat.setFromEuler(chestDeltaEuler);
            chestDeltaQuat
              .premultiply(chestVisualQuat)
              .multiply(chestVisualInvQuat)
              .premultiply(chestParentInvQuat)
              .multiply(chestParentQuat);
            chestBone.quaternion.premultiply(chestDeltaQuat);
          }
        }
        if (Math.abs(strideSwing) > 1e-9 || moveGate > 1e-6) {
          if (hasAppliedChestPose) visual.updateMatrixWorld(true);
          const armSwingGain = 0.056 + 0.032 * runBlend;
          if (leftArmBone?.parent) {
            savedLeftArmQuat.copy(leftArmBone.quaternion);
            hasAppliedLeftArmPose = true;
            leftArmBone.parent.getWorldQuaternion(armParentQuat);
            armParentInvQuat.copy(armParentQuat).invert();
            armDeltaEuler.set(armSwingGain * strideSwing, 0, -0.022 * moveGate);
            armDeltaQuat.setFromEuler(armDeltaEuler);
            armDeltaQuat
              .premultiply(chestVisualQuat)
              .multiply(chestVisualInvQuat)
              .premultiply(armParentInvQuat)
              .multiply(armParentQuat);
            leftArmBone.quaternion.premultiply(armDeltaQuat);
          }
          if (rightArmBone?.parent) {
            savedRightArmQuat.copy(rightArmBone.quaternion);
            hasAppliedRightArmPose = true;
            rightArmBone.parent.getWorldQuaternion(armParentQuat);
            armParentInvQuat.copy(armParentQuat).invert();
            armDeltaEuler.set(-armSwingGain * strideSwing, 0, 0.022 * moveGate);
            armDeltaQuat.setFromEuler(armDeltaEuler);
            armDeltaQuat
              .premultiply(chestVisualQuat)
              .multiply(chestVisualInvQuat)
              .premultiply(armParentInvQuat)
              .multiply(armParentQuat);
            rightArmBone.quaternion.premultiply(armDeltaQuat);
          }
        }
      }
      visual.parent?.updateWorldMatrix(true, false);
      visual.updateMatrixWorld(true);
      if (visual.parent) parentInverse.copy(visual.parent.matrixWorld).invert();
      else parentInverse.identity();
      const pm = visual.parent?.matrixWorld?.elements ?? null;
      const fallbackHeading = finite(actor.heading);
      const cosH = Math.cos(fallbackHeading), sinH = Math.sin(fallbackHeading);
      let minFootYM = Infinity, maxFootYM = -Infinity, minClearanceM = Infinity;
      for (const { part, vertices, matrix } of feet) {
        matrix.multiplyMatrices(parentInverse, part.matrixWorld);
        for (const index of vertices) {
          part.getVertexPosition(index, vertex).applyMatrix4(matrix);
          minFootYM = Math.min(minFootYM, vertex.y);
          maxFootYM = Math.max(maxFootYM, vertex.y);
          if (useSlopeLift) {
            const dx = pm
              ? pm[0] * vertex.x + pm[4] * vertex.y + pm[8] * vertex.z
              : cosH * vertex.x + sinH * vertex.z;
            const dz = pm
              ? pm[2] * vertex.x + pm[6] * vertex.y + pm[10] * vertex.z
              : -sinH * vertex.x + cosH * vertex.z;
            minClearanceM = Math.min(minClearanceM, vertex.y - (dhdx * dx + dhdz * dz));
          }
        }
      }
      if (!useSlopeLift) minClearanceM = minFootYM;
      // Ground actual weighted shoe geometry, without changing the shared mesh or skeleton.
      const correctionM = Number.isFinite(minClearanceM) ? -minClearanceM : 0;
      visual.position.y += correctionM;
      visual.updateMatrixWorld(true);
      for (const skeleton of skeletons) skeleton.update();
      wardrobe.pose();
      lastPose.idle = idleClipTime / idleDuration;
      lastPose.walk = activeWalkPhase; lastPose.run = runPhase;
      lastPose.motion = motionWeight; lastPose.blend = runBlend;
      lastPose.lean = leanAngle; lastPose.bank = bankAngle; lastPose.moveGate = moveGate;
      lastPose.slopeX = dhdx; lastPose.slopeZ = dhdz; lastPose.heading = heading;
      lastPose.x = visual.position.x; lastPose.y = visual.position.y; lastPose.z = visual.position.z;
      lastPose.pitch = visual.rotation.x; lastPose.yaw = visual.rotation.y; lastPose.roll = visual.rotation.z;
      reading.ground.minFootYM = minFootYM + correctionM;
      reading.ground.maxFootYM = maxFootYM + correctionM;
      reading.ground.offsetM = visual.position.y - baselineY;
      for (const name of clipNames) {
        const clip = reading.clips[name];
        clip.timeS = actions[name].time;
        clip.weight = weights[name];
      }
    }
    reading.actorId = String(actor.id ?? "");
    reading.source = String(visual.userData.source ?? "local articulated human");
    reading.idleTime = idleTime;
    reading.body = body;
    const motion = reading.motion;
    motion.mode = actor.motionMode ?? "ambient"; motion.reason = String(actor.reason ?? "");
    motion.speedMps = speedMps; motion.accelerationMps2 = finite(actor.accelerationMps2);
    motion.turnRateRadS = rawTurnRate; motion.headingRad = heading;
    motion.distanceM = distanceM; motion.motionTimeS = fixedTimeS;
    motion.clockAvailable = Number.isFinite(actor.motionTimeS) || explicitDt > 0;
    const gait = reading.gait;
    gait.renderedDistanceM = travelled; gait.walkStrideM = walkStrideM; gait.runStrideM = runStrideM;
    gait.walkPhase = walkPhase; gait.runPhase = runPhase; gait.motionWeight = motionWeight; gait.runBlend = runBlend;
    reading.posture.leanRad = leanAngle; reading.posture.bankRad = bankAngle;
    reading.posture.torsoYawRad = torsoYawAngle; reading.posture.breathingM = breathOffsetM;
  }

  function diagnostics() {
    return {
      ...reading,
      idleTime,
      body: { ...reading.body },
      motion: { ...reading.motion },
      gait: { ...reading.gait },
      posture: { ...reading.posture },
      clips: Object.fromEntries(Object.entries(reading.clips).map(([name, value]) =>
        [name, { ...value }])),
      ground: { ...reading.ground },
      cairoWardrobe: { ...visual.userData.cairoWardrobe },
      disposed,
    };
  }
  Object.defineProperty(diagnostics, "idleTime", {
    get: () => idleTime,
    enumerable: true,
  });

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (hasAppliedChestPose && chestBone) {
      chestBone.position.copy(savedChestPos);
      chestBone.quaternion.copy(savedChestQuat);
      hasAppliedChestPose = false;
    }
    if (hasAppliedLeftArmPose && leftArmBone) {
      leftArmBone.quaternion.copy(savedLeftArmQuat);
      hasAppliedLeftArmPose = false;
    }
    if (hasAppliedRightArmPose && rightArmBone) {
      rightArmBone.quaternion.copy(savedRightArmQuat);
      hasAppliedRightArmPose = false;
    }
    mixer.stopAllAction();
    mixer.uncacheRoot(visual);
    wardrobe.dispose();
  }

  update(initialActor);
  return {
    update,
    diagnostics,
    dispose,
    get idleTime() {
      return idleTime;
    },
  };
}
