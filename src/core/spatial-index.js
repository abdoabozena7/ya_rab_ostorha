// Broad-phase lookup only; all accepted moves still pass exact shape checks.
const SNAPSHOTS = new WeakMap();
const FOOTPRINT_CELLS = new WeakMap();
const WORLD_ACTOR_INDEX_POOL = new WeakMap();
const WORLD_RESERVED_INDEX_POOL = new WeakMap();
let _footprintStamp = 0;

function addFootprint(cells, item, inv) {
  const { x, z, heading = 0 } = item;
  const halfW = Math.abs(item.width ?? 0) / 2;
  const halfL = Math.abs(item.length ?? 0) / 2;
  const c = Math.abs(Math.cos(heading)), s = Math.abs(Math.sin(heading));
  const radius = item.type === "pedestrian" ? Math.abs(item.radius ?? 0) : null;
  const extentX = radius ?? c * halfW + s * halfL;
  const extentZ = radius ?? s * halfW + c * halfL;
  const minX = x - extentX, maxX = x + extentX, minZ = z - extentZ, maxZ = z + extentZ;
  if (![minX, maxX, minZ, maxZ].every(Number.isFinite)) return;
  const entry = { item, minX, maxX, minZ, maxZ, stamp: 0 };
  for (let cx = Math.floor(minX * inv); cx <= Math.floor(maxX * inv); cx++) {
    for (let cz = Math.floor(minZ * inv); cz <= Math.floor(maxZ * inv); cz++) {
      const key = (cx << 16) ^ (cz & 0xffff);
      const cell = cells.get(key);
      if (cell) cell.push(entry);
      else cells.set(key, [entry]);
    }
  }
}

const GRID_HALF = 64;
const GRID_DIM = 128;

export class SpatialIndex {
  constructor(items = [], size = 12) {
    this.size = size;
    this.invSize = 1 / size;
    this.itemCount = 0;
    this.maxHalfDiag = 0;
    this.cells = new Map();
    this._usedCells = [];
    this._rebuilds = 0;
    this._queries = 0;
    this._grid = null;
    this._rowMasks = null;
    this.rebuild(items, { trackSnapshot: Array.isArray(items) });
  }
  _initFastGrid() {
    const grid = new Array(GRID_DIM * GRID_DIM);
    const masks = new Uint32Array(GRID_DIM * 4);
    for (const [key, cell] of this.cells.entries()) {
      const len = cell.length;
      const cz = (key << 16) >> 16;
      const cx = (key ^ (cz & 0xffff)) >> 16;
      if (cx >= -GRID_HALF && cx < GRID_HALF && cz >= -GRID_HALF && cz < GRID_HALF) {
        const gx = cx + GRID_HALF, gz = cz + GRID_HALF;
        const cap = Math.max(8, len);
        const xs = new Float64Array(cap);
        const zs = new Float64Array(cap);
        for (let i = 0; i < len; i++) {
          const it = cell[i];
          xs[i] = it.x;
          zs[i] = it.z;
        }
        grid[(gx << 7) | gz] = { items: cell, xs, zs, cap };
        if (len > 0) masks[(gx << 2) + (gz >>> 5)] |= 1 << (gz & 31);
      }
    }
    this._grid = grid;
    this._rowMasks = masks;
  }
  rebuild(items = [], { trackSnapshot = true } = {}) {
    this._rebuilds++;
    const usedCells = this._usedCells;
    for (let i = 0; i < usedCells.length; i++) {
      usedCells[i].length = 0;
    }
    usedCells.length = 0;
    if (this._grid === null && this._rebuilds >= 2) {
      this._initFastGrid();
    } else if (this._rowMasks !== null) {
      this._rowMasks.fill(0);
    }
    const cells = this.cells;
    if (FOOTPRINT_CELLS.has(this)) FOOTPRINT_CELLS.delete(this);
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
    const inv = this.invSize;
    const grid = this._grid;
    if (grid !== null) {
      const masks = this._rowMasks;
      for (let i = 0; i < n; i++) {
        const item = items[i];
        const ix = item.x, iz = item.z;
        const cx = Math.floor(ix * inv), cz = Math.floor(iz * inv);
        if (cx >= -GRID_HALF && cx < GRID_HALF && cz >= -GRID_HALF && cz < GRID_HALF) {
          const gx = cx + GRID_HALF, gz = cz + GRID_HALF;
          const gIdx = (gx << 7) | gz;
          let bucket = grid[gIdx];
          if (bucket !== undefined) {
            const cell = bucket.items;
            const idx = cell.length;
            if (idx === 0) {
              usedCells.push(cell);
              masks[(gx << 2) + (gz >>> 5)] |= 1 << (gz & 31);
            } else if (idx >= bucket.cap) {
              const newCap = bucket.cap * 2;
              const nxs = new Float64Array(newCap);
              const nzs = new Float64Array(newCap);
              nxs.set(bucket.xs);
              nzs.set(bucket.zs);
              bucket.xs = nxs;
              bucket.zs = nzs;
              bucket.cap = newCap;
            }
            cell.push(item);
            bucket.xs[idx] = ix;
            bucket.zs[idx] = iz;
          } else {
            const key = (cx << 16) ^ (cz & 0xffff);
            let cell = cells.get(key);
            if (cell === undefined) {
              cell = [item];
              cells.set(key, cell);
            } else {
              cell.push(item);
            }
            usedCells.push(cell);
            const xs = new Float64Array(8);
            const zs = new Float64Array(8);
            xs[0] = ix;
            zs[0] = iz;
            grid[gIdx] = { items: cell, xs, zs, cap: 8 };
            masks[(gx << 2) + (gz >>> 5)] |= 1 << (gz & 31);
          }
        } else {
          const key = (cx << 16) ^ (cz & 0xffff);
          let cell = cells.get(key);
          if (cell !== undefined) {
            if (cell.length === 0) usedCells.push(cell);
            cell.push(item);
          } else {
            cell = [item];
            cells.set(key, cell);
            usedCells.push(cell);
          }
        }
      }
    } else {
      for (let i = 0; i < n; i++) {
        const item = items[i];
        const cx = Math.floor(item.x * inv), cz = Math.floor(item.z * inv);
        const key = (cx << 16) ^ (cz & 0xffff);
        let cell = cells.get(key);
        if (cell !== undefined) {
          if (cell.length === 0) usedCells.push(cell);
          cell.push(item);
        } else {
          cell = [item];
          cells.set(key, cell);
          usedCells.push(cell);
        }
      }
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
  add(item) {
    const ix = item.x, iz = item.z;
    const x = Math.floor(ix * this.invSize), z = Math.floor(iz * this.invSize);
    const grid = this._grid;
    if (grid !== null && x >= -GRID_HALF && x < GRID_HALF && z >= -GRID_HALF && z < GRID_HALF) {
      const gx = x + GRID_HALF, gz = z + GRID_HALF;
      const gIdx = (gx << 7) | gz;
      let bucket = grid[gIdx];
      if (bucket !== undefined) {
        const cell = bucket.items;
        const idx = cell.length;
        if (idx === 0) {
          this._usedCells.push(cell);
          this._rowMasks[(gx << 2) + (gz >>> 5)] |= 1 << (gz & 31);
        } else if (idx >= bucket.cap) {
          const newCap = bucket.cap * 2;
          const nxs = new Float64Array(newCap);
          const nzs = new Float64Array(newCap);
          nxs.set(bucket.xs);
          nzs.set(bucket.zs);
          bucket.xs = nxs;
          bucket.zs = nzs;
          bucket.cap = newCap;
        }
        cell.push(item);
        bucket.xs[idx] = ix;
        bucket.zs[idx] = iz;
      } else {
        const key = (x << 16) ^ (z & 0xffff);
        let cell = this.cells.get(key);
        if (cell === undefined) {
          cell = [item];
          this.cells.set(key, cell);
        } else {
          cell.push(item);
        }
        this._usedCells.push(cell);
        const xs = new Float64Array(8);
        const zs = new Float64Array(8);
        xs[0] = ix;
        zs[0] = iz;
        grid[gIdx] = { items: cell, xs, zs, cap: 8 };
        this._rowMasks[(gx << 2) + (gz >>> 5)] |= 1 << (gz & 31);
      }
    } else {
      const key = (x << 16) ^ (z & 0xffff);
      let cell = this.cells.get(key);
      if (cell !== undefined) {
        if (cell.length === 0) this._usedCells.push(cell);
        cell.push(item);
      } else {
        cell = [item];
        this.cells.set(key, cell);
        this._usedCells.push(cell);
      }
    }
    this.itemCount++;
    const footprints = FOOTPRINT_CELLS.get(this);
    if (footprints) addFootprint(footprints, item, this.invSize);
  }
  nearInto(point, radius, out) {
    out.length = 0;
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
            const len = bItems.length;
            if (len === 0) continue;
            const xs = bucket.xs, zs = bucket.zs;
            for (let i = 0; i < len; i++) {
              const dx = xs[i] - px;
              if (dx > rBound || dx < -rBound) continue;
              const dz = zs[i] - pz;
              if (dz > rBound || dz < -rBound) continue;
              if (dx * dx + dz * dz <= r2) out.push(bItems[i]);
            }
          }
        }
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
            const len = bItems.length;
            const xs = bucket.xs, zs = bucket.zs;
            for (let i = 0; i < len; i++) {
              const dx = xs[i] - px;
              if (dx > rBound || dx < -rBound) continue;
              const dz = zs[i] - pz;
              if (dz > rBound || dz < -rBound) continue;
              if (dx * dx + dz * dz <= r2) out.push(bItems[i]);
            }
          }
        }
      }
      return out;
    }
    const cells = this.cells;
    for (let x = left; x <= right; x++) {
      const hi = x << 16;
      for (let z = back; z <= front; z++) {
        const cell = cells.get(hi ^ (z & 0xffff));
        if (!cell) continue;
        const len = cell.length;
        for (let i = 0; i < len; i++) {
          const item = cell[i];
          const dx = item.x - px;
          if (dx > rBound || dx < -rBound) continue;
          const dz = item.z - pz;
          if (dz > rBound || dz < -rBound) continue;
          if (dx * dx + dz * dz <= r2) out.push(item);
        }
      }
    }
    return out;
  }
  near(point, radius) {
    return this.nearInto(point, radius, []);
  }

  nearFootprints(point, radius) {
    const px = point.x, pz = point.z, r2 = radius * radius + 1e-9;
    const inv = this.invSize;
    let cells = FOOTPRINT_CELLS.get(this);
    if (!cells) {
      // Only static collision queries need the extent grid; centre queries retain their original semantics.
      cells = new Map();
      for (const cell of this.cells.values())
        for (let i = 0; i < cell.length; i++) addFootprint(cells, cell[i], inv);
      FOOTPRINT_CELLS.set(this, cells);
    }
    const result = [];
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
          if (dx * dx + dz * dz <= r2) result.push(entry.item);
        }
      }
    }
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
  return idx.rebuild(items, { trackSnapshot: true });
}

export function acquireWorldReservedIndex(world, items) {
  let idx = WORLD_RESERVED_INDEX_POOL.get(world);
  if (!idx) {
    idx = new SpatialIndex([], 12);
    WORLD_RESERVED_INDEX_POOL.set(world, idx);
  }
  return idx.rebuild(items, { trackSnapshot: false });
}
