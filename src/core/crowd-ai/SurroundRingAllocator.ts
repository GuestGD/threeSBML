const TWO_PI = Math.PI * 2;

export interface SurroundRingAllocatorOptions {
  readonly maxInstances: number;
  readonly slotsPerRing?: number;
  readonly radii?: readonly number[];
  /** Angular stagger per odd ring in slot fractions. Default: 0.5. */
  readonly ringAngleStagger?: number;
  /** Distance margin beyond ring radius before releasing the slot. Default: 2.8. */
  readonly ringReleaseMargin?: number;
  /** Alignment cosine below which a unit detours tangentially around the target. Default: 0.25. */
  readonly flankAlignCos?: number;
  /** Extra radial clearance beyond Ring 0 while flanking. Default: 1.35. */
  readonly flankDetourClearance?: number;
  /** Holding perimeter radius when all ring slots are occupied. Default: 6.4. */
  readonly overflowHoldRadius?: number;
  readonly minTurnDistSq?: number;
}

export interface SurroundSteeringResult {
  steerDx: number;
  steerDz: number;
  steerDistSq: number;
  slotDistSq: number;
  ring: number;
  isFlanking: boolean;
  isWaitingHold: boolean;
}

export function createSurroundSteeringResult(): SurroundSteeringResult {
  return {
    steerDx: 0,
    steerDz: 0,
    steerDistSq: 0,
    slotDistSq: 0,
    ring: -1,
    isFlanking: false,
    isWaitingHold: false,
  };
}

/**
 * Allocates concentric staggered surround slots around a moving target and
 * computes zero-GC steering + tangential flanking detours.
 */
export class SurroundRingAllocator {
  public readonly ringCount: number;
  public readonly slotsPerRing: number;
  public readonly totalSlots: number;
  public readonly radii: Float32Array;
  public readonly ringReleaseDistSq: Float32Array;
  public readonly slotOffsetX: Float32Array;
  public readonly slotOffsetZ: Float32Array;
  public readonly slotRing: Uint8Array;
  public readonly slotOwner: Int32Array;
  public readonly assignedSlot: Int16Array;
  public occupiedSlots = 0;

  private readonly flankAlignCos: number;
  private readonly ring0DetourBase: number;
  private readonly overflowHoldRadius: number;
  private readonly minTurnDistSq: number;

  constructor(options: SurroundRingAllocatorOptions) {
    const radiiCfg =
      options.radii && options.radii.length > 0
        ? options.radii
        : [1.65, 3.1, 4.6];
    this.ringCount = radiiCfg.length;
    this.slotsPerRing = Math.max(1, Math.floor(options.slotsPerRing ?? 16));
    this.totalSlots = this.ringCount * this.slotsPerRing;

    this.radii = Float32Array.from(radiiCfg);
    this.ringReleaseDistSq = new Float32Array(this.ringCount);
    this.slotOffsetX = new Float32Array(this.totalSlots);
    this.slotOffsetZ = new Float32Array(this.totalSlots);
    this.slotRing = new Uint8Array(this.totalSlots);
    this.slotOwner = new Int32Array(this.totalSlots).fill(-1);
    this.assignedSlot = new Int16Array(
      Math.max(0, options.maxInstances),
    ).fill(-1);

    const ringAngleStagger = options.ringAngleStagger ?? 0.5;
    const releaseMargin = options.ringReleaseMargin ?? 2.8;
    this.flankAlignCos = options.flankAlignCos ?? 0.25;
    this.ring0DetourBase =
      this.radii[0] + (options.flankDetourClearance ?? 1.35);
    this.overflowHoldRadius = options.overflowHoldRadius ?? 6.4;
    this.minTurnDistSq = options.minTurnDistSq ?? 1e-6;

    const sectorAngle = TWO_PI / this.slotsPerRing;
    for (let r = 0; r < this.ringCount; r++) {
      const radius = this.radii[r];
      const rel = radius + releaseMargin;
      this.ringReleaseDistSq[r] = rel * rel;
      const angleOffset = (r & 1) * ringAngleStagger * sectorAngle;
      for (let s = 0; s < this.slotsPerRing; s++) {
        const idx = r * this.slotsPerRing + s;
        const angle = s * sectorAngle + angleOffset;
        this.slotOffsetX[idx] = Math.sin(angle) * radius;
        this.slotOffsetZ[idx] = Math.cos(angle) * radius;
        this.slotRing[idx] = r;
      }
    }
  }

  public get occupancy(): number {
    return this.totalSlots > 0 ? this.occupiedSlots / this.totalSlots : 0;
  }

  public release(id: number): void {
    const slot = this.assignedSlot[id];
    if (slot >= 0) {
      this.slotOwner[slot] = -1;
      this.assignedSlot[id] = -1;
      this.occupiedSlots--;
    }
  }

  public shouldRelease(id: number, distSqToTarget: number): boolean {
    const slot = this.assignedSlot[id];
    return (
      slot >= 0 && distSqToTarget > this.ringReleaseDistSq[this.slotRing[slot]]
    );
  }

  public claimOrUpgrade(
    id: number,
    ex: number,
    ez: number,
    tx: number,
    tz: number,
  ): number {
    const curSlot = this.assignedSlot[id];
    const maxSearchRing =
      curSlot >= 0 ? this.slotRing[curSlot] : this.ringCount;
    if (maxSearchRing === 0) return curSlot;

    const slotsPerRing = this.slotsPerRing;
    for (let r = 0; r < maxSearchRing; r++) {
      const base = r * slotsPerRing;
      let bestSlot = -1;
      let bestDistSq = Infinity;
      for (let s = 0; s < slotsPerRing; s++) {
        const slotIdx = base + s;
        if (this.slotOwner[slotIdx] !== -1) continue;
        const sdx = tx + this.slotOffsetX[slotIdx] - ex;
        const sdz = tz + this.slotOffsetZ[slotIdx] - ez;
        const dSq = sdx * sdx + sdz * sdz;
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestSlot = slotIdx;
        }
      }
      if (bestSlot >= 0) {
        if (curSlot >= 0) {
          this.slotOwner[curSlot] = -1;
        } else {
          this.occupiedSlots++;
        }
        this.slotOwner[bestSlot] = id;
        this.assignedSlot[id] = bestSlot;
        return bestSlot;
      }
    }

    return curSlot;
  }

  /**
   * Computes steering vector towards assigned slot (with tangential flanking
   * detour when crossing the opposite side of the target) or outer overflow perimeter.
   */
  public computeSteering(
    id: number,
    ex: number,
    ez: number,
    tx: number,
    tz: number,
    distSqToTarget: number,
    attackRangeSq: number,
    slotArrivalSq: number,
    canHoldOverflow: boolean,
    out: SurroundSteeringResult,
  ): void {
    const dx = tx - ex;
    const dz = tz - ez;
    const horizDistSq = dx * dx + dz * dz;

    out.steerDx = dx;
    out.steerDz = dz;
    out.steerDistSq = horizDistSq;
    out.slotDistSq = horizDistSq;
    out.ring = -1;
    out.isFlanking = false;
    out.isWaitingHold = false;

    const mySlot = this.assignedSlot[id];
    if (mySlot >= 0) {
      const myRing = this.slotRing[mySlot];
      out.ring = myRing;
      const sx = this.slotOffsetX[mySlot];
      const sz = this.slotOffsetZ[mySlot];
      const sdx = tx + sx - ex;
      const sdz = tz + sz - ez;
      const slotDistSq = sdx * sdx + sdz * sdz;
      out.slotDistSq = slotDistSq;
      out.steerDx = sdx;
      out.steerDz = sdz;
      out.steerDistSq = slotDistSq;
      out.isWaitingHold = myRing > 0;

      const slotR = this.radii[myRing];
      const horizDist = Math.sqrt(horizDistSq);
      if (horizDist > 0.25 && slotR > 0) {
        const invH = 1 / horizDist;
        const ux = -dx * invH;
        const uz = -dz * invH;
        const align = (ux * sx + uz * sz) / slotR;
        if (align < this.flankAlignCos) {
          out.isFlanking = true;
          const cross = ux * sz - uz * sx;
          const side =
            cross > 1e-4 ? 1 : cross < -1e-4 ? -1 : id & 1 ? 1 : -1;
          const rotUx = (ux - uz * side) * Math.SQRT1_2;
          const rotUz = (ux * side + uz) * Math.SQRT1_2;
          const detourR = Math.max(
            slotR + 0.5,
            Math.min(horizDist, this.ring0DetourBase),
          );
          const fdx = tx + rotUx * detourR - ex;
          const fdz = tz + rotUz * detourR - ez;
          out.steerDx = fdx;
          out.steerDz = fdz;
          out.steerDistSq = fdx * fdx + fdz * fdz;
        }
      }

      if (
        !out.isFlanking &&
        myRing === 0 &&
        slotDistSq <= slotArrivalSq &&
        distSqToTarget > attackRangeSq
      ) {
        out.steerDx = dx;
        out.steerDz = dz;
        out.steerDistSq = horizDistSq;
      }
      return;
    }

    if (canHoldOverflow) {
      if (horizDistSq > this.minTurnDistSq) {
        const invH = 1 / Math.sqrt(horizDistSq);
        const holdX = tx - dx * invH * this.overflowHoldRadius;
        const holdZ = tz - dz * invH * this.overflowHoldRadius;
        const hdx = holdX - ex;
        const hdz = holdZ - ez;
        out.steerDx = hdx;
        out.steerDz = hdz;
        out.steerDistSq = hdx * hdx + hdz * hdz;
      } else {
        out.steerDx = 0;
        out.steerDz = 0;
        out.steerDistSq = 0;
      }
      out.isWaitingHold = true;
    }
  }

}
