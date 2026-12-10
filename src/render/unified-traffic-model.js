import * as THREE from "three";
import { mergeVertices } from "three/addons/utils/BufferGeometryUtils.js";
import { VEHICLE } from "../core/config.js";
import { DRIVE_PALETTE } from "./cel-art-direction.js";
import { applyCelMaterial, CEL_GLOBAL_UNIFORMS } from "./cel-shader.js";
import {
  CAIRO_ATLAS_GLOW_UV, CAIRO_ATLAS_WHITE_UV, CAIRO_TAXI_BACKLIGHT_GAIN,
  bindCairoVehicleAtlas, cairoDecalCorners, cairoPlateChart, cairoVehicleSeed,
  cairoVehicleSignChart, emitCairoVehicleDecal, mixCairoVehicleSeed,
} from "./cairo-vehicle-plates.js";

const TRAFFIC_CEL_OPTIONS = Object.freeze({
  broadSurface: false,
  rimStrength: 0.12,
  creaseInk: 0.0,
  shadowDepth: 0.30,
});

// Keep every sedan paint's sRGB red above 0x38 so the smoked glass and handles stay legible.
const STREET_PAINT = [0xaab4ba, 0xb2a18a, 0x753e4a, 0x40556d, 0xe7e6dc, 0x837957];
const CLASSIC_PAINT = [0xa7acae, 0xab9981, 0x7f5148, 0x657e84, 0xded8cb, 0x8c856c];
const PICKUP_PAINT = [...DRIVE_PALETTE.pickupPaletteHex];
const TAXI_WHITE = 0xeceae2, TAXI_BELT = 0x1f2228, TAXI_BLACK = 0x202329, TAXI_YELLOW = 0xd9a934;
const PATROL_WHITE = DRIVE_PALETTE.policeCrispWhite, PATROL_NAVY = 0x1d3557;
const VAN_BODY_PAINT = 0xeeece4;
const VAN_STRIPE_PAINT = [0x2d7f78, 0x35699c, 0xc9822e];
const TUK_PAINT = [0x244258, 0x753e2f, 0x455e51];
const TRUCK_PAINT = [...DRIVE_PALETTE.truckPaletteHex];
const BIKE_PAINT = [0x62676c, 0x8b4237];
const TRUCK_SHELL_HALF_X = .509;
const RUBBER = 0x1e2024, TRIM = 0x161920, GLASS = 0x3d5359, CAR_GLASS = 0x0c1b2e;
const LAMP = 0xfff1cf, AMBER = 0xeaa228, TAIL = 0xd92626;
const EXHAUST = 0x757d78, MIRROR_GLASS = 0x8fa6ad;
const WIPER = 0x242929, AIR_DAM = 0x1e2323;
const RIM_ALLOY = 0xd4d8de, RIM_SPOKE = 0xbac0c9, RIM_WELL = 0x2a2e36;

// Each profile sets its own waist, overhangs and greenhouse, even on the
// identical sedan-sized hulls used for four-wheel traffic. Coordinates are
// fractions of the registered width, visual height and registered length.
const SHAPES = {
  sedan: {
    height: 1.47, tire: .209, tread: .104, sill: .175,
    belt: .586, nose: .530, tail: .549, ends: [.435, .420],
    rear: [-.322, -.160, .421, .333], front: [.255, .088, .430, .321],
    roof: 1, panes: [[.07, .46], [.51, .92]],
  },
  taxi: {
    height: 1.57, tire: .195, tread: .106, sill: .179,
    belt: .555, nose: .520, tail: .538, ends: [.458, .450],
    rear: [-.345, -.235, .436, .386], front: [.220, .112, .434, .383],
    roof: .888, panes: [[.06, .46], [.52, .94]],
  },
  suv: {
    height: 1.84, tire: .185, tread: .124, sill: .205, cladding: true,
    belt: .620, nose: .562, tail: .576, ends: [.446, .438],
    rear: [-.463, -.389, .433, .367], front: [.235, .121, .429, .358],
    roof: .965, panes: [[.05, .40], [.45, .73], [.78, .94]],
  },
  pickup: {
    height: 1.78, tire: .190, tread: .124, sill: .208, cladding: true,
    belt: .582, nose: .552, tail: .572, ends: [.448, .440],
    rear: [-.022, -.044, .434, .372], front: [.272, .142, .432, .364],
    roof: 1, panes: [[.08, .88]],
  },
  van: {
    height: 2.05, tire: .156, tread: .114, sill: .138, cladding: true,
    belt: .523, nose: .468, tail: .496, ends: [.455, .446],
    rear: [-.478, -.452, .444, .409], front: [.436, .280, .441, .392],
    roof: .968, panes: [[.045, .32], [.36, .65], [.69, .941]],
  },
  tuktuk: { height: 1.79, tire: .135, tread: .121 },
  truck: { height: 3.35, tire: .145, tread: .150, sill: .145 },
  motorcycle: { height: 1.21, tire: .237, tread: .150 },
};
const CLASSIC_SEDAN = {
  ...SHAPES.sedan,
  belt: .601, nose: .552, tail: .565, ends: [.454, .460],
  rear: [-.329, -.241, .438, .384], front: [.255, .157, .440, .386],
};

export function hasUnifiedTrafficShape(kind) {
  return Object.hasOwn(SHAPES, kind);
}

const lerp = THREE.MathUtils.lerp;

// One opaque, vertex-colored buffer for all stationary surfaces. Hard
// normals are kept where the actual bevels meet; trim needs no texture or pass.
function facets(width = 1, height = 1, length = 1, textured = false) {
  const positions = [], colors = [], uv = [], palette = new Map();
  const f = {
    face(points, color, flip = false, coordinates = null) {
      if (!palette.has(color)) palette.set(color, new THREE.Color(color));
      const { r, g, b } = palette.get(color);
      for (let i = 1; i < points.length - 1; i++) {
        for (const index of [0, flip ? i + 1 : i, flip ? i : i + 1]) {
          const [x, y, z] = points[index];
          positions.push(x * width, y * height, z * length);
          colors.push(r, g, b);
          if (textured) uv.push(...(coordinates?.[index] ?? CAIRO_ATLAS_WHITE_UV));
        }
      }
    },
    decal(entry, corners) {
      emitCairoVehicleDecal((points, color, coordinates) => f.face(points, color, false, coordinates),
        corners, entry, textured);
    },
    glow(points, color, flip = false) {
      f.face(points, color, flip, points.map(() => CAIRO_ATLAS_GLOW_UV));
    },
    geometry() {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
      if (textured) geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
      geometry.computeVertexNormals();
      return geometry;
    },
  };
  return f;
}

function box(f, x, y, z, w, h, l, color) {
  const a = x - w / 2, b = x + w / 2, c = y - h / 2, d = y + h / 2, e = z - l / 2, g = z + l / 2;
  const points = [[a,c,e], [b,c,e], [b,c,g], [a,c,g], [a,d,e], [b,d,e], [b,d,g], [a,d,g]];
  for (const face of [[0,1,2,3], [4,7,6,5], [0,4,5,1], [1,5,6,2], [2,6,7,3], [3,7,4,0]])
    f.face(face.map((i) => points[i]), color);
}

function loft(f, rings, color, inside = false) {
  const sides = rings[0].length;
  f.face(rings[0], color, !inside);
  for (let k = 1; k < rings.length; k++) {
    const a = rings[k - 1], b = rings[k];
    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides;
      f.face([a[i], a[j], b[j], b[i]], color, inside);
    }
  }
  f.face(rings.at(-1), color, inside);
}

function forkTube(f, x, lowerY, lowerZ, upperY, upperZ, w, d, color) {
  const ring = (y, z) => Array.from({ length: 6 }, (_, i) => {
    const a = i * Math.PI / 3;
    return [x + Math.cos(a) * w, y, z - Math.sin(a) * d];
  });
  loft(f, [ring(lowerY, lowerZ), ring(upperY, upperZ)], color);
}

function mudguard(f, z, rZ, hubY, rY, halfWidth, color) {
  const rings = Array.from({ length: 7 }, (_, i) => {
    const a = (i - 3) * Math.PI / 7;
    const point = (x, edge) => [
      x, hubY + (rY + edge) * Math.cos(a), z + (rZ + edge * .5) * Math.sin(a),
    ];
    return [
      point(-halfWidth * .88, 0), point(halfWidth * .88, 0),
      point(halfWidth, .017), point(-halfWidth, .017),
    ];
  });
  loft(f, rings, color);
}

function fascia(f, end, x0, x1, y0, y1, color, depth = .499, raised = false) {
  const c = Math.min(.015, (x1 - x0) / 4, (y1 - y0) / 4);
  const ring = [
    [x0 + c, y0], [x1 - c, y0], [x1, y0 + c], [x1, y1 - c],
    [x1 - c, y1], [x0 + c, y1], [x0, y1 - c], [x0, y0 + c],
  ];
  const front = ring.map(([x, y]) => [x, y, end * depth]);
  f.face(front, color, end < 0);
  if (raised) {
    const back = ring.map(([x, y]) => [
      x + .035 * (x - (x0 + x1) / 2), y + .14 * (y - (y0 + y1) / 2), end * .492,
    ]);
    for (let i = 0; i < front.length; i++) {
      const j = (i + 1) % front.length;
      f.face([back[i], back[j], front[j], front[i]], color, end < 0);
    }
  }
}

function atSection(stations, z) {
  let i = 0;
  while (i < stations.length - 2 && stations[i + 1][0] < z) i++;
  const [a, b] = [stations[i], stations[i + 1]];
  const t = (z - a[0]) / (b[0] - a[0]);
  return [lerp(a[1], b[1], t), lerp(a[2], b[2], t), lerp(a[3], b[3], t)];
}

// All sides, bonnet/deck and underside are cut from the same stations. The
// underside rises over each axle: the wheel arches are real openings in the
// outline, not circles painted on an opaque body.
function body(f, stations, arches, paint, cladding = false, bed = null, options = null) {
  const stripe = options?.stripe ?? null;
  const paintAt = options?.paintAt ?? (() => paint);
  const lowerPaintAt = options?.lowerPaintAt ?? paintAt;
  const z = [...new Set([
    ...stations.map((s) => s[0]),
    ...(options?.colorStops ?? []),
    ...(bed ? [bed.z0, bed.z1] : []),
    ...arches.flatMap(({ centre, half }) => [-1, -.86, -.60, 0, .60, .86, 1].map((t) => centre + half * t)),
  ])].sort((a, b) => a - b);
  const sections = z.map((z) => {
    const [w, top, sill] = atSection(stations, z);
    let low = sill;
    for (const { centre, half, peak } of arches) {
      const t = (z - centre) / half;
      if (Math.abs(t) < 1) low = Math.max(low, lerp(sill, peak, Math.sqrt(1 - t * t)));
    }
    const shoulder = top - .049;
    const welt = Math.min(low + (cladding ? .047 : .022), shoulder - .013);
    const wx = lerp(w - .033, w, (welt - low) / (shoulder - low));
    // From the sill to the horizontal deck, with a cladding break and a shoulder bevel.
    return [-1, 1].map((side) => [
      [side * (w - .033), low, z], [side * wx, welt, z],
      [side * w, shoulder, z], [side * (w - .039), top, z],
    ]);
  });
  const wallPoint = (secSide, y) => {
    const [, p1, p2] = secSide;
    const span = p2[1] - p1[1];
    const t = span > 1e-6 ? Math.max(0, Math.min(1, (y - p1[1]) / span)) : 0;
    return [lerp(p1[0], p2[0], t), lerp(p1[1], p2[1], t), p1[2]];
  };
  const emitBand = (a0, a1, b1, b0, color, flip) => {
    const da = a1[1] - a0[1], db = b1[1] - b0[1];
    if (da <= 1e-5 && db <= 1e-5) return;
    if (da <= 1e-5) f.face([a0, b1, b0], color, flip);
    else if (db <= 1e-5) f.face([a0, a1, b0], color, flip);
    else f.face([a0, a1, b1, b0], color, flip);
  };
  const bedFloor = 0x202329, bedWall = 0x282c34;
  for (let i = 1; i < sections.length; i++) {
    const [a, b] = [sections[i - 1], sections[i]];
    const zA = z[i - 1], zB = z[i], midZ = (zA + zB) / 2;
    const panelPaint = paintAt(midZ);
    for (let s = 0; s < 2; s++) {
      const flip = s === 0;
      f.face([a[s][0], a[s][1], b[s][1], b[s][0]], TRIM, flip);
      if (stripe) {
        const aS0 = wallPoint(a[s], stripe.y0), aS1 = wallPoint(a[s], stripe.y1);
        const bS0 = wallPoint(b[s], stripe.y0), bS1 = wallPoint(b[s], stripe.y1);
        emitBand(a[s][1], aS0, bS0, b[s][1], lowerPaintAt(midZ), flip);
        emitBand(aS0, aS1, bS1, bS0, stripe.colorAt(midZ), flip);
        emitBand(aS1, a[s][2], b[s][2], bS1, panelPaint, flip);
      } else {
        f.face([a[s][1], a[s][2], b[s][2], b[s][1]], panelPaint, flip);
      }
      f.face([a[s][2], a[s][3], b[s][3], b[s][2]], panelPaint, flip);
    }
    if (bed && zA >= bed.z0 - 1e-6 && zB <= bed.z1 + 1e-6) {
      const iw = bed.innerW, fy = bed.floorY;
      const topA = a[0][3][1], topB = b[0][3][1];
      const il0 = [-iw, topA, zA], il1 = [-iw, topB, zB];
      const ir0 = [iw, topA, zA], ir1 = [iw, topB, zB];
      const fl0 = [-iw, fy, zA], fl1 = [-iw, fy, zB];
      const fr0 = [iw, fy, zA], fr1 = [iw, fy, zB];
      f.face([a[0][3], b[0][3], il1, il0], paint);
      f.face([ir0, ir1, b[1][3], a[1][3]], paint);
      f.face([fl0, fl1, fr1, fr0], bedFloor);
      f.face([fl0, il0, il1, fl1], bedWall);
      f.face([fr0, ir0, ir1, fr1], bedWall, true);
    } else {
      f.face([a[0][3], b[0][3], b[1][3], a[1][3]], panelPaint);
    }
    f.face([a[0][0], a[1][0], b[1][0], b[0][0]], TRIM);
  }
  // A single opaque keel spans both axles without closing either exterior wheel aperture.
  if (arches.length > 0) {
    const first = arches[0], last = arches[arches.length - 1];
    const z0 = first.centre - first.half - .012, z1 = last.centre + last.half + .012;
    const yLo = .009;
    const yHi = Math.max(...arches.map((a) => a.peak)) + 0.02;
    box(f, 0, (yLo + yHi) / 2, (z0 + z1) / 2, .052, yHi - yLo, z1 - z0, 0x242326);
  }
  if (bed) {
    const [, top0] = atSection(stations, bed.z0);
    const [, top1] = atSection(stations, bed.z1);
    const iw = bed.innerW, fy = bed.floorY;
    f.face([[-iw, fy, bed.z1], [-iw, top1, bed.z1], [iw, top1, bed.z1], [iw, fy, bed.z1]], bedWall);
    f.face([[-iw, fy, bed.z0], [-iw, top0, bed.z0], [iw, top0, bed.z0], [iw, fy, bed.z0]], bedWall, true);
  }
  for (const [index, flip] of [[0, true], [sections.length - 1, false]]) {
    if (options?.openFrontCap && index === sections.length - 1) continue;
    const [a, b] = sections[index];
    f.face([a[0], b[0], b[2], b[3], a[3], a[2]], paintAt(z[index]), flip);
  }
}

function patcher(f, [a, b, c, d], flip) {
  const point = (u, v) => a.map((n, k) => lerp(lerp(n, b[k], u), lerp(d[k], c[k], u), v));
  return (left, right, bottom, top, color) => {
    if (right > left && top > bottom)
      f.face([point(left, bottom), point(right, bottom), point(right, top), point(left, top)], color, flip);
  };
}

function glazing(f, corners, flip, paint, panes, glass = GLASS, recessSide = 0) {
  const patch = patcher(f, corners, flip);
  patch(0, 1, 0, .16, paint);
  patch(0, 1, .90, 1, paint);
  let previous = 0;
  for (const [left, right] of panes) {
    patch(previous, left, .16, .90, paint);
    if (recessSide === 0) patch(left, right, .16, .90, glass);
    else {
      const [a, b, c, d] = corners;
      const at = (u, v) => a.map((n, k) => lerp(lerp(n, b[k], u), lerp(d[k], c[k], u), v));
      const outside = [at(left, .16), at(right, .16), at(right, .90), at(left, .90)];
      const inset = Math.min(.016, (right - left) * .06);
      const inside = [at(left + inset, .19), at(right - inset, .19),
        at(right - inset, .87), at(left + inset, .87)].map(([x, y, z]) => [x - recessSide * .015, y, z]);
      for (let i = 0; i < 4; i++) {
        const j = (i + 1) % 4;
        f.face([outside[i], outside[j], inside[j], inside[i]], 0x20262a, flip);
      }
      f.face(inside, glass, flip);
      const innerGlass = patcher(f, inside.map(([x, y, z]) => [x + recessSide * .001, y, z]), flip);
      innerGlass(.27, .79, 0, .24, 0x18232b);
      innerGlass(.48, .72, .24, .48, 0x18232b);
      innerGlass(.49, .70, .48, .52, 0x1d2931);
    }
    previous = right;
  }
  patch(previous, 1, .16, .90, paint);
}

function roof(f, rear, front, top, paint) {
  const crown = ([a, b]) => [a, [a[0] * .83, top, a[2]], [b[0] * .83, top, b[2]], b];
  const a = crown(rear), b = crown(front);
  for (let i = 0; i < 3; i++)
    f.face([a[i], b[i], b[i + 1], a[i + 1]], paint);
  f.face([a[0], a[1], a[2], a[3]], paint);
  f.face([b[0], b[3], b[2], b[1]], paint);
}

function carCabin(f, p, paint, kind, visor = null) {
  const edge = (width, y, z) => [[-width, y, z], [width, y, z]];
  const [r, rTop, rw, rTw] = p.rear, [n, nTop, nw, nTw] = p.front;
  const lower = p.belt - .027;
  const a = edge(rw, lower, r), b = edge(nw, lower, n);
  const c = edge(rTw, p.roof - .030, rTop), d = edge(nTw, p.roof - .030, nTop);
  glazing(f, [a[0], a[1], c[1], c[0]], true, paint,
    kind === "van" ? [[.065, .479], [.521, .935]] : [[.092, .908]], 0x0e1f34);
  glazing(f, [b[0], b[1], d[1], d[0]], false, paint, [[.066, .934]], 0x11253d);
  for (let s = 0; s < 2; s++) {
    const van = kind === "van";
    glazing(f, [b[s], a[s], c[s], d[s]], s === 0, paint, p.panes,
      van ? 0x364852 : CAR_GLASS, van ? (s ? 1 : -1) : 0);
  }
  roof(f, c, d, p.roof, paint);
  windshieldWipers(f, p);
  if (visor) {
    const onGlass = (u, t) => [u * lerp(nw, nTw, t), lerp(lower, p.roof - .030, t), lerp(n, nTop, t) + .002];
    f.decal(visor, [onGlass(-.69, .743), onGlass(.69, .743), onGlass(.69, .889), onGlass(-.69, .889)]);
  }
}

function windshieldWipers(f, p) {
  const [n, nTop, nw, nTw] = p.front;
  const lower = p.belt - .027, upper = p.roof - .030;
  // Cowl plenum strip along windshield base plus twin angled wiper blades.
  f.face([
    [-nw * .88, lower + .004, n + .014], [nw * .88, lower + .004, n + .014],
    [nw * .88, lower + .016, n + .002], [-nw * .88, lower + .016, n + .002],
  ], WIPER);
  const onGlass = (u, v, lift = .006) => {
    const w = lerp(nw, nTw, v);
    return [u * w, lerp(lower, upper, v) + lift * .65, lerp(n, nTop, v) + lift];
  };
  for (const [u0, u1, v0, v1] of [[-.68, -.06, .048, .125], [.04, .64, .048, .122]]) {
    f.face([
      onGlass(u0, v0, .005), onGlass(u1, v1, .005),
      onGlass(u1, v1 + .020, .008), onGlass(u0, v0 + .020, .008),
    ], WIPER);
  }
}

function sideMirror(f, side, p, paint) {
  const z0 = p.front[0] - .062, z1 = p.front[0] - .020;
  const yMid = Math.max(p.belt + .036, .585);
  const xRoot = p.front[2] - .006, xNeck = .456, xOuter = .4995;
  // Stalk connecting A-pillar sail panel to mirror housing (visible top & front).
  const [sx0, sx1] = side < 0 ? [-xNeck, -xRoot] : [xRoot, xNeck];
  const sz0 = z0 + .010, sz1 = z1 - .006;
  f.face([[sx0, yMid - .004, sz0], [sx0, yMid - .004, sz1], [sx1, yMid - .004, sz1], [sx1, yMid - .004, sz0]], TRIM);
  f.face([[sx0, yMid - .014, sz1], [sx1, yMid - .014, sz1], [sx1, yMid - .004, sz1], [sx0, yMid - .004, sz1]], TRIM);
  // Sculpted tapered aerodynamic mirror shell + rear reflective glass face.
  const [xa0, xb0] = side < 0 ? [-xOuter, -xNeck] : [xNeck, xOuter];
  const [xa1, xb1] = side < 0 ? [-xOuter + .008, -xNeck - .003] : [xNeck + .003, xOuter - .008];
  const pts = [
    [xa0, yMid - .021, z0], [xb0, yMid - .021, z0], [xb1, yMid - .014, z1], [xa1, yMid - .014, z1],
    [xa0, yMid + .021, z0], [xb0, yMid + .021, z0], [xb1, yMid + .015, z1], [xa1, yMid + .015, z1],
  ];
  f.face([pts[0], pts[1], pts[2], pts[3]], TRIM);
  f.face([pts[4], pts[7], pts[6], pts[5]], paint);
  f.face([pts[2], pts[6], pts[7], pts[3]], paint);
  if (side > 0) f.face([pts[1], pts[5], pts[6], pts[2]], paint);
  else f.face([pts[3], pts[7], pts[4], pts[0]], paint);
  f.face([pts[0], pts[4], pts[5], pts[1]], MIRROR_GLASS);
}

function rearTailpipe(f, p) {
  const cx = -(p.ends[0] - .115), cy = p.sill + .019;
  const zFront = -.458, zBack = -.4995, r = .0155, steps = 5;
  const ring = Array.from({ length: steps }, (_, i) => {
    const a = (i * Math.PI * 2) / steps;
    return [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
  });
  for (let i = 0; i < steps; i++) {
    const [x0, y0] = ring[i], [x1, y1] = ring[(i + 1) % steps];
    f.face([[x0, y0, zFront], [x1, y1, zFront], [x1, y1, zBack], [x0, y0, zBack]], EXHAUST);
  }
  f.face(ring.map(([x, y]) => [cx + (x - cx) * .72, cy + (y - cy) * .72, zBack]), AIR_DAM, true);
}

function quadEnd(f, end, x0, x1, y0, y1, color, depth) {
  const z = end * depth;
  f.face([[x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]], color, end < 0);
}

function plateEnd(f, plate, end, halfW, y0, y1, depth) {
  quadEnd(f, end, -halfW - .005, halfW + .005, y0 - .004, y1 + .004, 0xd4cbb0, depth - .00015);
  f.decal(plate, cairoDecalCorners(-halfW, halfW, y0, y1, depth * end, end));
}

function protrudingBumper(f, end, halfW, y0, y1, zBack, zFront, color) {
  const zb = end * zBack, zf = end * zFront, flip = end < 0;
  const hwIn = halfW + .010;
  f.face([[-halfW, y0, zf], [halfW, y0, zf], [halfW, y1, zf], [-halfW, y1, zf]], color, flip);
  f.face([[-hwIn, y1, zb], [hwIn, y1, zb], [halfW, y1, zf], [-halfW, y1, zf]], color, !flip);
  f.face([[-halfW, y0, zf], [halfW, y0, zf], [hwIn, y0, zb], [-hwIn, y0, zb]], color, !flip);
  f.face([[-hwIn, y0, zb], [-halfW, y0, zf], [-halfW, y1, zf], [-hwIn, y1, zb]], color, flip);
  f.face([[halfW, y0, zf], [hwIn, y0, zb], [hwIn, y1, zb], [halfW, y1, zf]], color, flip);
}

function carEnds(f, p, kind, paint, plate, stripeColor = null, classic = false) {
  const [rear, front] = p.ends;
  const lightY = p.nose - (kind === "van" ? .105 : .116);
  const rearY = p.tail - .105;
  const split = kind === "suv" ? .200 : .191;
  const gy0 = lightY - .037, gy1 = p.nose - .025;
  const yBot = p.sill + .015, shoulderY = p.nose - .049, topHalf = front - .039;

  // Sculpted 3D front nose surround framing the recessed radiator grille cavity (z = 0.486).
  f.face([[-front + .033, yBot, .493], [front - .033, yBot, .493], [front, gy0, .494], [-front, gy0, .494]], paint);
  f.face([[-topHalf, gy1, .495], [topHalf, gy1, .495], [topHalf, p.nose, .493], [-topHalf, p.nose, .493]], paint);
  f.face([[-front, gy0, .494], [-split, gy0, .495], [-split, gy1, .495], [-topHalf, p.nose, .493], [-front, shoulderY, .493]], paint);
  f.face([[split, gy0, .495], [front, gy0, .494], [front, shoulderY, .493], [topHalf, p.nose, .493], [split, gy1, .495]], paint);

  const gx = split - .018, cy0 = gy0 + .008, cy1 = gy1 - .008;
  f.face([[-split, gy1, .495], [split, gy1, .495], [gx, cy1, .486], [-gx, cy1, .486]], paint);
  f.face([[-gx, cy0, .486], [gx, cy0, .486], [split, gy0, .495], [-split, gy0, .495]], paint);
  f.face([[-split, gy0, .495], [-gx, cy0, .486], [-gx, cy1, .486], [-split, gy1, .495]], paint);
  f.face([[gx, cy0, .486], [split, gy0, .495], [split, gy1, .495], [gx, cy1, .486]], paint);
  quadEnd(f, 1, -gx, gx, cy0, cy1, 0x161920, .486);
  quadEnd(f, 1, -gx + .012, gx - .012, lightY + .012, lightY + .025, 0x8c939e, .4895);
  quadEnd(f, 1, -gx + .012, gx - .012, lightY + .044, lightY + .056, 0x8c939e, .4895);

  if (stripeColor !== null) {
    quadEnd(f, 1, -front + .016, front - .016, p.sill + .108, gy0 - .004, stripeColor, .4948);
    quadEnd(f, -1, -rear + .020, rear - .020, p.sill + .112, rearY - .028, stripeColor, .496);
  }

  // Bold projecting front & rear TRIM bumper beams (depth = 0.500, with recessed center plate pocket at front).
  const fbHalf = front - .020, fbY0 = p.sill + .038, fbY1 = p.sill + .096;
  protrudingBumper(f, 1, fbHalf, fbY0, fbY1, .487, .4988, TRIM);
  quadEnd(f, 1, -fbHalf, -.104, fbY0, fbY1, TRIM, .500);
  quadEnd(f, 1, .104, fbHalf, fbY0, fbY1, TRIM, .500);
  protrudingBumper(f, -1, rear - .018, p.sill + .032, p.sill + .094, .487, .500, TRIM);

  // Front lower air-dam recess & chin splitter lip.
  const damHalf = Math.min(front - .040, split * 1.18);
  const damY0 = p.sill + .017, damY1 = p.sill + .038;
  f.face([[-damHalf, damY0, .486], [damHalf, damY0, .486], [damHalf, damY1, .486], [-damHalf, damY1, .486]], AIR_DAM);
  f.face([[-damHalf, damY1, .486], [damHalf, damY1, .486], [damHalf, damY1, .498], [-damHalf, damY1, .498]], AIR_DAM);
  const spHalf = front - .020, spY0 = p.sill + .007, spY1 = p.sill + .018;
  f.face([[-spHalf, spY0, .5], [spHalf, spY0, .5], [spHalf, spY1, .5], [-spHalf, spY1, .5]], WIPER);
  f.face([[-spHalf, spY1, .5], [spHalf, spY1, .5], [spHalf, spY1, .486], [-spHalf, spY1, .486]], TRIM);

  // Front & rear license plates.
  quadEnd(f, 1, -.103, .103, p.sill + .027, p.sill + .102, WIPER, .4993);
  plateEnd(f, plate, 1, .092, p.sill + .030, p.sill + .099, .4996);
  plateEnd(f, plate, -1, .092, rearY - .044, rearY + .026, .4975);
  rearTailpipe(f, p);
  for (const side of [-1, 1]) {
    const lens = (end, inner, outer, y0, y1, color, z) => side < 0
      ? quadEnd(f, end, -outer, -inner, y0, y1, color, z)
      : quadEnd(f, end, inner, outer, y0, y1, color, z);
    lens(1, split + .012, front - .013, lightY - .008, p.nose - .016, TRIM, .497);
    if (classic) {
      lens(1, split + .026, front - .064, lightY + .009, p.nose - .032, LAMP, .500);
    } else {
      const contour = [
        [side * (split + .028), lightY + .013, .500],
        [side * (front - .062), lightY + .025, .500],
        [side * (front - .067), p.nose - .037, .4998],
        [side * (split + .026), p.nose - .052, .500],
      ];
      f.face(contour, LAMP, side < 0);
    }
    lens(1, front - .059, front - .023, lightY + .009, p.nose - .032, AMBER, .500);
    lens(-1, rear - .171, rear - .020, rearY, p.tail - .018, TAIL, .4975);
    lens(-1, rear - .150, rear - .038, rearY + .010, rearY + .030, AMBER, .500);
  }
}

function car(f, p, arches, kind, style) {
  const { paint, plate, vanStripe, nativePolice, taxi, classic, visor, sign, taxiMount } = style;
  const isTaxi = kind === "taxi", isVan = kind === "van";
  const inDoors = z => z > -.243 && z < .218;
  const cabinPaint = nativePolice || taxi === 1 ? (nativePolice ? PATROL_WHITE : TAXI_WHITE) : paint;
  const endsPaint = nativePolice ? PATROL_NAVY : taxi === 1 || taxi === 2 ? TAXI_BLACK : paint;
  const paintAt = z => nativePolice || isTaxi ? (inDoors(z) ? cabinPaint : endsPaint) : paint;
  const stripe = isVan
    ? { y0: .358, y1: .457, colorAt: () => vanStripe }
    : isTaxi ? { y0: .365, y1: .521, colorAt: z => taxi === 0 && inDoors(z) ? TAXI_BELT
      : taxi === 2 ? (inDoors(z) ? TAXI_BLACK : 0xc87d32) : paintAt(z) }
      : null;
  body(
    f,
    [
      [-.493, p.ends[0], p.tail, p.sill + .013],
      [-.435, .5, p.belt - .015, p.sill],
      [-.27, .5, p.belt, p.sill],
      [.26, .5, p.belt, p.sill],
      [.432, .5, lerp(p.belt, p.nose, .38), p.sill],
      [.493, p.ends[1], p.nose, p.sill + .015],
    ],
    arches,
    paint,
    p.cladding,
    null,
    {
      openFrontCap: true, stripe, paintAt,
      lowerPaintAt: taxi === 1 || taxi === 2 ? () => TAXI_BLACK : paintAt,
      colorStops: isTaxi || nativePolice ? [-.243, .218] : [],
    },
  );
  carCabin(f, p, cabinPaint, kind, visor);
  carEnds(f, p, kind, endsPaint, plate, vanStripe, classic || isTaxi);
  const handleY = isVan ? p.belt - .048 : p.belt - .098;
  for (const side of [-1, 1]) {
    sideMirror(f, side, p, cabinPaint);
    for (const z of [.041, isVan ? -.205 : -.187]) {
      box(f, side * .491, handleY, z, .018, .020, .054, TRIM);
    }
    if (isVan && side > 0) {
      const x = .484;
      f.face([[x, .499, -.397], [x, .499, -.107], [x, .510, -.107], [x, .510, -.397]], 0x262c33, true);
      f.face([[x + .001, .500, -.395], [x + .001, .500, -.109], [x + .001, .503, -.109], [x + .001, .503, -.395]], 0x77848a, true);
    }
    if (nativePolice) {
      const x = side * .4996, za = side * .111, zb = -za;
      f.decal(sign, [[x, .434, za], [x, .434, zb], [x, .502, zb], [x, .502, za]]);
    }
    if (kind === "suv")
      box(f, side * .274, .979, -.145, .044, .042, .285, TRIM);
  }
  if (isTaxi) taxiTopper(f, sign, taxiMount);
  if (isVan) vanRoofRack(f);
}

function taxiTopper(f, sign, base) {
  box(f, 0, .894, -.032, .282, .014, .086, base);
  const rings = [[-.074, .137, .900, .994], [-.065, .143, .899, .997],
    [.001, .143, .899, .997], [.010, .137, .900, .994]].map(([z, x, y, top]) =>
    [[-x, y, z], [x, y, z], [x * .975, top, z], [-x * .975, top, z]]);
  loft(f, rings, 0x554a3b);
  box(f, 0, .997, -.032, .247, .006, .068, 0xd5ad71);
  for (const end of [-1, 1]) {
    f.decal(sign, cairoDecalCorners(-.132, .132, .903, .992, end > 0 ? .0104 : -.0744, end));
  }
}

function vanRoofRack(f) {
  const steel = 0x748087;
  for (const side of [-1, 1]) {
    const x = side * .260;
    box(f, x, .979, -.084, .024, .021, .596, steel);
    for (const z of [-.348, .172]) box(f, x, .953, z, .039, .039, .026, 0x343b42);
  }
  for (const z of [-.350, -.178, -.002, .174]) box(f, 0, .990, z, .540, .020, .014, steel);
}

function pickupTruck(f, p, arches, { paint, plate, cargo }) {
  const floorY = Math.max(.418, ...(arches.map((a) => a.peak + .012)));
  const bed = { z0: -.448, z1: -.042, innerW: .386, floorY };
  body(f, [
    [-.493, p.ends[0], p.tail, p.sill + .015],
    [-.448, .5, p.belt, p.sill],
    [-.042, .5, p.belt, p.sill],
    [.26, .5, p.belt, p.sill],
    [.432, .5, lerp(p.belt, p.nose, .38), p.sill],
    [.493, p.ends[1], p.nose, p.sill + .015],
  ], arches, paint, p.cladding, bed, { openFrontCap: true });
  carCabin(f, p, paint, "pickup");
  carEnds(f, p, "suv", paint, plate);
  for (const x of [-.293, -.198, -.100, 0, .100, .198, .293]) {
    const a = x - .010, b = x + .010, y = floorY + .012, z0 = -.427, z1 = -.060;
    f.face([[a, y, z0], [a, y, z1], [b, y, z1], [b, y, z0]], 0x41454b);
    f.face([[a, floorY, z0], [a, floorY, z1], [a, y, z1], [a, y, z0]], TRIM);
    f.face([[b, floorY, z1], [b, floorY, z0], [b, y, z0], [b, y, z1]], TRIM);
  }
  const tailgateShade = new THREE.Color(paint).multiplyScalar(.88).getHex();
  fascia(f, -1, -.365, .365, p.sill + .125, p.tail - .118, tailgateShade, .496);
  box(f, 0, p.tail - .052, -.496, .148, .026, .008, TRIM);
  for (const side of [-1, 1]) {
    sideMirror(f, side, p, paint);
    box(f, side * .491, p.belt - .098, .062, .018, .020, .058, TRIM);
    box(f, side * .424, p.belt + .007, -.245, .068, .015, .408, TRIM);
  }
  pickupCargo(f, p.belt, cargo);
}

function pickupCargo(f, railY, cargo) {
  if (!cargo) return;
  if (cargo === 3) {
    const rings = [[-.449, .401, .786], [-.249, .419, .851], [-.049, .400, .776]].map(([z, x, top]) =>
      [[-x, railY, z], [x, railY, z], [x, top - .075, z], [.296, top, z], [-.284, top - .006, z], [-x, top - .070, z]]);
    loft(f, rings, 0x4c5b50);
    for (const side of [-1, 1]) {
      for (const z of [-.41, -.251, -.09]) {
        const x = side * (.407 + (z === -.251 ? .016 : 0));
        f.face([[x, railY + .012, z - .005], [x, railY + .012, z + .005],
          [x, railY + .149, z + .005], [x, railY + .149, z - .005]], 0x826b42, side > 0);
      }
    }
    return;
  }
  const wood = cargo === 1, frame = wood ? 0x806044 : 0x606469;
  const rail = wood ? 0xa27d52 : 0x747a7e, top = railY + (wood ? .241 : .280);
  for (const side of [-1, 1]) {
    for (const z of [-.425, -.306, -.181, -.060])
      box(f, side * .411, (railY + top) / 2, z, .031, top - railY, wood ? .022 : .014, frame);
    box(f, side * .411, top - .019, -.242, .040, wood ? .060 : .025, .393, rail);
  }
  for (const z of [-.425, -.060]) box(f, 0, top - .019, z, .833, .031, .014, rail);
}

function tukTuk(f, arches, { paint, plate }, wheel) {
  const canvas = 0x252327, canvasEdge = 0x1c1b20, gold = 0xd2ba75, red = 0xc74937;
  // Wide passenger tub above the rear pair, then a short, narrow front
  // apron above the exposed centre wheel; the side of the cab is open.
  body(f, [
    [-.493, .398, .420, .177], [-.410, .5, .415, .171],
    [-.190, .5, .384, .161], [.090, .405, .325, .153],
    [.175, .280, .348, .179], [.278, .197, .454, .304],
    [.411, .170, .447, .302], [.493, .139, .433, .316],
  ], arches, paint, true);
  const a = [[-.382, .396, -.461], [.382, .396, -.461]];
  const b = [[-.227, .433, .383], [.227, .433, .383]];
  const c = [[-.406, .929, -.443], [.406, .929, -.443]];
  const d = [[-.315, .917, .211], [.315, .917, .211]];
  glazing(f, [a[0], a[1], c[1], c[0]], true, canvas, [[.190, .810]], 0x0e1f34);
  glazing(f, [b[0], b[1], d[1], d[0]], false, canvasEdge, [[.084, .916]], 0x1d3140);
  const onScreen = (u, t, lift = .002) =>
    [u * lerp(.227, .315, t), lerp(.433, .917, t), lerp(.383, .211, t) + lift];
  f.face([onScreen(-.61, .168), onScreen(.57, .252),
    onScreen(.55, .269), onScreen(-.61, .185)], 0x14161a);
  f.face([onScreen(.15, .143), onScreen(.26, .230),
    onScreen(.31, .226), onScreen(.195, .142)], 0x14161a);
  for (let s = 0; s < 2; s++) {
    const patch = patcher(f, [b[s], a[s], c[s], d[s]], s === 0);
    patch(0, .076, 0, 1, TRIM);
    patch(.76, 1, 0, 1, canvas);
    patch(.076, .76, .930, 1, canvasEdge);
    const offset = s === 0 ? -.004 : .004;
    const tie = patcher(f, [b[s], a[s], c[s], d[s]].map(([x, y, z]) => [x + offset, y, z]), s === 0);
    tie(.758, .820, .260, .300, gold);
    tie(.800, .842, .050, .930, 0x35313a);
    tie(.765, .837, .255, .284, gold);
    box(f, s ? .413 : -.413, .282, -.057, .065, .023, .204, TRIM);
    fascia(f, -1, s ? .238 : -.357, s ? .357 : -.238, .310, .387, TAIL);
    const cx = s ? .334 : -.334;
    quadEnd(f, -1, cx - .063, cx + .063, .096, .211, 0x242326, .438);
    quadEnd(f, -1, cx - .052, cx + .052, .112, .129, red, .439);
    quadEnd(f, -1, cx - .048, cx + .048, .132, .144, gold, .439);
  }
  const canopyRing = (z, width, y, high) => [
    [-width, y - .020, z], [width, y - .020, z], [width, y, z], [width * .83, high - .022, z],
    [width * .48, high, z], [-width * .48, high, z], [-width * .83, high - .022, z], [-width, y, z],
  ];
  loft(f, [canopyRing(-.455, .413, .929, .987), canopyRing(-.219, .408, .929, 1), canopyRing(.224, .324, .919, .986)], canvas);
  const valance = [-.385, -.237, -.085, .085, .237, .385];
  for (let i = 0; i < valance.length - 1; i++) {
    const x0 = valance[i], x1 = valance[i + 1], low = .843 + (i % 2) * .009;
    quadEnd(f, -1, x0, x1, low, .925, canvasEdge, .4555);
    quadEnd(f, -1, x0, x1, low, low + .006, red, .456);
  }
  box(f, 0, .423, -.295, .668, .058, .161, 0xd4944e);
  box(f, 0, .492, -.375, .666, .163, .030, 0xb87838);
  mudguard(f, wheel.z, wheel.rZ * 1.10, wheel.y, wheel.y + .016, wheel.tread * .69, paint);
  for (const side of [-1, 1]) {
    forkTube(f, side * wheel.tread * .54, wheel.y, wheel.z, .428, .278, .012, .007, 0x798389);
    box(f, side * .165, .5, .255, .078, .026, .017, TRIM);
  }
  box(f, 0, .5, .255, .31, .014, .011, 0x777d80);
  fascia(f, 1, -.126, .126, .323, .424, TRIM, .497, true);
  fascia(f, 1, -.101, .101, .338, .414, 0x9e8f73, .499);
  f.glow(cairoDecalCorners(-.091, .091, .346, .406, .5), LAMP);
  fascia(f, -1, -.362, .362, .199, .232, TRIM, .5, true);
  quadEnd(f, -1, -.340, .340, .224, .231, red, .500);
  quadEnd(f, -1, -.335, .335, .208, .215, gold, .500);
  for (const x of [-.305, -.260, -.215, .215, .260, .305])
    f.glow(cairoDecalCorners(x - .006, x + .006, .233, .245, -.498, -1), 0xffc27b);
  plateEnd(f, plate, -1, .098, .252, .322, .4965);
}

function heavyTruck(f, arches, { paint, plate }) {
  const cargo = paint, cargoShade = new THREE.Color(paint).multiplyScalar(.77).getHex();
  const stripe = paint === 0xd97828 ? 0xf2ede2 : 0xe8b238;
  const steel = 0x9aa2ad, chassis = 0x22262c, rib = 0x323740;

  // Full-height cargo envelope establishes the registered dimensions. The
  // cab remains visibly lower and occupies the forward 28% of the wheelbase.
  box(f, 0, .680, -.137, 1, .590, .714, cargo);
  box(f, 0, .9835, -.137, .988, .017, .706, cargoShade);
  box(f, 0, .435, .355, .940, .650, .270, paint);
  box(f, 0, .125, .090, .720, .070, .810, chassis);
  const keelMin = arches[0].centre - arches[0].half - .010, keelMax = arches[1].centre + arches[1].half + .010;
  const keelHi = Math.max(...arches.map(({ peak }) => peak));
  box(f, 0, (.009 + keelHi) / 2, (keelMin + keelMax) / 2, .28, keelHi - .009, keelMax - keelMin, 0x242326);
  for (const side of [-1, 1]) {
    box(f, side * .355, .175, -.075, .048, .075, .735, chassis);
    box(f, side * .455, .150, -.165, .040, .045, .510, steel);
    const x = side * .506;
    f.face([[x, .6065, .216], [x, .6065, -.490], [x, .7015, -.490], [x, .7015, .216]], stripe, side < 0);
    for (const z of [-.438, -.338, -.238, -.138, -.038, .062, .162])
      box(f, side * .5035, .700, z, .011, .520, .018, rib);
    // Cylindrical tanks would require a second shell; a bevel-like faceted
    // tank remains part of the one opaque vertex-coloured traffic shell.
    box(f, side * .414, .245, -.020, .145, .165, .315, 0x777b73);
    box(f, side * .456, .180, .285, .075, .050, .180, steel);
    box(f, side * .456, .245, .318, .075, .040, .135, steel);
    box(f, side * .455, .295, .358, .082, .040, .110, steel);
    box(f, side * .481, .555, .414, .026, .370, .022, chassis);
    box(f, side * .487, .735, .416, .026, .085, .055, paint);
    const mirrorX = side * .5015;
    f.face([[mirrorX, .695, .389], [mirrorX, .695, .444], [mirrorX, .760, .444], [mirrorX, .760, .389]], MIRROR_GLASS, side > 0);
    box(f, side * .450, .085, -.405, .060, .115, .028, 0x292d2c);
  }

  // Upright cab-over glazing, sun visor, radiator and rugged lower bumper.
  fascia(f, 1, -.395, .395, .555, .720, GLASS, .491);
  box(f, 0, .745, .433, .820, .055, .080, paint);
  fascia(f, 1, -.330, .330, .300, .455, 0x252b2a, .496, true);
  for (const y of [.330, .365, .400, .435])
    fascia(f, 1, -.288, .288, y, y + .012, 0x606864, .499);
  box(f, 0, .178, .484, .955, .075, .028, steel);
  plateEnd(f, plate, 1, .081, .172, .225, .4996);
  for (const side of [-1, 1]) {
    const a = side < 0 ? [-.410, -.250] : [.250, .410];
    fascia(f, 1, a[0], a[1], .465, .545, TRIM, .497);
    fascia(f, 1, a[0] + side * -.012, a[1] + side * .012, .480, .530, LAMP, .5);
    const b = side < 0 ? [-.447, -.405] : [.405, .447];
    fascia(f, 1, b[0], b[1], .468, .530, AMBER, .4995);
  }

  // Contrasting side windows preserve a tall Egyptian cab-over profile.
  for (const side of [-1, 1]) {
    const x = side * .471;
    const xFace = side * .4735;
    f.face([[xFace, .545, .245], [xFace, .545, .420], [xFace, .706, .420], [xFace, .706, .245]], GLASS, side > 0);
    box(f, x, .505, .305, .018, .030, .135, TRIM);
  }

  // Rear double cargo doors, hinges, locking rods, lamp stacks and underride.
  fascia(f, -1, -.474, -.012, .405, .960, cargoShade, .497);
  fascia(f, -1, .012, .474, .405, .960, cargoShade, .497);
  for (const x of [-.250, .250]) {
    box(f, x, .680, -.498, .026, .475, .002, steel);
    for (const y of [.445, .700, .910]) box(f, x, y, -.499, .090, .024, .002, rib);
  }
  box(f, 0, .175, -.462, .920, .060, .050, steel);
  plateEnd(f, plate, -1, .081, .222, .275, .4975);
  for (const side of [-1, 1]) {
    const x = side * .410;
    fascia(f, -1, x - .052, x + .052, .230, .340, TRIM, .498);
    fascia(f, -1, x - .040, x + .040, .285, .328, TAIL, .5);
    fascia(f, -1, x - .040, x + .040, .238, .278, AMBER, .499);
  }
  for (const x of [-.430, 0, .430]) {
    box(f, x, .996, -.486, .042, .008, .018, x === 0 ? TAIL : AMBER);
    box(f, x, .996, .205, .042, .008, .018, AMBER);
  }
}

function deliveryMotorcycle(f, { paint, plate, sign }, wheel) {
  const steel = 0x6f7479, casing = 0x383e44, rubber = 0x242529;
  const rearZ = wheel.rear, frontZ = wheel.z;
  const frame = [
    [-.175, .295, .115, .176], [-.041, .312, .165, .190], [.140, .363, .147, .190], [.264, .549, .083, .161],
  ].map(([z, y, x, h]) => [[-x, y - h / 2, z], [x, y - h / 2, z], [x, y + h / 2, z], [-x, y + h / 2, z]]);
  loft(f, frame, casing);
  const tank = [[-.126, .571, .131, .049], [.010, .619, .222, .119], [.145, .636, .200, .111],
    [.214, .635, .111, .080]].map(([z, y, x, h]) => Array.from({ length: 8 }, (_, i) => {
    const a = i * Math.PI / 4;
    return [x * Math.cos(a), y + h * Math.sin(a), z];
  }));
  loft(f, tank, paint);
  box(f, 0, .738, .050, .069, .025, .046, steel);
  const seat = [[-.317, .143, .607], [-.257, .196, .636], [-.097, .167, .635], [-.062, .129, .613]]
    .map(([z, x, h]) => [[-x, .578, z], [x, .578, z], [x * .92, h, z], [-x * .92, h, z]]);
  loft(f, seat, rubber);
  mudguard(f, frontZ, wheel.rZ * 1.08, wheel.y, wheel.y + .015, wheel.tread * .76, paint);
  mudguard(f, rearZ, wheel.rZ * 1.06, wheel.y, wheel.y + .011, wheel.tread * .78, rubber);
  for (const side of [-1, 1]) {
    forkTube(f, side * wheel.tread * .605, wheel.y, frontZ, .705, .212, .027, .009, steel);
    box(f, side * .418, .764, .204, .164, .037, .028, rubber);
    box(f, side * .174, .278, -.188, .046, .044, .313, side < 0 ? casing : 0x74706b);
  }
  box(f, 0, .765, .204, .717, .017, .014, steel);
  box(f, 0, .672, -.321, .503, .025, .218, steel);
  box(f, 0, .824, -.341, .553, .292, .231, 0x653d2c);
  box(f, 0, .983, -.341, .569, .034, .241, 0x3c2d2a);
  f.decal(sign, cairoDecalCorners(-.243, .243, .807, .915, -.458, -1));
  f.glow(cairoDecalCorners(-.217, .217, .740, .758, -.458, -1), 0xe9a34c);
  box(f, 0, .414, -.468, .282, .125, .064, rubber);
  f.glow(cairoDecalCorners(-.076, .076, .447, .475, -.5, -1), TAIL);
  plateEnd(f, plate, -1, .115, .332, .407, .4996);
  fascia(f, 1, -.128, .128, .623, .724, casing, .498, true);
  f.glow(cairoDecalCorners(-.088, .088, .646, .700, .500), LAMP);
  box(f, 0, .672, .449, .215, .083, .084, casing);
}

function tireGeometry(radius, thickness, compact) {
  const f = facets(), steps = 12;
  const treadProfile = compact ? [[-.5, .81], [0, 1], [.5, .81]] : [
    [-.5, .81], [-.34, 1], [.34, 1], [.5, .81],
  ];
  const outerRings = treadProfile.map(([x, r]) => Array.from({ length: steps }, (_, i) => {
    const a = i * Math.PI * 2 / steps;
    return [x * thickness, r * radius * Math.cos(a), r * radius * Math.sin(a)];
  }));
  for (let i = 0; i < steps; i++) {
    const j = (i + 1) % steps;
    for (let k = 0; k < outerRings.length - 1; k++)
      f.face(
        [outerRings[k][i], outerRings[k][j], outerRings[k + 1][j], outerRings[k + 1][i]],
        k === 1 && i % 2 ? 0x262930 : RUBBER,
      );
  }
  for (const side of [-1, 1]) {
    const flip = side < 0;
    const point = (index, r, x) => {
      const a = index * Math.PI * 2 / steps;
      return [side * thickness * x, radius * r * Math.cos(a), radius * r * Math.sin(a)];
    };
    const center = [side * thickness * .22, 0, 0];
    for (let s = 0; s < steps / 2; s++) {
      const i = s * 2, m = i + 1, j = (i + 2) % steps;
      const b0 = point(i, .54, .5), b1 = point(j, .54, .5);
      const s0 = point(i, .81, .5), sm = point(m, .81, .5), s1 = point(j, .81, .5);
      f.face([b0, s0, sm], RUBBER, flip);
      f.face([b0, sm, s1], RUBBER, flip);
      f.face([b0, s1, b1], RUBBER, flip);
      if (compact) {
        f.face([center, b0, b1], s % 2 === 0 ? RIM_ALLOY : RIM_SPOKE, flip);
      } else {
        const l0 = point(i, .33, .36), l1 = point(j, .33, .36);
        f.face([l0, b0, b1, l1], RIM_ALLOY, flip);
        f.face([center, l0, l1], s % 2 === 0 ? RIM_WELL : RIM_SPOKE, flip);
      }
    }
  }
  return f.geometry();
}

const ownedModels = new WeakMap();
function defineHidden(target, key, value) {
  if (!target) return value;
  Object.defineProperty(target, key, {
    value,
    writable: true,
    configurable: true,
    enumerable: false,
  });
  return value;
}

const shellRest = new WeakMap();
const MAX_SHARED_DAMAGED_PER_SOURCE = 8;
const PREWARM_DAMAGED_PER_SOURCE = 4;
const shellTemplates = new Map(), tireTemplates = new Map();
const MAX_TRAFFIC_TEMPLATES = 48;

function geometryTemplate(cache, key, build) {
  let geometry = cache.get(key);
  if (geometry) cache.delete(key);
  else geometry = build();
  cache.set(key, geometry);
  if (cache.size > MAX_TRAFFIC_TEMPLATES) cache.delete(cache.keys().next().value);
  return geometry;
}
const normalRest = new WeakMap();

// Non-indexed shells have hard facets. For indexed panels, update the exact
// area-weighted normals by applying only the changed triangles' contributions.
export function prepareCrashNormals(geometry) {
  let rest = normalRest.get(geometry);
  if (rest) return rest;
  const { position, normal } = geometry.attributes;
  const indices = geometry.index?.array;
  const normals = normal.array.slice();
  const sums = indices ? new Float64Array(position.count * 3) : null;
  if (indices) {
    const p = position.array;
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
      const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
      const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
      const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
      sums[a] += x; sums[a + 1] += y; sums[a + 2] += z;
      sums[b] += x; sums[b + 1] += y; sums[b + 2] += z;
      sums[c] += x; sums[c + 1] += y; sums[c + 2] += z;
    }
  }
  rest = { normals, sums, indices, work: sums?.slice(), dirty: indices ? new Uint8Array(position.count) : null };
  normalRest.set(geometry, rest);
  return rest;
}

export function refreshCrashNormals(geometry, pristine, rest) {
  const { position, normal } = geometry.attributes;
  const p = position.array, n = normal.array;
  const { normals, sums, indices, work, dirty } = rest;
  n.set(normals);
  if (indices) { work.set(sums); dirty.fill(0); }
  const count = indices?.length ?? position.count;
  for (let i = 0; i < count; i += 3) {
    const va = indices ? indices[i] : i;
    const vb = indices ? indices[i + 1] : i + 1;
    const vc = indices ? indices[i + 2] : i + 2;
    const a = va * 3, b = vb * 3, c = vc * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    const rx = pristine[b] - pristine[a], ry = pristine[b + 1] - pristine[a + 1], rz = pristine[b + 2] - pristine[a + 2];
    const sx = pristine[c] - pristine[a], sy = pristine[c + 1] - pristine[a + 1], sz = pristine[c + 2] - pristine[a + 2];
    if (Math.abs(ux - rx) <= 1e-4 && Math.abs(uy - ry) <= 1e-4 && Math.abs(uz - rz) <= 1e-4 &&
        Math.abs(vx - sx) <= 1e-4 && Math.abs(vy - sy) <= 1e-4 && Math.abs(vz - sz) <= 1e-4) continue;
    let x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
    if (indices) {
      x -= ry * sz - rz * sy; y -= rz * sx - rx * sz; z -= rx * sy - ry * sx;
      work[a] += x; work[a + 1] += y; work[a + 2] += z;
      work[b] += x; work[b + 1] += y; work[b + 2] += z;
      work[c] += x; work[c + 1] += y; work[c + 2] += z;
      dirty[va] = dirty[vb] = dirty[vc] = 1;
    } else {
      const inv = 1 / (Math.sqrt(x * x + y * y + z * z) || 1);
      n[a] = n[b] = n[c] = x * inv;
      n[a + 1] = n[b + 1] = n[c + 1] = y * inv;
      n[a + 2] = n[b + 2] = n[c + 2] = z * inv;
    }
  }
  if (indices) for (let i = 0; i < dirty.length; i++) {
    if (!dirty[i]) continue;
    const j = i * 3, x = work[j], y = work[j + 1], z = work[j + 2];
    const inv = 1 / (Math.sqrt(x * x + y * y + z * z) || 1);
    n[j] = x * inv; n[j + 1] = y * inv; n[j + 2] = z * inv;
  }
  normal.needsUpdate = true;
}

const matte = (roughness) => applyCelMaterial(
  new THREE.MeshStandardMaterial({
    vertexColors: true, flatShading: true, roughness, metalness: 0, shadowSide: THREE.DoubleSide,
  }),
  TRAFFIC_CEL_OPTIONS,
);

function satinShellMaterial(cpuRoughness = 0.92) {
  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    flatShading: true,
    roughness: cpuRoughness,
    metalness: 0,
    shadowSide: THREE.DoubleSide,
  });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uDriveSatinSensorClean = CEL_GLOBAL_UNIFORMS.uCelSensorClean;
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        "#include <common>\nvarying vec3 vTrafficLocalPos;\nvarying vec3 vTrafficWorldN;",
      )
      .replace(
        "#include <beginnormal_vertex>",
        "#include <beginnormal_vertex>\nvTrafficWorldN = normalize( mat3( modelMatrix ) * objectNormal );",
      )
      .replace(
        "#include <begin_vertex>",
        "#include <begin_vertex>\nvTrafficLocalPos = vec3( position );",
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        "#include <common>\nuniform float uDriveSatinSensorClean;\nvarying vec3 vTrafficLocalPos;\nvarying vec3 vTrafficWorldN;\nfloat vDriveGlassMask;",
      )
      .replace(
        "#include <metalnessmap_fragment>",
        /* glsl */ `
        #include <metalnessmap_fragment>
        vDriveGlassMask = 0.0;
        if ( uDriveSatinSensorClean <= 0.5 ) {
          float vtxLum = dot( diffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
          float isDarkBlueGlass = step( diffuseColor.r * 2.2 + 0.002, diffuseColor.b )
            * ( 1.0 - smoothstep( 0.019, 0.025, vtxLum ) )
            * ( 1.0 - step( 0.0072, diffuseColor.r ) );
          #ifdef USE_MAP
          // Keep the dark Arabic ink from being mistaken for blue glass.
          isDarkBlueGlass *= 1.0 - step( 0.08, vMapUv.y );
          #endif
          vDriveGlassMask = isDarkBlueGlass;
          float paintMask = smoothstep( 0.022, 0.055, vtxLum ) * ( 1.0 - isDarkBlueGlass );
          roughnessFactor = mix( mix( 0.80, 0.34, paintMask ), 0.14, isDarkBlueGlass );
          metalnessFactor = mix( mix( 0.04, 0.10, paintMask ), 0.12, isDarkBlueGlass );
        }
        `,
      )
      .replace(
        "vec3 outgoingLight = totalDiffuse + totalSpecular + totalEmissiveRadiance;",
        /* glsl */ `
        vec3 outgoingLight = totalDiffuse + totalSpecular + totalEmissiveRadiance;
        if ( uDriveSatinSensorClean <= 0.5 && vDriveGlassMask > 0.5 ) {
          vec3 gNorm = normalize( geometry.normal );
          vec3 gView = normalize( geometry.viewDir );
          float gFresnel = pow( clamp( 1.0 - abs( dot( gNorm, gView ) ), 0.0, 1.0 ), 2.2 );
          float gHeight = clamp( ( vTrafficLocalPos.y - 0.82 ) / 0.58, 0.0, 1.0 );
          float upFacing = clamp( vTrafficWorldN.y, 0.0, 1.0 );
          float sunLit = clamp( dot( totalDiffuse + totalSpecular, vec3( 0.3333 ) ) * 2.1, 0.0, 1.0 );
          float skyExposure = clamp( 0.38 + 0.62 * max( upFacing, sunLit * 0.85 ), 0.38, 1.0 );
          vec3 glassBase = vec3( 0.010, 0.018, 0.032 );
          vec3 glassSky = mix( vec3( 0.095, 0.160, 0.250 ), vec3( 0.052, 0.118, 0.215 ), smoothstep( 0.06, 0.94, gHeight ) );
          float diagCoord = vTrafficLocalPos.x * 0.78 + vTrafficLocalPos.y * 1.15 - vTrafficLocalPos.z * 0.22;
          float primarySlash = 1.0 - smoothstep( 0.11, 0.21, abs( diagCoord - 1.18 ) );
          float secondarySlash = ( 1.0 - smoothstep( 0.04, 0.09, abs( diagCoord - 1.50 ) ) ) * 0.52;
          float sheenGate = ( 0.36 + 0.64 * sunLit ) * ( 0.62 + 0.38 * upFacing );
          vec3 slashTint = mix( vec3( 0.56, 0.63, 0.72 ), vec3( 0.78, 0.76, 0.72 ), gHeight );
          outgoingLight = mix( glassBase, glassSky, clamp( ( 0.11 + 0.46 * gFresnel ) * skyExposure, 0.0, 0.56 ) )
            + slashTint * ( ( primarySlash + secondarySlash ) * 0.21 * sheenGate ) + totalSpecular * 0.40;
        }
        `,
      );
  };
  mat.customProgramCacheKey = () => "drive-traffic-satin-cairo";
  return applyCelMaterial(mat, TRAFFIC_CEL_OPTIONS);
}

function markOwner(part) {
  part.userData.owned = part.material.userData.owned = true;
  part.geometry.userData = { ...part.geometry.userData, owned: true };
  return part;
}

function trafficAppearance(actor) {
  const requested = actor.kind === "parked-vehicle" ? actor.vehicleKind : actor.kind;
  const kind = hasUnifiedTrafficShape(requested) ? requested : "sedan";
  const taxiBucket = kind === "taxi" && Number.isFinite(actor.phase)
    ? Math.min(2, Math.max(0, Math.floor(actor.phase * 3)))
    : -1;
  const seed = taxiBucket >= 0 ? (0x51a70 + taxiBucket * 0x9e37) : cairoVehicleSeed(actor.phase, actor.id);
  const unit = salt => mixCairoVehicleSeed(seed ^ salt) / 0x100000000;
  const pick = (colors, salt) => colors[Math.floor(unit(salt) * colors.length)];
  const police = actor.pursuitRole === "police";
  const nativePolice = police && (kind === "suv" || kind === "sedan");
  const classic = kind === "sedan" && !police && unit(0) < .42;
  const taxiRoll = kind === "taxi" ? unit(0x682bc21e) : -1;
  const taxi = taxiBucket >= 0 ? taxiBucket : (taxiRoll < 0 ? -1 : taxiRoll < .60 ? 0 : taxiRoll < .85 ? 1 : 2);
  const taxiMount = taxi >= 0 ? (taxiBucket === 1 ? 0x323334 : 0x2e2c2a) : null;
  const vanStripe = kind === "van" ? pick(VAN_STRIPE_PAINT, 0x23cf481a) : null;
  const cargoRoll = kind === "pickup" ? unit(0x8eca68ed) : 0;
  const cargo = cargoRoll < .38 ? 0 : cargoRoll < .63 ? 1 : cargoRoll < .84 ? 2 : 3;
  const paint = nativePolice ? PATROL_WHITE
    : kind === "van" ? VAN_BODY_PAINT
      : kind === "taxi" ? [TAXI_WHITE, TAXI_BLACK, TAXI_YELLOW][taxi]
        : pick(kind === "tuktuk" ? TUK_PAINT : kind === "truck" ? TRUCK_PAINT : kind === "pickup" ? PICKUP_PAINT
          : kind === "motorcycle" ? BIKE_PAINT : classic ? CLASSIC_PAINT : STREET_PAINT, 0x24d36521);
  const plate = cairoPlateChart(police ? "police" : kind === "van" || kind === "taxi" || kind === "tuktuk" ? "commercial"
    : kind === "truck" || kind === "pickup" ? "freight" : "private", seed);
  const visor = kind === "van" ? cairoVehicleSignChart("visor", seed) : null;
  const sign = nativePolice ? cairoVehicleSignChart("police")
    : kind === "taxi" ? cairoVehicleSignChart("taxi") : kind === "motorcycle" ? cairoVehicleSignChart("delivery") : null;
  const key = [kind, paint, plate.key, nativePolice ? 1 : 0, classic ? 1 : 0, taxi, taxiMount, vanStripe, cargo, visor?.key].join(":");
  return { kind, key, paint, plate, classic, taxi, taxiMount, vanStripe, cargo, visor, sign, nativePolice };
}

export function unifiedTrafficAppearanceKey(actor) {
  return trafficAppearance(actor).key;
}

/**
 * Creates a local, asset-free model. Mount the root at the road surface and
 * apply the actor's position/heading to its parent. For each wheel, reset to
 * quaternion, yaw front wheels about +Y, then roll by signed travel/radius
 * about local +X. Neither the simulation actor nor the player rig is changed.
 */
export function createUnifiedTrafficModel(actor) {
  const { width: rawWidth, length: rawLength } = actor;
  if (![rawWidth, rawLength].every((n) => Number.isFinite(n) && n > 0))
    throw new RangeError("Traffic models require a positive finite width and length");
  const style = trafficAppearance(actor);
  const { kind } = style;
  const p = style.classic ? CLASSIC_SEDAN : SHAPES[kind], tuk = kind === "tuktuk";
  const clampOversizedTuk = tuk && rawLength > 3.3 && (actor.kind === "parked-vehicle" || !(actor.height > 1.85));
  const width = clampOversizedTuk ? Math.min(rawWidth, 1.54) : rawWidth;
  const length = clampOversizedTuk ? Math.min(rawLength, 2.94) : rawLength;
  const height = Number.isFinite(actor.height) && actor.height > 0 ? actor.height : p.height;
  const bike = kind === "motorcycle";
  const radius = Math.min(height * p.tire, width * (bike ? .47 : .23), length * (bike ? .16 : .09));
  const thickness = Math.min(width * p.tread, radius * .84);
  const truck = kind === "truck";
  const axle = tuk ? [-.321, .334] : bike ? [-.330, .335] : truck ? [-.300, .340]
    : kind === "pickup" ? [-.295, .322] : [-.310, .310];
  const half = (Math.hypot(radius, thickness / 2) + length * .010) / length;
  const peak = 2 * radius / height + .023;
  const arches = (tuk ? [axle[0]] : axle).map((centre) => ({ centre, half, peak }));
  const shellMaterial = satinShellMaterial(.92);
  const textured = bindCairoVehicleAtlas(shellMaterial);
  const templateKey = `${style.key}:${width}:${height}:${length}:${Number(textured)}`;
  const template = geometryTemplate(shellTemplates, templateKey, () => {
    const f = facets(truck ? width * (.5 / TRUCK_SHELL_HALF_X) : width, height, length, textured);
    const wheel = { rear: axle[0], z: axle[1], y: radius / height, rZ: radius / length, tread: thickness / width };
    if (tuk) tukTuk(f, arches, style, wheel);
    else if (bike) deliveryMotorcycle(f, style, wheel);
    else if (truck) heavyTruck(f, arches, style);
    else if (kind === "pickup") pickupTruck(f, p, arches, style);
    else car(f, p, arches, kind, style);
    const geometry = f.geometry();
    // The legacy splitter is safe for colored faces, but would drop the atlas UVs.
    if (!style.nativePolice || !textured) return geometry;
    const patrol = mergeVertices(geometry);
    geometry.dispose();
    return patrol;
  });
  const rest = prepareShellRest(template);
  const root = new THREE.Group();
  root.name = `traffic-${kind}`;
  root.userData.cairoMarkings = {
    plateStyle: style.plate.style,
    taxiBacklightGain: kind === "taxi" && textured ? CAIRO_TAXI_BACKLIGHT_GAIN : 0,
  };
  const shellGeometry = template.clone();
  registerShellRest(shellGeometry, rest);
  const shell = markOwner(new TrafficShell(shellGeometry, shellMaterial));
  shell.name = "traffic-shell";
  if (style.nativePolice) shell.userData.egyptianPatrolLivery = true;
  shell.userData.crashSignature = 0;
  shell.castShadow = true;
  shell.receiveShadow = kind !== "truck";
  root.add(shell);
  defineHidden(root.userData, "trafficShell", shell);
  prewarmTrafficCrashDamage(shell);

  const compactTire = kind !== "suv" && kind !== "sedan" && kind !== "taxi";
  const tire = geometryTemplate(tireTemplates, `${radius}:${thickness}:${Number(compactTire)}`,
    () => tireGeometry(radius, thickness, compactTire)).clone();
  const tireMaterial = matte(.97);
  const wheels = [];
  // Leave room inside the body envelope for the swept front treads at lock.
  const s = Math.sin(VEHICLE.maxSteer), c = Math.cos(VEHICLE.maxSteer);
  const sideAllowance = Math.max(radius * s + thickness * .34 * c, radius * .81 * s + thickness * .5 * c);
  const trackHalf = width / 2 - sideAllowance - width * .01;
  for (const front of [true, false]) {
    for (const side of bike || (tuk && front) ? [0] : [-1, 1]) {
      const part = new THREE.Mesh(tire, tireMaterial);
      part.name = `wheel-${front ? "front" : "rear"}-${side < 0 ? "left" : side > 0 ? "right" : "center"}`;
      part.position.set(side * trackHalf, radius, axle[Number(front)] * length);
      if (tuk && front) part.scale.x = .78;
      part.castShadow = true;
      part.receiveShadow = true;
      root.add(part);
      wheels.push({ part, front, quaternion: part.quaternion.clone(), radius });
    }
  }
  // Within this instance the wheels borrow one pair of resources. Flag one
  // custodian so WorldView's legacy `userData.owned` traversal disposes it once.
  ownedModels.set(root, { shell, shellGeometry, wheel: markOwner(wheels[0].part) });
  return { root, wheels };
}

const clamp01 = (n) => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0);

function prepareShellRest(source) {
  let rest = shellRest.get(source);
  if (rest) return rest;
  if (!source.boundingBox) source.computeBoundingBox();
  if (!source.boundingSphere) source.computeBoundingSphere();
  const { min, max } = source.boundingBox;
  const width = Math.max(.4, max.x - min.x);
  const height = Math.max(.4, max.y - min.y);
  const length = Math.max(.8, max.z - min.z);
  const cx = (min.x + max.x) / 2, cz = (min.z + max.z) / 2;
  const positions = source.attributes.position.array.slice();
  const colors = source.attributes.color?.array.slice();
  const count = positions.length / 3;
  const coefficients = new Float32Array(count * 12);
  const scuffWeights = new Float32Array(count);
  const masks = new Uint8Array(count);
  let padX = 0, padY = 0, padZ = 0;
  for (let i = 0; i < count; i++) {
    const j = i * 3;
    const xn = (positions[j] - cx) / width;
    const yn = (positions[j + 1] - min.y) / height;
    const zn = (positions[j + 2] - cz) / length;
    scuffWeights[i] = clamp01((zn - .05) / .16) * clamp01((yn - .20) / .20);
    let px = 0, py = 0, pz = 0;
    for (let side = 0; side < 4; side++) {
      let dx = 0, dy = 0, dz = 0;
      if (side === 0) {
        if (zn > .18) {
          const ft = clamp01((zn - .18) / .32);
          const lat = .76 + .24 * Math.cos(xn * Math.PI * 1.4) + .08 * Math.cos(xn * 11);
          dz -= length * .115 * (ft ** 1.3) * lat;
        }
        if (zn > .16 && zn < .45 && yn > .34) {
          const hoodArch = Math.sin(Math.PI * clamp01((zn - .16) / .29));
          const hoodLat = Math.max(.25, 1 - (xn / .52) ** 2);
          dy += height * .115 * hoodArch * (.52 + .48 * hoodLat);
        }
        if (zn > .36 && yn < .36) {
          const bt = clamp01((zn - .36) / .14);
          const corner = .35 + .65 * Math.min(1, Math.abs(xn) / .40);
          dy -= height * .075 * bt * corner;
          dx -= Math.sign(xn) * width * .042 * bt * Math.min(1, Math.abs(xn) * 2);
        }
      }

      if (side === 1) {
        if (zn < -.18) {
          const rt = clamp01((-zn - .18) / .32);
          dz += length * .098 * (rt ** 1.3) * (.82 + .18 * Math.cos(xn * 9));
        }
        if (zn < -.20 && zn > -.44 && yn > .36) {
          const trunkArch = Math.sin(Math.PI * clamp01((-zn - .20) / .24));
          dy += height * .055 * trunkArch * Math.max(0, 1 - (xn / .45) ** 2);
        }
        if (zn < -.36 && yn < .36) {
          const rbt = clamp01((-zn - .36) / .14);
          dy -= height * .068 * rbt * (.35 + .65 * Math.min(1, Math.abs(xn) / .40));
        }
      }

      if (side >= 2) {
        const alongZ = Math.max(0, 1 - (zn / .46) ** 2);
        const vert = yn < .86 ? .28 + .72 * Math.sin(Math.PI * clamp01(yn / .86)) : .12;
        const ripple = .78 + .22 * Math.sin(zn * 18 + yn * 8);
        if (side === 2 && xn < -.16) {
          const lt = clamp01((-xn - .16) / .34);
          dx += width * .105 * lt * alongZ * vert * ripple;
          dy -= height * .020 * lt * alongZ * Math.sin(zn * 13);
        }
        if (side === 3 && xn > .16) {
          const rt = clamp01((xn - .16) / .34);
          dx -= width * .105 * rt * alongZ * vert * ripple;
          dy += height * .020 * rt * alongZ * Math.cos(zn * 13);
        }
      }

      const k = i * 12 + side * 3;
      coefficients[k] = dx; coefficients[k + 1] = dy; coefficients[k + 2] = dz;
      if (dx || dy || dz) masks[i] |= 1 << side;
      px += Math.abs(dx); py += Math.abs(dy); pz += Math.abs(dz);
    }
    padX = Math.max(padX, px); padY = Math.max(padY, py); padZ = Math.max(padZ, pz);
  }
  const pad = new THREE.Vector3(padX + 1e-4, padY + 1e-4, padZ + 1e-4);
  const box = source.boundingBox.clone().expandByVector(pad);
  const sphere = source.boundingSphere.clone();
  sphere.radius += pad.length();
  rest = { positions, colors, coefficients, masks, scuffWeights, box, sphere,
    normals: prepareCrashNormals(source),
    strainX: 10 / width, strainY: 1 / (height * .09), strainZ: 10 / length };
  return registerShellRest(source, rest);
}

function registerShellRest(source, metadata) {
  const rest = { ...metadata, freePool: [], prewarmed: false, disposed: false };
  shellRest.set(source, rest);
  source.addEventListener("dispose", () => {
    rest.disposed = true;
    while (rest.freePool.length) rest.freePool.pop().dispose();
  });
  return rest;
}

function cloneDamagedGeometry(source, rest) {
  const geometry = source.clone();
  geometry.boundingBox.copy(rest.box);
  geometry.boundingSphere.copy(rest.sphere);
  for (const key of ["position", "normal", "color"]) geometry.attributes[key]?.setUsage(THREE.DynamicDrawUsage);
  // BufferGeometry.clone() shares userData; lease flags must not mutate the source.
  geometry.userData = { ...geometry.userData, owned: false };
  geometry.addEventListener("dispose", () => {
    // Legacy WorldView teardown can dispose the damaged geometry of an owned model directly.
    if (geometry.userData.owned && source.userData.owned) {
      source.userData.owned = false;
      source.dispose();
    }
    geometry.userData.owned = false;
  });
  return geometry;
}

function recycleDamagedGeometry(source, geometry) {
  geometry.userData.owned = false;
  const rest = shellRest.get(source);
  // Pooled buffers are never rendered; the next lease rewrites all mutable attributes from rest.
  if (rest && !rest.disposed && rest.freePool.length < MAX_SHARED_DAMAGED_PER_SOURCE) rest.freePool.push(geometry);
  else geometry.dispose();
}

export function prewarmTrafficCrashDamage(root) {
  const shell = root?.isMesh ? root : root?.getObjectByName?.("traffic-shell");
  if (!shell?.geometry?.attributes.normal || shell.userData.damagedGeometry === shell.geometry) return;
  const source = shell.geometry;
  const rest = prepareShellRest(source);
  if (rest.prewarmed || rest.disposed) return;
  while (rest.freePool.length < PREWARM_DAMAGED_PER_SOURCE) rest.freePool.push(cloneDamagedGeometry(source, rest));
  rest.prewarmed = true;
}

class TrafficShell extends THREE.Mesh {
  copy(source, recursive) {
    super.copy(source, recursive);
    this.geometry = source.userData.pristineGeometry ?? source.geometry;
    this.userData.crashSignature = 0;
    this.userData.owned = false;
    return this;
  }
}

/**
 * Visibly crumples and scuffs a procedural traffic/police shell in place.
 * Borrows a deformable buffer for the hit and returns it when pristine again.
 */
export function applyTrafficCrashDamage(root, damageSpec = {}) {
  let shell = root?.userData?.trafficShell?.parent === root ? root.userData.trafficShell : null;
  if (!shell) {
    const first = root?.children?.[0];
    shell = (first?.isMesh && first.name === "traffic-shell")
      ? first
      : root?.getObjectByName?.("traffic-shell");
    if (shell && shell.parent === root && root?.userData) {
      defineHidden(root.userData, "trafficShell", shell);
    }
  }
  if (!shell?.isMesh || !shell.geometry) return false;
  const front = clamp01(damageSpec?.front);
  const rear = clamp01(damageSpec?.rear);
  const left = clamp01(damageSpec?.left);
  const right = clamp01(damageSpec?.right);
  const wrecked = Boolean(damageSpec?.wrecked);
  const sig = Math.round(front * 20) | (Math.round(rear * 20) << 5) |
    (Math.round(left * 20) << 10) | (Math.round(right * 20) << 15) | (Number(wrecked) << 20);
  const data = shell.userData;
  const stale = data.damagedGeometry && shell.geometry !== data.damagedGeometry;
  if (stale) {
    recycleDamagedGeometry(data.pristineGeometry, data.damagedGeometry);
    data.damagedGeometry = null;
    data.pristineGeometry = null;
    data.crashSignature = 0;
  }
  if (data.crashSignature === sig) return Boolean(stale);

  if (sig === 0) {
    data.crashSignature = sig;
    const { pristineGeometry, damagedGeometry } = data;
    if (!damagedGeometry) return false;
    shell.geometry = pristineGeometry;
    data.damagedGeometry = null;
    data.pristineGeometry = null;
    defineHidden(data, "pooledDamagedGeometry", null);
    recycleDamagedGeometry(pristineGeometry, damagedGeometry);
    return true;
  }

  const pristine = data.pristineGeometry ?? shell.geometry;
  if (!pristine.attributes.normal) return false;
  const rest = prepareShellRest(pristine);
  if (!data.damagedGeometry) {
    const geometry = rest.freePool.pop() ?? cloneDamagedGeometry(pristine, rest);
    geometry.userData.owned = Boolean(data.owned);
    defineHidden(data, "pristineGeometry", pristine);
    defineHidden(data, "damagedGeometry", geometry);
    shell.geometry = geometry;
  }
  const damaged = data.damagedGeometry;
  const { positions, colors, coefficients, masks, scuffWeights, normals, strainX, strainY, strainZ } = rest;
  const dstPos = damaged.attributes.position;
  const dstCol = damaged.attributes.color;
  const p = dstPos.array, c = dstCol?.array;
  const f = wrecked ? Math.max(front, .88) : front;
  const b = wrecked ? Math.max(rear, .52) : rear;
  const l = wrecked ? Math.max(left, .58) : left;
  const r = wrecked ? Math.max(right, .58) : right;
  const active = (f ? 1 : 0) | (b ? 2 : 0) | (l ? 4 : 0) | (r ? 8 : 0);
  p.set(positions);
  if (c) c.set(colors);
  for (let i = 0, j = 0, k = 0; i < masks.length; i++, j += 3, k += 12) {
    if (!wrecked && !(masks[i] & active)) continue;
    const dx = coefficients[k] * f + coefficients[k + 3] * b + coefficients[k + 6] * l + coefficients[k + 9] * r;
    const dy = coefficients[k + 1] * f + coefficients[k + 4] * b + coefficients[k + 7] * l + coefficients[k + 10] * r;
    const dz = coefficients[k + 2] * f + coefficients[k + 5] * b + coefficients[k + 8] * l + coefficients[k + 11] * r;
    p[j] += dx; p[j + 1] += dy; p[j + 2] += dz;
    if (!c) continue;
    const x = dx * strainX, y = dy * strainY, z = dz * strainZ;
    const strain = Math.min(1, Math.sqrt(x * x + y * y + z * z));
    const shade = wrecked ? Math.min(1 - .38 * strain, lerp(.68, .44, scuffWeights[i])) : 1 - .38 * strain;
    const scuff = !wrecked && strain > .35 ? (strain - .35) * .025 : 0;
    c[j] = clamp01(colors[j] * shade + scuff);
    c[j + 1] = clamp01(colors[j + 1] * shade + scuff);
    c[j + 2] = clamp01(colors[j + 2] * shade + scuff * 1.05);
  }
  dstPos.needsUpdate = true;
  if (dstCol) dstCol.needsUpdate = true;
  refreshCrashNormals(damaged, positions, normals);
  shell.userData.crashSignature = sig;
  return true;
}

/**
 * Detach and release a model on individual removal, e.g. a despawned patrol.
 * Idempotent; does not release caller-owned attachments. Alternatively leave
 * it attached for WorldView's owned-mesh teardown. Use one path per model.
 */
export function disposeUnifiedTrafficModel(root) {
  const record = ownedModels.get(root);
  if (!record) return;
  ownedModels.delete(root);
  root.removeFromParent();
  const { shell, shellGeometry, wheel } = record;
  shell.userData.owned = shellGeometry.userData.owned = shell.material.userData.owned = false;
  const damaged = shell.userData.damagedGeometry;
  shell.geometry = shell.userData.pristineGeometry ?? shellGeometry;
  shell.userData.damagedGeometry = null;
  shell.userData.pristineGeometry = null;
  shell.userData.pooledDamagedGeometry = null;
  if (damaged) {
    damaged.userData.owned = false;
    damaged.dispose();
  }
  shellGeometry.dispose();
  shell.material.dispose();
  wheel.userData.owned = wheel.geometry.userData.owned = wheel.material.userData.owned = false;
  wheel.geometry.dispose();
  wheel.material.dispose();
}
