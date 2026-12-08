# threeSBML — Skinned BatchedMesh LOD

A high-performance **Three.js (WebGL2)** crowd rendering demo showcasing **Skinned BatchedMesh LOD + Animated Impostors** — scaling up to **30,000+ skeletal-animated enemies** across multiple character types at 60 FPS with minimal draw calls, GPU-driven animation playback, per-LOD shader specialization, `Texture2DArray` diffuse mapping, and runtime-baked mipmapped impostors.

> **Live Demo:** [guestgd.github.io/threeSBML](https://guestgd.github.io/threeSBML/)

![Crowd rendering demo screenshot](docs/threeSBML.jpg)

---

## Mental Model & Frame Pipeline

The core idea is to **keep per-frame CPU and GPU work proportional to what is close and visible**, rather than scaling with total crowd size:

```text
 Startup (once, cached across menu restarts):
   GLBs (Draco) ──▶ SkeletonAnimationBaker (30 FPS RGBA32F boneTexture + local TRS) ──▶ releaseEnemyGlbs()
                         │
                         ▼
                    ImpostorAtlasBaker (GPU HDR→ACES/sRGB batch bake → 72-layer DataArrayTexture + mipmaps)

 Per-Frame Simulation & Rendering Loop (DemoApp):
   1. PlayerController.update()       ──▶ Clamp to terrain, sample analytical smoothstep hill
   2. batchedMesh.advanceTime(dt)     ──▶ Accumulate shared uTime uniform (GPU drives all loops)
   3. batchedMesh.updateLods()        ──▶ Chunk frustum cull → behind-camera cone cull → adaptive lodScale
                                          → O(N) Hoare Quickselect per tier → 2-phase O(1) slot swap
   4. enemySystem.update()            ──▶ O(active + wake) chunks → 3×16 surround rings + flank detour
                                          → lazy spatial-hash separation → nearest-first crossfades
   5. batchedMesh.syncRenderData()    ──▶ Sync moved compact matrices + row-aligned DataTexture ranges
                                          + repack visible LOD4 impostors only when impostorDirty
   6. renderer.render()               ──▶ 4 compact BatchedMesh tiers (LOD0..LOD3) + 1 InstancedMesh (LOD4)
```

## 5-Tier LOD Pyramid

| Tier     | Distance (default)  | Budget (Desktop / Mobile) | Material & Shading                                       | Bones / Vertex     | Crossfade | Mesh / Backing                           |
| :------- | :------------------ | :------------------------ | :------------------------------------------------------- | :----------------: | :-------: | :--------------------------------------- |
| **LOD0** | 0 – 11/12/14 m      | 48 / 16                   | `MeshStandardMaterial` (GGX PBR + IBL)                   | 4                  | Yes       | Compact `THREE.BatchedMesh`              |
| **LOD1** | → 22/24/28 m        | 180 / 64                  | `MeshStandardMaterial` (GGX PBR + IBL)                   | 2                  | Yes       | Compact `THREE.BatchedMesh`              |
| **LOD2** | → 38/40/46 m        | 900 / 320                 | `MeshLambertMaterial` (`SKIN_INFLUENCES == 1` fast-path) | 1                  | No        | Compact `THREE.BatchedMesh`              |
| **LOD3** | → 90 m              | 1200 / 400                | `MeshLambertMaterial` (`SKIN_INFLUENCES == 1` fast-path) | 1                  | No        | Compact `THREE.BatchedMesh`              |
| **LOD4** | 90 m+ (or overflow) | Unbounded                 | `ShaderMaterial` (`sampler2DArray` mipmapped impostor)   | 0 (billboard quad) | No        | `InstancedBufferGeometry` (2 tris/enemy) |

## Optimization Techniques

1. Spatial Chunk Grid & Tight Bounds (SpatialChunkGrid)

  - 20×20 m intrusive doubly-linked spatial grid (LOD_CONFIG.chunkSize = 20)
    storing typed-array intrusive links (chunkHead, nextInChunk, prevInChunk,
    enemyChunk) for O(1) insertion and cell migration without per-chunk array
    allocations.
  - Tight per-chunk analytical chunkMaxY AABB: chunks outside the hill radius
    get maxEnemyHeightMargin (6 m) instead of HILL_CONFIG.height + 6 m (16 m),
    and chunks overlapping the hill compute exact maximum terrain height from
    distSqToChunk — preventing distant flat chunks from falsely passing frustum
    culling when looking upward.
  - Dense activeAiChunks list (O(1) swap-remove): SpatialChunkGrid maintains a
    packed Int32Array of chunks with chunkAiActiveCount > 0, updated in move()
    and setAiActive().
  - Chunk-level frustum culling with reversedDepthBuffer: chunks are tested once
    via _frustum.intersectsBox, while perObjectFrustumCulled = false disables
    per-instance frustum checks on every BatchedMesh. Dynamic camera.far scales
    with groundSize * SQRT2 + hill.height + farMargin.

2. Budgeted Compact BatchedMesh Tiers, Adaptive LOD & Culling (SkinnedBatchedMeshLod)

  - Bounded compact tiers with cascading overflow (LOD0 → LOD1 → LOD2 → LOD3 →
    LOD4): LOD0..LOD3 use fixed-capacity THREE.BatchedMesh pools with O(1)
    freeSlots stacks, two-phase slot transitions (Phase A releases all outgoing
    slots across tiers before Phase B allocates), and lazy setGeometryIdAt
    switching.
  - O(N) Hoare Quickselect (partitionNearestIndices): when candidates exceed a
    tier's budget, an in-place zero-allocation Quickselect partitions the
    nearest k enemies instead of a full O(N log N) sort; excess candidates
    cascade down to the next tier.
  - Distance hysteresis (0.82): scales distSq for instances already at <=
    targetLod to eliminate boundary popping.
  - Near behind-camera cone culling (nearConeCos, nearKeepRadiusSq): enemies
    inside the player's chunk beyond 2 m whose center falls behind the view cone
    (dot < 0 && dot² > nearConeCos² * distSq, zero sqrt) are demoted to bgLod,
    preventing unseen enemies behind the camera from stealing LOD0..LOD3 budget
    slots from enemies ahead.
  - Adaptive per-LOD distance compression (LOD_CONFIG.adaptiveLod): as the 3
    melee surround rings fill up (startOccupancy: 0.35 → fullOccupancy: 1.0),
    smoothed crowdCompression scales LOD thresholds per tier (minDistanceScales:
    [0.5, 0.6, 0.68, 0.75]), keeping LOD0 tightly wrapped around the melee crowd
    (~5.5–7 m) while pushing outer tiers and LOD4 impostors gently closer (~67.5
    m) and shrinking effectiveMaxCompactDistSq.
  - Fast Y-axis transform matrix writer & dirty list (writeTransformMatrix,
    dirtyMatrixList): skips Quaternion.setFromAxisAngle and Matrix4.compose by
    writing cos(rotY) * scale and sin(rotY) * scale directly into
    Matrix4.elements, syncing only moved/switched compact instances.
  - Row-aligned addUpdateRange coalescing (flushDirtyRowRanges): batches dirty
    instance data texels per row (INSTANCE_DATA_TEX_WIDTH = 256) for Three.js
    r187's per-row texSubImage2D uploads.

3. Mipmapped DataArrayTexture Impostors (ImpostorAtlasBaker, ImpostorMaterial)

  - Zero-mesh LOD4 background tier: replaces a 30,000-slot BatchedMesh (saving
    ~1.92 MB 4×4 matrix textures, ~480 KB instance textures, and Three.js's 30k
    _instanceInfo visibility rebuild scan) with a single InstancedBufferGeometry
    quad mesh (2 triangles per enemy, 1 draw call) carrying two compact vec4
    attributes (aInstancePosScale, aInstanceAnim).
  - Runtime GPU atlas baking into THREE.DataArrayTexture (sampler2DArray):
      - 1 array layer = 1 animation frame (3 types × (12 dance + 6 chase + 6
        attack) = 72 layers, 576×96 px per layer = 12 azimuth angles × 2
        elevation bands 6°/24°, well within WebGL2's 256-layer minimum).
      - Batched HDR → ACESFilmic/sRGB → contiguous readback: bakes batches of 21
        layers vertically into a HalfFloatType render target (using scene lights
        and MeshLambertMaterial), runs an ACESFilmic + linearToSRGB blit pass to
        UnsignedByteType, and reads each batch contiguously with only 4
        readRenderTargetPixels calls (~15.9 MB SRGB8_ALPHA8 VRAM total).
      - Hardware mipmaps & cutout rendering: LinearMipmapLinearFilter +
        generateMipmaps: true + mipBias: -0.5 + alphaTest: 0.38 +
        quadSizeFactor: 1.42 + neutral bakeClearColor avoid sorting overhead,
        silhouette shimmer, and dark halos.
  - Dirty-flagged repacking (impostorDirty): visible impostor instances are
    repacked sequentially from inFrustum chunks only when chunk visibility, LOD
    membership, or a visible impostor's transform/animation changes (zero
    CPU/GPU buffer work when static), using addUpdateRange partial uploads and
    toggling impostorMesh.visible = count > 0.
  - 100% GPU-driven billboard & animation cycling: billboard basis vectors,
    local-space view angle (azIdx, elIdx), and looping/clamped animation frame
    lookup run purely in the vertex shader from shared uTime and startTime.

4. Per-LOD Shader Specialization (BatchedSkinnedMaterial)

  - Tiered material pipeline: LOD0 & LOD1 use MeshStandardMaterial (GGX PBR +
    PMREM IBL); LOD2 & LOD3 switch to MeshLambertMaterial (removing GGX PBR and
    IBL lookups).
  - #if SKIN_INFLUENCES == 1 shader fast-path: LOD2 & LOD3 skip reading the
    skinWeight attribute and eliminate zero-init / multiply / accumulate
    operations (skinnedPos = rotateByQuat(gq, position) + gt).
  - Vertex-shader micro-optimizations: bitwise texel addressing (g_instId & 255,
    g_instId >> 8) for 256-wide instanceDataTexture, flat varying int vMapLayer
    to avoid fragment interpolation, zero-weight bone fetch skipping
    (skinWeight.y/z/w > 0.0), safe inversqrt normal normalization, and
    Texture2DArray diffuse sampling.

5. Baked Quaternion Skinning & Local-Space Crossfades (SkeletonAnimationBaker, BonePoseBlender)

  - 30 FPS GPU skinning bake: bakes all clips into a shared RGBA32F boneTexture
    (2 texels per bone: normalized quaternion + translation), handling
    AttachedBindMode vs DetachedBindMode, full boneInverseMatrices, hierarchy
    rest-pose capture/restore (preserving armature scale), and
    measureSkinnedRestVerticalBounds.
  - Clean normalized geometry (prepareLodGeometry): strips unused vertex
    attributes down to 5 standard attributes, reduces influences per LOD (4 / 2
    / 1), and uses Uint16Array index buffers when vertCount <= 65535.
  - Local-space CPU crossfades (LOD0 & LOD1): BonePoseBlender blends
    parent-relative bone TRS (LOCAL_BONE_STRIDE = 10) in boneOrder, rebuilds 3×4
    affine world matrices, extracts quaternions via Shepherd's trace branches (1
    / qLen reciprocal multiply), and writes into a 244-row dynamic tail
    (max(64, 48 + 180 + 16)) of the shared boneTexture using row-aligned
    addUpdateRange uploads (matching Three.js r187's texSubImage2D constraint).

6. O(active) AI, Tactical Surround Rings & Lazy Spatial Separation (EnemySystem, SurroundRingAllocator, SpatialHashSeparation, SkinnedAnimationController)

  - O(active + wake) chunk traversal: instead of scanning all 1,681 chunks per
    frame, EnemySystem iterates chunks.activeAiChunks plus the small wake-radius
    grid box around the player (~4–15 chunks).
  - 3 concentric surround rings × 16 slots (48 slots): staggered melee rings at
    [1.65, 3.1, 4.6] m (radii[0] inside mutant 2.0 m and zombie 2.7 m attack
    ranges), tangential flanking detour (flankAlignCos: 0.25,
    flankDetourClearance: 1.35) so rear-slot units curve cleanly around flanks
    without stopping on the front side, ring0AttackArrivalRadius gating, dynamic
    ringReleaseMargin slot rotation as the player moves, and overflowHoldRadius
    (6.4 m) outer holding when all 48 slots are filled (ranged soldier units
    stay at 12 m).
  - Lazy O(1) spatial-hash separation (buildSeparationGrid): 2048-bucket
    open-chaining hash built lazily only when at least one active enemy is in
    STATE_CHASE / STATE_ATTACK, including neighboring border chunks (sepChunks)
    so chasers never clip into sleeping idle units; slotted units use tighter
    slotSeparationRadius (0.58 m) to prevent ring jitter.
  - Lazy CPU animProgress: only stepped on CPU during STATE_ATTACK (audio
    trigger + completion); dance and chase run purely on GPU via uTime -
    startTime.

7. Memory, Asset Lifecycle, Terrain & Input

  - Analytical smoothstep terrain (Terrain.ts): zero-allocation closed-form
    height function with AABB early-outs replaces any large heightmap LUT;
    procedural hill mesh samples the same function.
  - Session asset & bake caching (DemoApp.ts, AssetLoader.ts): caches both
    CombinedBakedAnimations and BakedImpostorAtlas across menu restarts, calls
    releaseEnemyGlbs() immediately after baking, and awaits Promise.allSettled
    before disposing Draco/KTX2 workers on load failure.
  - Compressed assets & pooled Web Audio (AudioPoolManager.ts): KTX2
    Texture2DArray / ground maps, Draco GLBs, HDR IBL (skybox1k.hdr), and
    voice-capped, cooldown-throttled Web Audio with synchronous user-gesture
    unlock (click, pointerdown, touchend, keydown).
  - Power-friendly pause & zero-innerHTML HUD (DemoUi.ts, MobileControls.ts):
    halts requestAnimationFrame behind the mobile landscape/fullscreen gate and
    updates cached textContent nodes.

## Controls & HUD

  - Desktop: Click scene to lock pointer for first-person look, WASD / Arrow
    keys to move, Shift to sprint, Esc to unlock.
  - Mobile / Touch: Landscape + fullscreen gate (MobileGate, falling back to
    windowed landscape if requestFullscreen is blocked), virtual analog left
    thumbstick (VirtualJoystick), right-half touch drag to look (TouchLookPad),
    orchestrated by MobileControls. Mobile presets (ENEMIES_PER_TYPE_CONFIG): 50
    enemies per type by default (mobileDefault), up to 2000 per type
    (mobileMax).
  - HUD: Real-time FPS, draw calls, triangles, enemy grid dimensions (cols ×
    rows), ground size, and per-LOD instance counts (LOD0 … LOD4).

## Reusable Modules (`src/core/`)

Everything inside `src/core/` is **zero-config and project-agnostic** (no imports from `src/config/*` or demo code). You can copy individual subfolders directly into another Three.js (`r187+`, WebGL2) project:

| Module | Copy these folders | What it gives you |
| :--- | :--- | :--- |
| **Batched Skinning** | `src/core/skinning/` | Bake `SkinnedMesh` clips into `RGBA32F` `boneTexture`, `BatchedSkinnedMaterial`, local-space `BonePoseBlender` |
| **Impostor Baker & Shader** | `src/core/impostors/` + `skinning/` | GPU-baked mipmapped `DataArrayTexture` sprite atlas + billboard shader |
| **LOD Crowd Renderer** | `src/core/lod/` + `skinning/` *(+ opt. `impostors/`)* | `SpatialChunkGrid`, budgeted `BatchedMesh` tiers, Quickselect, hysteresis, cone culling, external `TypedArray` buffer support |
| **Clip Playback & Crossfade** | `src/core/playback/` + `lod/` + `skinning/` | `SkinnedAnimationController` with distance-prioritized crossfades |
| **Crowd AI Math** | `src/core/crowd-ai/` *(zero dependencies, not even Three.js)* | `SpatialHashSeparation` (O(N) repulsion on `Float32Array`) + `SurroundRingAllocator` |
| **Audio & Input** | `src/core/audio/`, `src/core/input/` | Pooled Web Audio SFX, `PlayerController`, `MobileControls`, `VirtualJoystick`, `TouchLookPad`, `MobileGate` |

### Quick Copy-Paste Examples

**1. Crowd rendering + crossfades without demo AI or impostors:**
```ts
import { bakeCombinedAnimations } from "./core/skinning";
import { SkinnedBatchedMeshLod } from "./core/lod";
import { SkinnedAnimationController } from "./core/playback";

const baked = bakeCombinedAnimations(
  [{
    id: "unit",
    root: gltf.scene,
    animations: gltf.animations,
    targetHeight: 1.8,
    clips: [
      { name: "idle", aliases: ["idle"], loop: true },
      { name: "run", aliases: ["run", "walk"], loop: true },
    ],
  }],
  { fps: 30, dynamicRowCount: 128 },
);

const crowd = new SkinnedBatchedMeshLod({
  maxInstances: 1000,
  baked,
  diffuseMap: myTextureOrArray,
  tiers: [
    { budget: 48, material: "standard", influences: 4, crossfade: true },
    { budget: 256, material: "lambert", influences: 1, crossfade: false },
  ],
  lodDistancesByType: [[15, 60]],
});
scene.add(crowd);

const anim = new SkinnedAnimationController(crowd, baked);
crowd.spawnInstance(0, 0, 0, 0, 0);
anim.initInstance(0, 0);
crowd.primeRender(renderer);

// Per frame:
crowd.advanceTime(dt);
crowd.updateLods(camera, dt);
anim.updateAll(dt, camera.position);
crowd.syncRenderData();
```

**2. Standalone O(N) separation on your own `Float32Array` coordinates:**
```ts
import { SpatialHashSeparation } from "./core/crowd-ai";

const sep = new SpatialHashSeparation({ maxInstances: count, cellSize: 1.2 });
sep.buildFromPositions(posX, posZ, count);
for (let i = 0; i < count; i++) {
  sep.applySeparation(i, posX, posZ, 1.2, maxSpeed * dt);
}
```

## Project Structure

```text
├── .github/workflows/deploy.yml        # GitHub Actions build & Pages deployment
├── main.ts                             # Entry point
├── src/
│   ├── core/                           # Reusable, project-agnostic modules (no demo/config imports)
│   │   ├── index.ts                    # Barrel re-exporting all core modules
│   │   ├── skinning/                   # SkeletonAnimationBaker, BonePoseBlender, BatchedSkinnedMaterial, constants
│   │   ├── impostors/                  # ImpostorAtlasBaker, ImpostorMaterial
│   │   ├── lod/                        # SkinnedBatchedMeshLod, SpatialChunkGrid, quickselect, lodDistances
│   │   ├── playback/                   # SkinnedAnimationController
│   │   ├── crowd-ai/                   # SpatialHashSeparation, SurroundRingAllocator
│   │   ├── audio/                      # AudioPoolManager
│   │   └── input/                      # PlayerController, MobileControls, VirtualJoystick, TouchLookPad, MobileGate, deviceInfo
│   ├── DemoApp.ts                      # Demo app lifecycle, render loop, asset & bake wiring
│   ├── config/                         # Demo-only configuration modules
│   ├── loaders/
│   │   └── AssetLoader.ts              # KTX2, Draco/GLTF, HDR & Web Audio loading + cleanup
│   ├── systems/
│   │   └── EnemySystem.ts              # Demo enemy state machine composing core/playback + core/crowd-ai
│   ├── world/
│   │   ├── SceneSetup.ts               # Lights, skybox, dynamic camera.far, ground & hill mesh
│   │   └── Terrain.ts                  # Procedural terrain heightfield & merged hill geometry
│   ├── ui/
│   │   └── DemoUi.ts                   # Startup configurator & runtime HUD (cached textContent)
│   ├── styles/
│   │   └── demo.css                    # UI styles
│   └── types.d.ts                      # Global type declarations
```

## Getting Started

### Prerequisites

- Node.js (v20+ or v24 recommended)
- npm

### Install & Run Locally

```bash
npm install
npx vite
```

### Typecheck & Production Build

```bash
npm run typecheck
npm run build
```

## Deployment

Deployment to GitHub Pages is automated via `.github/workflows/deploy.yml` on every push to `main` (or manually via `workflow_dispatch`):

1. Enable GitHub Actions as the source under **Settings → Pages** in your repository.
2. Push to `main` — the workflow runs `npm run typecheck`, builds with the correct `--base` path, and publishes `./dist`.

## Tech Stack

| Dependency | Version  |
| ---------- | -------- |
| Three.js   | ^0.187.0 |
| TypeScript | ^7.0.2   |
| Vite       | ^7.0.6   |
