export interface SpatialHashSeparationOptions {
  readonly maxInstances: number;
  /** Hash cell size in meters (typically equal to separationRadius). Default: 1.15. */
  readonly cellSize?: number;
  /** Hash bucket count (must be a power of 2). Default: 2048. */
  readonly hashSize?: number;
  /** Max peer checks per entity across 3x3 neighboring hash cells. Default: 12. */
  readonly maxChecks?: number;
  readonly minDistSq?: number;
  readonly fallbackGoldenAngle?: number;
  readonly hashPrimeX?: number;
  readonly hashPrimeZ?: number;
}

/**
 * O(N) open-chaining 2D spatial hash solver for mutual entity separation
 * operating directly on external `Float32Array` position buffers.
 */
export class SpatialHashSeparation {
  public readonly maxInstances: number;
  public readonly hashSize: number;
  private readonly hashMask: number;
  private readonly invCellSize: number;
  private readonly maxChecks: number;
  private readonly minDistSq: number;
  private readonly fallbackGoldenAngle: number;
  private readonly primeX: number;
  private readonly primeZ: number;
  private readonly head: Int32Array;
  private readonly next: Int32Array;

  constructor(options: SpatialHashSeparationOptions) {
    const hashSize = options.hashSize ?? 2048;
    if (hashSize <= 0 || (hashSize & (hashSize - 1)) !== 0) {
      throw new Error(
        `[SpatialHashSeparation] hashSize must be a positive power of 2, got ${hashSize}`,
      );
    }

    this.maxInstances = Math.max(0, options.maxInstances);
    this.hashSize = hashSize;
    this.hashMask = hashSize - 1;
    const cellSize = Math.max(1e-4, options.cellSize ?? 1.15);
    this.invCellSize = 1 / cellSize;
    this.maxChecks = options.maxChecks ?? 12;
    this.minDistSq = options.minDistSq ?? 1e-6;
    this.fallbackGoldenAngle =
      options.fallbackGoldenAngle ?? Math.PI * (3 - Math.sqrt(5));
    this.primeX = options.hashPrimeX ?? 73856093;
    this.primeZ = options.hashPrimeZ ?? 19349663;

    this.head = new Int32Array(hashSize).fill(-1);
    this.next = new Int32Array(this.maxInstances).fill(-1);
  }

  public beginBuild(): void {
    this.head.fill(-1);
  }

  public insert(id: number, x: number, z: number): void {
    const cellX = Math.floor(x * this.invCellSize);
    const cellZ = Math.floor(z * this.invCellSize);
    const bucket =
      (Math.imul(cellX, this.primeX) ^ Math.imul(cellZ, this.primeZ)) &
      this.hashMask;
    this.next[id] = this.head[bucket];
    this.head[bucket] = id;
  }

  public buildFromPositions(
    posX: Float32Array,
    posZ: Float32Array,
    count = this.maxInstances,
    activeMask?: Uint8Array,
  ): void {
    this.beginBuild();
    const limit = Math.min(count, this.maxInstances);
    for (let i = 0; i < limit; i++) {
      if (activeMask && activeMask[i] === 0) continue;
      this.insert(i, posX[i], posZ[i]);
    }
  }

  /**
   * Computes separation repulsion for `id` against nearby peers and writes
   * the displaced coordinates directly back to `posX[id]` and `posZ[id]`.
   * @returns `true` if the position changed.
   */
  public applySeparation(
    id: number,
    posX: Float32Array,
    posZ: Float32Array,
    radius: number,
    maxStep: number,
  ): boolean {
    const radiusSq = radius * radius;
    const curX = posX[id];
    const curZ = posZ[id];
    const cellX = Math.floor(curX * this.invCellSize);
    const cellZ = Math.floor(curZ * this.invCellSize);

    let repX = 0;
    let repZ = 0;
    let checks = 0;

    for (let ox = -1; ox <= 1 && checks < this.maxChecks; ox++) {
      for (let oz = -1; oz <= 1 && checks < this.maxChecks; oz++) {
        const bucket =
          (Math.imul(cellX + ox, this.primeX) ^
            Math.imul(cellZ + oz, this.primeZ)) &
          this.hashMask;
        let peer = this.head[bucket];
        while (peer >= 0 && checks < this.maxChecks) {
          if (peer !== id) {
            checks++;
            const sdx = curX - posX[peer];
            const sdz = curZ - posZ[peer];
            const sdSq = sdx * sdx + sdz * sdz;
            if (sdSq < radiusSq) {
              if (sdSq > this.minDistSq) {
                const sd = Math.sqrt(sdSq);
                const push = (radius - sd) / radius;
                repX += (sdx / sd) * push;
                repZ += (sdz / sd) * push;
              } else {
                const angle = id * this.fallbackGoldenAngle;
                repX += Math.cos(angle);
                repZ += Math.sin(angle);
              }
            }
          }
          peer = this.next[peer];
        }
      }
    }

    if (repX !== 0 || repZ !== 0) {
      const repLen = Math.sqrt(repX * repX + repZ * repZ);
      const scale = (Math.min(1, repLen) * maxStep) / repLen;
      posX[id] = curX + repX * scale;
      posZ[id] = curZ + repZ * scale;
      return true;
    }

    return false;
  }
}
