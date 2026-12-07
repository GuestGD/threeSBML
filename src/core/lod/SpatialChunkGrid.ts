export interface SpatialChunkBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface SpatialChunkGridOptions {
  readonly maxInstances: number;
  readonly chunkSize?: number;
  /** Half-extent of a square world centered at (0, 0). Ignored if `bounds` is provided. */
  readonly halfWorldSize?: number;
  /** Explicit world XZ bounds. */
  readonly bounds?: SpatialChunkBounds;
  /** Default minimum Y for chunk AABBs. Default: -1. */
  readonly defaultMinY?: number;
  /** Default maximum Y for chunk AABBs when `getChunkMaxY` is omitted. Default: 6. */
  readonly defaultMaxY?: number;
  /** Optional callback returning tight max Y for a chunk AABB. */
  readonly getChunkMaxY?: (
    minX: number,
    maxX: number,
    minZ: number,
    maxZ: number,
    chunkId: number,
  ) => number;
  /** Optional callback returning tight min Y for a chunk AABB. */
  readonly getChunkMinY?: (
    minX: number,
    maxX: number,
    minZ: number,
    maxZ: number,
    chunkId: number,
  ) => number;
}

export class SpatialChunkGrid {
  public readonly chunkCount: number;
  public readonly chunkSize: number;
  public readonly chunkHead: Int32Array;
  public readonly nextInChunk: Int32Array;
  public readonly prevInChunk: Int32Array;
  public readonly enemyChunk: Int32Array;
  public readonly chunkMinX: Float32Array;
  public readonly chunkMaxX: Float32Array;
  public readonly chunkMinY: Float32Array;
  public readonly chunkMaxY: Float32Array;
  public readonly chunkMinZ: Float32Array;
  public readonly chunkMaxZ: Float32Array;
  public readonly chunkVisible: Uint8Array;
  public readonly chunkAiActiveCount: Uint32Array;
  public readonly chunkCompactLodCount: Uint32Array;
  public readonly activeAiChunks: Int32Array;
  public activeAiChunkCount = 0;

  public readonly cols: number;
  public readonly colsX: number;
  public readonly colsZ: number;
  public readonly origin: number;
  public readonly originX: number;
  public readonly originZ: number;
  private readonly activeAiChunkPos: Int32Array;

  constructor(options: SpatialChunkGridOptions) {
    const chunkSize = Math.max(1e-3, options.chunkSize ?? 20);
    this.chunkSize = chunkSize;

    if (options.bounds) {
      const spanX = Math.max(chunkSize, options.bounds.maxX - options.bounds.minX);
      const spanZ = Math.max(chunkSize, options.bounds.maxZ - options.bounds.minZ);
      this.colsX = Math.max(1, Math.ceil(spanX / chunkSize));
      this.colsZ = Math.max(1, Math.ceil(spanZ / chunkSize));
      this.originX = options.bounds.minX;
      this.originZ = options.bounds.minZ;
    } else {
      const halfWorld = Math.max(chunkSize * 0.5, options.halfWorldSize ?? 256);
      const cols = Math.max(1, Math.ceil((halfWorld * 2) / chunkSize));
      this.colsX = cols;
      this.colsZ = cols;
      this.originX = -cols * chunkSize * 0.5;
      this.originZ = this.originX;
    }

    this.cols = this.colsX;
    this.origin = this.originX;
    this.chunkCount = this.colsX * this.colsZ;

    const maxInstances = Math.max(0, options.maxInstances);
    this.chunkHead = new Int32Array(this.chunkCount).fill(-1);
    this.nextInChunk = new Int32Array(maxInstances).fill(-1);
    this.prevInChunk = new Int32Array(maxInstances).fill(-1);
    this.enemyChunk = new Int32Array(maxInstances).fill(-1);
    this.chunkMinX = new Float32Array(this.chunkCount);
    this.chunkMaxX = new Float32Array(this.chunkCount);
    this.chunkMinY = new Float32Array(this.chunkCount);
    this.chunkMaxY = new Float32Array(this.chunkCount);
    this.chunkMinZ = new Float32Array(this.chunkCount);
    this.chunkMaxZ = new Float32Array(this.chunkCount);
    this.chunkVisible = new Uint8Array(this.chunkCount);
    this.chunkAiActiveCount = new Uint32Array(this.chunkCount);
    this.chunkCompactLodCount = new Uint32Array(this.chunkCount);
    this.activeAiChunks = new Int32Array(this.chunkCount);
    this.activeAiChunkPos = new Int32Array(this.chunkCount).fill(-1);

    const defaultMinY = options.defaultMinY ?? -1;
    const defaultMaxY = options.defaultMaxY ?? 6;

    for (let cz = 0; cz < this.colsZ; cz++) {
      for (let cx = 0; cx < this.colsX; cx++) {
        const id = cz * this.colsX + cx;
        const minX = this.originX + cx * chunkSize;
        const maxX = this.originX + (cx + 1) * chunkSize;
        const minZ = this.originZ + cz * chunkSize;
        const maxZ = this.originZ + (cz + 1) * chunkSize;

        this.chunkMinX[id] = minX;
        this.chunkMaxX[id] = maxX;
        this.chunkMinZ[id] = minZ;
        this.chunkMaxZ[id] = maxZ;
        this.chunkMinY[id] = options.getChunkMinY
          ? options.getChunkMinY(minX, maxX, minZ, maxZ, id)
          : defaultMinY;
        this.chunkMaxY[id] = options.getChunkMaxY
          ? options.getChunkMaxY(minX, maxX, minZ, maxZ, id)
          : defaultMaxY;
      }
    }
  }

  public chunkIndexAt(x: number, z: number): number {
    const cx = Math.max(
      0,
      Math.min(this.colsX - 1, Math.floor((x - this.originX) / this.chunkSize)),
    );
    const cz = Math.max(
      0,
      Math.min(this.colsZ - 1, Math.floor((z - this.originZ) / this.chunkSize)),
    );
    return cz * this.colsX + cx;
  }

  public insert(instanceId: number, x: number, z: number): number {
    const chunkId = this.chunkIndexAt(x, z);
    if (this.enemyChunk[instanceId] === chunkId) return chunkId;
    if (this.enemyChunk[instanceId] !== -1) {
      this.remove(instanceId, false, false);
    }

    this.enemyChunk[instanceId] = chunkId;
    const head = this.chunkHead[chunkId];
    this.nextInChunk[instanceId] = head;
    this.prevInChunk[instanceId] = -1;
    if (head !== -1) this.prevInChunk[head] = instanceId;
    this.chunkHead[chunkId] = instanceId;
    return chunkId;
  }

  public remove(
    instanceId: number,
    isAiActive: boolean,
    isCompactLod: boolean,
  ): void {
    const oldChunk = this.enemyChunk[instanceId];
    if (oldChunk === -1) return;

    const prev = this.prevInChunk[instanceId];
    const next = this.nextInChunk[instanceId];
    if (prev !== -1) this.nextInChunk[prev] = next;
    else this.chunkHead[oldChunk] = next;
    if (next !== -1) this.prevInChunk[next] = prev;

    if (isAiActive) this.updateAiChunkCount(oldChunk, -1);
    if (isCompactLod) this.chunkCompactLodCount[oldChunk]--;

    this.enemyChunk[instanceId] = -1;
    this.prevInChunk[instanceId] = -1;
    this.nextInChunk[instanceId] = -1;
  }

  public move(
    instanceId: number,
    newX: number,
    newZ: number,
    isAiActive: boolean,
    isCompactLod: boolean,
  ): number {
    const newChunk = this.chunkIndexAt(newX, newZ);
    const oldChunk = this.enemyChunk[instanceId];
    if (oldChunk === -1) {
      this.insert(instanceId, newX, newZ);
      if (isAiActive) this.updateAiChunkCount(newChunk, 1);
      if (isCompactLod) this.chunkCompactLodCount[newChunk]++;
      return newChunk;
    }
    if (newChunk === oldChunk) return newChunk;

    const prev = this.prevInChunk[instanceId];
    const next = this.nextInChunk[instanceId];
    if (prev !== -1) this.nextInChunk[prev] = next;
    else this.chunkHead[oldChunk] = next;
    if (next !== -1) this.prevInChunk[next] = prev;

    if (isAiActive) this.updateAiChunkCount(oldChunk, -1);
    if (isCompactLod) this.chunkCompactLodCount[oldChunk]--;

    this.enemyChunk[instanceId] = newChunk;
    const head = this.chunkHead[newChunk];
    this.nextInChunk[instanceId] = head;
    this.prevInChunk[instanceId] = -1;
    if (head !== -1) this.prevInChunk[head] = instanceId;
    this.chunkHead[newChunk] = instanceId;

    if (isAiActive) this.updateAiChunkCount(newChunk, 1);
    if (isCompactLod) this.chunkCompactLodCount[newChunk]++;

    return newChunk;
  }

  private updateAiChunkCount(chunkId: number, delta: number): void {
    const prev = this.chunkAiActiveCount[chunkId];
    const next = prev + delta;
    this.chunkAiActiveCount[chunkId] = next;
    if (prev === 0 && next > 0) {
      const pos = this.activeAiChunkCount++;
      this.activeAiChunks[pos] = chunkId;
      this.activeAiChunkPos[chunkId] = pos;
    } else if (prev > 0 && next === 0) {
      const pos = this.activeAiChunkPos[chunkId];
      const lastPos = --this.activeAiChunkCount;
      if (pos !== lastPos) {
        const movedChunk = this.activeAiChunks[lastPos];
        this.activeAiChunks[pos] = movedChunk;
        this.activeAiChunkPos[movedChunk] = pos;
      }
      this.activeAiChunkPos[chunkId] = -1;
    }
  }

  public setAiActive(instanceId: number, delta: 1 | -1): void {
    const chunkId = this.enemyChunk[instanceId];
    if (chunkId === -1) return;
    this.updateAiChunkCount(chunkId, delta);
  }

  public setCompactLod(instanceId: number, delta: 1 | -1): void {
    const chunkId = this.enemyChunk[instanceId];
    if (chunkId === -1) return;
    this.chunkCompactLodCount[chunkId] += delta;
  }

  public setChunkYBounds(chunkId: number, minY: number, maxY: number): void {
    this.chunkMinY[chunkId] = minY;
    this.chunkMaxY[chunkId] = maxY;
  }

  public distSqToChunk(chunkId: number, px: number, pz: number): number {
    const dx =
      px < this.chunkMinX[chunkId]
        ? this.chunkMinX[chunkId] - px
        : px > this.chunkMaxX[chunkId]
          ? px - this.chunkMaxX[chunkId]
          : 0;
    const dz =
      pz < this.chunkMinZ[chunkId]
        ? this.chunkMinZ[chunkId] - pz
        : pz > this.chunkMaxZ[chunkId]
          ? pz - this.chunkMaxZ[chunkId]
          : 0;
    return dx * dx + dz * dz;
  }
}