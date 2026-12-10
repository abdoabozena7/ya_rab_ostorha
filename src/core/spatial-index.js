// Broad-phase lookup only; all accepted moves still pass exact shape checks.
const SNAPSHOTS = new WeakMap();
const FOOTPRINT_CELLS = new WeakMap();
const WORLD_ACTOR_INDEX_POOL = new WeakMap();
const WORLD_RESERVED_INDEX_POOL = new WeakMap();
let _footprintStamp = 0;

function addFootprint(cells, item, inv) {
  const { x, z, heading = 0 } = item;
  let extentX, extentZ;
  if (item.type === "pedestrian") {
    extentX = extentZ = Math.abs(item.radius ?? 0);
  } else {
    const halfW = Math.abs(item.width ?? 0) / 2, halfL = Math.abs(item.length ?? 0) / 2;
    const c = Math.abs(Math.cos(heading)), s = Math.abs(Math.sin(heading));
    extentX = c * halfW + s * halfL;
    extentZ = s * halfW + c * halfL;
  }
  const minX = x - extentX, maxX = x + extentX, minZ = z - extentZ, maxZ = z + extentZ;
  if (!Number.isFinite(minX) || !Number.isFinite(maxX) || !Number.isFinite(minZ) || !Number.isFinite(maxZ)) return;
  const entry = { item, minX, maxX, minZ, maxZ, stamp: 0 };
  const right = Math.floor(maxX * inv), front = Math.floor(maxZ * inv), back = Math.floor(minZ * inv);
  for (let cx = Math.floor(minX * inv); cx <= right; cx++) {
    for (let cz = back; cz <= front; cz++) {
      const key = (cx << 16) ^ (cz & 0xffff);
      const cell = cells.get(key);
      if (cell) cell.push(entry);
      else cells.set(key, [entry]);
    }
  }
}

const GRID_HALF = 64;
const GRID_DIM = 128;
const TRACK = Object.freeze({ trackSnapshot: true });
const NO_SNAPSHOT = Object.freeze({ trackSnapshot: false });
const EMPTY_ITEMS = Object.freeze([]);

export class SpatialIndex {
  constructor(items = EMPTY_ITEMS, size = 12) {
    this.size = size;
    this.invSize = 1 / size;
    this.itemCount = 0;
    this.maxHalfDiag = 0;
    this._buckets = new Map();
    this._cells = null;
    this._touchedBuckets = [];
    this._touchedCount = 0;
    this._rebuilds = 0;
    this._queries = 0;
    this._grid = null;
    this._rowMasks = null;
    this.rebuild(items, Array.isArray(items) ? TRACK : NO_SNAPSHOT);
  }
  // The legacy Map view is only materialized by consumers that enumerate cells.
  get cells() {
    if (!this._cells) {
      const cells = this._cells = new Map();
      for (const bucket of this._buckets.values()) {
        bucket.view = bucket.items.slice(0, bucket.count);
        cells.set(bucket.key, bucket.view);
      }
    }
    return this._cells;
  }

  _enableGrid() {
    this._grid = new Array(GRID_DIM * GRID_DIM);
    this._rowMasks = new Uint32Array(GRID_DIM * 4);
  }

  _growCoordinates(bucket, count) {
    const cap = Math.max(8, count, (bucket.xs?.length ?? 0) * 2);
    const xs = new Float64Array(cap), zs = new Float64Array(cap);
    if (bucket.xs) {
      xs.set(bucket.xs);
      zs.set(bucket.zs);
    }
    bucket.xs = xs;
    bucket.zs = zs;
  }

  _initFastGrid() {
    this._enableGrid();
    const { _grid: grid, _rowMasks: masks, _touchedBuckets: touched } = this;
    for (let i = 0; i < this._touchedCount; i++) {
      const bucket = touched[i], key = bucket.key;
      const cz = (key << 16) >> 16;
      const cx = (key ^ (cz & 0xffff)) >> 16;
      if (cx < -GRID_HALF || cx >= GRID_HALF || cz < -GRID_HALF || cz >= GRID_HALF) continue;
      const gx = cx + GRID_HALF, gz = cz + GRID_HALF;
      this._growCoordinates(bucket, bucket.count);
      for (let j = 0; j < bucket.count; j++) {
        const it = bucket.items[j];
        bucket.xs[j] = it.x;
        bucket.zs[j] = it.z;
      }
      grid[(gx << 7) | gz] = bucket;
      masks[(gx << 2) + (gz >>> 5)] |= 1 << (gz & 31);
    }
  }

  rebuild(items = EMPTY_ITEMS, options = TRACK) {
    this._rebuilds++;
    const touched = this._touchedBuckets;
    for (let i = 0; i < this._touchedCount; i++) {
      const bucket = touched[i];
      // Dropping an Array length to zero also drops its backing storage in V8.
      bucket.items.fill(undefined, 0, bucket.count);
      bucket.count = 0;
      if (bucket.view) bucket.view.length = 0;
    }
    this._touchedCount = 0;
    if (this._grid === null && this._rebuilds >= 2) this._enableGrid();
    else if (this._rowMasks !== null) this._rowMasks.fill(0);
    FOOTPRINT_CELLS.delete(this);
    const { trackSnapshot = true } = options;
    const n = items.length;
    this.itemCount = 0;
    if (trackSnapshot && Array.isArray(items)) {
      let rec = SNAPSHOTS.get(this);
      if (!rec) {
        const cap = Math.max(n, 16);
        rec = {
          count: n,
          cap,
          snap: new Array(n),
          st: new Array(n),
          sx: new Float64Array(cap),
          sz: new Float64Array(cap),
          sw: new Float64Array(cap),
          sl: new Float64Array(cap),
        };
        SNAPSHOTS.set(this, rec);
      } else {
        if (n > rec.cap) {
          const cap = Math.max(n, rec.cap * 2);
          rec.sx = new Float64Array(cap);
          rec.sz = new Float64Array(cap);
          rec.sw = new Float64Array(cap);
          rec.sl = new Float64Array(cap);
          rec.cap = cap;
        }
        rec.count = n;
        rec.snap.length = n;
        rec.st.length = n;
      }
      const { snap, st, sx, sz, sw, sl } = rec;
      let maxHalfDiag = 0;
      let lastW = NaN, lastL = NaN, lastR = 0;
      for (let i = 0; i < n; i++) {
        const it = items[i];
        snap[i] = it;
        if (!it) {
          st[i] = undefined;
          sx[i] = 0;
          sz[i] = 0;
          sw[i] = 0;
          sl[i] = 0;
          continue;
        }
        st[i] = it.type;
        sx[i] = it.x;
        sz[i] = it.z;
        const isPed = it.type === "pedestrian";
        const w = isPed ? (it.radius ?? 0) : (it.width ?? 0);
        const l = isPed ? 0 : (it.length ?? 0);
        sw[i] = w;
        sl[i] = l;
        let r;
        if (isPed) {
          r = w;
        } else if (w === lastW && l === lastL) {
          r = lastR;
        } else {
          r = Math.hypot(w * 0.5, l * 0.5);
          lastW = w;
          lastL = l;
          lastR = r;
        }
        if (Number.isFinite(r) && r > maxHalfDiag) maxHalfDiag = r;
      }
      this.maxHalfDiag = maxHalfDiag;
    } else {
      if (SNAPSHOTS.has(this)) SNAPSHOTS.delete(this);
      if (Array.isArray(items)) {
        let maxHalfDiag = 0;
        let lastW = NaN, lastL = NaN, lastR = 0;
        for (let i = 0; i < n; i++) {
          const it = items[i];
          if (!it) continue;
          if (it.type === "pedestrian") {
            const r = it.radius ?? 0;
            if (Number.isFinite(r) && r > maxHalfDiag) maxHalfDiag = r;
          } else {
            const w = it.width ?? 0;
            const l = it.length ?? 0;
            let r;
            if (w === lastW && l === lastL) {
              r = lastR;
            } else {
              r = Math.hypot(w * 0.5, l * 0.5);
              lastW = w;
              lastL = l;
              lastR = r;
            }
            if (Number.isFinite(r) && r > maxHalfDiag) maxHalfDiag = r;
          }
        }
        this.maxHalfDiag = maxHalfDiag;
      } else {
        this.maxHalfDiag = 0;
      }
    }
    for (let i = 0; i < n; i++) {
      const item = items[i];
      this._insert(item);
    }
    this.itemCount = n;
    return this;
  }
  get snapshot() {
    return SNAPSHOTS.get(this)?.snap ?? null;
  }
  matchesItems(items) {
    const rec = SNAPSHOTS.get(this);
    if (!Array.isArray(items) || !rec || items.length !== rec.count) return false;
    const { count, snap, st, sx, sz, sw, sl } = rec;
    for (let i = 0; i < count; i++) {
      const it = items[i];
      if (it !== snap[i]) return false;
      if (it) {
        if (it.type !== st[i]) return false;
        if (!Object.is(it.x, sx[i]) || !Object.is(it.z, sz[i])) return false;
        const isPed = it.type === "pedestrian";
        if (!Object.is(isPed ? (it.radius ?? 0) : (it.width ?? 0), sw[i])) return false;
        if (!isPed && !Object.is(it.length ?? 0, sl[i])) return false;
      }
    }
    return true;
  }
  isAppendedSuperset(items) {
    const rec = SNAPSHOTS.get(this);
    if (!Array.isArray(items) || !rec || items.length < rec.count) return false;
    const { count, snap, st, sx, sz, sw, sl } = rec;
    for (let i = 0; i < count; i++) {
      const it = items[i];
      if (it !== snap[i]) return false;
      if (it) {
        if (it.type !== st[i]) return false;
        if (!Object.is(it.x, sx[i]) || !Object.is(it.z, sz[i])) return false;
        const isPed = it.type === "pedestrian";
        if (!Object.is(isPed ? (it.radius ?? 0) : (it.width ?? 0), sw[i])) return false;
        if (!isPed && !Object.is(it.length ?? 0, sl[i])) return false;
      }
    }
    return true;
  }
  _insert(item) {
    const ix = item.x, iz = item.z;
    const cx = Math.floor(ix * this.invSize), cz = Math.floor(iz * this.invSize);
    const grid = this._grid;
    const inGrid = grid !== null && cx >= -GRID_HALF && cx < GRID_HALF && cz >= -GRID_HALF && cz < GRID_HALF;
    const gx = cx + GRID_HALF, gz = cz + GRID_HALF;
    const gIdx = (gx << 7) | gz;
    let bucket = inGrid ? grid[gIdx] : undefined;
    if (!bucket) {
      const key = (cx << 16) ^ (cz & 0xffff);
      bucket = this._buckets.get(key);
      if (!bucket) {
        const view = this._cells ? [] : null;
        bucket = { key, items: [], count: 0, xs: null, zs: null, view };
        this._buckets.set(key, bucket);
        if (view) this._cells.set(key, view);
      }
      if (inGrid) grid[gIdx] = bucket;
    }
    const slot = bucket.count++;
    if (slot === 0) this._touchedBuckets[this._touchedCount++] = bucket;
    bucket.items[slot] = item;
    if (bucket.view) bucket.view[slot] = item;
    if (inGrid) {
      if (slot === 0) this._rowMasks[(gx << 2) + (gz >>> 5)] |= 1 << (gz & 31);
      if (!bucket.xs || slot >= bucket.xs.length) this._growCoordinates(bucket, slot + 1);
      bucket.xs[slot] = ix;
      bucket.zs[slot] = iz;
    }
  }
  add(item) {
    this._insert(item);
    this.itemCount++;
    const footprints = FOOTPRINT_CELLS.get(this);
    if (footprints) addFootprint(footprints, item, this.invSize);
  }
  nearInto(point, radius, out) {
    let count = 0;
    const px = point.x, pz = point.z, r2 = radius * radius + 1e-9;
    const rBound = Math.abs(radius) + 1e-4;
    const inv = this.invSize;
    const left = Math.floor((px - radius) * inv), right = Math.floor((px + radius) * inv);
    const back = Math.floor((pz - radius) * inv), front = Math.floor((pz + radius) * inv);
    if (this._grid === null && this.itemCount >= 128 && ++this._queries >= 16) {
      this._initFastGrid();
    }
    const grid = this._grid;
    if (
      grid !== null &&
      left <= right &&
      back <= front &&
      left >= -GRID_HALF &&
      right < GRID_HALF &&
      back >= -GRID_HALF &&
      front < GRID_HALF
    ) {
      const gxMin = left + GRID_HALF, gxMax = right + GRID_HALF;
      const gzMin = back + GRID_HALF, gzMax = front + GRID_HALF;
      if (gzMax - gzMin <= 4) {
        for (let gx = gxMin; gx <= gxMax; gx++) {
          const rowBase = gx << 7;
          for (let gz = gzMin; gz <= gzMax; gz++) {
            const bucket = grid[rowBase | gz];
            if (!bucket) continue;
            const bItems = bucket.items;
            const len = bucket.count;
            if (len === 0) continue;
            const xs = bucket.xs, zs = bucket.zs;
            for (let i = 0; i < len; i++) {
              const dx = xs[i] - px;
              if (dx > rBound || dx < -rBound) continue;
              const dz = zs[i] - pz;
              if (dz > rBound || dz < -rBound) continue;
              if (dx * dx + dz * dz <= r2) out[count++] = bItems[i];
            }
          }
        }
        out.length = count;
        return out;
      }
      const masks = this._rowMasks;
      const wMin = gzMin >>> 5, wMax = gzMax >>> 5;
      const firstMask = -1 << (gzMin & 31);
      const lastMask = -1 >>> (31 - (gzMax & 31));
      for (let gx = gxMin; gx <= gxMax; gx++) {
        const rowBase = gx << 7;
        const maskBase = gx << 2;
        for (let w = wMin; w <= wMax; w++) {
          let bits = masks[maskBase + w];
          if (w === wMin) bits &= firstMask;
          if (w === wMax) bits &= lastMask;
          while (bits !== 0) {
            const tz = 31 - Math.clz32(bits & -bits);
            bits &= (bits - 1) | 0;
            const bucket = grid[rowBase + (w << 5) + tz];
            const bItems = bucket.items;
            const len = bucket.count;
            const xs = bucket.xs, zs = bucket.zs;
            for (let i = 0; i < len; i++) {
              const dx = xs[i] - px;
              if (dx > rBound || dx < -rBound) continue;
              const dz = zs[i] - pz;
              if (dz > rBound || dz < -rBound) continue;
              if (dx * dx + dz * dz <= r2) out[count++] = bItems[i];
            }
          }
        }
      }
      out.length = count;
      return out;
    }
    const cells = this._buckets;
    for (let x = left; x <= right; x++) {
      const hi = x << 16;
      for (let z = back; z <= front; z++) {
        const bucket = cells.get(hi ^ (z & 0xffff));
        if (!bucket) continue;
        const len = bucket.count;
        for (let i = 0; i < len; i++) {
          const item = bucket.items[i];
          const dx = item.x - px;
          if (dx > rBound || dx < -rBound) continue;
          const dz = item.z - pz;
          if (dz > rBound || dz < -rBound) continue;
          if (dx * dx + dz * dz <= r2) out[count++] = item;
        }
      }
    }
    out.length = count;
    return out;
  }
  near(point, radius) {
    return this.nearInto(point, radius, []);
  }

  nearFootprints(point, radius) {
    return this.nearFootprintsInto(point, radius, []);
  }

  nearFootprintsInto(point, radius, result) {
    let count = 0;
    const px = point.x, pz = point.z, r2 = radius * radius + 1e-9;
    const inv = this.invSize;
    let cells = FOOTPRINT_CELLS.get(this);
    if (!cells) {
      // Only static collision queries need the extent grid; centre queries retain their original semantics.
      cells = new Map();
      // Bucket creation order determines equal-range footprint candidates.
      for (const bucket of this._buckets.values())
        for (let i = 0; i < bucket.count; i++) addFootprint(cells, bucket.items[i], inv);
      FOOTPRINT_CELLS.set(this, cells);
    }
    const stamp = ++_footprintStamp;
    const left = Math.floor((px - radius) * inv), right = Math.floor((px + radius) * inv);
    const back = Math.floor((pz - radius) * inv), front = Math.floor((pz + radius) * inv);
    for (let x = left; x <= right; x++) {
      const hi = x << 16;
      for (let z = back; z <= front; z++) {
        const cell = cells.get(hi ^ (z & 0xffff));
        if (!cell) continue;
        for (let i = 0; i < cell.length; i++) {
          const entry = cell[i];
          if (entry.stamp === stamp) continue;
          entry.stamp = stamp;
          const dx = Math.max(0, entry.minX - px, px - entry.maxX);
          const dz = Math.max(0, entry.minZ - pz, pz - entry.maxZ);
          if (dx * dx + dz * dz <= r2) result[count++] = entry.item;
        }
      }
    }
    result.length = count;
    return result;
  }
}

export function acquireWorldActorIndex(world, items) {
  let idx = WORLD_ACTOR_INDEX_POOL.get(world);
  if (!idx) {
    idx = new SpatialIndex(items);
    WORLD_ACTOR_INDEX_POOL.set(world, idx);
    return idx;
  }
  if (
    world.actorIndex === idx &&
    idx.itemCount === items.length &&
    !FOOTPRINT_CELLS.has(idx) &&
    idx.matchesItems(items)
  ) {
    return idx;
  }
  return idx.rebuild(items, TRACK);
}

export function acquireWorldReservedIndex(world, items) {
  let idx = WORLD_RESERVED_INDEX_POOL.get(world);
  if (!idx) {
    idx = new SpatialIndex([], 12);
    WORLD_RESERVED_INDEX_POOL.set(world, idx);
  }
  return idx.rebuild(items, NO_SNAPSHOT);
}
