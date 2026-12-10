import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { getVehicleMounts, KING_LONG_MICROBUS, KING_LONG_MICROBUS_ID } from "../core/vehicle-spec.js";
import { DRIVE_PALETTE } from "./cel-art-direction.js";
import { applyCelMaterial, CEL_GLOBAL_UNIFORMS } from "./cel-shader.js";
import {
  cairoPlateChart, cairoVehicleSeed, cairoVehicleSignChart, createCairoDecalGeometry, createCairoDecalMaterial,
} from "./cairo-vehicle-plates.js";

const MICROBUS_CEL_OPTIONS = Object.freeze({
  broadSurface: false,
  rimStrength: 0.12,
  creaseInk: 0,
  shadowDepth: 0.30,
});

const UP = new THREE.Vector3(0, 1, 0);
const v = (p) => new THREE.Vector3(...p);
const mix = THREE.MathUtils.lerp;
const clamp = THREE.MathUtils.clamp;
const smoothstep = THREE.MathUtils.smoothstep;
const ACROSS = [-1, -0.93, -0.83, -0.69, -0.49, -0.24, 0, 0.24, 0.49, 0.69, 0.83, 0.93, 1];
const sorted = (a) => [...new Set(a)].sort((x, y) => x - y);

function interpolate(rows, y, field) {
  for (let i = 1; i < rows.length; i++) {
    if (y <= rows[i][0]) {
      const a = rows[i - 1], b = rows[i];
      return mix(a[field], b[field], clamp((y - a[0]) / (b[0] - a[0]), 0, 1));
    }
  }
  return rows.at(-1)[field];
}

function surface(positions, indices) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function grid(columns, rows, sample, flip = false) {
  const positions = [], indices = [], stride = columns.length;
  for (const y of rows) for (const x of columns) positions.push(...sample(x, y));
  for (let j = 0; j < rows.length - 1; j++) for (let i = 0; i < stride - 1; i++) {
    const a = j * stride + i, b = a + 1, c = a + stride, d = c + 1;
    indices.push(...(flip ? [a, c, b, b, c, d] : [a, b, c, b, d, c]));
  }
  return surface(positions, indices);
}

function polygon(outline, holes, map, flip = false) {
  const loops = [outline, ...holes];
  const points = loops.flat();
  const [outside, ...inside] = loops.map((p) => p.map(([x, y]) => new THREE.Vector2(x, y)));
  const face = THREE.ShapeUtils.triangulateShape(outside, inside);
  const indices = face.flatMap(([a, b, c]) => {
    const [x, y] = points[a], [u, w] = points[b], [s, t] = points[c];
    return (((u - x) * (t - y) < (w - y) * (s - x)) !== flip) ? [a, c, b] : [a, b, c];
  });
  return surface(points.flatMap(([x, y]) => map(x, y)), indices);
}

function soften(points, radius) {
  return points.flatMap((p, i) => {
    const trim = (q) => {
      const t = Math.min(0.42, radius / Math.hypot(q[0] - p[0], q[1] - p[1]));
      return [mix(p[0], q[0], t), mix(p[1], q[1], t)];
    };
    const a = trim(points[(i + points.length - 1) % points.length]);
    const b = trim(points[(i + 1) % points.length]);
    return [0, 0.25, 0.5, 0.75, 1].map((t) =>
      [0, 1].map((j) => mix(mix(a[j], p[j], t), mix(p[j], b[j], t), t)));
  });
}

function merged(parts) {
  const flat = parts.map((part) => {
    if (part.index) {
      const geometry = part.toNonIndexed();
      part.dispose();
      part = geometry;
    }
    part.deleteAttribute("uv");
    return part;
  });
  const geometry = mergeGeometries(flat);
  for (const part of flat) part.dispose();
  return geometry;
}

function softBox(w, h, depth, bevel) {
  const x = w / 2 - bevel, y = h / 2 - bevel;
  const shape = new THREE.Shape();
  shape.moveTo(-x, -y); shape.lineTo(x, -y);
  shape.lineTo(x, y); shape.lineTo(-x, y); shape.closePath();
  return new THREE.ExtrudeGeometry(shape, {
    depth: depth - 2 * bevel, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 2,
  }).translate(0, 0, -depth / 2 + bevel);
}

function stroke(path, width, map, flip) {
  const parts = [];
  for (let i = 1; i < path.length; i++) {
    const [x, y] = path[i - 1], [u, w] = path[i];
    const r = (width / 2) / Math.hypot(u - x, w - y);
    const dx = (y - w) * r, dy = (u - x) * r;
    parts.push(polygon([[x + dx, y + dy], [x - dx, y - dy],
      [u - dx, w - dy], [u + dx, w + dy]], [], map, flip));
  }
  return merged(parts);
}

function endBand(map, rows, limits, flip) {
  return grid(ACROSS, rows, (u, y) => {
    const [a, b] = limits(y);
    return map(mix(a, b, (u + 1) / 2), y);
  }, flip);
}

function panelShape(x, y, width, height, rx, ry) {
  const lo = y - height / 2, hi = y + height / 2;
  const rows = [lo, lo + ry * 0.18, lo + ry * 0.52, lo + ry, y,
    hi - ry, hi - ry * 0.52, hi - ry * 0.18, hi];
  const limits = (level) => {
    const t = Math.max(0, 1 - Math.min(level - lo, hi - level) / ry);
    const inset = rx * (1 - Math.sqrt(Math.max(0, 1 - t * t)));
    return [x - width / 2 + inset, x + width / 2 - inset];
  };
  return { lo, hi, rows, limits };
}

function windowFrame(map, outer, inner, flip, bottom = outer.lo, top = outer.hi, full = false) {
  const [lo, hi] = [inner.lo, inner.hi];
  const ringRows = sorted([...outer.rows, ...inner.rows]).filter((y) => y >= lo && y <= hi);
  const outside = full ? () => [-1, 1] : outer.limits;
  return merged([
    endBand(map, sorted([bottom, ...outer.rows.filter((y) => y > bottom && y < lo), lo]), outside, flip),
    endBand(map, ringRows, (y) => [outside(y)[0], inner.limits(y)[0]], flip),
    endBand(map, ringRows, (y) => [inner.limits(y)[1], outside(y)[1]], flip),
    endBand(map, sorted([hi, ...outer.rows.filter((y) => y > hi && y < top), top]), outside, flip),
  ]);
}

function tireGeometry(r, w) {
  const profile = [
    [0.184, -0.46], [r * 0.77, -0.5], [r * 0.91, -0.47], [r * 0.977, -0.38],
    [r, -0.26], [r, -0.178], [r - 0.005, -0.148], [r, -0.116],
    [r, -0.025], [r - 0.005, 0], [r, 0.025],
    [r, 0.116], [r - 0.005, 0.148], [r, 0.178], [r, 0.26],
    [r * 0.977, 0.38], [r * 0.91, 0.47], [r * 0.77, 0.5], [0.184, 0.46],
  ];
  // Keep the tire's clean LatheGeometry profile and add subtle recessed tread grooves (strictly inside radius r, keeping wheelFace spokes cleanly ray-hittable)
  return new THREE.LatheGeometry(profile.map(([radius, t]) => new THREE.Vector2(radius, t * w)), 36)
    .rotateZ(-Math.PI / 2);
}

function inboardTireGeometry(r, extraW) {
  const profile = [
    [0.182, -0.46], [r * 0.76, -0.5], [r * 0.92, -0.48], [r * 0.985, -0.38],
    [r - 0.001, -0.22], [r - 0.004, 0], [r - 0.001, 0.22],
    [r * 0.985, 0.38], [r * 0.92, 0.48], [r * 0.76, 0.5], [0.182, 0.46],
  ];
  return new THREE.LatheGeometry(profile.map(([radius, t]) => new THREE.Vector2(radius, t * extraW)), 28)
    .rotateZ(-Math.PI / 2);
}

function wheelFace(w) {
  // Stepped silver-lip deep-dish alloy rim profile: proud outer bead flange stepping into a sculpted deep dish
  const dish = [
    [0.186, -0.095],
    [0.188, w * 0.24],
    [0.197, w * 0.415],
    [0.198, w * 0.478],
    [0.184, w * 0.488],
    [0.181, w * 0.425],
    [0.168, w * 0.345],
    [0.165, w * 0.235],
    [0.172, -0.095],
  ];
  const parts = [
    new THREE.LatheGeometry(dish.map(([r, x]) => new THREE.Vector2(r, x)), 36).rotateZ(-Math.PI / 2),
    // Recessed deep-dish center bowl + raised King Long center cap
    new THREE.CylinderGeometry(0.072, 0.078, 0.026, 24).rotateZ(-Math.PI / 2).translate(w * 0.295, 0, 0),
    new THREE.CylinderGeometry(0.038, 0.044, 0.036, 20).rotateZ(-Math.PI / 2).translate(w * 0.365, 0, 0),
  ];
  // 10-spoke (5 split twin-spoke) deep-dish alloy pattern canted outward toward the stepped silver lip
  for (let i = 0; i < 5; i++) {
    const baseAngle = i * (Math.PI * 2) / 5;
    for (const spread of [0, 0.34]) {
      const a = baseAngle + spread;
      parts.push(softBox(0.024, 0.126, 0.026, 0.004).rotateZ(0.165)
        .translate(w * 0.365, 0.114, 0).rotateX(a));
    }
  }
  // 5 recessed lug nuts in alloy finish
  for (let i = 0; i < 5; i++) {
    const a = i * (Math.PI * 2) / 5 + Math.PI / 5;
    parts.push(new THREE.CylinderGeometry(0.0095, 0.0105, 0.016, 6)
      .rotateZ(Math.PI / 2).translate(w * 0.382, 0.055 * Math.cos(a), 0.055 * Math.sin(a)));
  }
  return merged(parts);
}

function makeCanvasTexture(width, height, draw) {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  draw(ctx, width, height);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

function makeEmblemTexture() {
  return makeCanvasTexture(256, 160, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h);
    const cx = w / 2, cy = h / 2, rx = w * 0.44, ry = h * 0.41;
    // Outer chrome oval bezel
    const grad = ctx.createLinearGradient(0, cy - ry, 0, cy + ry);
    grad.addColorStop(0, "#ffffff");
    grad.addColorStop(0.42, "#b8c0c8");
    grad.addColorStop(0.55, "#59626a");
    grad.addColorStop(1, "#e5eaee");
    ctx.strokeStyle = grad;
    ctx.lineWidth = 14;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();
    // Stylized King Long chevron-K inside the oval
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(cx - rx * 0.56, cy);
    ctx.lineTo(cx + rx * 0.28, cy - ry * 0.52);
    ctx.lineTo(cx + rx * 0.48, cy - ry * 0.42);
    ctx.lineTo(cx - rx * 0.16, cy);
    ctx.lineTo(cx + rx * 0.52, cy + ry * 0.45);
    ctx.lineTo(cx + rx * 0.26, cy + ry * 0.54);
    ctx.closePath();
    ctx.fill();
    // Inner secondary wing accent
    ctx.beginPath();
    ctx.moveTo(cx - rx * 0.04, cy - ry * 0.05);
    ctx.lineTo(cx + rx * 0.58, cy - ry * 0.12);
    ctx.lineTo(cx + rx * 0.48, cy + ry * 0.09);
    ctx.closePath();
    ctx.fill();
  });
}

function makeWordmarkTexture() {
  return makeCanvasTexture(512, 96, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h);
    const grad = ctx.createLinearGradient(0, 14, 0, h - 14);
    grad.addColorStop(0, "#464d59");
    grad.addColorStop(0.45, "#20242b");
    grad.addColorStop(0.58, "#8e98a6");
    grad.addColorStop(1, "#181b20");
    ctx.fillStyle = grad;
    ctx.font = "italic 900 58px 'Segoe UI', Arial, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("KING LONG", w / 2, h / 2 + 2);
  });
}

function makeModelBadgeTexture() {
  return makeCanvasTexture(256, 72, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#242830";
    ctx.font = "800 34px 'Segoe UI', Arial, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("XMQ6520", w / 2, h / 2 + 1);
  });
}

// [optical U, bottom across, top across, bottom height, top height].
// Reference King Long XMQ6500 / H100 crystal headlamp + wrap-around corner indicator:
// plump strictly-convex quarter-round inner arch, flat horizontal bottom (~0.748 m),
// full-height horizontal outer top (~0.964 m), and side wrap flush with front-door shutline.
const HEADLIGHT_PROFILE = [
  [0.000, 0.520, 0.524, 0.764, 0.806],
  [0.070, 0.536, 0.548, 0.750, 0.854],
  [0.165, 0.572, 0.592, 0.748, 0.900],
  [0.285, 0.640, 0.658, 0.748, 0.938],
  [0.415, 0.726, 0.738, 0.748, 0.958],
  [0.530, 0.814, 0.820, 0.748, 0.964],
  [0.640, 0.896, 0.898, 0.748, 0.964],
  [0.770, 1.000, 1.000, 0.748, 0.964],
  [0.900, 1.132, 1.130, 0.749, 0.963],
  [0.975, 1.188, 1.186, 0.751, 0.959],
  [1.000, 1.202, 1.200, 0.755, 0.953],
];

const CORNER_SPLIT_U = 0.640;
const HEADLIGHT_ARCH_ROWS = HEADLIGHT_PROFILE
  .filter(([, , high]) => high <= 1.001)
  .map(([, , high, , top]) => [high, top]);

function sampleHeadlightPoint(front, side, u, low, high, bottom, top, row, zOffset = 0, xOffset = 0) {
  const across = mix(low, high, row);
  const y = mix(bottom, top, row);
  const fender = Math.min(1, across);
  const point = front(side * fender, y);
  const wrapPast = Math.max(0, across - 1);
  point[0] += side * (xOffset + zOffset * fender ** 4);
  point[2] += zOffset * (1 - 0.82 * fender ** 6) - wrapPast * 1.32;
  return point;
}

function headlightGeometry(front, side, cover) {
  const rows = [0, 0.17, 0.39, 0.62, 0.84, 1];
  const geometry = grid(HEADLIGHT_PROFILE, rows, ([u, low, high, bottom, top], row) => {
    const edgeInset = cover ? (u === 0 ? 0.004 : u === 1 ? -0.004 : 0) : 0;
    const yInset = cover ? mix(0.002, -0.002, row) : 0;
    const dome = cover
      ? 0.006 + 0.005 * Math.sin(Math.PI * u) * Math.sin(Math.PI * row)
      : -0.032 + 0.024 * Math.pow(Math.abs(row - 0.5) * 2, 2.2);
    return sampleHeadlightPoint(
      front, side, u, low + edgeInset, high + edgeInset, bottom + yInset, top + yInset, row, dome,
    );
  }, side < 0);
  if (cover) {
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(
      rows.flatMap((row) => HEADLIGHT_PROFILE.flatMap(([u]) => [u, row])), 2));
  }
  return geometry;
}

function headlightReflectorGeometry(front, side) {
  const mainStops = HEADLIGHT_PROFILE.filter(([u]) => u <= CORNER_SPLIT_U + 0.001);
  const rows = [0.06, 0.24, 0.50, 0.76, 0.92];
  return grid(mainStops, rows, ([u, low, high, bottom, top], row) => {
    const uNorm = clamp(u / CORNER_SPLIT_U, 0, 1);
    const vNorm = clamp((row - 0.06) / 0.86, 0, 1);
    // Rim sits at -12 mm (26 mm ahead of the -38 mm stamped fascia well), curving to -32 mm deep parabolic center
    const dish = Math.sin(Math.PI * uNorm) * Math.sin(Math.PI * vNorm);
    const facet = 0.002 * Math.abs(Math.sin(uNorm * Math.PI * 5)) * dish;
    const zOffset = -0.012 - 0.020 * dish + facet;
    return sampleHeadlightPoint(front, side, u, low + 0.012, high + 0.014, bottom + 0.006, top - 0.008, row, zOffset);
  }, side < 0);
}

function cornerChamberGeometry(front, side, rowLo, rowHi, zOffset) {
  const cornerStops = HEADLIGHT_PROFILE.filter(([u]) => u >= CORNER_SPLIT_U - 0.001);
  const rows = [rowLo, mix(rowLo, rowHi, 0.34), mix(rowLo, rowHi, 0.68), rowHi];
  return grid(cornerStops, rows, ([u, low, high, bottom, top], row) => {
    const uLocal = clamp((u - CORNER_SPLIT_U) / (1 - CORNER_SPLIT_U), 0, 1);
    const flute = 0.002 * Math.sin(uLocal * Math.PI * 6);
    return sampleHeadlightPoint(
      front, side, u, low, high, bottom + 0.004, top - 0.004, row, zOffset + flute, -0.003 * (1 - uLocal * 0.3),
    );
  }, side < 0);
}

function makeHeadlightTexture() {
  return makeCanvasTexture(512, 256, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h);
    ctx.scale(w, h);
    // Crisp clear polycarbonate glass lens: subtle dark perimeter seal, vertical crystal refraction flutes,
    // chrome chamber divider seam at CORNER_SPLIT_U, and high-gloss specular highlight band.
    const gloss = ctx.createLinearGradient(0, 0, 0, 1);
    gloss.addColorStop(0.00, "rgba(245, 250, 255, 0.42)");
    gloss.addColorStop(0.22, "rgba(235, 244, 250, 0.16)");
    gloss.addColorStop(0.52, "rgba(210, 224, 234, 0.08)");
    gloss.addColorStop(0.84, "rgba(235, 243, 248, 0.18)");
    gloss.addColorStop(1.00, "rgba(35, 42, 48, 0.48)");
    ctx.fillStyle = gloss;
    ctx.fillRect(0, 0, 1, 1);

    // Subtle vertical crystal optic flutes across main and corner chambers
    ctx.lineWidth = 0.0035;
    for (let x = 0.06; x < 0.98; x += 0.026) {
      ctx.strokeStyle = x < CORNER_SPLIT_U
        ? "rgba(255, 255, 255, 0.22)"
        : "rgba(255, 255, 255, 0.30)";
      ctx.beginPath();
      ctx.moveTo(x, 0.06);
      ctx.lineTo(x, 0.94);
      ctx.stroke();
    }

    // Crisp vertical chrome/charcoal split bar between main headlamp and corner indicator
    ctx.fillStyle = "rgba(28, 34, 40, 0.72)";
    ctx.fillRect(CORNER_SPLIT_U - 0.008, 0.03, 0.016, 0.94);
    ctx.fillStyle = "rgba(236, 243, 248, 0.78)";
    ctx.fillRect(CORNER_SPLIT_U - 0.003, 0.04, 0.006, 0.92);

    // Crisp dark anthracite perimeter lens bezel for sharp contrast against warm cream bodywork
    ctx.strokeStyle = "rgba(18, 21, 26, 0.92)";
    ctx.lineWidth = 0.052;
    ctx.strokeRect(0.012, 0.016, 0.976, 0.968);
  });
}

export function createKingLongModel(body = {}) {
  const { lengthM, widthM, heightM, wheelbaseM, trackM, wheelRadiusM, wheelWidthM, axleCenterZM } = KING_LONG_MICROBUS;
  const halfLength = lengthM / 2, halfWidth = widthM / 2;
  const frontAxle = axleCenterZM + wheelbaseM / 2, rearAxle = axleCenterZM - wheelbaseM / 2;
  const belt = 1.235, shoulder = heightM - 0.098, sill = 0.36;
  const geometries = new Set(), materials = new Set(), textures = new Set();
  const bodyPanels = [], cutawayParts = [], chaseHidden = [], wheels = [], links = [];
  const ownGeometry = (g) => { geometries.add(g); return g; };
  const ownMaterial = (m, skipCel = false) => {
    if (!skipCel) applyCelMaterial(m, MICROBUS_CEL_OPTIONS);
    materials.add(m);
    return m;
  };
  const ownTexture = (t) => { if (t) textures.add(t); return t; };
  const material = (name, color, options = {}) => ownMaterial(new THREE.MeshStandardMaterial({
    name: `King Long ${name}`, color, roughness: 0.77, shadowSide: THREE.DoubleSide, ...options,
  }));
  const group = (parent, name, pos) => {
    const g = new THREE.Group();
    g.name = name;
    if (pos) g.position.set(...pos);
    parent?.add(g);
    return g;
  };
  const mesh = (geometry, m, parent, name, pos) => {
    const object = new THREE.Mesh(ownGeometry(geometry), m);
    object.name = name;
    if (pos) object.position.set(...pos);
    object.receiveShadow = !m.transparent;
    parent.add(object);
    return object;
  };
  const box = (parent, name, size, pos, m, bevel = 0.008) =>
    mesh(softBox(...size, bevel), m, parent, name, pos);
  const section = (part) => { cutawayParts.push(part); return part; };
  const linkDirection = new THREE.Vector3();
  const between = (part, a, b) => {
    part.position.copy(a).lerp(b, 0.5);
    linkDirection.subVectors(b, a);
    part.scale.y = linkDirection.length();
    part.quaternion.setFromUnitVectors(UP, linkDirection.normalize());
  };
  const unitRod = new THREE.CylinderGeometry(1, 1, 1, 8);
  const rod = (parent, name, radius, m, top, bottom) => {
    const part = mesh(unitRod, m, parent, name);
    part.scale.set(radius, 1, radius);
    if (top) between(part, v(top), v(bottom));
    return part;
  };
  const ENAMEL_WHITE_HEX = 0xf6f4ef;
  const configureBusPaintMaterial = (mat, cacheTag, withLivery = true) => {
    mat.shadowSide = THREE.DoubleSide;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uDriveBusPaintSensorClean = CEL_GLOBAL_UNIFORMS.uCelSensorClean;
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nvarying vec3 vBusLocalPos;")
        .replace("#include <begin_vertex>", "#include <begin_vertex>\nvBusLocalPos = vec3( position );");
      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          "#include <common>\nuniform float uDriveBusPaintSensorClean;\nvarying vec3 vBusLocalPos;",
        )
        .replace(
          "#include <color_fragment>",
          withLivery
            ? /* glsl */ `
          #include <color_fragment>
          if ( uDriveBusPaintSensorClean <= 0.5 ) {
            diffuseColor.rgb *= vec3( 0.80, 0.78, 0.74 );
            float flankX = smoothstep( 0.775, 0.795, abs( vBusLocalPos.x ) );
            float flankZ = smoothstep( -2.05, -2.02, vBusLocalPos.z ) * ( 1.0 - smoothstep( 1.85, 1.88, vBusLocalPos.z ) );
            float tealBand = smoothstep( 0.720, 0.726, vBusLocalPos.y ) * ( 1.0 - smoothstep( 0.830, 0.836, vBusLocalPos.y ) );
            float ochreStripe = smoothstep( 0.842, 0.846, vBusLocalPos.y ) * ( 1.0 - smoothstep( 0.856, 0.860, vBusLocalPos.y ) );
            float liveryScope = flankX * flankZ;
            if ( liveryScope > 0.001 ) {
              vec3 scuff = clamp( diffuseColor.rgb / max( diffuse * 0.78, vec3( 0.05 ) ), 0.18, 1.0 );
              vec3 cairoTealLinear = vec3( 0.0262, 0.2122, 0.1878 ) * scuff;
              vec3 rallyOchreLinear = vec3( 0.8308, 0.3712, 0.0395 ) * scuff;
              diffuseColor.rgb = mix( diffuseColor.rgb, cairoTealLinear, liveryScope * tealBand );
              diffuseColor.rgb = mix( diffuseColor.rgb, rallyOchreLinear, liveryScope * ochreStripe );
            }
          }
          `
            : /* glsl */ `
          #include <color_fragment>
          if ( uDriveBusPaintSensorClean <= 0.5 ) {
            diffuseColor.rgb *= vec3( 0.80, 0.78, 0.74 );
          }
          `,
        )
        .replace(
          "#include <metalnessmap_fragment>",
          /* glsl */ `
          #include <metalnessmap_fragment>
          if ( uDriveBusPaintSensorClean <= 0.5 ) {
            roughnessFactor = 0.40;
            metalnessFactor = 0.06;
          }
          `,
        )
        .replace(
          "#include <normal_fragment_begin>",
          /* glsl */ `
          #include <normal_fragment_begin>
          #ifndef FLAT_SHADED
          if ( uDriveBusPaintSensorClean <= 0.5 ) {
            vec3 busFdx = dFdx( vViewPosition );
            vec3 busFdy = dFdy( vViewPosition );
            vec3 busCross = cross( busFdx, busFdy );
            vec3 busFlatN = dot( busCross, busCross ) > 1e-10 ? normalize( busCross ) : normal;
            if ( dot( busFlatN, normal ) < 0.0 ) busFlatN = -busFlatN;
            normal = normalize( mix( normal, busFlatN, 0.78 ) );
            geometryNormal = normal;
          }
          #endif
          `,
        )
        .replace(
          "#include <lights_physical_fragment>",
          /* glsl */ `
          #include <lights_physical_fragment>
          #ifdef USE_CLEARCOAT
          if ( uDriveBusPaintSensorClean <= 0.5 ) {
            material.clearcoat = 0.12;
            material.clearcoatRoughness = max( material.clearcoatRoughness, 0.36 );
          }
          #endif
          `,
        );
    };
    mat.customProgramCacheKey = () => `drive-bus-faceted-paint-v4:${cacheTag}`;
    return mat;
  };
  const rawPaint = configureBusPaintMaterial(new THREE.MeshPhysicalMaterial({
    name: "King Long solid white enamel", color: ENAMEL_WHITE_HEX, vertexColors: true,
    roughness: 0.32, metalness: 0.06, clearcoat: 0.38, clearcoatRoughness: 0.24, envMapIntensity: 0.30,
    shadowSide: THREE.DoubleSide,
  }), "main", true);
  const paint = ownMaterial(rawPaint);
  const cairoSeed = cairoVehicleSeed(body.phase, body.id ?? "player-king-long");
  const registration = cairoPlateChart("commercial", cairoSeed);
  const visorChart = cairoVehicleSignChart("visor", cairoSeed);
  const decalMaterial = ownMaterial(createCairoDecalMaterial("King Long Cairo enamel and calligraphy"), true);
  const black = material("black molded trim", 0x22262d, { roughness: 0.72, metalness: 0.06 });
  const mudflapMat = material("rubber mudflap", 0x1d2025, { roughness: 0.88, side: THREE.DoubleSide });
  const well = material("wheelhouse liner", 0x171a20, { roughness: 0.92, side: THREE.DoubleSide });
  const seam = material("recessed seams", 0xdad6ce, { roughness: 0.62 });
  const deepCrease = material("deep panel shutline", 0x8c8982, { roughness: 0.76 });
  const chrome = ownMaterial(new THREE.MeshPhysicalMaterial({
    name: "King Long mirror chrome", color: 0xf0f2f5, roughness: 0.12, metalness: 0.92,
    clearcoat: 0.55, clearcoatRoughness: 0.10, envMapIntensity: 1.25, shadowSide: THREE.DoubleSide,
  }));
  const satin = ownMaterial(new THREE.MeshPhysicalMaterial({
    name: "King Long alloy silver", color: 0xd8dde4, roughness: 0.28, metalness: 0.62,
    clearcoat: 0.32, clearcoatRoughness: 0.20, envMapIntensity: 0.95, shadowSide: THREE.DoubleSide,
  }));
  const reflector = ownMaterial(new THREE.MeshPhysicalMaterial({
    name: "King Long lamp reflector", color: 0xfcf6e8, roughness: 0.14, metalness: 0.76,
    clearcoat: 0.72, clearcoatRoughness: 0.10, envMapIntensity: 1.15,
    emissive: 0xffdf9e, emissiveIntensity: 0.18,
  }));
  const amber = material("rear indicator lens", DRIVE_PALETTE.vehicleIndicatorAmber, {
    roughness: 0.24, metalness: 0.14, emissive: 0xd97706, emissiveIntensity: 0.28,
  });
  const rubber = material("road tire", 0x1d2024, { roughness: 0.88, metalness: 0.02 });
  const gearMetal = material("galvanized running gear", 0x1d2026, { metalness: 0.18, roughness: 0.82 });
  const lining = material("cabin headliner", 0xf0ece2);
  const dash = material("dashboard charcoal", 0x24262b, { roughness: 0.78 });
  const upholstery = material("slate seating cloth", 0x3a4a52);
  const inserts = material("weave panels", 0x3d7a74);
  // Unified #DRIVE graphic smoked glazing across windshield, front doors, passenger bays, and rear hatch.
  const glass = (label, color, { opacity = 1, skySheen = true, ...finish } = {}) => {
    const mat = new THREE.MeshPhysicalMaterial({
      name: `King Long ${label}`, color, opacity, transparent: opacity < 1, depthWrite: opacity === 1,
      side: THREE.FrontSide, shadowSide: THREE.DoubleSide, roughness: 0.14, metalness: 0.08,
      clearcoat: 0.24, clearcoatRoughness: 0.18, envMapIntensity: 0.26, ...finish,
    });
    if (skySheen) {
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uCelSensorClean = CEL_GLOBAL_UNIFORMS.uCelSensorClean;
        shader.vertexShader = shader.vertexShader
          .replace("#include <common>", "#include <common>\nvarying vec3 vBusGlassPos;\nvarying vec3 vBusGlassWorldN;")
          .replace(
            "#include <beginnormal_vertex>",
            "#include <beginnormal_vertex>\nvBusGlassWorldN = normalize( mat3( modelMatrix ) * objectNormal );",
          )
          .replace("#include <begin_vertex>", "#include <begin_vertex>\nvBusGlassPos = vec3( position );");
        shader.fragmentShader = shader.fragmentShader
          .replace("#include <common>", "#include <common>\nuniform float uCelSensorClean;\nvarying vec3 vBusGlassPos;\nvarying vec3 vBusGlassWorldN;")
          .replace(
            "vec3 outgoingLight = totalDiffuse + totalSpecular + totalEmissiveRadiance;",
            /* glsl */ `
            vec3 outgoingLight = totalDiffuse + totalSpecular + totalEmissiveRadiance;
            if ( uCelSensorClean <= 0.5 ) {
              vec3 gNorm = normalize( geometry.normal );
              vec3 gView = normalize( geometry.viewDir );
              float gFresnel = pow( clamp( 1.0 - abs( dot( gNorm, gView ) ), 0.0, 1.0 ), 2.2 );
              float gHeight = clamp( ( vBusGlassPos.y - 1.28 ) / 0.60, 0.0, 1.0 );
              float upFacing = clamp( vBusGlassWorldN.y, 0.0, 1.0 );
              float sunLit = clamp( dot( totalDiffuse + totalSpecular, vec3( 0.3333 ) ) * 2.1, 0.0, 1.0 );
              float skyExposure = clamp( 0.38 + 0.62 * max( upFacing, sunLit * 0.85 ), 0.38, 1.0 );
              vec3 obsidianSlate = vec3( 0.006, 0.014, 0.026 );
              vec3 skyHorizon = vec3( 0.092, 0.155, 0.245 );
              vec3 skyZenith = vec3( 0.048, 0.112, 0.210 );
              vec3 skyTint = mix( skyHorizon, skyZenith, smoothstep( 0.06, 0.94, gHeight ) );
              float diagCoord = vBusGlassPos.x * 0.72 + vBusGlassPos.y * 1.12 - vBusGlassPos.z * 0.24;
              float primarySlash = 1.0 - smoothstep( 0.12, 0.22, abs( diagCoord - 1.72 ) );
              float secondarySlash = ( 1.0 - smoothstep( 0.04, 0.10, abs( diagCoord - 2.08 ) ) ) * 0.52;
              float sheenGate = ( 0.36 + 0.64 * sunLit ) * mix( 0.62, 1.0, upFacing );
              vec3 slashTint = mix( vec3( 0.56, 0.62, 0.70 ), vec3( 0.78, 0.76, 0.72 ), gHeight );
              float crownGlint = smoothstep( 0.68, 0.98, gHeight ) * 0.06 * skyExposure;
              outgoingLight = mix( obsidianSlate, skyTint, clamp( ( 0.11 + 0.46 * gFresnel ) * skyExposure, 0.0, 0.56 ) )
                + slashTint * ( ( primarySlash + secondarySlash ) * 0.21 * sheenGate )
                + vec3( 0.72, 0.80, 0.90 ) * crownGlint + totalSpecular * 0.38;
              diffuseColor.a = max( diffuseColor.a, 0.92 );
            }
            `,
          );
      };
      mat.customProgramCacheKey = () => `drive-bus-glass-v4:${label}`;
    }
    return ownMaterial(mat, true);
  };
  const windshield = glass("smoke windshield", 0x0d1622, { opacity: 0.84, skySheen: true });
  const frontSideGlass = glass("smoke front side glass", 0x0d1622, { opacity: 0.86, skySheen: true });
  const privacyGlass = glass("passenger privacy glass", 0x0d1622, { skySheen: true });
  const hatchGlass = glass("dark hatch glass", 0x0d1622, {
    roughness: 0.18, specularIntensity: 0.34, envMapIntensity: 0.26, skySheen: true,
  });
  const root = group(null, "player-vehicle");
  const chassis = group(root, "player-chassis");
  const shell = section(group(chassis, "king-long-shell"));
  const capturePose = (target, meshes = [target], isCutaway = false) => ({
    target,
    meshes,
    cutaway: isCutaway,
    pristinePos: target.position.clone(),
    pristineRot: target.rotation.clone(),
    pristineScale: target.scale.clone(),
  });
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
        clamp(cu + du * t, -0.92, 0.92),
        clamp(cv + dv * t, 0.06, 0.94),
      ];
      for (let i = 0; i < rays; i++) {
        const [du, dv] = dirs[i];
        let prev = [cu, cv];
        for (let r = 1; r <= rings; r++) {
          const t = r / rings;
          const jag = r < rings ? Math.sin(i * 3.1 + r * 2.3) * 0.025 : 0;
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
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    return g;
  }

  function panel(name, geometry, m = paint, deform = false, parent = shell) {
    if (deform || m === paint) {
      const count = geometry.attributes.position.count;
      geometry.setAttribute("color", new THREE.Float32BufferAttribute(new Float32Array(count * 3).fill(1), 3));
    }
    const part = mesh(geometry, m, parent, name);
    part.castShadow = m === paint || m === well || m === black || m === privacyGlass || m === hatchGlass || (deform && m.vertexColors);
    if (deform) {
      const { position, normal } = geometry.attributes;
      const mobility = Float32Array.from({ length: position.count },
        (_, i) => clamp((belt - position.getY(i)) / 0.23, 0, 1));
      bodyPanels.push({ part, pristine: position.array.slice(), normals: normal.array.slice(), mobility });
    }
    return part;
  }

  // Lower-body cross sections: [height, half-width, setback from the bumper datum, corner wrap].
  // Front contour matches the real King Long cab-over nose: squared-off full-width lower bumper with
  // crisp flat lower chin lip, proud rub-strip crown at y=0.660, 3.6 cm step-in shelf to the vertical
  // grille/headlight fascia (0.748..0.966), and a continuous unbroken cab-over service hood sweep to the cowl.
  const frontRows = [
    [sill, 0.836, 0.022, 0.118],
    [0.382, 0.842, 0.010, 0.124],
    [0.432, 0.844, 0.018, 0.128],
    [0.495, 0.847, 0.012, 0.132],
    [0.598, halfWidth, 0.005, 0.134],
    [0.660, halfWidth, 0.000, 0.135],
    [0.684, halfWidth, 0.004, 0.132],
    [0.716, halfWidth - 0.002, 0.036, 0.120],
    [0.748, halfWidth - 0.003, 0.042, 0.117],
    [0.858, halfWidth - 0.005, 0.059, 0.114],
    [0.966, halfWidth - 0.008, 0.082, 0.111],
    [1.062, halfWidth - 0.012, 0.134, 0.108],
    [1.150, halfWidth - 0.016, 0.185, 0.106],
    [belt, halfWidth - 0.019, 0.235, 0.105],
  ];
  // Preserve exact rear & mid-body cross sections so rear tailgate, arches, and replays remain unchanged.
  const rearRows = [
    [sill, halfWidth - 0.086, 0.075, 0.11], [0.405, halfWidth - 0.041, 0.025, 0.126],
    [0.485, halfWidth - 0.015, 0, 0.131], [0.556, halfWidth - 0.004, 0, 0.132],
    [0.650, halfWidth, 0.012, 0.127], [0.700, halfWidth, 0.027, 0.121],
    [0.840, halfWidth, 0.034, 0.118], [0.995, halfWidth, 0.041, 0.116],
    [1.085, halfWidth - 0.006, 0.045, 0.11], [1.155, halfWidth - 0.011, 0.053, 0.11],
    [belt, halfWidth - 0.019, 0.067, 0.11],
  ];
  const widths = [...rearRows, [shoulder, halfWidth - 0.098]];
  const frontWidths = [...frontRows, [shoulder, halfWidth - 0.098]];
  const widthAt = (y) => interpolate(widths, y, 1);
  const frontWidthAt = (y) => interpolate(frontWidths, y, 1);
  const end = (rear) => {
    const rows = rear ? rearRows : frontRows, sign = rear ? -1 : 1;
    const wFn = rear ? widthAt : frontWidthAt;
    return (u, y, lift = 0) => {
      const t = clamp((y - belt) / (shoulder - belt), 0, 1);
      const setback = t ? mix(rows.at(-1)[2], rear ? 0.158 : 0.78, t) : interpolate(rows, y, 2);
      const wrap = t ? rows.at(-1)[3] : interpolate(rows, y, 3);
      const au = Math.abs(u);
      const plan = rear ? au ** 5 : (0.26 * au * au + 0.74 * au ** 5);
      return [u * wFn(y), y, sign * (halfLength - setback - wrap * plan + lift)];
    };
  };
  const front = end(false), rear = end(true);
  const yStops = rearRows.map(([y]) => y);
  const frontYStops = frontRows.map(([y]) => y);
  const full = () => [-1, 1];
  const plateWell = panelShape(0, 0.909, 0.835, 0.262, 0.073, 0.045);
  const plateInset = (across, y) => smoothstep(plateWell.limits(y)[1] - across, 0, 0.082) *
    smoothstep(y, plateWell.lo, 0.819) * (1 - smoothstep(y, 1.008, plateWell.hi));
  const hatchShoulder = y => smoothstep(y, 0.704, 0.766) * (1 - smoothstep(y, 0.797, 0.819));
  const rearSkin = (u, y, lift = 0) => {
    const across = Math.abs(u);
    const sideBlend = 1 - smoothstep(across, 0.82, 1);
    const lowerHatch = 0.032 * smoothstep(y, 0.552, 0.601) * (1 - smoothstep(y, 0.78, 0.826)) +
      0.016 * hatchShoulder(y);
    return rear(u, y, lift - lowerHatch * sideBlend - 0.057 * plateInset(across, y));
  };
  function patch(name, map, flip, label, m, lift = 0.004, deform = true, parent = shell) {
    const s = panelShape(...label);
    return panel(name, endBand((u, y) => map(u, y, lift), s.rows, s.limits, flip), m, deform, parent);
  }
  function cairoDecal(name, chart, map, halfU, low, high, lift, flip = false, parent = shell) {
    const left = flip ? halfU : -halfU, right = -left;
    const corners = [map(left, low, lift), map(right, low, lift), map(right, high, lift), map(left, high, lift)];
    return mesh(createCairoDecalGeometry(chart, corners, decalMaterial), decalMaterial, parent, name);
  }

  // Dense front column & row stops so stamped headlamp wells, grille socket, and 2-row bumper intake stay crisp and watertight.
  const frontColumns = sorted([
    ...ACROSS,
    ...[-1, 1].flatMap((s) => [
      0.145, 0.165, 0.265, 0.405, 0.445, 0.475, 0.505, 0.525, 0.545, 0.575,
      0.615, 0.655, 0.685, 0.735, 0.785, 0.825, 0.855, 0.905, 0.965,
    ].map((u) => s * u)),
  ]);
  const frontSplitY = 0.716;
  const headlampTopArch = (au) => au <= HEADLIGHT_ARCH_ROWS[0][0]
    ? HEADLIGHT_ARCH_ROWS[0][1]
    : interpolate(HEADLIGHT_ARCH_ROWS, au, 1);
  const frontFasciaSkin = (u, y, lift = 0) => {
    const au = Math.abs(u);
    const gHalf = mix(0.455, 0.505, clamp((y - 0.748) / 0.216, 0, 1));
    const grilleWell = (1 - smoothstep(au, gHalf - 0.025, gHalf + 0.010)) *
      smoothstep(y, 0.748, 0.768) * (1 - smoothstep(y, 0.942, 0.962));
    const hlTop = headlampTopArch(au);
    const hlWell = smoothstep(au, 0.520, 0.546) * (1 - smoothstep(au, 0.968, 0.998)) *
      smoothstep(y, 0.748, 0.760) * (1 - smoothstep(y, hlTop - 0.014, hlTop + 0.002));
    return front(u, y, lift - 0.028 * grilleWell - 0.038 * hlWell);
  };
  const frontBumperSkin = (u, y, lift = 0) => {
    const au = Math.abs(u);
    const intakeHalf = mix(0.515, 0.575, clamp((y - 0.472) / 0.124, 0, 1));
    // Upper slot band (y > 0.538) spans continuously across u=0; lower band frames the hanging center plate pad
    const centerPadMask = y < 0.538 ? smoothstep(au, 0.138, 0.158) : 1;
    const intakeWell = centerPadMask * (1 - smoothstep(au, intakeHalf - 0.022, intakeHalf + 0.012)) *
      smoothstep(y, 0.470, 0.486) * (1 - smoothstep(y, 0.582, 0.596));
    const fogWell = smoothstep(au, 0.665, 0.684) * (1 - smoothstep(au, 0.806, 0.825)) *
      smoothstep(y, 0.510, 0.522) * (1 - smoothstep(y, 0.578, 0.590));
    // Subtle sculpted lower chin spoiler lip tapering to 0 at |u|=1 so the side seam stays 100% watertight
    const sideFade = 1 - smoothstep(au, 0.90, 1.0);
    const chinLip = 0.006 * sideFade * smoothstep(y, 0.360, 0.378) * (1 - smoothstep(y, 0.394, 0.412));
    const pt = front(u, y, lift - 0.028 * intakeWell - 0.022 * fogWell + chinLip);
    pt[1] += 0.010 * sideFade * (1 - smoothstep(y, sill, 0.420)) * smoothstep(au, 0.72, 0.90);
    return pt;
  };
  const bumperRows = sorted([
    ...frontYStops.filter((y) => y <= frontSplitY),
    0.466, 0.482, 0.506, 0.520, 0.550, 0.578, 0.598, 0.638, 0.682, frontSplitY,
  ]);
  const fasciaRows = sorted([
    frontSplitY,
    ...frontYStops.filter((y) => y > frontSplitY),
    0.734, 0.748, 0.764, 0.798, 0.832, 0.885, 0.922, 0.946, 0.964, 0.985,
  ]);

  const frontBumperGroup = group(shell, "king-long-front-bumper-group");
  const frontBumperMesh = panel("king-long-front-bumper", grid(frontColumns, bumperRows, frontBumperSkin, false), paint, true, frontBumperGroup);
  panel("king-long-front-fascia", grid(frontColumns, fasciaRows, frontFasciaSkin, false), paint, true);
  const frontBumperStripMesh = patch("king-long-front-bumper-strip", front, false, [0, 0.660, 2, 0.044, 0.004, 0.010], black, 0.005, true, frontBumperGroup);

  // Both panels sample the same boundary so the stamped hatch stays closed against the bumper.
  const rearColumns = sorted([...ACROSS, ...[-1, 1].flatMap(side =>
    [0.27, 0.315, 0.35, 0.38, 0.41, 0.44, 0.53, 0.73, 0.805, 0.86, 0.89, 0.96].map(u => side * u))]);
  const bumperJoint = 0.575;
  const hatchRows = sorted([bumperJoint, ...yStops.filter(y => y > bumperJoint),
    0.578, 0.601, 0.62, 0.704, 0.74, 0.766, 0.78, 0.797, 0.81, 0.819, 0.826,
    0.963, 1.008, 1.027, ...plateWell.rows]);
  const rearBumperGroup = group(shell, "king-long-rear-bumper-group");
  const rearBumperMesh = panel("king-long-rear-bumper", grid(rearColumns, [...yStops.filter(y => y < bumperJoint), bumperJoint],
    (u, y) => {
      const point = rearSkin(u, y);
      point[1] += 0.044 * (1 - smoothstep(y, sill, 0.485)) * (1 - smoothstep(Math.abs(u), 0.84, 1));
      return point;
    }, true), paint, true, rearBumperGroup);
  const hatch = grid(rearColumns, hatchRows, rearSkin, true);
  const hatchV = y => (y - bumperJoint) / (belt - bumperJoint);
  hatch.setAttribute("uv", new THREE.Float32BufferAttribute(hatchRows.flatMap(y =>
    rearColumns.flatMap(u => [(u + 1) / 2, hatchV(y)])), 2));
  // Bake just the skylight blocked by the plate well's upper lip, independently of damage colors.
  const aoSize = 64;
  const aoValues = new Uint8Array(aoSize ** 2 * 4);
  for (let index = 0; index < aoSize ** 2; index++) {
    const u = (index % aoSize + 0.5) / aoSize * 2 - 1;
    const y = mix(bumperJoint, belt, (Math.floor(index / aoSize) + 0.5) / aoSize);
    const inset = plateInset(Math.abs(u), y);
    const shoulderShade = 0.17 * hatchShoulder(y) * (1 - smoothstep(Math.abs(u), 0.75, 0.88));
    const value = Math.round(255 * (1 - inset * mix(0.12, 0.49, smoothstep(y, 0.862, 1.008)) - shoulderShade));
    aoValues.set([value, value, value, 255], index * 4);
  }
  const hatchAO = ownTexture(new THREE.DataTexture(aoValues, aoSize, aoSize));
  hatchAO.magFilter = hatchAO.minFilter = THREE.LinearFilter;
  hatchAO.needsUpdate = true;
  const clonedHatchPaint = new THREE.MeshPhysicalMaterial({
    name: "King Long hatch white enamel", color: ENAMEL_WHITE_HEX, vertexColors: true,
    roughness: 0.32, metalness: 0.06, clearcoat: 0.38, clearcoatRoughness: 0.24, envMapIntensity: 0.30,
    aoMap: hatchAO, shadowSide: THREE.DoubleSide,
  });
  configureBusPaintMaterial(clonedHatchPaint, "hatch", false);
  const hatchPaint = ownMaterial(clonedHatchPaint);
  panel("king-long-rear-fascia", hatch, hatchPaint, true);

  function endGlass(name, map, flip, outer, inner, glassMaterial) {
    panel(`king-long-${name}-white-frame`, windowFrame(map, outer, outer, flip, belt, shoulder, true));
    panel(`king-long-${name}-gasket`, windowFrame((u, y) => map(u, y, 0.002),
      outer, inner, flip), black);
    panel(`king-long-${name}`, endBand((u, y) => map(u, y, 0.003),
      inner.rows, inner.limits, flip), glassMaterial);
  }
  endGlass("windshield", front, false,
    panelShape(0, 1.588, 1.922, 0.660, 0.108, 0.056),
    panelShape(0, 1.591, 1.874, 0.630, 0.104, 0.046), windshield);
  cairoDecal("king-long-arabic-sun-visor", visorChart, front, .447, 1.838, 1.901, .015);
  function taperedHatchWindow(...dimensions) {
    const shape = panelShape(...dimensions);
    return { ...shape, limits: y => shape.limits(y).map(u => u * mix(1, 0.94, (y - shape.lo) / (shape.hi - shape.lo))) };
  }
  endGlass("hatch-glass", rear, true,
    taperedHatchWindow(0, 1.6165, 1.821, 0.605, 0.117, 0.102),
    taperedHatchWindow(0, 1.616, 1.773, 0.58, 0.106, 0.091), hatchGlass);

  const windshieldCrackMat = ownMaterial(new THREE.LineBasicMaterial({
    name: "King Long windshield cracks", color: 0xe6ecf2, transparent: true, opacity: 0.84, depthWrite: false,
  }), true);
  const windshieldCracks = new THREE.LineSegments(
    ownGeometry(spiderwebCrackGeometry(
      (u, t) => front(u * 0.86, mix(1.30, 1.85, t), 0.006),
      [
        { u: -0.32, v: 0.45, rays: 10, rings: 3, scaleU: 0.56, scaleV: 0.44, phase: 0.18 },
        { u: 0.35, v: 0.55, rays: 7, rings: 2, scaleU: 0.40, scaleV: 0.34, phase: 0.92 },
      ],
    )),
    windshieldCrackMat,
  );
  windshieldCracks.name = "king-long-windshield-cracks";
  windshieldCracks.visible = false;
  shell.add(windshieldCracks);

  const hatchCrackMat = ownMaterial(new THREE.LineBasicMaterial({
    name: "King Long hatch cracks", color: 0xe6ecf2, transparent: true, opacity: 0.84, depthWrite: false,
  }), true);
  const hatchCracks = new THREE.LineSegments(
    ownGeometry(spiderwebCrackGeometry(
      (u, t) => rear(u * 0.82, mix(1.35, 1.88, t), 0.006),
      [{ u: 0.14, v: 0.48, rays: 9, rings: 3, scaleU: 0.60, scaleV: 0.44, phase: 0.40 }],
    )),
    hatchCrackMat,
  );
  hatchCracks.name = "king-long-hatch-cracks";
  hatchCracks.visible = false;
  shell.add(hatchCracks);

  const roofSteps = [0, 0.008, 0.022, 0.044, 0.072, 0.14, 0.5, 0.86, 0.928, 0.956, 0.978, 0.992, 1];
  const roof = (u, t, inside = false) => {
    const rise = Math.sqrt(1 - (1 - Math.min(1, t / 0.072, (1 - t) / 0.072)) ** 2);
    return [u * widthAt(shoulder), shoulder + (heightM - shoulder) * rise *
      (1 - Math.abs(u) ** 5) - (inside ? 0.022 : 0),
    mix(rear(u, shoulder)[2], front(u, shoulder)[2], t)];
  };
  panel("king-long-rounded-white-roof", grid(ACROSS, roofSteps, (u, t) => roof(u, t), true));
  mesh(grid(ACROSS, roofSteps, (u, t) => roof(u * 0.985, t, true)),
    lining, shell, "king-long-interior-headliner");
  const rack = group(shell, "king-long-rooftop-luggage-rack");
  const rackHeight = heightM + 0.078, rackX = 0.575;
  for (const side of [-1, 1]) {
    const label = side < 0 ? "left" : "right", x = side * rackX;
    rod(rack, `king-long-rack-${label}-rail`, 0.018, satin,
      [x, rackHeight, -1.54], [x, rackHeight, 1.03]).castShadow = true;
    for (const [i, z] of [-1.43, .94].entries()) {
      box(rack, `king-long-rack-${label}-foot-${i}`, [0.058, 0.104, 0.072],
        [x, rackHeight - 0.055, z], dash, 0.009).castShadow = true;
    }
  }
  for (const [i, z] of [-1.43, -.70, .13, .94].entries()) {
    rod(rack, `king-long-rack-crossbar-${i}`, 0.016, satin,
      [-rackX, rackHeight + 0.012, z], [rackX, rackHeight + 0.012, z]).castShadow = true;
  }

  const archProfile = [
    { z: rearAxle, r: wheelRadiusM + 0.046 },
    { z: frontAxle, r: wheelRadiusM + 0.054 },
  ];
  const archY = (z, c, r) => wheelRadiusM + Math.sqrt(Math.max(0, r * r - (z - c) ** 2));
  const lowerY = (z) => Math.max(sill, ...archProfile.map(({ z: c, r }) => archY(z, c, r)));
  const archSamples = (z, r) => {
    const a = Math.acos((sill - wheelRadiusM) / r);
    return Array.from({ length: 19 }, (_, i) => z + r * Math.sin(mix(-a, a, i / 18)));
  };
  const sideStops = sorted([-2.135, -1.78, -0.580, -0.55, -0.25, 0.1, 0.42, 0.69, 0.73,
    0.81, 1.01, 1.975, 2.025, 2.09, 2.18, ...archProfile.flatMap(({ z, r }) => archSamples(z, r))]);
  function sideMap(side, z, y, lift = 0) {
    const frontWing = smoothstep(z, 1.98, 2.09);
    const hw = mix(widthAt(y), frontWidthAt(y), frontWing);
    return [side * (hw + lift), y, z];
  }

  const mirrorRecords = {};
  for (const side of [-1, 1]) {
    const label = side < 0 ? "left" : "right", flip = side > 0;
    const map = (z, y, lift) => sideMap(side, z, y, lift);
    panel(`king-long-${label}-sill-and-arches`, grid(
      [-3, ...sideStops, 3], frontYStops,
      (nominalZ, row) => {
        const y = Math.max(row, lowerY(nominalZ));
        if (nominalZ === -3) return [side * widthAt(y), y, rear(1, y)[2]];
        if (nominalZ === 3) return [side * frontWidthAt(y), y, front(1, y)[2]];
        return map(nominalZ, y);
      }, flip), paint, true);
    const archReturns = archProfile.map(({ z, r }) => grid(archSamples(z, r), [0, 1], (u, t) => {
      const y = archY(u, z, r);
      return [side * mix(widthAt(y), 0.45, t), y + 0.008 * t, u];
    }, flip));
    const innerAprons = archProfile.map(({ z, r }) => grid(archSamples(z, r), [0, 1], (u, t) => {
      const topY = archY(u, z, r) + 0.008;
      return [side * 0.45, mix(0.22, topY, t), u];
    }, flip));
    const axleBackings = archProfile.map(({ z }) =>
      softBox(0.024, 0.42, 0.78, 0.004).translate(side * 0.46, 0.44, z));
    // Dark front lower air-deflector valence behind front bumper closing wheel-to-bumper underbody gap
    const frontValence = softBox(0.28, 0.16, 0.34, 0.004).translate(side * 0.56, 0.31, frontAxle + 0.50);
    panel(`king-long-${label}-wheelhouse-returns`, merged([...archReturns, ...innerAprons, ...axleBackings, frontValence]), well, true);

    const outline = [[rear(1, belt)[2], belt], [front(1, belt)[2], belt],
      [front(1, shoulder)[2], shoulder], [rear(1, shoulder)[2], shoulder]];
    const openings = [
      ["front-door", [[0.729, 1.303], [1.941, 1.263], [1.930, 1.338], [1.523, 1.862],
        [0.729, 1.862]], frontSideGlass],
      ["middle-passenger", [[-0.795, 1.345], [0.665, 1.345], [0.665, 1.862],
        [-0.795, 1.862]], privacyGlass],
      ["rear-passenger", [[-2.084, 1.345], [-0.852, 1.345], [-0.852, 1.862],
        [-2.034, 1.862]], privacyGlass],
    ].map(([name, p, m]) => {
      const [x, y] = [0, 1].map((d) => p.reduce((sum, a) => sum + a[d], 0) / p.length);
      return { name, m, outer: soften(p, 0.055),
        inner: soften(p.map(([z, h]) => [mix(z, x, 0.021), mix(h, y, 0.054)]), 0.047) };
    });
    panel(`king-long-${label}-pillars`, polygon(outline, openings.map((s) => s.outer), map, flip));
    for (const opening of openings) {
      panel(`king-long-${label}-${opening.name}-gasket`,
        polygon(opening.outer, [opening.inner], (z, y) => map(z, y, 0.002), flip), black);
      panel(`king-long-${label}-${opening.name}-glass`,
        polygon(opening.inner, [], (z, y) => map(z, y, 0.0035), flip), opening.m);
    }
    const sideLine = (p, width, lift) => stroke(p, width, (z, y) => map(z, y, lift), flip);
    // Subtle sculpted side swage / character crease along the waist (soft shadow line, matching Ref 1 & 3)
    panel(`king-long-${label}-character-lines`, merged([
      sideLine([[-2.16, 0.965], [1.96, 0.965]], 0.0045, 0.0012),
      sideLine([[-2.16, 0.695], [1.98, 0.695]], 0.005, 0.0012),
    ]), seam, true);
    // Vertical sliding-window dividers inside the middle and rear passenger bays (Ref 1 & 3)
    panel(`king-long-${label}-window-mullions`, merged([
      sideLine([[-0.06, 1.355], [-0.06, 1.852]], 0.016, 0.0055),
      sideLine([[-1.46, 1.355], [-1.46, 1.852]], 0.016, 0.0055),
    ]), black, false);
    // Crisp black front bumper corner wrap & lower step-pad groove ahead of front wheel arch (Ref 1)
    const molding = [
      sideLine([[1.965, 0.660], [front(1, 0.660)[2], 0.660]], 0.044, 0.005),
      sideLine([[1.985, 0.408], [front(1, 0.408)[2] - 0.015, 0.408]], 0.018, 0.004),
    ];
    panel(`king-long-${label}-slender-rubbing-strips`, merged(molding), black, true);
    // Sculpted 3D matte-black molded wheel-arch fender flares framing the wider radial tires tightly
    const archBrows = archProfile.map(({ z, r }) => {
      const a = Math.acos((sill + 0.004 - wheelRadiusM) / r);
      const cols = Array.from({ length: 17 }, (_, i) => mix(-a, a, i / 16));
      const profileRing = [
        [r - 0.002, -0.022],
        [r, 0.004],
        [r + 0.017, 0.014],
        [r + 0.034, 0.002],
      ];
      return grid(cols, [0, 1, 2, 3], (ang, stepIdx) => {
        const [rad, lift] = profileRing[stepIdx];
        const zz = z + rad * Math.sin(ang);
        const yy = Math.max(sill, wheelRadiusM + rad * Math.cos(ang));
        return map(zz, yy, lift);
      }, flip);
    });
    panel(`king-long-${label}-arch-brows`, merged(archBrows), black, true);
    panel(`king-long-${label}-front-door-shutline`, sideLine([
      [0.695, 1.246], [0.695, 0.506], [0.729, 0.438], [1.115, 0.438],
      [1.131, 0.54], [1.195, 0.686], [1.366, 0.748], [1.62, 0.748], [1.968, 0.748],
      [1.968, 0.964], [1.974, 1.214],
    ], 0.0045, 0.0014), deepCrease, true);
    if (side > 0) {
      panel("king-long-sliding-door-shutline", sideLine([
        [0.681, 1.328], [0.681, 1.06], [0.681, 0.478], [0.642, 0.431], [-0.543, 0.431],
        [-0.575, 0.467], [-0.575, 0.578], [-0.78, 0.753], [-0.812, 0.991], [-0.822, 1.329],
      ], 0.0045, 0.0014), deepCrease, true);
      // Iconic bold black horizontal sliding-door track along the right rear quarter (Ref 1)
      panel("king-long-right-sliding-track", sideLine(
        [[-2.07, 1.085], [-0.84, 1.085]], 0.044, 0.006), black, true);
      panel("king-long-sliding-door-guide-channel", sideLine(
        [[-2.05, 1.085], [-0.85, 1.085]], 0.015, 0.008), deepCrease, true);
      panel("king-long-sliding-door-guide-lip", sideLine(
        [[-2.04, 1.075], [-0.88, 1.075]], 0.005, 0.010), satin, true);
      // Small black square B-pillar latch / fuel-cap trim detail behind the front right door (Ref 1)
      box(shell, "king-long-right-pillar-vent", [0.014, 0.078, 0.068],
        map(0.76, 1.085, 0.003), black, 0.004);
    }
    // Front door horizontal handle + vertical sliding-door grab handle on right side (Ref 1)
    const handles = [softBox(0.02, 0.036, 0.146, 0.007).translate(...map(0.864, 1.181, 0.005))];
    if (side > 0) {
      handles.push(softBox(0.022, 0.145, 0.046, 0.008).translate(...map(0.522, 1.181, 0.005)));
    }
    panel(`king-long-${label}-door-handles`, merged(handles), black);
    // Sleek horizontal teardrop chrome wing mirrors tilted slightly skyward from A-pillar corner sails (Ref 1 & 2)
    const mirrorOrigin = [side * 0.814, 1.328, 1.906];
    const mirror = group(shell, `king-long-${label}-mirror`, mirrorOrigin);
    const mirrorBase = box(mirror, `king-long-${label}-mirror-base`, [0.036, 0.104, 0.100],
      [0, 0.004, -0.006], black, 0.010);
    mirrorBase.castShadow = true;
    const stalk = rod(mirror, `king-long-${label}-mirror-stalk`, 0.018, black,
      [side * 0.812 - mirrorOrigin[0], 1.332 - mirrorOrigin[1], 1.904 - mirrorOrigin[2]],
      [side * 0.938 - mirrorOrigin[0], 1.378 - mirrorOrigin[1], 1.882 - mirrorOrigin[2]]);
    stalk.castShadow = true;
    const mirrorShellShape = new THREE.Shape();
    mirrorShellShape.moveTo(-0.086 * side, -0.044);
    mirrorShellShape.lineTo(0.072 * side, -0.038);
    mirrorShellShape.quadraticCurveTo(0.098 * side, -0.030, 0.096 * side, 0.014);
    mirrorShellShape.quadraticCurveTo(0.090 * side, 0.048, 0.036 * side, 0.050);
    mirrorShellShape.lineTo(-0.074 * side, 0.046);
    mirrorShellShape.quadraticCurveTo(-0.090 * side, 0.038, -0.086 * side, -0.044);
    const mirrorCapGeo = new THREE.ExtrudeGeometry(mirrorShellShape, {
      depth: 0.054, bevelThickness: 0.018, bevelSize: 0.014, bevelSegments: 3, curveSegments: 10,
    }).translate(0, 0, -0.027);
    if (side < 0) {
      const idx = mirrorCapGeo.index;
      if (idx) {
        const arr = idx.array;
        for (let k = 0; k < arr.length; k += 3) {
          const tmp = arr[k + 1]; arr[k + 1] = arr[k + 2]; arr[k + 2] = tmp;
        }
      }
      mirrorCapGeo.computeVertexNormals();
    }
    const housing = mesh(mirrorCapGeo, chrome, mirror, `king-long-${label}-mirror-housing`,
      [side * 0.956 - mirrorOrigin[0], 1.394 - mirrorOrigin[1], 1.874 - mirrorOrigin[2]]);
    housing.rotation.x = -0.13;
    housing.castShadow = true;
    // Lower black bezel trim on mirror housing + rear reflective glass
    const mirrorBezel = box(mirror, `king-long-${label}-mirror-bezel`, [0.168, 0.026, 0.062],
      [side * 0.956 - mirrorOrigin[0], 1.352 - mirrorOrigin[1], 1.874 - mirrorOrigin[2]], black, 0.008);
    const mirrorGlass = box(mirror, `king-long-${label}-mirror-glass`, [0.152, 0.078, 0.008],
      [side * 0.956 - mirrorOrigin[0], 1.394 - mirrorOrigin[1], 1.838 - mirrorOrigin[2]], reflector, 0.002);
    mirrorRecords[label] = capturePose(mirror, [mirror, mirrorBase, stalk, housing, mirrorBezel, mirrorGlass]);
  }

  // Service-hood shutline framing the cab-over maintenance hood above the grille and down the slim nose bridges (Ref 1 & 2)
  const hoodShutlineParts = [-1, 1].map((side) => stroke([
    [side * 0.625, belt - 0.003],
    [side * 0.538, 0.972],
    [side * 0.506, 0.718],
  ], 0.005, (u, y) => front(u, y, 0.0025), false));
  hoodShutlineParts.push(stroke([
    [-0.538, 0.972], [0, 0.974], [0.538, 0.972],
  ], 0.0045, (u, y) => front(u, y, 0.0025), false));
  panel("king-long-hood-shutline", merged(hoodShutlineParts), deepCrease, true);

  // Authentic curved-bottom trapezoidal chrome-rimmed 4-slot dark grille (y = 0.746 .. 0.964, height = 0.218 m, Ref 1 & 2)
  const grilleOuter = panelShape(0, 0.858, 0.988, 0.214, 0.078, 0.048);
  const grilleInner = panelShape(0, 0.853, 0.914, 0.168, 0.062, 0.036);
  const grilleFace = (u, y, lift) => {
    const t = clamp((y - grilleOuter.lo) / (grilleOuter.hi - grilleOuter.lo), 0, 1);
    const smile = -0.006 * (1 - t) * (1 - Math.min(1, (2 * u) ** 2));
    return front(u * mix(0.90, 1.03, t), y + smile, lift);
  };
  const grilleGroup = group(shell, "king-long-grille-group");
  const grilleSurroundMesh = panel("king-long-grille-chrome-surround",
    windowFrame((u, y) => grilleFace(u, y, 0.006), grilleOuter, grilleInner, false), chrome, true, grilleGroup);
  const slimGrilleMesh = patch("king-long-slim-black-grille", grilleFace, false,
    [0, 0.853, 0.922, 0.174, 0.058, 0.034], black, -0.018, true, grilleGroup);
  // 3 horizontal louvers with crisp silver-chrome leading edges dividing the dark grille into 4 distinct slots (Ref 1 & 2)
  const grilleSlatBacking = [0.806, 0.850, 0.894].map((y) => {
    const bodyBar = panelShape(0, y - 0.002, 0.890, 0.014, 0.026, 0.003);
    return endBand((u, yy) => grilleFace(u, yy, -0.005), bodyBar.rows, bodyBar.limits, false);
  });
  const grilleSlatBright = [0.808, 0.852, 0.896].map((y) => {
    const bevelEdge = panelShape(0, y, 0.886, 0.0065, 0.024, 0.002);
    return endBand((u, yy) => grilleFace(u, yy, 0.001), bevelEdge.rows, bevelEdge.limits, false);
  });
  const grilleSlatsMesh = panel("king-long-satin-grille-slats", merged(grilleSlatBright), satin, true, grilleGroup);
  const grilleRibs = [
    ...grilleSlatBacking,
    ...[-0.30, -0.15, 0, 0.15, 0.30].map((u) => {
      const shape = panelShape(u, 0.852, 0.014, 0.164, 0.003, 0.006);
      return endBand((uu, yy) => grilleFace(uu, yy, -0.011), shape.rows, shape.limits, false);
    }),
  ];
  const grilleRibsMesh = panel("king-long-grille-inner-ribs", merged(grilleRibs), dash, true, grilleGroup);
  const grilleRecord = capturePose(grilleGroup, [grilleGroup, grilleSurroundMesh, slimGrilleMesh, grilleSlatsMesh, grilleRibsMesh]);

  // Continuous recessed 2-row lower air-dam trough: unbroken 6-slot upper row + hanging center plate pad (Ref 1 & 2!)
  const lowerIntakeFace = (u, y, lift) => {
    const t = clamp((y - 0.472) / 0.124, 0, 1);
    return front(u * mix(0.90, 1.00, t), y, lift);
  };
  const lowerIntakeMesh = patch("king-long-lower-pill-intake", lowerIntakeFace, false,
    [0, 0.534, 1.135, 0.124, 0.056, 0.036], black, -0.019, true, frontBumperGroup);
  const rawBumperTrimWhite = configureBusPaintMaterial(new THREE.MeshPhysicalMaterial({
    name: "King Long bumper intake trim", color: ENAMEL_WHITE_HEX, roughness: 0.32,
    metalness: 0.06, clearcoat: 0.38, clearcoatRoughness: 0.24, envMapIntensity: 0.30,
    shadowSide: THREE.DoubleSide,
  }), "bumper-trim", false);
  const bumperTrimWhite = ownMaterial(rawBumperTrimWhite);
  const intakeBar = panelShape(0, 0.538, 1.125, 0.017, 0.018, 0.004);
  const lowerDividerMesh = panel("king-long-lower-intake-divider",
    endBand((u, y) => lowerIntakeFace(u, y, 0.003), intakeBar.rows, intakeBar.limits, false),
    bumperTrimWhite, true, frontBumperGroup);
  // Thin vertical dividers across the 6 upper slots and 4 outer lower slots
  const strutShapes = [
    ...[-0.395, -0.255, 0.255, 0.395].map((u) => {
      const s = panelShape(u, 0.534, 0.018, 0.120, 0.003, 0.003);
      return endBand((uu, yy) => lowerIntakeFace(uu, yy, 0.001), s.rows, s.limits, false);
    }),
    ...[-0.128, 0, 0.128].map((u) => {
      const s = panelShape(u, 0.568, 0.016, 0.052, 0.003, 0.003);
      return endBand((uu, yy) => lowerIntakeFace(uu, yy, 0.001), s.rows, s.limits, false);
    }),
  ];
  const lowerStrutsMesh = panel("king-long-lower-intake-struts", merged(strutShapes), bumperTrimWhite, true, frontBumperGroup);
  const intakeVaneMeshes = [
    // Subtle lower chin skirt crease across the lower white bumper (Ref 1 & 2)
    panel("king-long-lower-chin-crease", stroke([[-0.94, 0.398], [0, 0.396], [0.94, 0.398]],
      0.0045, (u, y) => front(u, y, 0.002), false), seam, true, frontBumperGroup),
  ];
  for (const y of [0.504, 0.568]) {
    intakeVaneMeshes.push(patch(`king-long-lower-intake-vane-${y}`, lowerIntakeFace, false,
      [0, y, 1.07, 0.005, 0.012, 0.002], dash, -0.009, true, frontBumperGroup));
  }

  // Hanging center white license-plate pad below the middle intake bar with 3 upper slots (▪ ▪ ▪) + round lower port (●) (Ref 1 & 2!)
  const frontPlateGroup = group(shell, "king-long-front-plate-group");
  const frontPlateMountMesh = patch("king-long-front-plate-mount", front, false,
    [0, 0.474, 0.278, 0.138, 0.016, 0.014], bumperTrimWhite, 0.005, true, frontPlateGroup);
  const slotGeos = [-0.072, 0, 0.072].map((u) => {
    const s = panelShape(u, 0.510, 0.030, 0.028, 0.004, 0.004);
    return endBand((uu, yy) => front(uu, yy, 0.009), s.rows, s.limits, false);
  });
  const frontPlateSlotsMesh = panel("king-long-front-plate-slots", merged(slotGeos), black, false, frontPlateGroup);
  const frontTowPortMesh = patch("king-long-front-tow-port", front, false,
    [0, 0.442, 0.050, 0.044, 0.022, 0.020], black, 0.009, false, frontPlateGroup);
  const frontRegistration = cairoDecal("king-long-front-egyptian-plate", registration,
    front, .147, .412, .505, .014, false, frontPlateGroup);
  const frontPlateRecord = capturePose(frontPlateGroup,
    [frontPlateGroup, frontPlateMountMesh, frontPlateSlotsMesh, frontTowPortMesh, frontRegistration]);

  // Visible dark front suspension crossmember & lower A-arms beneath the flat 0.36 m bumper skirt (Ref 1 & 2)
  const frontUndercarriage = merged([
    softBox(1.18, 0.068, 0.16, 0.014).translate(0, 0.305, frontAxle + 0.16),
    softBox(0.86, 0.052, 0.24, 0.012).translate(0, 0.325, 2.02),
    softBox(0.32, 0.044, 0.12, 0.010).rotateZ(0.08).translate(-0.46, 0.295, frontAxle + 0.04),
    softBox(0.32, 0.044, 0.12, 0.010).rotateZ(-0.08).translate(0.46, 0.295, frontAxle + 0.04),
  ]);
  mesh(frontUndercarriage, dash, shell, "king-long-front-undercarriage");

  // Authentic King Long oval chrome front & rear emblems + rear KING LONG wordmark & model badge (Ref 1, 2, 3)
  const emblemTex = ownTexture(makeEmblemTexture());
  const emblemMat = ownMaterial(new THREE.MeshPhysicalMaterial({
    name: "King Long oval emblem",
    color: emblemTex ? 0xffffff : 0xd5dce2,
    map: emblemTex,
    transparent: Boolean(emblemTex),
    alphaTest: emblemTex ? 0.18 : 0,
    roughness: 0.16,
    metalness: 0.78,
    clearcoat: 0.65,
    polygonOffset: true,
    polygonOffsetFactor: -2,
  }));
  const frontEmblemPos = front(0, 1.062, 0.011);
  const frontEmblemTop = front(0, 1.094, 0.011);
  const frontEmblemPitch = Math.atan2(frontEmblemPos[2] - frontEmblemTop[2], frontEmblemTop[1] - frontEmblemPos[1]);
  const frontEmblem = mesh(new THREE.PlaneGeometry(0.126, 0.078), emblemMat, shell, "king-long-front-emblem", frontEmblemPos);
  frontEmblem.rotation.x = -frontEmblemPitch;
  // Subtle raised 3D chrome oval rim underneath emblem so it reads crisply even in Node/offline tests
  const frontEmblemRim = mesh(new THREE.TorusGeometry(0.049, 0.0055, 8, 24), chrome, shell, "king-long-front-emblem-rim", [frontEmblemPos[0], frontEmblemPos[1], frontEmblemPos[2] - 0.002]);
  frontEmblemRim.scale.set(1.22, 0.76, 0.55);
  frontEmblemRim.rotation.x = -frontEmblemPitch;

  const rearEmblemPos = rearSkin(0, 1.187, 0.011);
  const rearEmblem = mesh(new THREE.PlaneGeometry(0.096, 0.060), emblemMat, shell, "king-long-rear-emblem", rearEmblemPos);
  rearEmblem.rotation.y = Math.PI;
  const rearEmblemRim = mesh(new THREE.TorusGeometry(0.038, 0.0045, 8, 24), gearMetal, shell,
    "king-long-rear-emblem-rim", [rearEmblemPos[0], rearEmblemPos[1], rearEmblemPos[2] + 0.002]);
  rearEmblemRim.scale.set(1.22, 0.76, 0.55);
  rearEmblemRim.rotation.y = Math.PI;

  const wordmarkTex = ownTexture(makeWordmarkTexture());
  const wordmarkMat = ownMaterial(new THREE.MeshStandardMaterial({
    name: "King Long rear wordmark",
    color: wordmarkTex ? 0xffffff : 0x2c3238,
    map: wordmarkTex,
    transparent: Boolean(wordmarkTex),
    alphaTest: wordmarkTex ? 0.14 : 0,
    roughness: 0.25,
    metalness: 0.65,
    polygonOffset: true,
    polygonOffsetFactor: -2,
  }));
  const wordmarkRows = [0, 0.4, 0.75, 1];
  const wordmark = grid(ACROSS, wordmarkRows, (u, t) =>
    rearSkin(-0.58 - 0.249 * u, mix(0.655, 0.738, t), 0.004));
  wordmark.setAttribute("uv", new THREE.Float32BufferAttribute(
    wordmarkRows.flatMap(t => ACROSS.flatMap(u => [(u + 1) / 2, t])), 2));
  panel("king-long-rear-wordmark", wordmark, wordmarkMat, true);

  const modelBadgeTex = ownTexture(makeModelBadgeTexture());
  const modelBadgeMat = ownMaterial(new THREE.MeshStandardMaterial({
    name: "King Long model badge",
    color: modelBadgeTex ? 0xffffff : 0x3b4248,
    map: modelBadgeTex,
    transparent: Boolean(modelBadgeTex),
    alphaTest: modelBadgeTex ? 0.14 : 0,
    roughness: 0.28,
    metalness: 0.6,
    polygonOffset: true,
    polygonOffsetFactor: -2,
  }));
  const modelBadgePos = rearSkin(-0.744, 1.085, 0.010);
  const modelBadgeMesh = mesh(new THREE.PlaneGeometry(0.165, 0.044), modelBadgeMat, shell, "king-long-rear-model-badge", modelBadgePos);
  modelBadgeMesh.rotation.y = Math.PI;

  const headOpticsTex = ownTexture(makeHeadlightTexture());
  const cornerAmberMat = ownMaterial(new THREE.MeshPhysicalMaterial({
    name: "King Long corner indicator amber", color: DRIVE_PALETTE.vehicleIndicatorAmber, roughness: 0.18, metalness: 0.16,
    clearcoat: 0.82, clearcoatRoughness: 0.10, emissive: 0xd97706, emissiveIntensity: 0.32,
  }));
  const parkBulbAmberMat = ownMaterial(new THREE.MeshPhysicalMaterial({
    name: "King Long inboard park amber dome", color: 0xf2b638, roughness: 0.22, metalness: 0.30,
    clearcoat: 0.78, emissive: 0xd97706, emissiveIntensity: 0.28,
  }));
  const lamps = {
    head: new Map(), projector: new Map(), tail: new Map(), reverse: new Map(),
    high: ownMaterial(new THREE.MeshPhysicalMaterial({
      name: "King Long high brake lens", color: 0xe02424, roughness: 0.18, clearcoat: 0.8,
      emissive: 0xd91b1b, emissiveIntensity: 0,
    })),
  };
  const headlampRecords = {}, tailLampRecords = {};
  const bumperFogMeshes = [];
  for (const side of [-1, 1]) {
    const part = side < 0 ? "Left" : "Right", label = part.toLowerCase();
    const head = ownMaterial(new THREE.MeshPhysicalMaterial({
      name: `King Long ${label} clear lens`,
      color: 0xfffaf0,
      map: headOpticsTex,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
      roughness: 0.07,
      metalness: 0.08,
      clearcoat: 1.0,
      clearcoatRoughness: 0.05,
      envMapIntensity: 1.35,
      emissive: 0xffd59c,
      emissiveIntensity: 0.12,
    }), true);
    const projector = ownMaterial(new THREE.MeshPhysicalMaterial({
      name: `King Long ${label} warm projector core`, color: 0xffecc8, roughness: 0.19,
      clearcoat: 0.7, emissive: 0xffbe7d, emissiveIntensity: 0.71,
    }));
    const stop = ownMaterial(new THREE.MeshPhysicalMaterial({
      name: `King Long ${label} red tail lens`, color: 0xe02424,
      roughness: 0.16, metalness: 0.12, clearcoat: 0.92, clearcoatRoughness: 0.08,
      emissive: 0xd91b1b, emissiveIntensity: 0.26,
    }));
    const revMat = material(`${label} clear reverse lens`, 0xdee4ec, {
      roughness: 0.24, metalness: 0.22, emissive: 0x000000, emissiveIntensity: 0,
    });
    lamps.head.set(`headlamp${part}`, head);
    lamps.projector.set(`headlamp${part}`, projector);
    lamps.tail.set(`tailLamp${part}`, stop);
    lamps.reverse.set(`tailLamp${part}`, revMat);

    // 3D recessed dark headlamp housing + parabolic chrome crystal reflector + corner split
    const sealMesh = panel(`king-long-${label}-headlight-seal`, headlightGeometry(front, side, false), black, true);
    const reflMesh = panel(`king-long-${label}-headlight-reflector`, headlightReflectorGeometry(front, side), reflector, true);
    const bulbCenter = sampleHeadlightPoint(front, side, 0.42, 0.755, 0.768, 0.748, 0.935, 0.48, -0.021);
    const bulbCapMesh = mesh(
      new THREE.SphereGeometry(0.022, 14, 10).scale(1.15, 0.95, 0.65),
      chrome, shell, `king-long-${label}-headlight-bulb-cap`, bulbCenter,
    );
    const projectorMesh = mesh(new THREE.SphereGeometry(0.014, 10, 6).scale(1, 1, 0.52),
      projector, shell, `king-long-${label}-headlight-projector-core`, [bulbCenter[0], bulbCenter[1], bulbCenter[2] + 0.013]);
    const parkPos = sampleHeadlightPoint(front, side, 0.12, 0.585, 0.605, 0.748, 0.842, 0.36, -0.016);
    const parkDomeMesh = mesh(
      new THREE.SphereGeometry(0.020, 12, 10).scale(1.0, 1.0, 0.55),
      parkBulbAmberMat, shell, `king-long-${label}-headlight-park-dome`, parkPos,
    );
    // Vertical divider wall separating main crystal headlamp from two-tier corner indicator (Ref 1 & 2)
    const divBot = sampleHeadlightPoint(front, side, CORNER_SPLIT_U, 0.896, 0.898, 0.748, 0.964, 0.03, -0.007);
    const divTop = sampleHeadlightPoint(front, side, CORNER_SPLIT_U, 0.896, 0.898, 0.748, 0.964, 0.97, -0.007);
    const dividerMesh = rod(shell, `king-long-${label}-headlight-divider`, 0.0075, chrome, divBot, divTop);
    const cornerUpperShade = panel(`king-long-${label}-corner-upper-shade`,
      cornerChamberGeometry(front, side, 0.70, 0.96, -0.011), dash, true);
    const cornerReflMesh = panel(`king-long-${label}-corner-reflector`,
      cornerChamberGeometry(front, side, 0.35, 0.72, -0.009), reflector, true);
    const cornerBarMesh = panel(`king-long-${label}-corner-divider-bar`,
      cornerChamberGeometry(front, side, 0.29, 0.35, -0.004), chrome, true);
    const cornerAmberMesh = panel(`king-long-${label}-corner-amber`,
      cornerChamberGeometry(front, side, 0.03, 0.30, -0.006), cornerAmberMat, true);
    const headMesh = panel(`king-long-${label}-headlight-lens`, headlightGeometry(front, side, true), head, true);
    headMesh.renderOrder = 1;
    headlampRecords[label] = {
      meshes: [headMesh, sealMesh, reflMesh, bulbCapMesh, projectorMesh, parkDomeMesh, dividerMesh, cornerUpperShade, cornerReflMesh, cornerBarMesh, cornerAmberMesh],
      material: head, color: 0xfffaf0, emissive: 0xffd59c, intensity: 0.12,
    };

    // Deep-set crystal fog lamps aligned horizontally beside the 2-row slotted intake (Ref 1 & 2)
    const fogPocket = patch(`king-long-${label}-fog-pocket`, front, false,
      [side * 0.745, 0.550, 0.156, 0.080, 0.016, 0.012], black, -0.017, true, frontBumperGroup);
    const fogBezel = patch(`king-long-${label}-fog-bezel`, front, false,
      [side * 0.745, 0.550, 0.132, 0.062, 0.011, 0.008], chrome, -0.007, true, frontBumperGroup);
    const fogLamp = patch(`king-long-${label}-fog-lamp`, front, false,
      [side * 0.745, 0.550, 0.112, 0.048, 0.008, 0.006], reflector, -0.002, true, frontBumperGroup);
    const fogBulbPos = front(side * 0.745, 0.550, -0.005);
    const fogBulb = mesh(new THREE.SphereGeometry(0.011, 10, 8).scale(1.1, 0.9, 0.5),
      chrome, frontBumperGroup, `king-long-${label}-fog-bulb`, fogBulbPos);
    const fogGlass = patch(`king-long-${label}-fog-lens`, front, false,
      [side * 0.745, 0.550, 0.134, 0.064, 0.011, 0.008], head, 0.003, true, frontBumperGroup);
    fogGlass.renderOrder = 1;
    bumperFogMeshes.push(fogPocket, fogBezel, fogLamp, fogBulb, fogGlass);

    const tailCenter = side * 0.904, tailWidth = 0.145;
    patch(`king-long-${label}-vertical-tail-light-seal`, rearSkin, true,
      [tailCenter, 1.013, 0.166, 0.367, 0.045, 0.04], black, 0.005);
    const tail = panelShape(tailCenter, 1.013, tailWidth, 0.342, 0.035, 0.03);
    const tailBand = (lo, hi, fluted = false) => {
      const rows = sorted([lo, ...tail.rows.filter(y => y > lo && y < hi), hi,
        ...(fluted ? Array.from({ length: 9 }, (_, i) => mix(lo, hi, (i + 1) / 10)) : [])]);
      return endBand((u, y) => {
        const flute = fluted ? 0.0018 * (1 - Math.cos((y - lo) / (hi - lo) * 10 * Math.PI)) : 0;
        return rearSkin(u, y, 0.008 + flute + 0.008 * (1 - (2 * (u - tailCenter) / tailWidth) ** 2));
      }, rows, tail.limits, true);
    };
    const tailMesh = panel(`king-long-${label}-vertical-tail-light`, merged([
      tailBand(tail.lo, 0.945, true), tailBand(1.047, tail.hi, true),
    ]), stop, true);
    tailLampRecords[label] = { meshes: [tailMesh], material: stop, color: 0xe02424, emissive: 0xd91b1b, intensity: 0.26 };
    panel(`king-long-${label}-tail-amber-band`, tailBand(0.994, 1.044), amber, true);
    panel(`king-long-${label}-reverse-light`, tailBand(0.949, 0.992), revMat, true);
  }
  const frontBumperRecord = capturePose(frontBumperGroup, [
    frontBumperGroup, frontBumperMesh, frontBumperStripMesh, lowerIntakeMesh,
    lowerDividerMesh, lowerStrutsMesh, ...intakeVaneMeshes, ...bumperFogMeshes,
  ]);
  const rearBumperRecord = capturePose(rearBumperGroup, [rearBumperGroup, rearBumperMesh]);
  const centerBrake = patch("king-long-high-brake-lamp", rear, true,
    [0, 1.857, 0.265, 0.018, 0.012, 0.006], lamps.high, 0.006, false);
  centerBrake.visible = false;
  const handleShape = new THREE.Shape();
  handleShape.moveTo(-0.368, -0.024);
  handleShape.quadraticCurveTo(-0.356, 0.026, -0.282, 0.032);
  handleShape.lineTo(0.282, 0.032);
  handleShape.quadraticCurveTo(0.356, 0.026, 0.368, -0.024);
  handleShape.closePath();
  const handle = new THREE.ExtrudeGeometry(handleShape, {
    curveSegments: 8, bevelSegments: 2, bevelSize: 0.004, bevelThickness: 0.004, depth: 0.056,
  }).translate(0, 1.061, -0.027);
  const handleVertices = handle.attributes.position;
  for (let i = 0; i < handleVertices.count; i++) {
    const x = handleVertices.getX(i), y = handleVertices.getY(i);
    handleVertices.setZ(i, rear(x / widthAt(y), y, 0.005 - handleVertices.getZ(i))[2]);
  }
  handle.computeVertexNormals();
  panel("king-long-tailgate-handle", handle, black, true);
  patch("king-long-tailgate-keyhole", rear, true, [-0.24, 1.066, 0.017, 0.015, 0.006, 0.006], chrome, 0.039);
  for (const u of [-0.085, 0.085]) {
    patch(`king-long-rear-plate-bolt-${u}`, rearSkin, true, [u, 0.987, 0.014, 0.012, 0.003, 0.003], seam, 0.003);
  }
  cairoDecal("king-long-rear-egyptian-plate", registration,
    rearSkin, .185, .806, .899, .008, true);
  const garnishCrease = rearColumns.filter(u => u >= 0.44 && u <= 0.805);
  panel("king-long-tailgate-garnish-crease", merged([-1, 1].map(side =>
    stroke(garnishCrease.map(u => [side * u, 1.043]), 0.0045, (u, y) => rearSkin(u, y, 0.002), true))),
  deepCrease, true);
  // The blade parks low across the glass with its arm attached to the painted hatch.
  panel("king-long-rear-wiper", merged([
    stroke([[0.185, 1.31], [0.112, 1.361], [-0.137, 1.436]], 0.016, (u, y) => rear(u, y, 0.014), true),
    stroke([[-0.015, 1.415], [-0.215, 1.445], [-0.468, 1.471]], 0.013, (u, y) => rear(u, y, 0.016), true),
  ]), black);
  patch("king-long-rear-wiper-pivot", rear, true, [0.185, 1.31, 0.05, 0.039, 0.015, 0.014], black, 0.016, false);
  patch("king-long-rear-washer-nozzle", rear, true, [0, 1.914, 0.022, 0.012, 0.006, 0.004], black, 0.004, false);

  const hatchSide = hatchRows.filter(y => y >= 0.65 && y <= 1.235).map(y =>
    [mix(-0.86, -0.812, (y - 0.65) / (1.235 - 0.65)), y]).reverse();
  hatchSide.push([-0.854, 0.638], [-0.838, 0.611], [-0.812, 0.59], [-0.782, 0.581]);
  const tailgate = [...hatchSide, ...rearColumns.filter(u => Math.abs(u) <= 0.73).map(u => [u, 0.578]),
    ...hatchSide.slice().reverse().map(([u, y]) => [-u, y])];
  panel("king-long-tailgate-shutline", stroke(tailgate, 0.009, (u, y) => rearSkin(u, y, 0.003), true), deepCrease, true);
  // Front windshield wipers + 3 signature lower cowl clips beneath the windshield border (Ref 1 & 2)
  panel("king-long-windscreen-wipers", merged([
    stroke([[-0.21, 1.258], [-0.54, 1.320], [-0.88, 1.344]], 0.018, (u, y) => front(u, y, 0.012), false),
    stroke([[0.60, 1.260], [0.24, 1.318], [-0.15, 1.338]], 0.018, (u, y) => front(u, y, 0.012), false),
  ]), black);
  const cowlClipGeos = [-0.36, 0.04, 0.44].map((u) => {
    const s = panelShape(u, 1.246, 0.026, 0.020, 0.005, 0.005);
    return endBand((uu, yy) => front(uu, yy, 0.011), s.rows, s.limits, false);
  });
  panel("king-long-cowl-clips", merged(cowlClipGeos), black, false);

  // Molded black rubber mudflaps behind all 4 wheels + visible rear underbody spare tire (Ref 1 & 2)
  const mudflapParts = [];
  for (const side of [-1, 1]) {
    // Rear mudflaps hang cleanly behind rear wheel arch (prominent in Ref 2, extending subtly below bumper!)
    mudflapParts.push(
      softBox(0.245, 0.30, 0.022, 0.005)
        .rotateX(0.05)
        .translate(side * (trackM / 2 + 0.018), 0.255, rearAxle - wheelRadiusM - 0.058),
    );
    // Front mudflaps tucked neatly behind front wheel arch (Ref 1)
    mudflapParts.push(
      softBox(0.205, 0.225, 0.018, 0.004)
        .rotateX(0.07)
        .translate(side * (trackM / 2 + 0.010), 0.275, frontAxle - wheelRadiusM - 0.070),
    );
  }
  const mudflapsMesh = mesh(merged(mudflapParts), mudflapMat, shell, "king-long-mudflaps");
  mudflapsMesh.castShadow = true;

  // Underbody mounted full-size spare tire & carrier bracket visible from rear view (Ref 2!)
  const spareGroup = group(shell, "king-long-spare-underbody", [0, 0.292, -1.79]);
  const spareTire = mesh(
    new THREE.TorusGeometry(0.255, 0.092, 12, 24).rotateX(Math.PI / 2),
    rubber, spareGroup, "king-long-spare-underbody-tire",
  );
  spareTire.scale.set(1, 0.72, 1);
  spareTire.castShadow = true;
  mesh(
    new THREE.CylinderGeometry(0.16, 0.16, 0.09, 16),
    dash, spareGroup, "king-long-spare-underbody-hub",
  );
  // Leaf-spring shackles & U-bolt brackets visible beneath rear bumper (Ref 2)
  for (const side of [-1, 1]) {
    box(shell, `king-long-rear-leaf-bracket-${side < 0 ? "left" : "right"}`,
      [0.062, 0.175, 0.12], [side * 0.495, 0.245, -1.82], dash, 0.008);
  }

  const cabin = group(chassis, "king-long-cabin");
  box(cabin, "king-long-cabin-floor", [1.28, 0.072, 4.248], [0, 0.697, -0.033], dash, 0.023).castShadow = true;
  const seatBases = [], cushions = [], fabric = [];
  for (const side of [-1, 1]) {
    seatBases.push(softBox(0.4, 0.15, 0.38, 0.023).translate(side * 0.381, 0.805, 1.047));
    cushions.push(softBox(0.432, 0.109, 0.402, 0.035).translate(side * 0.381, 0.926, 1.065),
      softBox(0.418, 0.475, 0.112, 0.043).rotateX(-0.15).translate(side * 0.381, 1.141, 0.876),
      softBox(0.213, 0.13, 0.085, 0.035).translate(side * 0.381, 1.425, 0.848));
    fabric.push(softBox(0.315, 0.35, 0.021, 0.007).rotateX(-0.15)
      .translate(side * 0.381, 1.157, 0.934),
    softBox(0.32, 0.021, 0.283, 0.007).translate(side * 0.381, 0.978, 1.09));
  }
  for (const [i, z] of [[0, 0.035], [1, -0.747], [2, -1.534]]) {
    const row = group(cabin, `king-long-passenger-bench-${i + 1}`, [0, 0, z]);
    box(row, "king-long-bench-plinth", [1.23, 0.148, 0.33], [0, 0.802, -0.018], dash, 0.023);
    mesh(merged([
      softBox(1.285, 0.106, 0.377, 0.033).translate(0, 0.942, 0),
      softBox(1.259, 0.383, 0.107, 0.047).rotateX(-0.135).translate(0, 1.13, -0.151),
    ]), upholstery, row, "king-long-bench-upholstery");
    mesh(merged([-0.413, 0, 0.413].flatMap((x) => [
      softBox(0.377, 0.022, 0.288, 0.008).translate(x, 0.995, 0.013),
      softBox(0.374, 0.295, 0.023, 0.008).rotateX(-0.135).translate(x, 1.14, -0.091),
    ])), inserts, row, "king-long-bench-cushion-insets");
    // Three prominent headrests per passenger bench visible through the tinted side & rear glass (Ref 1 & 2)
    mesh(merged([-0.415, 0, 0.415].map((x) =>
      softBox(0.245, 0.165, 0.095, 0.036).translate(x, 1.435, -0.175),
    )), upholstery, row, "king-long-bench-headrests");
  }
  mesh(merged(seatBases), dash, cabin, "king-long-front-seat-pedestals");
  mesh(merged(cushions), upholstery, cabin, "king-long-front-seats");
  mesh(merged(fabric), inserts, cabin, "king-long-front-seat-inserts");
  const dashboard = group(cabin, "cockpit-dashboard", [0, 1.199, 1.82]);
  box(dashboard, "king-long-dash-molding", [1.47, 0.227, 0.367], [0, 0, 0], dash, 0.061);
  box(dashboard, "king-long-dash-instrument-hood", [0.436, 0.114, 0.226],
    [-0.38, 0.122, -0.06], black, 0.026);
  const vents = [-0.661, -0.156, -0.038, 0.647].flatMap((x) =>
    [-0.014, 0.006, 0.026].map((y) => softBox(0.094, 0.009, 0.011, 0.002)
      .translate(x, y, -0.184)));
  mesh(merged(vents), black, dashboard, "king-long-dash-vent-louvers");
  const displayMaterial = ownMaterial(new THREE.MeshBasicMaterial({ color: 0x1b1917, toneMapped: false }), true);
  const display = mesh(new THREE.PlaneGeometry(0.186, 0.070), displayMaterial, dashboard,
    "king-long-instrument-display", [-0.38, 0.122, -0.174]);
  display.rotation.y = Math.PI;
  mesh(merged([-0.511, -0.249].map((x) => new THREE.TorusGeometry(0.042, 0.005, 6, 20)
    .translate(x, 0.119, -0.174))), satin, dashboard, "king-long-analog-dial-rings");
  const steeringMount = group(cabin, "king-long-steering-column-mount", [-0.387, 1.315, 1.425]);
  steeringMount.rotation.x = 0.53;
  const steering = group(steeringMount, "cockpit-steering");
  const spokes = [0, 2.2, 4.083].map((a) =>
    softBox(0.041, 0.14, 0.026, 0.008).translate(0, -0.085, 0).rotateZ(a));
  mesh(merged([
    new THREE.TorusGeometry(0.163, 0.016, 9, 32),
    softBox(0.118, 0.084, 0.043, 0.016), ...spokes,
  ]), black, steering, "king-long-three-spoke-steering-wheel");
  rod(cabin, "cockpit-steering-column", 0.034, dash, [-0.387, 1.315, 1.431], [-0.387, 1.17, 1.673]);
  const pedals = [
    softBox(0.092, 0.042, 0.02, 0.006).rotateX(-0.43).translate(-0.433, 0.835, 1.647),
    softBox(0.037, 0.101, 0.019, 0.006).rotateX(-0.39).translate(-0.305, 0.807, 1.682),
  ];
  mesh(merged(pedals), gearMetal, cabin, "king-long-pedals");
  rod(cabin, "king-long-shifter", 0.014, gearMetal, [0.004, 1.131, 1.408], [0.044, 0.849, 1.442]);
  box(cabin, "king-long-shifter-knob", [0.063, 0.053, 0.06], [0.004, 1.13, 1.408], black, 0.019);

  // Interior A-pillars, mirror-sail gussets, door frames & upper windshield header visible from cockpit
  const interiorPillarParts = [
    softBox(1.42, 0.048, 0.068, 0.010).translate(0, 1.902, 1.548),
  ];
  for (const side of [-1, 1]) {
    const aBot = v([side * 0.785, 1.23, 1.995]);
    const aTop = v([side * 0.708, 1.89, 1.548]);
    const aMid = aBot.clone().lerp(aTop, 0.5);
    const aDir = aTop.clone().sub(aBot);
    const aLen = aDir.length();
    const aQuat = new THREE.Quaternion().setFromUnitVectors(UP, aDir.normalize());
    const aBeam = softBox(0.052, aLen, 0.064, 0.010);
    aBeam.applyQuaternion(aQuat);
    aBeam.translate(aMid.x, aMid.y, aMid.z);
    interiorPillarParts.push(
      aBeam,
      softBox(0.038, 0.118, 0.118, 0.008).translate(side * 0.792, 1.325, 1.912),
      softBox(0.038, 0.042, 0.86, 0.008).translate(side * 0.726, 1.888, 1.12),
      softBox(0.038, 0.65, 0.056, 0.008).translate(side * 0.786, 1.555, 0.70),
      softBox(0.042, 0.052, 1.24, 0.010).translate(side * 0.796, 1.255, 1.33),
    );
  }
  mesh(merged(interiorPillarParts), dash, shell, "king-long-interior-pillars");

  rod(shell, "king-long-cabin-rearview-stem", 0.009, black, [0.034, 1.902, 1.546], [0.034, 1.828, 1.576]);
  box(shell, "king-long-cabin-rearview", [0.179, 0.050, 0.026], [0.034, 1.828, 1.576], black, 0.009);
  box(shell, "king-long-cabin-rearview-glass", [0.164, 0.038, 0.004], [0.034, 1.828, 1.562], reflector, 0.002);

  const runningGear = group(chassis, "king-long-underframe");
  mesh(merged([-0.365, 0.365].map((x) =>
    softBox(0.064, 0.103, 3.82, 0.011).translate(x, 0.367, -0.1))), dash, runningGear, "king-long-longitudinal-frame-rails");
  box(runningGear, "king-long-underfloor-engine", [0.564, 0.31, 0.62], [0, 0.48, 1.365], gearMetal, 0.054);
  box(runningGear, "king-long-transmission", [0.223, 0.16, 0.382], [0, 0.377, 0.882], gearMetal, 0.028);
  rod(runningGear, "king-long-propshaft", 0.035, gearMetal, [0, 0.34, 0.733], [0, 0.325, rearAxle]);
  rod(runningGear, "king-long-rear-axle-housing", 0.041, gearMetal, [-0.53, 0.322, rearAxle], [0.53, 0.322, rearAxle]);
  box(runningGear, "king-long-rear-differential", [0.209, 0.181, 0.192], [0, 0.322, rearAxle], gearMetal, 0.04);
  const exhaust = [0.491, 0.28, -halfLength + 0.067];
  const exhaustGroup = group(runningGear, "king-long-exhaust-group");
  const silencerMesh = box(exhaustGroup, "king-long-underfloor-silencer", [0.197, 0.091, 0.434],
    [exhaust[0], exhaust[1], -1.66], gearMetal, 0.03);
  const tailpipe = new THREE.CylinderGeometry(0.027, 0.027, 0.535, 12, 1, true).rotateX(Math.PI / 2);
  const tailpipeMesh = mesh(tailpipe, gearMetal, exhaustGroup, "king-long-single-tailpipe",
    [exhaust[0], exhaust[1], exhaust[2] + 0.2675]);
  const exhaustRecord = capturePose(exhaustGroup, [exhaustGroup, silencerMesh, tailpipeMesh]);
  chaseHidden.push(runningGear);

  const tire = tireGeometry(wheelRadiusM, wheelWidthM);
  const inboardTire = inboardTireGeometry(wheelRadiusM, 0.115);
  const rim = wheelFace(wheelWidthM);
  const disc = new THREE.CylinderGeometry(0.148, 0.148, 0.018, 24).rotateZ(Math.PI / 2);
  const springGeometry = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(
    Array.from({ length: 40 }, (_, i) => {
      const t = i / 39, a = t * Math.PI * 10;
      return v([Math.cos(a) * 0.041, t - 0.5, Math.sin(a) * 0.041]);
    })), 40, 0.006, 5);
  const padGeometry = softBox(0.047, 0.066, 0.074, 0.009);
  for (const [key, side, axle] of [
    ["frontLeft", -1, 1], ["frontRight", 1, 1], ["rearLeft", -1, -1], ["rearRight", 1, -1],
  ]) {
    const name = `wheel-${axle > 0 ? "front" : "rear"}-${side < 0 ? "left" : "right"}`;
    const x = side * trackM / 2, z = axle > 0 ? frontAxle : rearAxle;
    const pivot = group(root, name, [x, wheelRadiusM, z]);
    const spin = group(pivot, `${name}-spin`);
    const caliper = group(pivot, `${name}-caliper`);
    mesh(tire, rubber, spin, `${name}-tire`).castShadow = true;
    mesh(inboardTire, rubber, spin, `${name}-inner-drum`, [-side * 0.092, 0, 0]).castShadow = true;
    const face = mesh(rim, satin, spin, `${name}-rim`);
    face.scale.x = side;
    face.castShadow = true;
    // Dark painted wheel-pocket backing behind the 10-spoke alloy face so spoke voids read with realistic shadow depth
    const pocket = mesh(
      new THREE.CylinderGeometry(0.168, 0.168, 0.008, 28).rotateZ(-Math.PI / 2),
      black, spin, `${name}-rim-pocket`, [side * (wheelWidthM * 0.22), 0, 0],
    );
    pocket.receiveShadow = true;
    mesh(disc, gearMetal, spin, `${name}-disc`, [side * 0.02, 0, 0]);
    mesh(padGeometry, dash, caliper, `${name}-brake-pad`, [side * 0.032, 0.041, -0.134]);
    const upper = v([side * 0.501, 0.744, z]), lower = v([side * 0.636, 0.347, z]);
    const spring = mesh(springGeometry, gearMetal, root, `${name}-spring`);
    const damper = rod(root, `${name}-damper-body`, 0.026, dash);
    const shaft = rod(root, `${name}-damper-shaft`, 0.012, satin);
    const arm = rod(root, `${name}-lower-arm`, 0.031, gearMetal);
    links.push({ part: damper, upper, lower, damper: true, wheel: pivot },
      { part: shaft, upper, lower, shaft: true, wheel: pivot },
      { part: spring, upper, lower, spring: true, wheel: pivot },
      { part: arm, upper: v([side * 0.352, 0.311, z + 0.072]), lower, wheel: pivot });
    chaseHidden.push(damper, shaft, spring, arm);
    if (axle > 0) {
      const tie = rod(root, `${name}-steering-tie`, 0.015, gearMetal);
      links.push({ part: tie, upper: v([side * 0.255, 0.35, z - 0.14]),
        lower: v([x - side * 0.063, 0.339, z - 0.114]), steering: pivot, wheel: pivot });
      chaseHidden.push(tie);
    }
    wheels.push({ key, pivot, spin, caliper, spring, axle });
  }

  const mounts = getVehicleMounts({ ...body, vehicleModel: KING_LONG_MICROBUS_ID });
  const ranges = [], cameras = [];
  const sensorLens = material("sensor glass", 0x4ba3c7, { emissive: 0x2978a0, emissiveIntensity: 0.28 });
  const rangeHousing = softBox(0.044, 0.032, 0.033, 0.006).translate(0, 0, -0.018);
  const rangeLens = new THREE.CircleGeometry(0.011, 12);
  for (const mount of [...mounts.ranges, ...mounts.auxiliary]) {
    const { id, position: p } = mount;
    const anchor = section(group(root, `range-mount-${id}`, [p.x, p.y, p.z]));
    anchor.rotation.y = mount.angleDeg * Math.PI / 180;
    mesh(rangeHousing, black, anchor, `range-housing-${id}`);
    const lens = mesh(rangeLens, sensorLens, anchor, `sensor-range-${id}`);
    const side = id.startsWith("side-");
    const face = side ? [Math.sign(p.x) * (widthAt(p.y) - 0.009), p.y, p.z]
      : (p.z > 0 ? front : rearSkin)(p.x / (p.z > 0 ? frontWidthAt(p.y) : widthAt(p.y)), p.y, -0.008);
    const support = section(rod(root, `range-support-${id}`, 0.011, black, face, [p.x, p.y, p.z]));
    chaseHidden.push(anchor, support);
    ranges.push({ ...mount, lens });
  }
  const cameraHousing = softBox(0.054, 0.039, 0.050, 0.008).translate(0, 0, -0.027);
  const cameraLens = new THREE.CircleGeometry(0.014, 16);
  for (const mount of mounts.cameras) {
    const { id, position: p } = mount;
    const anchor = section(group(root, `camera-mount-${id}`, [p.x, p.y, p.z]));
    anchor.rotation.y = mount.angleDeg * Math.PI / 180;
    mesh(cameraHousing, black, anchor, `${id}-housing`);
    const lens = mesh(cameraLens, sensorLens, anchor, `sensor-${id}`);
    const tip = id === "front-camera" ? [0, 1.916, front(0, 1.916)[2] - 0.065]
      : [0, p.y, rear(0, p.y)[2] + 0.007];
    const support = section(rod(root, `${id}-support`, 0.012, black, tip, [p.x, p.y, p.z]));
    chaseHidden.push(anchor, support);
    cameras.push({ ...mount, lens });
  }
  const telemetryPoint = mounts.telemetry.position;
  const telemetry = section(group(root, "sensor-roof-imu-gnss", [telemetryPoint.x, telemetryPoint.y, telemetryPoint.z]));
  box(telemetry, "king-long-compact-roof-telemetry", [0.098, 0.028, 0.083],
    [0, -0.013, 0], lining, 0.009);
  box(telemetry, "king-long-roof-telemetry-foot", [0.061, 0.014, 0.056],
    [0, -0.027, 0], dash, 0.004);
  chaseHidden.push(telemetry);

  const crashParts = {
    mirrorLeft: mirrorRecords.left,
    mirrorRight: mirrorRecords.right,
    frontBumper: frontBumperRecord,
    rearBumper: rearBumperRecord,
    grille: grilleRecord,
    frontPlate: frontPlateRecord,
    exhaust: exhaustRecord,
    headlampLeft: headlampRecords.left,
    headlampRight: headlampRecords.right,
    taillampLeft: tailLampRecords.left,
    taillampRight: tailLampRecords.right,
    tailLampLeft: tailLampRecords.left,
    tailLampRight: tailLampRecords.right,
    windshieldCracks: { line: windshieldCracks, material: windshieldCrackMat },
    hatchCracks: { line: hatchCracks, material: hatchCrackMat },
    headlamps: {
      left: headlampRecords.left,
      right: headlampRecords.right,
    },
    tailLamps: {
      left: tailLampRecords.left,
      right: tailLampRecords.right,
      chmsl: { meshes: [centerBrake], material: lamps.high, color: 0xe02424, emissive: 0xd91b1b, intensity: 0 },
    },
    cracks: {
      windshield: { line: windshieldCracks, material: windshieldCrackMat },
      rearWindow: { line: hatchCracks, material: hatchCrackMat },
    },
  };

  function updateLights(states = {}, brake = 0, reverse = false) {
    const b = clamp(Number.isFinite(brake) ? brake : 0, 0, 1);
    for (const [key, lamp] of lamps.head) {
      const state = states?.[key];
      lamp.color.setHex(state === "shattered" ? 0x2a2d32 : state === "cracked" ? 0xa49c8e : 0xfffaf0);
      lamp.opacity = state === "shattered" ? 0.78 : state === "cracked" ? 0.56 : 0.42;
      lamp.emissiveIntensity = state === "shattered" ? 0 : state === "cracked" ? 0.05 : 0.12;
      const core = lamps.projector.get(key);
      core.color.setHex(state === "shattered" ? 0x25282e : 0xffecc8);
      core.emissiveIntensity = state === "shattered" ? 0 : state === "cracked" ? 0.12 : 0.71;
    }
    for (const [key, lamp] of lamps.tail) {
      const state = states?.[key];
      lamp.color.setHex(state === "shattered" ? 0x281c20 : state === "cracked" ? 0x8c2428 : 0xe02424);
      lamp.emissiveIntensity = state === "shattered"
        ? 0
        : state === "cracked"
          ? 0.14 + (b > 0.03 ? b * 0.30 : 0)
          : (b > 0.03 ? 0.22 + b * 1.13 : 0.22);
    }
    for (const [key, revLamp] of lamps.reverse) {
      const state = states?.[key];
      const broken = state === "shattered";
      if (reverse && !broken) {
        revLamp.color.setHex(0xf8fdff);
        revLamp.emissive.setHex(0xf2f7ff);
        revLamp.emissiveIntensity = state === "cracked" ? 0.45 : 1.35;
      } else {
        revLamp.color.setHex(broken ? 0x26292e : 0xdee4ec);
        revLamp.emissive.setHex(0x000000);
        revLamp.emissiveIntensity = 0;
      }
    }
    const chmslBroken = states?.rearWindow === "shattered";
    centerBrake.visible = b > 0.03 && !chmslBroken;
    lamps.high.emissiveIntensity = centerBrake.visible ? 0.38 + b * 1.08 : 0;
  }

  return {
    root, chassis, wheels, links, bodyPanels, cutawayParts, chaseHidden, crashParts, exhaust,
    updateLights, litDamageParts: new Set([...lamps.head.keys(), ...lamps.tail.keys()]),
    cockpit: { steering, dashboard, displayMaterial },
    sensors: { ranges, cameras, telemetry },
    resources: { geometries, materials, textures },
    kit: { mesh, ownGeometry, ownMaterial, between },
  };
}
