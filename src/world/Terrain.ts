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
    centerX: cfg.centerX,
    centerZ: spawnZ + cfg.distanceBehindSpawn,
    radius: cfg.radius,
    height: cfg.height,
  };
}

export function computeGroundSize(
  gridWidth: number,
  gridDepth: number,
  hill: HillShape,
): number {
  const maxGridSpan = Math.max(gridWidth, gridDepth);
  const minHalfFromGrid = maxGridSpan * 0.5 + DEMO_CONFIG.grid.groundMargin;
  const minHalfFromHill =
    Math.max(Math.abs(hill.centerX), Math.abs(hill.centerZ)) +
    hill.radius +
    DEMO_CONFIG.grid.hillEdgeMargin;
  return Math.max(minHalfFromGrid, minHalfFromHill) * 2;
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
 * Analytical terrain height sampler: evaluates the hill function directly
 * instead of precomputing a 1 MB LUT. Returns 0 outside the hill radius,
 * so the ground stays flat beyond it.
 */
export function createTerrainHeightSampler(shape: HillShape): HeightSampler {
  const cx = shape.centerX;
  const cz = shape.centerZ;
  const r = shape.radius;
  const rSq = r * r;
  const h = shape.height;

  return (x: number, z: number): number => {
    const dx = x - cx;
    if (dx <= -r || dx >= r) return 0;
    const dz = z - cz;
    if (dz <= -r || dz >= r) return 0;
    const dSq = dx * dx + dz * dz;
    if (dSq >= rSq) return 0;
    const t = 1 - Math.sqrt(dSq) / r;
    return h * t * t * (3 - 2 * t);
  };
}

/**
 * Builds a radial disc whose vertices sample the same heightfield as the
 * walkable ground, so the rendered surface and the sampled heights match.
 */
export function createHillGeometry(
  shape: HillShape,
  groundSize: number,
  sampleHeight: HeightSampler,
  segments = DEMO_CONFIG.hill.segments,
  rings = DEMO_CONFIG.hill.rings,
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
