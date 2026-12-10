import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { PLAYER_VEHICLE, getVehicleMounts } from "../core/vehicle-spec.js";
import { DRIVE_PALETTE } from "./cel-art-direction.js";
import { applyCelMaterial, CEL_GLOBAL_UNIFORMS } from "./cel-shader.js";
import {
  cairoDecalCorners, cairoPlateChart, cairoVehicleSeed, createCairoDecalGeometry, createCairoDecalMaterial,
} from "./cairo-vehicle-plates.js";

const SUV_CEL_OPTIONS = Object.freeze({
  broadSurface: false,
  rimStrength: 0.12,
  creaseInk: 0,
  shadowDepth: 0.30,
});

function createSuvSmokedGlazingMaterial() {
  const mat = new THREE.MeshStandardMaterial({
    name: "SUV upright glazing",
    color: 0x020202,
    roughness: 0.14,
    metalness: 0.10,
    transparent: false,
    opacity: 1,
    side: THREE.FrontSide,
    shadowSide: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uCelSensorClean = CEL_GLOBAL_UNIFORMS.uCelSensorClean;
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        "#include <common>\nvarying vec3 vDriveGlassPos;\nvarying vec3 vDriveGlassWorldN;",
      )
      .replace(
        "#include <beginnormal_vertex>",
        "#include <beginnormal_vertex>\nvDriveGlassWorldN = normalize( mat3( modelMatrix ) * objectNormal );",
      )
      .replace(
        "#include <begin_vertex>",
        "#include <begin_vertex>\nvDriveGlassPos = vec3( position );",
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        "#include <common>\nuniform float uCelSensorClean;\nvarying vec3 vDriveGlassPos;\nvarying vec3 vDriveGlassWorldN;",
      )
      .replace(
        "vec3 outgoingLight = totalDiffuse + totalSpecular + totalEmissiveRadiance;",
        /* glsl */ `
        vec3 outgoingLight = totalDiffuse + totalSpecular + totalEmissiveRadiance;
        if ( uCelSensorClean <= 0.5 ) {
          vec3 gNorm = normalize( geometry.normal );
          vec3 gView = normalize( geometry.viewDir );
          float gFresnel = pow( clamp( 1.0 - abs( dot( gNorm, gView ) ), 0.0, 1.0 ), 2.1 );
          float gHeight = clamp( ( vDriveGlassPos.y - 1.12 ) / 0.58, 0.0, 1.0 );
          float upFacing = clamp( vDriveGlassWorldN.y, 0.0, 1.0 );
          float sunLit = clamp( dot( totalDiffuse + totalSpecular, vec3( 0.3333 ) ) * 2.1, 0.0, 1.0 );
          float skyExposure = clamp( 0.42 + 0.58 * max( upFacing, sunLit * 0.85 ), 0.42, 1.0 );
          vec3 obsidianGlass = vec3( 0.011, 0.019, 0.032 );
          vec3 horizonMist = vec3( 0.140, 0.175, 0.235 );
          vec3 zenithAzure = vec3( 0.065, 0.130, 0.225 );
          vec3 skyEnv = mix( horizonMist, zenithAzure, smoothstep( 0.06, 0.94, gHeight ) );
          float diagCoord = vDriveGlassPos.x * 0.78 + vDriveGlassPos.y * 1.15 - vDriveGlassPos.z * 0.22;
          float primarySlash = ( 1.0 - smoothstep( 0.11, 0.20, abs( diagCoord - 1.48 ) ) );
          float secondarySlash = ( 1.0 - smoothstep( 0.04, 0.09, abs( diagCoord - 1.82 ) ) ) * 0.55;
          float sheenGate = ( 0.36 + 0.64 * sunLit ) * ( 0.65 + 0.35 * upFacing );
          vec3 slashTint = mix( vec3( 0.58, 0.64, 0.72 ), vec3( 0.80, 0.78, 0.74 ), gHeight );
          float crownBand = smoothstep( 0.66, 0.98, gHeight ) * 0.07 * skyExposure;
          outgoingLight = mix( obsidianGlass, skyEnv, clamp( ( 0.12 + 0.48 * gFresnel ) * skyExposure, 0.0, 0.58 ) )
            + slashTint * ( ( primarySlash + secondarySlash ) * 0.22 * sheenGate )
            + vec3( 0.72, 0.80, 0.90 ) * crownBand + totalSpecular * 0.42;
        }
        `,
      );
  };
  mat.customProgramCacheKey = () => "drive-suv-smoked-glass-v5";
  return mat;
}

const UP = new THREE.Vector3(0, 1, 0);
const v = (p) => new THREE.Vector3(...p);

function facesGeometry(points, faces) {
  const positions = [];
  for (const face of faces)
    for (let i = 1; i + 1 < face.length; i++)
      for (const index of [face[0], face[i], face[i + 1]])
        positions.push(...points[index]);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    "position",
    new THREE.Float32BufferAttribute(positions, 3),
  );
  geometry.computeVertexNormals();
  return geometry;
}

function outline(width, depth, cut, y) {
  const x = width / 2, z = depth / 2;
  return [
    [-x + cut, y, -z], [x - cut, y, -z],
    [x, y, -z + cut], [x, y, z - cut],
    [x - cut, y, z], [-x + cut, y, z],
    [-x, y, z - cut], [-x, y, -z + cut],
  ];
}

function loft(rings) {
  const n = rings[0].length;
  const faces = [Array.from({ length: n }, (_, i) => i)];
  for (let ring = 0; ring < rings.length - 1; ring++)
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n, a = ring * n, b = a + n;
      faces.push([a + j, a + i, b + i, b + j]);
    }
  faces.push(
    Array.from({ length: n }, (_, i) => rings.length * n - 1 - i),
  );
  return facesGeometry(rings.flat(), faces);
}

function bevelBox(width, height, depth, cut = 0.025) {
  const b = Math.min(cut, width / 5, height / 5, depth / 5);
  return loft([
    outline(width - 2 * b, depth - 2 * b, b / 2, -height / 2),
    outline(width, depth, b, -height / 2 + b),
    outline(width, depth, b, height / 2 - b),
    outline(width - 2 * b, depth - 2 * b, b / 2, height / 2),
  ]);
}

function sidePanel(points, x) {
  const shape = new THREE.Shape();
  points.forEach(([z, y], i) => {
    if (i) shape.lineTo(-z, y);
    else shape.moveTo(-z, y);
  });
  shape.closePath();
  return new THREE.ExtrudeGeometry(shape, {
    depth: 0.045, steps: 1, bevelEnabled: true,
    bevelSegments: 1, bevelSize: 0.012, bevelThickness: 0.012,
    curveSegments: 1,
  }).rotateY(Math.PI / 2).translate(x, 0, 0);
}

function archTrimGeometry(points, x, radius = 0.055) {
  const normals = points.slice(1).map(([z, y], i) =>
    new THREE.Vector2(points[i][1] - y, z - points[i][0]).normalize());
  const rings = points.map(([z, y], i) => {
    const normal = normals[Math.max(0, i - 1)].clone();
    if (i > 0 && i < normals.length) normal.add(normals[i]).normalize();
    const miter = normal.multiplyScalar(
      radius / normal.dot(normals[Math.min(i, normals.length - 1)]),
    );
    return Array.from({ length: 6 }, (_, j) => {
      const angle = j * Math.PI / 3, offset = Math.cos(angle);
      return [
        x + radius * Math.sin(angle),
        y + miter.y * offset,
        z + miter.x * offset,
      ];
    });
  });
  return loft(rings);
}

function bumperGeometry(rear = false) {
  const sign = rear ? -1 : 1;
  const rows = rear
    ? [[0.4, 0.81], [0.46, 0.9], [0.66, 0.9], [0.73, 0.81]]
    : [[0.37, 0.81], [0.43, 0.9], [0.63, 0.9], [0.7, 0.81]];
  const points = [];
  for (const back of [false, true])
    for (const [y, half] of rows)
      for (let i = 0; i <= 6; i++) {
        const x = (i / 3 - 1) * half;
        const bevel = Math.max(0, Math.abs(x) - 0.7) * 0.18;
        const edge = y === rows[0][0] || y === rows[3][0] ? 0.035 : 0;
        const backZ = Math.abs(x) >= 0.75 ? 1.835 : 1.91;
        points.push([x, y, sign * (back ? backZ : 2.1 - bevel - edge)]);
      }
  const faces = [];
  for (let row = 0; row < 3; row++)
    for (let col = 0; col < 6; col++) {
      const a = row * 7 + col, b = a + 28;
      faces.push([a, a + 1, a + 8, a + 7]);
      faces.push([b + 7, b + 8, b + 1, b]);
    }
  const perimeter = [
    ...Array.from({ length: 7 }, (_, i) => i),
    13, 20, 27,
    ...Array.from({ length: 6 }, (_, i) => 26 - i),
    14, 7,
  ];
  perimeter.forEach((a, i) => {
    const b = perimeter[(i + 1) % perimeter.length];
    faces.push([a + 28, b + 28, b, a]);
  });
  if (rear) for (const face of faces) face.reverse();
  return facesGeometry(points, faces);
}

function frontFasciaGeometry() {
  const rows = [[0.715, 0.794], [0.756, 0.854], [0.924, 0.854], [0.985, 0.784]];
  const points = [];
  for (const back of [false, true])
    for (const [y, half] of rows)
      for (let i = 0; i <= 6; i++) {
        const x = (i / 3 - 1) * half;
        const bevel = Math.max(0, Math.abs(x) - 0.68) * 0.16;
        const edge = y === rows[0][0] || y === rows[3][0] ? 0.024 : 0;
        points.push([x, y, back ? 1.90 : 2.042 - bevel - edge]);
      }
  const faces = [];
  for (let row = 0; row < 3; row++)
    for (let col = 0; col < 6; col++) {
      const a = row * 7 + col, b = a + 28;
      faces.push([a, a + 1, a + 8, a + 7]);
      faces.push([b + 7, b + 8, b + 1, b]);
    }
  const perimeter = [
    ...Array.from({ length: 7 }, (_, i) => i),
    13, 20, 27,
    ...Array.from({ length: 6 }, (_, i) => 26 - i),
    14, 7,
  ];
  perimeter.forEach((a, i) => {
    const b = perimeter[(i + 1) % perimeter.length];
    faces.push([a + 28, b + 28, b, a]);
  });
  return facesGeometry(points, faces);
}

function tireGeometry(radius, width = 0.25) {
  const profile = [
    [-width / 2, radius * 0.74],
    [-width / 2, radius * 0.9],
    [-width * 0.36, radius - 0.007],
    [width * 0.36, radius - 0.007],
    [width / 2, radius * 0.9],
    [width / 2, radius * 0.74],
    [width * 0.3, radius * 0.68],
    [-width * 0.3, radius * 0.68],
  ];
  const points = [], faces = [];
  for (let i = 0; i < 16; i++) {
    const angle = (i / 16) * Math.PI * 2;
    for (const [x, r] of profile)
      points.push([x, Math.cos(angle) * r, Math.sin(angle) * r]);
  }
  for (let i = 0; i < 16; i++)
    for (let j = 0; j < profile.length; j++) {
      const k = (j + 1) % profile.length;
      faces.push([
        i * 8 + j, ((i + 1) % 16) * 8 + j,
        ((i + 1) % 16) * 8 + k, i * 8 + k,
      ]);
    }
  return facesGeometry(points, faces);
}

function mergeParts(parts) {
  const expanded = parts.map((part) => part.index ? part.toNonIndexed() : part);
  if (!expanded.every((part) => part.attributes.uv))
    for (const part of expanded) part.deleteAttribute("uv");
  const merged = mergeGeometries(expanded);
  // Inputs are construction-only buffers, never borrowed live mesh resources.
  for (const part of new Set([...parts, ...expanded])) part.dispose();
  return merged;
}

function spiderwebCrackGeometry(sample, hubs) {
  const positions = [];
  const pushSegment = (a, b) => {
    positions.push(...sample(a[0], a[1]), ...sample(b[0], b[1]));
  };
  for (const { u: cu, v: cv, rays, rings, scaleU, scaleV, phase = 0 } of hubs) {
    const dirs = Array.from({ length: rays }, (_, i) => {
      const a = phase + (i / rays) * Math.PI * 2 + Math.sin(i * 2.7 + phase) * 0.14;
      const reach = 0.72 + 0.28 * Math.cos(i * 1.9 + 0.4);
      return [Math.cos(a) * scaleU * reach, Math.sin(a) * scaleV * reach];
    });
    const clampPoint = (du, dv, t) => [
      THREE.MathUtils.clamp(cu + du * t, -0.94, 0.94),
      THREE.MathUtils.clamp(cv + dv * t, 0.05, 0.95),
    ];
    for (let i = 0; i < rays; i++) {
      const [du, dv] = dirs[i];
      let prev = [cu, cv];
      for (let r = 1; r <= rings; r++) {
        const t = r / rings;
        const jag = (r < rings ? Math.sin(i * 3.1 + r * 2.3) * 0.025 : 0);
        const next = clampPoint(du - dv * jag, dv + du * jag, t);
        pushSegment(prev, next);
        prev = next;
      }
    }
    for (let r = 1; r <= rings - 1; r++) {
      const t = (r / rings) * 0.86;
      for (let i = 0; i < rays; i++) {
        const j = (i + 1) % rays;
        const wobbleA = 1 + 0.08 * Math.sin(i * 2.1 + r);
        const wobbleB = 1 + 0.08 * Math.sin(j * 2.1 + r);
        pushSegment(
          clampPoint(dirs[i][0], dirs[i][1], t * wobbleA),
          clampPoint(dirs[j][0], dirs[j][1], t * wobbleB),
        );
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  return geometry;
}

/** Original mesh work: no imported player model or downloaded resources. */
export function createSuvModel(body = {}) {
  const root = new THREE.Group();
  root.name = "player-vehicle";
  const chassis = new THREE.Group();
  chassis.name = "player-chassis";
  root.add(chassis);
  const geometries = new Set(), materials = new Set(), textures = new Set();
  const bodyPanels = [], cutawayParts = [], wheels = [], links = [];
  const ownGeometry = (g) => { geometries.add(g); return g; };
  const ownMaterial = (m, skipCel = false) => {
    if (!skipCel) applyCelMaterial(m, SUV_CEL_OPTIONS);
    materials.add(m);
    return m;
  };
  const material = (name, color, options = {}) => ownMaterial(
    new THREE.MeshStandardMaterial({
      name, color, flatShading: true, roughness: 0.84,
      metalness: 0.04, envMapIntensity: 0.28, shadowSide: THREE.DoubleSide, ...options,
    }),
  );
  const matteLabFinish = body?.matteLabFinish === true;
  const paintMat = new THREE.MeshPhysicalMaterial({
    name: "SUV pearl silver clearcoat paint",
    color: 0xdce4ee,
    vertexColors: true,
    flatShading: matteLabFinish,
    metalness: matteLabFinish ? 0 : 0.42,
    roughness: matteLabFinish ? 0.94 : 0.24,
    clearcoat: matteLabFinish ? 0 : 0.85,
    clearcoatRoughness: 0.14,
    envMapIntensity: 1.45,
    shadowSide: THREE.DoubleSide,
  });
  const projectorColor = 0xffe5b2, projectorEmissive = 0xffb16e, projectorIntensity = 1.86;
  const palette = {
    paint: ownMaterial(paintMat),
    cladding: material("SUV anthracite cladding", 0x252930, {
      vertexColors: true,
      roughness: 0.68,
      metalness: 0.08,
      envMapIntensity: 0.55,
    }),
    grille: material("SUV satin gunmetal grille", 0x1d2026, {
      roughness: 0.48,
      metalness: 0.26,
      envMapIntensity: 0.72,
    }),
    trim: material("SUV interior anthracite", DRIVE_PALETTE.vehicleTrimAnthracite, {
      roughness: 0.76,
      metalness: 0.06,
    }),
    seat: material("SUV charcoal woven seats", 0x2b2e34, { roughness: 0.86 }),
    seatInset: material("SUV warm sandstone upholstery", 0xe8e2d5, { roughness: 0.68 }),
    metal: material("SUV brushed titanium-silver skid and gear", 0xbcc4ce, {
      roughness: 0.34,
      metalness: 0.64,
      envMapIntensity: 1.12,
    }),
    rimAlloy: (() => {
      const m = new THREE.MeshStandardMaterial({
        name: "SUV satin silver-champagne alloy rim",
        color: 0xdcdde2,
        roughness: 0.32,
        metalness: 0.26,
        envMapIntensity: 0.65,
        shadowSide: THREE.DoubleSide,
      });
      m.onBeforeCompile = (shader) => {
        shader.uniforms.uRimSensorClean = CEL_GLOBAL_UNIFORMS.uCelSensorClean;
        shader.fragmentShader = shader.fragmentShader
          .replace("#include <common>", "#include <common>\nuniform float uRimSensorClean;")
          .replace(
            "#include <lights_fragment_end>",
            /* glsl */ `
            #include <lights_fragment_end>
            if ( uRimSensorClean <= 0.5 ) {
              reflectedLight.indirectDiffuse *= 0.46;
              reflectedLight.indirectSpecular *= 0.32;
            }
            `,
          );
      };
      m.customProgramCacheKey = () => "drive-suv-rim-well-ao-v4";
      return ownMaterial(applyCelMaterial(m, SUV_CEL_OPTIONS));
    })(),
    caliperRed: material("SUV signal red brake caliper", 0xc93b30, {
      roughness: 0.40,
      metalness: 0.18,
    }),
    radiator: material("SUV dark aluminum radiator", 0x3a404a, {
      roughness: 0.56,
      metalness: 0.38,
    }),
    mirrorGlass: material("SUV reflective mirror glass", 0xcad8e4, { roughness: 0.12, metalness: 0.86 }),
    mirrorCap: material("SUV satin graphite mirror housing", 0x3e464f, { roughness: 0.34, metalness: 0.26 }),
    screen: material("SUV center infotainment", 0x1c1a18, {
      roughness: 0.24, metalness: 0.08, emissive: 0xe89b2d, emissiveIntensity: 0.42,
    }),
    amber: material("SUV warm amber repeater", 0xe89b2d, {
      roughness: 0.36, metalness: 0.10, emissive: 0xc97818, emissiveIntensity: 0.38,
    }),
    rubber: material("SUV matte dark tire rubber", 0x181b20, { roughness: 0.90, metalness: 0.02 }),
    tread: material("SUV tire tread", 0x1f2329, { roughness: 0.92, metalness: 0.02 }),
    spring: material("SUV warm amber tow and spring accent", 0xe89b2d, { roughness: 0.44, metalness: 0.16 }),
    lens: material("SUV sensor glass", 0x4ba3c7, { roughness: 0.38, emissive: 0x2978a0, emissiveIntensity: 0.28 }),
    glass: ownMaterial(createSuvSmokedGlazingMaterial(), true),
    lampLeft: material("SUV left warm projector headlamp", projectorColor, {
      roughness: 0.14, emissive: projectorEmissive, emissiveIntensity: projectorIntensity,
    }),
    lampRight: material("SUV right warm projector headlamp", projectorColor, {
      roughness: 0.14, emissive: projectorEmissive, emissiveIntensity: projectorIntensity,
    }),
    tailLeft: material("SUV left tail lamp", 0xe82424, {
      roughness: 0.18, emissive: 0xd91c1c, emissiveIntensity: 1.22,
    }),
    tailRight: material("SUV right tail lamp", 0xe82424, {
      roughness: 0.18, emissive: 0xd91c1c, emissiveIntensity: 1.22,
    }),
    chmsl: material("SUV high-mount brake lamp", 0xe82424, {
      roughness: 0.18, emissive: 0xd91c1c, emissiveIntensity: 0,
    }),
    reverseLeft: material("SUV left reverse lamp", 0x3a3f47, {
      roughness: 0.20, emissive: 0x000000, emissiveIntensity: 0,
    }),
    reverseRight: material("SUV right reverse lamp", 0x3a3f47, {
      roughness: 0.20, emissive: 0x000000, emissiveIntensity: 0,
    }),
    dark: material("SUV gunmetal recesses", 0x16181d, { roughness: 0.86, metalness: 0.06 }),
    wheelhouse: material("SUV sealed inner wheelhouse", 0x12151a, {
      roughness: 0.92,
      metalness: 0.02,
      side: THREE.DoubleSide,
    }),
  };
  let rigidCladding = palette.cladding;
  if (!matteLabFinish) {
    // Unlike the scuffable bumpers, rigid cladding has no vertex color stream.
    rigidCladding = material("SUV anthracite rigid cladding", 0x252930, {
      vertexColors: false,
      roughness: 0.68,
      metalness: 0.08,
      envMapIntensity: 0.55,
    });
  }
  const mesh = (g, m, parent, name, position) => {
    const part = new THREE.Mesh(ownGeometry(g), m);
    part.name = name;
    if (position) part.position.copy(v(position));
    part.castShadow = true;
    part.receiveShadow = true;
    parent.add(part);
    return part;
  };
  const box = (parent, name, dimensions, position, m, cut) =>
    mesh(bevelBox(...dimensions, cut), m, parent, name, position);
  const rod = (parent, name, radius, m) =>
    mesh(new THREE.CylinderGeometry(radius, radius, 1, 6), m, parent, name);
  const between = (part, a, b) => {
    part.position.copy(a).add(b).multiplyScalar(0.5);
    const direction = b.clone().sub(a);
    part.scale.y = direction.length();
    part.quaternion.setFromUnitVectors(UP, direction.normalize());
  };
  const beam = (parent, name, radius, a, b, m = palette.trim) => {
    const part = rod(parent, name, radius, m);
    between(part, v(a), v(b));
    return part;
  };
  const section = (part) => { cutawayParts.push(part); return part; };
  const capturePose = (target, meshes = [target], isCutaway = false) => ({
    target,
    meshes,
    cutaway: isCutaway,
    pristinePos: target.position.clone(),
    pristineRot: target.rotation.clone(),
    pristineScale: target.scale.clone(),
  });
  const panel = (g, m, name, position, mobilityAt, parent = chassis, origin = [0, 0, 0]) => {
    if (position) g.translate(...position);
    g.setAttribute(
      "color",
      new THREE.Float32BufferAttribute(
        new Float32Array(g.attributes.position.count * 3).fill(1), 3,
      ),
    );
    const part = mesh(g, m, parent, name);
    bodyPanels.push({
      part, origin,
      pristine: g.attributes.position.array.slice(),
      normals: g.attributes.normal.array.slice(),
      mobility: mobilityAt ? Float32Array.from(
        { length: g.attributes.position.count }, (_, i) =>
          mobilityAt(
            g.attributes.position.getX(i) + origin[0],
            g.attributes.position.getY(i) + origin[1],
            g.attributes.position.getZ(i) + origin[2],
          ),
      ) : null,
    });
    return part;
  };
  const quad = (parent, name, points, m) =>
    mesh(facesGeometry(points, [[0, 1, 2, 3]]), m, parent, name);

  const rearProfile = [
    [-2.01, 0.748], [-1.83, 0.748], [-1.65, 0.89],
    [-0.95, 0.89], [-0.77, 0.66], [-0.77, 1.11], [-1.94, 1.11],
    [-2.02, 1.01],
  ];
  const frontProfile = [
    [0.77, 1.11], [0.77, 0.66], [0.95, 0.89], [1.65, 0.89],
    [1.83, 0.718], [2.00, 0.718], [2.01, 0.98], [0.93, 1.11],
  ];
  const claddingRecords = {}, mirrorRecords = {}, doorRecords = {};
  const sharedVentBezel = mergeParts([
    bevelBox(0.018, 0.14, 0.088, 0.004),
    bevelBox(0.024, 0.012, 0.072, 0.002).translate(0, 0.036, 0),
    bevelBox(0.024, 0.012, 0.072, 0.002).translate(0, -0.036, 0),
  ]);
  const mirrorHousing = loft([
    outline(0.107, 0.128, 0.021, -0.055),
    outline(0.145, 0.151, 0.027, -0.027),
    outline(0.142, 0.149, 0.032, 0.032),
    outline(0.104, 0.111, 0.022, 0.065).map(([x, y, z]) => [x, y, z - 0.008]),
  ]);
  for (const side of [-1, 1]) {
    const label = side < 0 ? "left" : "right";
    const base = side < 0 ? -0.853 : 0.808;
    panel(sidePanel(rearProfile, base), palette.paint, `suv-${label}-rear-quarter`);
    panel(sidePanel(frontProfile, base), palette.paint, `suv-${label}-front-fender`);
    const doorPivot = new THREE.Group();
    doorPivot.name = `suv-${label}-door-pivot`;
    doorPivot.position.set(side * 0.85, 0.768, 0.75);
    chassis.add(doorPivot);
    const doors = panel(
      bevelBox(0.073, 0.704, 1.5, 0.025), palette.paint,
      `suv-${label}-doors`, [0, 0, -0.75],
      undefined, doorPivot, [side * 0.85, 0.768, 0.75],
    );
    if (side < 0) section(doors);
    doorRecords[label] = capturePose(doorPivot, [doors], side < 0);
    box(chassis, `suv-${label}-sill`, [0.16, 0.12, 1.55], [side * 0.83, 0.34, 0], rigidCladding);
    box(chassis, `suv-${label}-step`, [0.18, 0.06, 1.33], [side * 0.83, 0.29, 0], palette.metal, 0.015);
    const doorCladding = box(
      chassis, `suv-${label}-door-cladding`, [0.085, 0.22, 1.45],
      [side * 0.881, 0.56, 0], rigidCladding,
    );
    claddingRecords[label] = capturePose(doorCladding);
    const fenderVent = mesh(
      sharedVentBezel, palette.dark, chassis,
      `suv-${label}-fender-vent`, [side * 0.892, 0.96, 0.78],
    );
    fenderVent.scale.x = side;
    box(
      fenderVent, `suv-${label}-fender-repeater`,
      [0.014, 0.018, 0.068], [0.008, 0, 0.004], palette.amber, 0.003,
    );
    for (const z of [-0.5, 0.48]) {
      const handle = box(chassis, `suv-${label}-door-handle-${z}`, [0.045, 0.038, 0.15], [side * 0.9, 1.025, z], palette.trim, 0.009);
      const seam = beam(chassis, `suv-${label}-door-seam-${z}`, 0.004,
        [side * 0.889, 0.7, z - 0.3], [side * 0.889, 1.08, z - 0.3], palette.trim);
      if (side < 0) { section(handle); section(seam); }
    }
    for (const axle of [-1, 1]) {
      const center = axle * PLAYER_VEHICLE.wheelbaseM / 2;
      const arch = [
        [center - 0.52, 0.37], [center - 0.52, 0.65],
        [center - 0.34, 0.88], [center + 0.34, 0.88],
        [center + 0.52, 0.65], [center + 0.52, 0.37],
      ];
      mesh(archTrimGeometry(arch, side * 0.879), rigidCladding,
        chassis, `suv-${label}-arch-${axle}`);
    }
    const wheelhouseParts = [];
    for (const axle of [-1, 1]) {
      const cz = axle * (PLAYER_VEHICLE.wheelbaseM / 2);
      // Sealed dark inner splash apron & wheel-arch ceiling inboard of tire & strut tower (|x| <= 0.44)
      wheelhouseParts.push(
        bevelBox(0.024, 0.54, 1.08, 0.004).translate(side * 0.42, 0.63, cz),
        bevelBox(0.42, 0.024, 0.86, 0.004).translate(side * 0.63, 0.885, cz),
        bevelBox(0.42, 0.48, 0.024, 0.004).translate(side * 0.63, 0.62, cz - 0.52),
        bevelBox(0.42, 0.48, 0.024, 0.004).translate(side * 0.63, 0.62, cz + 0.52),
      );
    }
    section(mesh(mergeParts(wheelhouseParts), palette.wheelhouse, chassis, `suv-${label}-wheelhouse`));
    const pillars = [
      [[side * 0.815, 1.09, 0.89], [side * 0.748, 1.715, 0.55]],
      [[side * 0.835, 1.09, -0.31], [side * 0.77, 1.735, -0.31]],
      [[side * 0.835, 1.09, -1.6], [side * 0.77, 1.735, -1.6]],
      [[side * 0.815, 1.09, -1.95], [side * 0.748, 1.715, -1.94]],
    ];
    for (let i = 0; i < pillars.length; i++) {
      const part = beam(chassis, `suv-${label}-pillar-${i}`, 0.045, ...pillars[i], palette.trim);
      if (side < 0) section(part);
    }
    for (const [z0, z1, name] of [
      [-1.89, -1.66, "quarter"], [-1.54, -0.37, "rear"], [-0.25, 0.66, "front"],
    ]) {
      const points = [
        [side * 0.824, 1.13, z0], [side * 0.824, 1.13, z1],
        [side * 0.763, 1.68, z1 > 0 ? 0.52 : z1],
        [side * 0.763, 1.68, z0],
      ];
      const glass = quad(chassis, `suv-${label}-${name}-window`,
        side > 0 ? points.reverse() : points, palette.glass);
      section(glass);
    }
    const beltline = beam(chassis, `suv-${label}-beltline`, 0.025,
      [side * 0.844, 1.12, -1.97], [side * 0.844, 1.12, 0.88], palette.trim);
    if (side < 0) section(beltline);
    const mirrorPivot = new THREE.Group();
    mirrorPivot.name = `suv-${label}-mirror-pivot`;
    mirrorPivot.position.set(side * 0.81, 1.16, 0.72);
    chassis.add(mirrorPivot);
    const mirrorStay = beam(mirrorPivot, `suv-${label}-mirror-stay`, 0.021,
      [0, 0, 0], [side * 0.14, 0.04, -0.07], palette.trim);
    const mirror = mesh(mirrorHousing, palette.mirrorCap, mirrorPivot, `suv-${label}-mirror`, [side * 0.15, 0.06, -0.08]);
    const mirrorGlass = box(mirrorPivot, `suv-${label}-mirror-glass`, [0.112, 0.092, 0.008], [side * 0.15, 0.06, -0.157], palette.mirrorGlass, 0.002);
    if (side < 0) {
      section(mirrorPivot);
      section(mirrorStay);
      section(mirror);
      section(mirrorGlass);
    }
    mirrorRecords[label] = capturePose(mirrorPivot, [mirrorPivot, mirrorStay, mirror, mirrorGlass], side < 0);
  }
  mesh(
    mergeParts([
      bevelBox(0.032, 0.115, 0.135, 0.008),
      bevelBox(0.036, 0.036, 0.016, 0.003).translate(0, 0, -0.042),
    ]),
    palette.trim, chassis, "suv-fuel-door", [0.872, 0.92, -1.36],
  );
  const hoodRows = [
    [0.88, 1.105, 0.79],
    [1.04, 1.09, 0.86],
    [1.26, 1.0809, 0.86],
    [1.465, 1.0725, 0.86],
    [1.68, 1.0636, 0.86],
    [1.89, 1.055, 0.86],
    [2.04, 0.99, 0.78],
  ];
  const hoodPoints = hoodRows.flatMap(([z, y, x]) => [
    [-x, y - 0.056, z], [-x + 0.13, y - 0.004, z],
    [-0.42, y + 0.028, z], [-0.26, y + 0.008, z],
    [0.26, y + 0.008, z], [0.42, y + 0.028, z],
    [x - 0.13, y - 0.004, z], [x, y - 0.056, z],
  ]);
  const hoodFaces = [];
  for (let row = 0; row < hoodRows.length - 1; row++)
    for (let col = 0; col < 7; col++) {
      const a = row * 8 + col;
      hoodFaces.push([a, a + 8, a + 9, a + 1]);
    }
  const hoodOrigin = [0, 1.105, 0.88];
  const hoodPivot = new THREE.Group();
  hoodPivot.name = "suv-hood-pivot";
  hoodPivot.position.set(...hoodOrigin);
  chassis.add(hoodPivot);
  const hoodGeometry = facesGeometry(hoodPoints, hoodFaces)
    .translate(-hoodOrigin[0], -hoodOrigin[1], -hoodOrigin[2]);
  const hoodMesh = section(panel(
    hoodGeometry, palette.paint, "suv-hood", null,
    (_x, _y, z) => THREE.MathUtils.clamp((z - 0.89) / 0.14, 0, 1),
    hoodPivot, hoodOrigin,
  ));
  section(hoodPivot);
  const hoodRecord = capturePose(hoodPivot, [hoodPivot, hoodMesh], true);
  panel(bumperGeometry(), palette.cladding, "suv-front-bumper", null, (x, y) => {
    // The lower flange is held by the skid; the cover above it can still crease.
    const lower = THREE.MathUtils.clamp((0.6 - y) / 0.16, 0, 1);
    const across = THREE.MathUtils.clamp((0.545 - Math.abs(x)) / 0.12, 0, 1);
    return 1 - lower * across;
  });
  panel(bumperGeometry(true), palette.cladding, "suv-rear-bumper");
  panel(frontFasciaGeometry(), palette.paint, "suv-front-fascia");
  box(chassis, "suv-grille-recess", [0.96, 0.23, 0.025], [0, 0.825, 2.057], palette.dark, 0.015);
  const grille = [];
  for (let i = -3; i <= 3; i++) {
    const slat = bevelBox(0.026, 0.18 - 0.012 * Math.abs(i), 0.027, 0.005);
    grille.push(slat.rotateY(i * 0.055).translate(i * 0.127, 0, -0.002 * i * i));
  }
  for (const y of [0.753, 0.897])
    grille.push(bevelBox(0.84, 0.009, 0.028, 0.002).translate(0, y - 0.825, 0.001));
  const grilleMesh = mesh(mergeParts(grille), palette.grille, chassis, "suv-grille-lattice", [0, 0.825, 2.075]);
  const grilleRecord = capturePose(grilleMesh);
  const reflectors = [], indicators = [];
  const headlampMeshes = { left: [], right: [] }, tailLampMeshes = {}, reverseLampMeshes = {};
  const projectorCore = new THREE.SphereGeometry(0.020, 10, 3, 0, 2 * Math.PI, 0, Math.PI / 2)
    .rotateX(Math.PI / 2).scale(1, 1, 0.55);
  for (const side of [-1, 1]) {
    const label = side < 0 ? "left" : "right";
    const lampMat = side < 0 ? palette.lampLeft : palette.lampRight;
    const tailMat = side < 0 ? palette.tailLeft : palette.tailRight;
    const revMat = side < 0 ? palette.reverseLeft : palette.reverseRight;
    box(chassis, `suv-headlamp-well-${side}`, [0.29, 0.22, 0.035], [side * 0.65, 0.856, 2.047], palette.dark, 0.025);
    for (const x of [0.61, 0.69]) {
      reflectors.push(new THREE.CylinderGeometry(0.026, 0.036, 0.012, 8)
        .rotateX(Math.PI / 2).translate(side * x, 0.856, 2.068));
      reflectors.push(new THREE.TorusGeometry(0.034, 0.004, 4, 8)
        .translate(side * x, 0.856, 2.079));
      headlampMeshes[label].push(mesh(
        projectorCore, lampMat, chassis, `suv-${label}-projector-core-${x}`, [side * x, 0.856, 2.080],
      ));
    }
    indicators.push(bevelBox(0.022, 0.14, 0.016, 0.004)
      .translate(side * 0.755, 0.856, 2.069));
    for (const y of [0.817, 0.895])
      headlampMeshes[label].push(
        box(chassis, `suv-headlamp-${side}-${y}`, [0.21, 0.025, 0.018], [side * 0.65, y, 2.069], lampMat, 0.004),
      );
    box(chassis, `suv-rear-lamp-well-${side}`, [0.17, 0.32, 0.06], [side * 0.724, 0.995, -1.979], palette.dark);
    const segments = [-0.101, -0.051, 0, 0.051, 0.101].map((y, i) =>
      new THREE.BoxGeometry(i === 0 ? 0.054 : 0.067, 0.035, 0.013)
        .rotateY(side * -0.11).translate(side * (i - 2) * 0.003, y, -0.003));
    tailLampMeshes[label] = mesh(mergeParts(segments), tailMat, chassis, `suv-rear-lamp-${side}`,
      [side * 0.724, 1.01, -2.014]);
    reverseLampMeshes[label] = box(chassis, `suv-${label}-reverse-light`, [0.062, 0.038, 0.014], [side * 0.724, 0.858, -2.014], revMat, 0.006);
  }
  mesh(mergeParts(reflectors), palette.metal, chassis, "suv-headlamp-reflectors");
  mesh(mergeParts(indicators), palette.spring, chassis, "suv-amber-marker-lenses");
  const intake = [];
  for (const x of [-0.57, 0.57])
    intake.push(bevelBox(0.22, 0.095, 0.015, 0.012).translate(x, 0.457, 2.102));
  for (const y of [0.429, 0.456, 0.483])
    for (const x of [-0.57, 0.57])
      intake.push(bevelBox(0.2, 0.009, 0.02, 0.002).translate(x, y, 2.114));
  mesh(mergeParts(intake), palette.dark, chassis, "suv-lower-intake");
  box(chassis, "suv-front-skid", [0.85, 0.09, 0.06], [0, 0.365, 2.04], palette.metal, 0.013);
  const sharedTowHook = mergeParts([
    bevelBox(0.034, 0.038, 0.056, 0.006).translate(0, 0, -0.026),
    new THREE.TorusGeometry(0.03, 0.01, 5, 10).rotateY(Math.PI / 2).translate(0, -0.004, 0.01),
  ]);
  for (const [side, label] of [[-1, "left"], [1, "right"]]) {
    beam(chassis, `suv-front-skid-support-${side}`, 0.022,
      [side * 0.32, 0.29, 1.3], [side * 0.32, 0.365, 2.018]);
    mesh(sharedTowHook, palette.spring, chassis, `suv-tow-hook-${label}`, [side * 0.39, 0.395, 2.095]);
  }
  const plate = cairoPlateChart("private", cairoVehicleSeed(body.phase, body.id ?? "player-suv"));
  const plateMaterial = ownMaterial(createCairoDecalMaterial("SUV Egyptian registration enamel"), true);
  const plateAssembly = (name, position, direction) => {
    const holder = box(chassis, name, [0.320, 0.121, 0.016], position, palette.dark, 0.008);
    const corners = cairoDecalCorners(-0.151, 0.151, -0.052, 0.052, direction * 0.0086, direction);
    const face = mesh(createCairoDecalGeometry(plate, corners, plateMaterial), plateMaterial, holder, `${name}-egypt`);
    face.castShadow = false;
    return capturePose(holder, [holder, face]);
  };
  const frontPlateRecord = plateAssembly("suv-front-plate", [0, 0.665, 2.083], 1);
  const rearPlateRecord = plateAssembly("suv-rear-plate", [-0.48, 0.54, -2.095], -1);
  const chmslMesh = section(box(chassis, "suv-chmsl", [0.36, 0.026, 0.02], [0, 1.69, -1.962], palette.chmsl, 0.005));
  chmslMesh.visible = false;
  const exhaustPivot = new THREE.Group();
  exhaustPivot.name = "suv-exhaust-pivot";
  exhaustPivot.position.set(0, 0.36, -1.68);
  chassis.add(exhaustPivot);
  const mufflerMesh = mesh(
    mergeParts([
      bevelBox(0.56, 0.105, 0.2, 0.028),
      new THREE.CylinderGeometry(0.023, 0.023, 0.24, 8).rotateX(Math.PI / 2).translate(0, 0, 0.18),
      new THREE.CylinderGeometry(0.022, 0.022, 0.24, 8).rotateZ(Math.PI / 2).translate(-0.39, -0.01, -0.05),
      new THREE.CylinderGeometry(0.022, 0.022, 0.24, 8).rotateZ(Math.PI / 2).translate(0.39, -0.01, -0.05),
    ]),
    palette.metal, exhaustPivot, "suv-muffler", [0, -0.01, -0.16],
  );
  const sharedTailpipe = mergeParts([
    new THREE.CylinderGeometry(0.041, 0.041, 0.15, 10).rotateX(Math.PI / 2).translate(0, 0, 0.03),
    new THREE.TorusGeometry(0.037, 0.006, 5, 10).translate(0, 0, -0.045),
  ]);
  const exhaustLeft = mesh(sharedTailpipe, palette.metal, exhaustPivot, "suv-exhaust-left", [-0.52, -0.02, -0.35]);
  const exhaustRight = mesh(sharedTailpipe, palette.metal, exhaustPivot, "suv-exhaust-right", [0.52, -0.02, -0.35]);
  const exhaustRecord = capturePose(exhaustPivot, [exhaustPivot, mufflerMesh, exhaustLeft, exhaustRight]);
  panel(bevelBox(1.58, 0.43, 0.1), palette.paint, "suv-rear-hatch", [0, 0.96, -1.9]);
  section(quad(chassis, "suv-windshield", [
    [-0.785, 1.13, 0.886], [0.785, 1.13, 0.886],
    [0.735, 1.693, 0.56], [-0.735, 1.693, 0.56],
  ], palette.glass));
  const windshieldCrackMat = ownMaterial(new THREE.LineBasicMaterial({
    name: "SUV windshield cracks", color: 0xe6ecf2, transparent: true, opacity: 0.84, depthWrite: false,
  }), true);
  const windshieldCracks = new THREE.LineSegments(
    ownGeometry(spiderwebCrackGeometry(
      (u, t) => [
        u * (0.785 + (0.735 - 0.785) * t),
        1.13 + 0.563 * t + 0.002,
        0.886 - 0.326 * t + 0.00346,
      ],
      [
        { u: -0.34, v: 0.44, rays: 10, rings: 3, scaleU: 0.58, scaleV: 0.44, phase: 0.18 },
        { u: 0.36, v: 0.56, rays: 7, rings: 2, scaleU: 0.42, scaleV: 0.34, phase: 0.95 },
      ],
    )),
    windshieldCrackMat,
  );
  windshieldCracks.name = "suv-windshield-cracks";
  windshieldCracks.visible = false;
  chassis.add(section(windshieldCracks));
  const wipers = [];
  for (const x of [-0.42, 0.18]) {
    wipers.push(bevelBox(0.012, 0.012, 0.18, 0.003)
      .rotateX(1.18).translate(x, 1.158, 0.876));
    wipers.push(bevelBox(0.36, 0.010, 0.015, 0.003)
      .translate(x + 0.10, 1.188, 0.858));
  }
  section(mesh(mergeParts(wipers), palette.trim, chassis, "suv-windshield-wipers"));
  section(quad(chassis, "suv-rear-window", [
    [0.75, 1.18, -1.978], [-0.75, 1.18, -1.978],
    [-0.725, 1.66, -1.960], [0.725, 1.66, -1.960],
  ], palette.glass));
  const rearCrackMat = ownMaterial(new THREE.LineBasicMaterial({
    name: "SUV rear window cracks", color: 0xe6ecf2, transparent: true, opacity: 0.84, depthWrite: false,
  }), true);
  const rearWindowCracks = new THREE.LineSegments(
    ownGeometry(spiderwebCrackGeometry(
      (u, t) => [
        u * (0.75 + (0.725 - 0.75) * t),
        1.18 + 0.48 * t + 0.00014,
        -1.978 + 0.018 * t - 0.004,
      ],
      [{ u: 0.16, v: 0.48, rays: 9, rings: 3, scaleU: 0.62, scaleV: 0.44, phase: 0.42 }],
    )),
    rearCrackMat,
  );
  rearWindowCracks.name = "suv-rear-window-cracks";
  rearWindowCracks.visible = false;
  chassis.add(section(rearWindowCracks));
  const roof = loft([
    outline(1.63, 2.55, 0.085, 1.725).map(([x, y, z]) => [x, y, z - 0.7]),
    outline(1.47, 2.39, 0.07, 1.82).map(([x, y, z]) => [x, y, z - 0.7]),
  ]);
  section(panel(roof, palette.paint, "suv-faceted-roof"));
  section(box(chassis, "suv-windshield-header", [1.5, 0.055, 0.075], [0, 1.71, 0.55], palette.trim, 0.012));
  section(box(chassis, "suv-rear-window-header", [1.5, 0.08, 0.065], [0, 1.688, -1.947], palette.trim, 0.012));
  for (const side of [-1, 1]) {
    section(box(chassis, `suv-window-header-${side}`, [0.05, 0.06, 2.43], [side * 0.78, 1.706, -0.7], palette.trim, 0.01));
    section(box(chassis, `suv-roof-rail-${side}`, [0.05, 0.055, 2.1], [side * 0.64, 1.9, -0.65], rigidCladding, 0.01));
    for (const z of [-1.44, 0.14])
      section(box(chassis, `suv-roof-foot-${side}-${z}`, [0.085, 0.07, 0.14], [side * 0.64, 1.846, z], rigidCladding, 0.012));
  }
  box(chassis, "suv-spare-carrier", [0.35, 0.35, 0.1], [0, 0.94, -1.95], palette.trim);
  const spare = mesh(
    new THREE.CylinderGeometry(0.29, 0.29, 0.14, 12),
    palette.rubber, chassis, "suv-rear-spare", [0, 0.94, -2.0],
  );
  spare.rotation.x = Math.PI / 2;
  const spareCoverPivot = new THREE.Group();
  spareCoverPivot.name = "suv-spare-cover-pivot";
  spareCoverPivot.position.set(0, 0.94, -2.08);
  chassis.add(spareCoverPivot);
  const spareCoverGeo = new THREE.CylinderGeometry(0.24, 0.245, 0.028, 16);
  spareCoverGeo.setAttribute(
    "color",
    new THREE.Float32BufferAttribute(
      new Float32Array(spareCoverGeo.attributes.position.count * 3).fill(1), 3,
    ),
  );
  const spareCover = mesh(
    spareCoverGeo,
    palette.paint, spareCoverPivot, "suv-spare-cover", [0, 0, 0],
  );
  spareCover.rotation.x = Math.PI / 2;
  const spareCoverInset = box(spareCoverPivot, "suv-spare-cover-inset", [0.18, 0.058, 0.012], [0, 0, -0.021], palette.trim, 0.006);
  const spareCoverBadge = box(spareCoverPivot, "suv-spare-cover-badge", [0.132, 0.022, 0.008], [0, 0, -0.029], palette.rimAlloy, 0.003);
  const spareCoverRecord = capturePose(spareCoverPivot, [spareCoverPivot, spareCover, spareCoverInset, spareCoverBadge]);

  const underbodyTrayGeo = mergeParts([
    bevelBox(1.52, 0.03, 1.52, 0.004),
    bevelBox(0.80, 0.03, 1.10, 0.004).translate(0, 0, 1.31),
    bevelBox(0.80, 0.03, 1.10, 0.004).translate(0, 0, -1.31),
  ]);
  section(mesh(underbodyTrayGeo, palette.dark, chassis, "suv-underbody-tray", [0, 0.36, 0]));
  box(chassis, "suv-cabin-floor", [1.45, 0.09, 1.53], [0, 0.43, 0], palette.trim);
  box(chassis, "suv-cargo-floor", [1.37, 0.06, 0.98], [0, 0.73, -1.25], palette.trim);
  for (const [x, z] of [[-0.38, -0.2], [0.38, -0.2], [-0.38, -1.22], [0.38, -1.22]]) {
    const rear = z < -1;
    const y = rear ? 0.87 : 0.7;
    box(chassis, `suv-seat-pedestal-${x}-${z}`, [0.42, rear ? 0.04 : 0.12, 0.43],
      [x, rear ? 0.78 : 0.535, z], palette.trim, 0.012);
    if (!rear)
      for (const dx of [-0.16, 0.16])
        box(chassis, `suv-seat-rail-${x}-${dx}`, [0.03, 0.035, 0.43],
          [x + dx, 0.606, z], palette.metal, 0.006);
    box(chassis, `suv-seat-base-${x}-${z}`, [0.51, 0.17, 0.55], [x, y, z], palette.seat);
    const back = box(chassis, `suv-seat-back-${x}-${z}`, [0.49, 0.55, 0.135], [x, y + 0.29, z - 0.255], palette.seat);
    back.rotation.x = -0.09;
    box(chassis, `suv-seat-inset-${x}-${z}`, [0.34, 0.41, 0.02], [x, y + 0.3, z - 0.174], palette.seatInset, 0.015);
    box(chassis, `suv-headrest-${x}-${z}`, [0.26, 0.2, 0.12], [x, y + 0.64, z - 0.255], palette.seat, 0.04);
  }
  box(chassis, "suv-center-console", [0.21, 0.27, 0.9], [0, 0.66, 0.06], palette.trim);
  box(chassis, "suv-console-top", [0.21, 0.035, 0.48], [0, 0.812, 0.18], palette.seatInset, 0.01);
  beam(chassis, "suv-gear-selector", 0.016, [0, 0.83, 0.23], [0, 0.93, 0.2], palette.trim);
  box(chassis, "suv-selector-grip", [0.07, 0.04, 0.055], [0, 0.93, 0.2], palette.trim, 0.009);
  for (const side of [-1, 1]) {
    const door = box(chassis, `suv-${side}-inner-door`, [0.065, 0.39, 1.44], [side * 0.79, 0.85, -0.05], palette.trim);
    const arm = box(chassis, `suv-${side}-armrest`, [0.13, 0.065, 0.49], [side * 0.745, 0.86, 0.06], palette.seatInset);
    if (side < 0) { section(door); section(arm); }
  }
  box(chassis, "cockpit-dashboard-shell", [1.48, 0.18, 0.34], [0, 1.035, 0.83], palette.trim, 0.045);
  for (const x of [-0.66, 0.05, 0.58])
    box(chassis, `cockpit-vent-${x}`, [0.16, 0.05, 0.025], [x, 1.065, 0.641], palette.dark, 0.006);
  const binnacle = box(chassis, "cockpit-instrument-binnacle", [0.48, 0.19, 0.075], [-0.38, 1.225, 0.8], palette.trim, 0.022);
  const displayMaterial = ownMaterial(new THREE.MeshBasicMaterial({ color: 0x1b1917, toneMapped: false }), true);
  const dashboard = mesh(new THREE.PlaneGeometry(0.423, 0.142), displayMaterial, binnacle, "cockpit-dashboard", [0, 0, -0.041]);
  dashboard.rotation.y = Math.PI;
  const steeringMount = new THREE.Group();
  steeringMount.name = "cockpit-steering-mount";
  steeringMount.position.set(-0.38, 1.085, 0.48);
  steeringMount.rotation.x = 0.27;
  chassis.add(steeringMount);
  const steering = new THREE.Group();
  steering.name = "cockpit-steering";
  steeringMount.add(steering);
  mesh(new THREE.TorusGeometry(0.162, 0.0155, 8, 24), palette.trim, steering, "cockpit-steering-rim");
  const hub = mesh(new THREE.CylinderGeometry(0.048, 0.052, 0.032, 14), palette.trim, steering, "cockpit-steering-hub");
  hub.rotation.x = Math.PI / 2;
  const hubBadge = mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.004, 12), palette.metal, steering, "cockpit-steering-emblem", [0, 0, -0.017]);
  hubBadge.rotation.x = Math.PI / 2;
  for (const angle of [-Math.PI * 0.46, Math.PI * 0.46, Math.PI]) {
    const spoke = box(steering, "cockpit-steering-spoke", [0.032, 0.118, 0.014], [0, 0.082, 0], palette.metal, 0.005);
    spoke.position.set(-Math.sin(angle) * 0.082, Math.cos(angle) * 0.082, 0);
    spoke.rotation.z = angle;
  }
  beam(chassis, "cockpit-steering-column", 0.034, [-0.38, 1.085, 0.48], [-0.38, 1.045, 0.83], palette.trim);
  box(steering, "cockpit-steering-center-mark", [0.018, 0.026, 0.029], [0, 0.155, 0], palette.seatInset, 0.003);
  mesh(
    mergeParts([
      bevelBox(0.092, 0.056, 0.015, 0.004).rotateX(-0.42),
      bevelBox(0.018, 0.155, 0.018, 0.003).rotateX(0.28).translate(0, 0.078, 0.038),
    ]),
    palette.metal, chassis, "cockpit-pedal-brake", [-0.41, 0.56, 0.68],
  );
  mesh(
    mergeParts([
      bevelBox(0.048, 0.122, 0.014, 0.004).rotateX(-0.5),
      bevelBox(0.015, 0.15, 0.015, 0.003).rotateX(0.25).translate(0, 0.082, 0.034),
    ]),
    palette.metal, chassis, "cockpit-pedal-throttle", [-0.28, 0.545, 0.7],
  );
  box(chassis, "cockpit-center-screen-bezel", [0.31, 0.185, 0.024], [0.06, 1.15, 0.774], palette.trim, 0.008);
  box(chassis, "cockpit-center-screen", [0.286, 0.162, 0.008], [0.06, 1.15, 0.76], palette.screen, 0.003);
  section(beam(chassis, "cockpit-rearview-stem", 0.009, [0.18, 1.71, 0.55], [0.18, 1.635, 0.54], palette.trim));
  const rearviewMirror = section(box(
    chassis, "cockpit-rearview-mirror", [0.19, 0.052, 0.024], [0.18, 1.62, 0.54], palette.trim, 0.006,
  ));
  section(box(
    rearviewMirror, "cockpit-rearview-glass", [0.174, 0.04, 0.006], [0, 0, -0.011], palette.mirrorGlass, 0.002,
  ));
  section(mesh(
    mergeParts([-1, 1].map((side) => bevelBox(0.032, 0.095, 0.095, 0.006).translate(side * 0.798, 1.155, 0.745))),
    palette.trim, chassis, "suv-cabin",
  ));

  const radius = PLAYER_VEHICLE.wheelRadiusM;
  const sharedTire = tireGeometry(radius);
  const treadParts = [];
  for (let i = 0; i < 32; i++) {
    const angle = i * Math.PI / 16;
    for (const side of [-1, 1]) {
      const stagger = angle + (side > 0 ? Math.PI / 32 : 0);
      treadParts.push(new THREE.BoxGeometry(0.078, 0.014, 0.028)
        .rotateX(stagger).translate(side * 0.044,
          Math.cos(stagger) * (radius - 0.007), Math.sin(stagger) * (radius - 0.007)));
      treadParts.push(new THREE.BoxGeometry(0.035, 0.026, 0.034)
        .rotateX(angle).translate(side * 0.106,
          Math.cos(angle) * (radius * 0.91), Math.sin(angle) * (radius * 0.91)));
    }
  }
  const sharedTread = mergeParts(treadParts);
  const sharedDisc = new THREE.CylinderGeometry(0.195, 0.195, 0.022, 24)
    .rotateZ(Math.PI / 2);
  const rimParts = [
    new THREE.CylinderGeometry(0.234, 0.234, 0.21, 24, 1, true).rotateZ(Math.PI / 2),
    ...[-0.116, 0.116].map((x) => new THREE.TorusGeometry(0.236, 0.022, 6, 24)
      .rotateY(Math.PI / 2).translate(x, 0, 0)),
    new THREE.RingGeometry(0.206, 0.252, 24).rotateY(Math.PI / 2).translate(0.122, 0, 0),
    new THREE.RingGeometry(0.206, 0.252, 24).rotateY(-Math.PI / 2).translate(-0.122, 0, 0),
    new THREE.CylinderGeometry(0.206, 0.234, 0.026, 24, 1, true).rotateZ(Math.PI / 2).translate(0.109, 0, 0),
    new THREE.CylinderGeometry(0.234, 0.206, 0.026, 24, 1, true).rotateZ(Math.PI / 2).translate(-0.109, 0, 0),
  ];
  const sharedRim = mergeParts(rimParts);
  const spokeParts = [
    new THREE.CylinderGeometry(0.060, 0.066, 0.026, 10)
      .rotateZ(Math.PI / 2).translate(0.137, 0, 0),
  ];
  const hubParts = [
    new THREE.CylinderGeometry(0.112, 0.112, 0.012, 20)
      .rotateZ(Math.PI / 2).translate(0.128, 0, 0),
    new THREE.CylinderGeometry(0.032, 0.036, 0.030, 10)
      .rotateZ(Math.PI / 2).translate(0.140, 0, 0),
  ];
  const brakeParts = [];
  for (let i = 0; i < 5; i++) {
    const angle = (i * Math.PI * 2) / 5;
    for (const offset of [-0.024, 0.024]) {
      spokeParts.push(
        bevelBox(0.026, 0.154, 0.022, 0.004)
          .rotateX(offset * 0.42)
          .translate(0.133, 0.142, offset)
          .rotateX(angle),
      );
    }
    hubParts.push(
      new THREE.CylinderGeometry(0.010, 0.010, 0.016, 6)
        .rotateZ(Math.PI / 2)
        .translate(0.141, Math.cos(angle + Math.PI / 5) * 0.078, Math.sin(angle + Math.PI / 5) * 0.078),
    );
  }
  for (let i = 0; i < 18; i++) {
    const angle = i * Math.PI / 9;
    for (const r of [0.143, 0.173])
      brakeParts.push(new THREE.CircleGeometry(0.006, 5).rotateY(Math.PI / 2)
        .translate(0.082, Math.cos(angle) * r, Math.sin(angle) * r));
  }
  const sharedSpokes = mergeParts(spokeParts);
  const sharedHub = mergeParts(hubParts);
  const sharedBrakePorts = mergeParts(brakeParts);
  for (const [key, side, axle] of [
    ["frontLeft", -1, 1], ["frontRight", 1, 1],
    ["rearLeft", -1, -1], ["rearRight", 1, -1],
  ]) {
    const name = `wheel-${axle > 0 ? "front" : "rear"}-${side < 0 ? "left" : "right"}`;
    const pivot = new THREE.Group();
    pivot.name = name;
    pivot.position.set(side * PLAYER_VEHICLE.trackM / 2, radius, axle * PLAYER_VEHICLE.wheelbaseM / 2);
    root.add(pivot);
    const spin = new THREE.Group(); spin.name = `${name}-spin`; pivot.add(spin);
    const caliper = new THREE.Group(); caliper.name = `${name}-caliper`; pivot.add(caliper);
    mesh(sharedTire, palette.rubber, spin, `${name}-tire`);
    mesh(sharedTread, palette.tread, spin, `${name}-tread`);
    mesh(sharedDisc, palette.metal, spin, `${name}-disc`, [side * 0.07, 0, 0]);
    mesh(sharedRim, palette.rimAlloy, spin, `${name}-rim`);
    mesh(sharedSpokes, palette.rimAlloy, spin, `${name}-alloy-spokes`).scale.x = side;
    mesh(sharedHub, palette.trim, spin, `${name}-hub`).scale.x = side;
    mesh(sharedBrakePorts, palette.dark, spin, `${name}-brake-ports`).scale.x = side;
    box(caliper, `${name}-brake-pad`, [0.06, 0.13, 0.09], [side * 0.055, 0.065, -0.148], palette.caliperRed, 0.012);
    beam(pivot, `${name}-upright`, 0.025, [-side * 0.05, -0.1, 0], [-side * 0.05, 0.16, 0], palette.metal);
    for (const [height, level] of [[0.27, "lower"], [0.49, "upper"]])
      for (const fore of [-1, 1]) {
        const part = rod(root, `${name}-${level}-wishbone-${fore}`, 0.017, palette.metal);
        links.push({
          part,
          upper: v([side * 0.41, height, pivot.position.z + fore * 0.17]),
          lower: v([side * 0.72, height, pivot.position.z]),
        });
      }
    const upper = v([side * 0.57, 0.81, pivot.position.z]);
    const lower = v([side * 0.71, 0.35, pivot.position.z]);
    const damper = rod(root, `${name}-damper-body`, 0.032, palette.trim);
    const shaft = rod(root, `${name}-damper-shaft`, 0.013, palette.metal);
    links.push({ part: damper, upper, lower, damper: true }, { part: shaft, upper, lower, shaft: true });
    const coilPoints = Array.from({ length: 49 }, (_, i) => {
      const t = i / 48, a = t * Math.PI * 10;
      return v([Math.cos(a) * 0.047, t - 0.5, Math.sin(a) * 0.047]);
    });
    const spring = mesh(
      new THREE.TubeGeometry(new THREE.CatmullRomCurve3(coilPoints), 48, 0.007, 4),
      palette.spring, root, `${name}-spring`,
    );
    links.push({ part: spring, upper, lower, spring: true });
    beam(chassis, `${name}-strut-tower`, 0.03,
      [side * 0.47, 0.29, pivot.position.z], upper.toArray(), palette.trim);
    if (axle > 0) {
      const tie = rod(root, `${name}-steering-tie`, 0.012, palette.metal);
      links.push({
        part: tie, upper: v([side * 0.25, 0.33, pivot.position.z - 0.14]),
        lower: v([side * 0.72, 0.33, pivot.position.z - 0.09]), steering: pivot,
      });
    }
    const axleShaft = rod(root, `${name}-halfshaft`, 0.023, palette.metal);
    links.push({
      part: axleShaft,
      upper: v([side * 0.15, 0.35, pivot.position.z]),
      lower: v([side * 0.72, 0.35, pivot.position.z]),
      steering: axle > 0 ? pivot : null,
    });
    wheels.push({ key, pivot, spin, caliper, spring, axle, side });
  }
  box(chassis, "chassis-center-spine", [0.22, 0.1, 3.2], [0, 0.27, 0], palette.trim);
  for (const z of [-1.3, 1.3])
    box(chassis, `suv-subframe-${z}`, [1.22, 0.075, 0.14], [0, 0.29, z], palette.trim);
  for (const z of [-1.3, 1.3])
    box(chassis, `suv-differential-${z}`, [0.32, 0.18, 0.24], [0, 0.35, z], palette.metal, 0.04);
  box(chassis, "suv-transverse-powerunit", [0.72, 0.26, 0.62], [0, 0.62, 1.26], palette.metal, 0.05);
  for (const x of [-0.24, -0.12, 0, 0.12, 0.24])
    box(chassis, `suv-powerunit-cover-rib-${x}`, [0.032, 0.024, 0.46], [x, 0.762, 1.26], palette.trim, 0.006);
  for (const x of [-0.23, 0.23])
    beam(chassis, `suv-powerunit-mount-${x}`, 0.04, [x, 0.31, 1.3], [x, 0.5, 1.3], palette.trim);
  box(chassis, "suv-airbox", [0.21, 0.18, 0.34], [-0.48, 0.67, 1.39], palette.trim);
  beam(chassis, "suv-intake-join", 0.024, [-0.36, 0.68, 1.26], [-0.4, 0.68, 1.33], palette.trim);
  const radiatorParts = [
    bevelBox(0.68, 0.3, 0.046, 0.008),
    bevelBox(0.72, 0.044, 0.068, 0.008).translate(0, 0.168, -0.012),
    bevelBox(0.72, 0.036, 0.058, 0.008).translate(0, -0.162, 0),
    bevelBox(0.62, 0.27, 0.045, 0.008).translate(0, 0, -0.045),
    new THREE.TorusGeometry(0.11, 0.012, 5, 12).translate(0, 0, -0.07),
    new THREE.CylinderGeometry(0.038, 0.038, 0.024, 8).rotateX(Math.PI / 2).translate(0, 0, -0.072),
    new THREE.CylinderGeometry(0.024, 0.024, 0.022, 8).translate(0.22, 0.198, -0.012),
    bevelBox(0.062, 0.01, 0.02, 0.003).translate(0.22, 0.204, -0.012),
  ];
  for (let i = -3; i <= 3; i++)
    radiatorParts.push(bevelBox(0.64, 0.008, 0.054, 0.002).translate(0, i * 0.038, 0));
  const radiatorMesh = mesh(mergeParts(radiatorParts), palette.radiator, chassis, "suv-radiator-core", [0, 0.72, 1.88]);
  const radiatorRecord = capturePose(radiatorMesh);
  const crashBarMesh = mesh(
    mergeParts([
      bevelBox(1.26, 0.084, 0.062, 0.012),
      bevelBox(0.11, 0.095, 0.22, 0.012).translate(-0.44, 0, -0.12),
      bevelBox(0.11, 0.095, 0.22, 0.012).translate(0.44, 0, -0.12),
      bevelBox(0.15, 0.12, 0.022, 0.006).translate(-0.44, 0, -0.22),
      bevelBox(0.15, 0.12, 0.022, 0.006).translate(0.44, 0, -0.22),
    ]),
    palette.metal, chassis, "suv-crash-bar", [0, 0.56, 1.95],
  );
  const crashBarRecord = capturePose(crashBarMesh);
  const batteryBox = mesh(
    mergeParts([
      bevelBox(0.22, 0.17, 0.28, 0.012),
      bevelBox(0.226, 0.018, 0.286, 0.006).translate(0, 0.082, 0),
      bevelBox(0.232, 0.022, 0.048, 0.004).translate(0, 0.09, 0),
    ]),
    palette.trim, chassis, "suv-battery-box", [0.46, 0.68, 1.42],
  );
  box(batteryBox, "suv-battery-terminal-pos", [0.034, 0.024, 0.034], [-0.06, 0.102, -0.08], palette.amber, 0.004);
  box(batteryBox, "suv-battery-terminal-neg", [0.032, 0.024, 0.032], [-0.06, 0.102, 0.08], palette.metal, 0.004);
  mesh(
    new THREE.TubeGeometry(
      new THREE.CatmullRomCurve3([
        v([-0.18, 0.87, 1.855]),
        v([-0.22, 0.88, 1.72]),
        v([-0.15, 0.8, 1.62]),
        v([-0.1, 0.74, 1.54]),
      ]),
      12, 0.022, 6,
    ),
    palette.rubber, chassis, "suv-coolant-hose",
  );

  const mounts = getVehicleMounts(body);
  const sensorRecords = [], cameraRecords = [];
  for (const mount of [...mounts.ranges, ...(mounts.auxiliary ?? [])]) {
    const group = new THREE.Group();
    group.name = `range-mount-${mount.id}`;
    group.position.set(mount.position.x, mount.position.y, mount.position.z);
    group.rotation.y = mount.angleDeg * Math.PI / 180;
    root.add(group);
    if (!mount.id.startsWith("side-"))
      box(root, `range-support-${mount.id}`, [0.078, 0.014, 0.08],
        [mount.position.x, mount.position.y - 0.027, Math.sign(mount.position.z) * 2.105],
        palette.trim, 0.004);
    box(group, `range-housing-${mount.id}`, [0.052, 0.044, 0.044], [0, 0, -0.023], palette.trim, 0.008);
    const ring = mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.007, 8), palette.metal, group, `range-ring-${mount.id}`, [0, 0, -0.004]);
    ring.rotation.x = Math.PI / 2;
    const lens = mesh(new THREE.CircleGeometry(0.011, 8), palette.lens, group, `sensor-range-${mount.id}`);
    sensorRecords.push({ ...mount, group, lens });
  }
  for (const mount of mounts.cameras ?? [mounts.camera]) {
    const group = new THREE.Group();
    group.name = `camera-mount-${mount.id}`;
    group.position.set(mount.position.x, mount.position.y, mount.position.z);
    group.rotation.y = (mount.angleDeg ?? 0) * Math.PI / 180;
    root.add(group);
    box(group, `${mount.id}-housing`, [0.061, 0.045, 0.055], [0, 0, -0.03], palette.trim, 0.009);
    box(group, `${mount.id}-foot`, [0.077, 0.017, mount.id === "rear-camera" ? 0.15 : 0.065], [0, -0.028, -0.063], palette.trim, 0.006);
    const lens = mesh(new THREE.CircleGeometry(0.014, 8), palette.lens, group, `sensor-${mount.id}`);
    if (mount.id === "rear-camera")
      box(root, "rear-camera-pedestal", [0.07, 0.08, 0.14],
        [0, 1.255, -2.05], palette.trim, 0.009);
    else {
      section(group);
      section(beam(root, "front-camera-windscreen-support", 0.009,
        [0, 1.71, 0.55], [0, 1.48, 0.69], palette.trim));
      section(box(root, "front-camera-header-foot", [0.085, 0.018, 0.08],
        [0, 1.708, 0.55], palette.trim, 0.006));
    }
    cameraRecords.push({ ...mount, group, lens });
  }
  let telemetry = null;
  if (mounts.telemetry) {
    telemetry = new THREE.Group();
    telemetry.name = "sensor-roof-imu-gnss";
    telemetry.position.set(mounts.telemetry.position.x, mounts.telemetry.position.y, mounts.telemetry.position.z);
    root.add(telemetry);
    box(telemetry, "roof-telemetry-enclosure", [0.25, 0.07, 0.19], [0, 0, 0], palette.seatInset, 0.018);
    box(telemetry, "roof-telemetry-base", [0.29, 0.012, 0.23], [0, -0.054, 0], palette.trim, 0.006);
    for (const x of [-0.09, 0.09])
      box(telemetry, `roof-telemetry-foot-${x}`, [0.032, 0.02, 0.1], [x, -0.038, 0], palette.trim, 0.004);
    section(telemetry);
  }
  const crashParts = {
    hood: hoodRecord,
    radiator: radiatorRecord,
    crashBar: crashBarRecord,
    mirrorLeft: mirrorRecords.left,
    mirrorRight: mirrorRecords.right,
    grille: grilleRecord,
    frontPlate: frontPlateRecord,
    rearPlate: rearPlateRecord,
    claddingLeft: claddingRecords.left,
    claddingRight: claddingRecords.right,
    doorLeft: doorRecords.left,
    doorRight: doorRecords.right,
    spareCover: spareCoverRecord,
    exhaust: exhaustRecord,
    headlamps: {
      left: { meshes: headlampMeshes.left, material: palette.lampLeft, color: projectorColor, emissive: projectorEmissive, intensity: projectorIntensity },
      right: { meshes: headlampMeshes.right, material: palette.lampRight, color: projectorColor, emissive: projectorEmissive, intensity: projectorIntensity },
    },
    tailLamps: {
      left: { meshes: [tailLampMeshes.left], material: palette.tailLeft, color: 0xe82424, emissive: 0xd91c1c, intensity: 0.20 },
      right: { meshes: [tailLampMeshes.right], material: palette.tailRight, color: 0xe82424, emissive: 0xd91c1c, intensity: 0.20 },
      chmsl: { meshes: [chmslMesh], material: palette.chmsl, color: 0xe82424, emissive: 0xd91c1c, intensity: 0 },
    },
    reverseLamps: {
      left: { meshes: [reverseLampMeshes.left], material: palette.reverseLeft },
      right: { meshes: [reverseLampMeshes.right], material: palette.reverseRight },
    },
    cracks: {
      windshield: { line: windshieldCracks, material: windshieldCrackMat },
      rearWindow: { line: rearWindowCracks, material: rearCrackMat },
    },
  };

  function updateLights(states = {}, brake = 0, reverse = false) {
    const b = THREE.MathUtils.clamp(Number.isFinite(brake) ? brake : 0, 0, 1);
    for (const [key, rec] of [
      ["headlampLeft", crashParts.headlamps.left],
      ["headlampRight", crashParts.headlamps.right],
    ]) {
      const st = states?.[key] ?? "intact";
      if (st === "shattered") {
        rec.material.color.setHex(0x282b30);
        rec.material.emissive.setHex(0x000000);
        rec.material.emissiveIntensity = 0;
      } else if (st === "cracked") {
        rec.material.color.setHex(0x9a9282);
        rec.material.emissive.setHex(0x6e644e);
        rec.material.emissiveIntensity = 0.1;
      } else {
        rec.material.color.setHex(rec.color);
        rec.material.emissive.setHex(rec.emissive);
        rec.material.emissiveIntensity = Math.max(rec.intensity, 0.85);
      }
    }
    for (const [key, rec] of [
      ["tailLampLeft", crashParts.tailLamps.left],
      ["tailLampRight", crashParts.tailLamps.right],
    ]) {
      const st = states?.[key] ?? "intact";
      if (st === "shattered") {
        rec.material.color.setHex(0x261d22);
        rec.material.emissive.setHex(0x000000);
        rec.material.emissiveIntensity = 0;
      } else if (st === "cracked") {
        rec.material.color.setHex(0x7c2528);
        rec.material.emissive.setHex(b > 0.03 ? 0xb51f1f : 0x421214);
        rec.material.emissiveIntensity = b > 0.03 ? 0.24 + b * 0.28 : 0.09;
      } else {
        rec.material.color.setHex(rec.color);
        rec.material.emissive.setHex(b > 0.03 ? 0xff2a20 : rec.emissive);
        rec.material.emissiveIntensity = b > 0.03 ? 0.20 + b * 1.15 : 0.20;
      }
    }
    const chmslBroken = states?.chmsl === "shattered" || states?.rearWindow === "shattered";
    if (chmslBroken || b <= 0.03) {
      chmslMesh.visible = false;
      palette.chmsl.color.setHex(chmslBroken ? 0x261d22 : 0xe82424);
      palette.chmsl.emissive.setHex(0x000000);
      palette.chmsl.emissiveIntensity = 0;
    } else {
      chmslMesh.visible = true;
      palette.chmsl.color.setHex(0xff2a20);
      palette.chmsl.emissive.setHex(0xff3024);
      palette.chmsl.emissiveIntensity = 0.35 + 1.05 * b;
    }
    for (const [key, mat] of [
      ["tailLampLeft", palette.reverseLeft],
      ["tailLampRight", palette.reverseRight],
    ]) {
      const st = states?.[key] ?? "intact";
      const broken = st === "shattered";
      if (reverse && !broken) {
        mat.color.setHex(0xf8fdff);
        mat.emissive.setHex(0xf2f7ff);
        mat.emissiveIntensity = st === "cracked" ? 0.45 : 1.35;
      } else {
        mat.color.setHex(broken ? 0x22252a : 0x3a3f47);
        mat.emissive.setHex(0x000000);
        mat.emissiveIntensity = 0;
      }
    }
  }

  return {
    root, chassis, wheels, links, bodyPanels, cutawayParts, crashParts, updateLights,
    cockpit: { steering, steeringMount, dashboard, displayMaterial },
    sensors: { mounts, ranges: sensorRecords, cameras: cameraRecords, telemetry },
    resources: { geometries, materials, textures },
    kit: { mesh, box, material, ownGeometry, ownMaterial, between },
  };
}
