import { LOD_CONFIG } from "../config/lodConfig";
import { GRID_CONFIG } from "../config/worldConfig";
import type { HillShape } from "../world/Terrain";

export class SpatialChunkGrid {
  public readonly chunkCount: number;
  public readonly chunkSize: number;
  public readonly chunkHead: Int32Array;
  public readonly nextInChunk: Int32Array;
  public readonly prevInChunk: Int32Array;
  public readonly enemyChunk: Int32Array;
  public readonly chunkMinX: Float32Array;
  public readonly chunkMaxX: Float32Array;
  public readonly chunkMinZ: Float32Array;
  public readonly chunkMaxZ: Float32Array;
  public readonly chunkMaxY: Float32Array;
  public readonly chunkVisible: Uint8Array;
  public readonly chunkAiActiveCount: Uint32Array;
  public readonly chunkCompactLodCount: Uint32Array;
  public readonly activeAiChunks: Int32Array;
  public activeAiChunkCount = 0;

  public readonly cols: number;
  private readonly halfWorld: number;
  public readonly origin: number;
  private readonly activeAiChunkPos: Int32Array;

  constructor(
    totalEnemies: number,
    gridWidth: number,
    gridDepth: number,
    minWorldSize = 0,
    hill?: HillShape,
  ) {
    this.chunkSize = LOD_CONFIG.chunkSize;
    this.halfWorld = Math.max(
      Math.max(gridWidth, gridDepth) * 0.5 + GRID_CONFIG.chunkBoundsPadding,
      minWorldSize * 0.5,
    );
    const worldSize = this.halfWorld * 2;
    this.cols = Math.max(1, Math.ceil(worldSize / this.chunkSize));
    this.chunkCount = this.cols * this.cols;
    // Centered grid: world origin (0, 0) sits at the center of the middle chunk.
    this.origin = -this.cols * this.chunkSize * 0.5;

    this.chunkHead = new Int32Array(this.chunkCount);
    this.chunkHead.fill(-1);
    this.nextInChunk = new Int32Array(totalEnemies);
    this.nextInChunk.fill(-1);
    this.prevInChunk = new Int32Array(totalEnemies);
    this.prevInChunk.fill(-1);
    this.enemyChunk = new Int32Array(totalEnemies);
    this.enemyChunk.fill(-1);
    this.chunkMinX = new Float32Array(this.chunkCount);
    this.chunkMaxX = new Float32Array(this.chunkCount);
    this.chunkMinZ = new Float32Array(this.chunkCount);
    this.chunkMaxZ = new Float32Array(this.chunkCount);
    this.chunkMaxY = new Float32Array(this.chunkCount);
    this.chunkVisible = new Uint8Array(this.chunkCount);
    this.chunkAiActiveCount = new Uint32Array(this.chunkCount);
    this.chunkCompactLodCount = new Uint32Array(this.chunkCount);
    this.activeAiChunks = new Int32Array(this.chunkCount);
    this.activeAiChunkPos = new Int32Array(this.chunkCount);
    this.activeAiChunkPos.fill(-1);

    const hillRadiusSq = hill && hill.radius > 0 ? hill.radius * hill.radius : 0;

    for (let cz = 0; cz < this.cols; cz++) {
      for (let cx = 0; cx < this.cols; cx++) {
        const id = cz * this.cols + cx;
        this.chunkMinX[id] = this.origin + cx * this.chunkSize;
        this.chunkMaxX[id] = this.origin + (cx + 1) * this.chunkSize;
        this.chunkMinZ[id] = this.origin + cz * this.chunkSize;
        this.chunkMaxZ[id] = this.origin + (cz + 1) * this.chunkSize;

        if (hill && hillRadiusSq > 0) {
          const dSq = this.distSqToChunk(id, hill.centerX, hill.centerZ);
          if (dSq < hillRadiusSq) {
            const t = 1 - Math.sqrt(dSq) / hill.radius;
            const maxTerrainY = hill.height * t * t * (3 - 2 * t);
            this.chunkMaxY[id] = maxTerrainY + LOD_CONFIG.maxEnemyHeightMargin;
          } else {
            this.chunkMaxY[id] = LOD_CONFIG.maxEnemyHeightMargin;
          }
        } else {
          this.chunkMaxY[id] = LOD_CONFIG.maxEnemyHeightMargin;
        }
      }
    }
  }

  public chunkIndexAt(x: number, z: number): number {
    const cx = Math.max(0, Math.min(this.cols - 1, Math.floor((x - this.origin) / this.chunkSize)));
    const cz = Math.max(0, Math.min(this.cols - 1, Math.floor((z - this.origin) / this.chunkSize)));
    return cz * this.cols + cx;
  }

  public insert(enemyId: number, x: number, z: number): void {
    const chunkId = this.chunkIndexAt(x, z);
    this.enemyChunk[enemyId] = chunkId;

    const head = this.chunkHead[chunkId];
    this.nextInChunk[enemyId] = head;
    this.prevInChunk[enemyId] = -1;
    if (head !== -1) this.prevInChunk[head] = enemyId;
    this.chunkHead[chunkId] = enemyId;
  }

  public move(
    enemyId: number,
    newX: number,
    newZ: number,
    isAiActive: boolean,
    isCompactLod: boolean,
  ): number {
    const newChunk = this.chunkIndexAt(newX, newZ);
    const oldChunk = this.enemyChunk[enemyId];
    if (newChunk === oldChunk) return newChunk;

    // Unlink from old chunk
    const prev = this.prevInChunk[enemyId];
    const next = this.nextInChunk[enemyId];
    if (prev !== -1) this.nextInChunk[prev] = next;
    else this.chunkHead[oldChunk] = next;
    if (next !== -1) this.prevInChunk[next] = prev;

    // Transfer counters
    if (isAiActive) this.updateAiChunkCount(oldChunk, -1);
    if (isCompactLod) this.chunkCompactLodCount[oldChunk]--;

    // Link into new chunk
    this.enemyChunk[enemyId] = newChunk;
    const head = this.chunkHead[newChunk];
    this.nextInChunk[enemyId] = head;
    this.prevInChunk[enemyId] = -1;
    if (head !== -1) this.prevInChunk[head] = enemyId;
    this.chunkHead[newChunk] = enemyId;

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

  public setAiActive(enemyId: number, delta: 1 | -1): void {
    const chunkId = this.enemyChunk[enemyId];
    if (chunkId === -1) return;
    this.updateAiChunkCount(chunkId, delta);
  }

  public setCompactLod(enemyId: number, delta: 1 | -1): void {
    const chunkId = this.enemyChunk[enemyId];
    if (chunkId === -1) return;
    this.chunkCompactLodCount[chunkId] += delta;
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