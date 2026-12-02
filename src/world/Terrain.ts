import * as THREE from "three";
import { DEMO_CONFIG } from "../config/demoConfig";

/** Runtime description of the climbable hill behind the player spawn. */
export interface HillShape {
  readonly centerX: number;
  readonly centerZ: number;
  readonly radius: number;
  readonly height: number;
}

/** Height sampler shared by the player, the enemies and the hill mesh. */
export type HeightSampler = (x: number, z: number) => number;

export function createHillShape(spawnZ: number): HillShape {
  const cfg = DEMO_CONFIG.hill;
  return {
    centerX: 0,
    centerZ: spawnZ + cfg.distanceBehindSpawn,
    radius: cfg.radius,
    height: cfg.height,
  };
}

/**
 * Smooth bell-shaped height. Zero outside the radius, so the hill blends into
 * the flat ground without a visible seam.
 */
export function hillHeightAt(shape: HillShape, x: number, z: number): number {
  const dx = x - shape.centerX;
  const dz = z - shape.centerZ;
  const r = Math.sqrt(dx * dx + dz * dz);
  if (r >= shape.radius) return 0;

  const t = 1 - r / shape.radius;
  return shape.height * t * t * (3 - 2 * t);
}

/**
 * Precomputed ground height lookup table covering the whole walkable ground.
 * Enemies sample it with one bilinear lookup instead of evaluating the hill
 * function per instance, which keeps crowd movement cheap.
 */
export class GroundHeightfield {
  private readonly minX: number;
  private readonly minZ: number;
  private readonly cellSize: number;
  private readonly cols: number;
  private readonly rows: number;
  private readonly heights: Float32Array;

  constructor(hill: HillShape, groundSize: number, resolution: number) {
    const safeResolution = Math.max(0.1, resolution);
    const maxSamples = 512;
    const samples = Math.min(
      maxSamples,
      Math.max(2, Math.ceil(groundSize / safeResolution) + 1),
    );

    this.cols = samples;
    this.rows = samples;
    this.minX = -groundSize * 0.5;
    this.minZ = -groundSize * 0.5;
    this.cellSize = groundSize / (samples - 1);
    this.heights = new Float32Array(samples * samples);

    for (let row = 0; row < samples; row++) {
      const z = this.minZ + row * this.cellSize;
      const rowOffset = row * samples;
      for (let col = 0; col < samples; col++) {
        const x = this.minX + col * this.cellSize;
        this.heights[rowOffset + col] = hillHeightAt(hill, x, z);
      }
    }
  }

  public heightAt(x: number, z: number): number {
    const fx = (x - this.minX) / this.cellSize;
    const fz = (z - this.minZ) / this.cellSize;

    if (
      fx < 0 ||
      fz < 0 ||
      fx > this.cols - 1 ||
      fz > this.rows - 1
    ) {
      return 0;
    }

    const x0 = Math.min(Math.floor(fx), this.cols - 2);
    const z0 = Math.min(Math.floor(fz), this.rows - 2);
    const tx = fx - x0;
    const tz = fz - z0;

    const row0 = z0 * this.cols;
    const row1 = row0 + this.cols;
    const h00 = this.heights[row0 + x0];
    const h10 = this.heights[row0 + x0 + 1];
    const h01 = this.heights[row1 + x0];
    const h11 = this.heights[row1 + x0 + 1];

    const top = h00 + (h10 - h00) * tx;
    const bottom = h01 + (h11 - h01) * tx;
    return top + (bottom - top) * tz;
  }
}

/**
 * Builds a radial disc whose vertices sample the same heightfield as the
 * walkable ground, so the rendered surface and the sampled heights match.
 */
export function createHillGeometry(
  shape: HillShape,
  groundSize: number,
  sampleHeight: HeightSampler,
  segments = 96,
  rings = 40,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const pushVertex = (x: number, z: number): void => {
    positions.push(x, sampleHeight(x, z), z);
    // Match the flat ground's world-space UV mapping.
    uvs.push(x / groundSize + 0.5, 0.5 - z / groundSize);
  };

  pushVertex(shape.centerX, shape.centerZ);

  for (let ring = 1; ring <= rings; ring++) {
    const radius = (shape.radius * ring) / rings;
    for (let segment = 0; segment < segments; segment++) {
      const angle = (segment / segments) * Math.PI * 2;
      pushVertex(
        shape.centerX + Math.cos(angle) * radius,
        shape.centerZ + Math.sin(angle) * radius,
      );
    }
  }

  // Center fan (counter-clockwise when viewed from above)
  for (let segment = 0; segment < segments; segment++) {
    const a = 1 + segment;
    const b = 1 + ((segment + 1) % segments);
    indices.push(0, b, a);
  }

  // Rings between the center and the outer edge
  for (let ring = 1; ring < rings; ring++) {
    const inner = 1 + (ring - 1) * segments;
    const outer = 1 + ring * segments;
    for (let segment = 0; segment < segments; segment++) {
      const next = (segment + 1) % segments;
      const a = inner + segment;
      const b = inner + next;
      const c = outer + segment;
      const d = outer + next;
      indices.push(a, b, d, a, d, c);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    "position",
    new THREE.Float32BufferAttribute(positions, 3),
  );
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}
