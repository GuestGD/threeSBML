# threeSBML — Skinned BatchedMesh LOD

A high-performance **Three.js (WebGL2)** crowd rendering demo showcasing **Skinned BatchedMesh LOD** — hundreds to thousands of skeletal-animated enemies across multiple character types rendered with minimal draw calls, GPU-driven animation playback, per-LOD shader specialization, and `Texture2DArray` diffuse mapping.

> **Live Demo:** [guestgd.github.io/threeSBML](https://guestgd.github.io/threeSBML/)

![Crowd rendering demo screenshot](docs/threeSBML.jpg)

---

## Features

### Spatial Chunk Grid & Chunk-Level Culling (`SpatialChunkGrid`)

  - 20×20 m intrusive doubly-linked spatial grid
    (`src/meshes/SpatialChunkGrid.ts`, `LOD_CONFIG.chunkSize` = 20) storing
    per-chunk head / next / prev links (chunkHead, nextInChunk, prevInChunk,
    enemyChunk) for O(1) enemy insertion and migration when chasing enemies
    cross cell boundaries.
  - Chunk-level frustum culling with reversedDepth support (WebGLRenderer
    reversed depth buffer, `RENDERER_CONFIG.reversedDepthBuffer`: true in
    `rendererConfig.ts`). Chunks are tested once against the view frustum
    (`_frustum.intersectsBox`) and off-screen chunks are skipped entirely —
    `perObjectFrustumCulled` = false on every BatchedMesh, so no per-instance
    frustum checks are issued.
  - Broadphase sleeping-chunk skip: `EnemySystem` skips any chunk whose
    `chunkAiActiveCount` === 0 and whose distance to the player exceeds
    `AI_CONFIG.aggroRadius` (14 m), avoiding per-frame iteration over distant idle
    crowds (30,000+ enemies).
  - Broadphase LOD skip: chunks outside the frustum or beyond `maxCompactDistSq`
    bypass per-enemy LOD distance checks completely and fall back to the
    background LOD3+ tier.

### Budgeted Compact BatchedMesh Tiers & Cascading LODs (SkinnedBatchedMeshLod)

  - Hard instance budgets for near/mid LODs configured in `LOD_CONFIG.tiers` —
    [48, 180, 900] on desktop (`desktopBudget`), [16, 64, 320] on touch devices
    (`mobileBudget`) — each backed by a compact `THREE.BatchedMesh` pool with O(1)
    slot free-lists (`freeSlots` / `freeTop`), Phase A/B slot swap (release old
    slot, then allocate from free-list), and on-demand `setGeometryIdAt` switching
    when a slot's geometry type changes.
  - Nearest-first selection with distance hysteresis
    (`LOD_CONFIG.hysteresisFactor` = 0.82, applied to distSq when the instance is
    already at <= `targetLod`, preventing boundary popping) and cascading overflow
    (`LOD0` → `LOD1` → `LOD2` → `LOD3+`): when a tier's budget is exceeded, excess
    candidates spill into the next LOD tier, and anything beyond LOD2 lands in
    the background tier.
  - Background BatchedMesh (`LOD3+`) holds the entire distant crowd with
    per-instance chunk-level visibility toggling (`setVisibleAt`), unbounded by
    budget.
  - Dense `dirtyMatrixList` syncs transforms only for moved or LOD-switched
    instances instead of scanning all `totalEnemies`.
  - Row-aligned addUpdateRange coalescing (`flushDirtyRowRanges`) for both compact
    and background `instanceDataTextures`, respecting Three.js r187's per-row
    `texSubImage2D` constraint (`INSTANCE_DATA_TEX_WIDTH` = 256).

### Per-LOD Material & Shader Specialization (`BatchedSkinnedMaterial`)

  - Tiered materials declared in `LOD_CONFIG.tiers` ("standard" | "standard" |
    "lambert" | "basic"):
      - LOD0 (4 bone influences, dynamic crossfade enabled) & LOD1 (2
        influences): `MeshStandardMaterial` — GGX PBR + PMREM IBL
        (`envMapIntensity`, `roughness`, `metalness`).
      - LOD2 (1 influence): `MeshLambertMaterial` — vertex-lit diffuse,
        eliminating per-fragment GGX PBR and PMREM envMap lookups.
      - LOD3+ (1 influence): `MeshBasicMaterial` with brightness compensation
        (color: 0xc8c4be) and `SKIN_NORMALS` disabled — skips normal
        skinning/normalization in the vertex shader and lighting in the fragment
        shader.
  - Shader micro-optimizations: bitwise texel addressing (`g_instId & 255`,
    `g_instId >> 8)` for the fixed 256-wide `instanceDataTexture` instead of integer
    modulo/division, flat varying int `vMapLayer` to avoid per-fragment
    interpolation and `floor()` rounding, zero-weight bone fetch skipping
    (`skinWeight.y/z/w` > 0.0), and safe `inversqrt` normal normalization.
    `Texture2DArray` diffuse maps are sampled via `vMapLayer`.

### Baked Quaternion Animation, Local-Space Crossfades & Lazy CPU Progress

  - `SkeletonAnimationBaker` bakes dance, chase, and attack at 30 FPS
    (`ANIMATION_CONFIG.bakeFps`) into a shared `RGBA32F` `boneTexture`, handling
    `AttachedBindMode` vs `DetachedBindMode` (`bindMatrixInverse` / `bindMatrix`)
    multiplication), full `boneInverseMatrices`, hierarchy-wide rest-pose
    capture/restore, rest-skinned height measurement
    (`measureSkinnedRestVerticalBounds`), and `LOCAL_BONE_STRIDE` = 10 (quat xyzw +
    pos xyz + scale xyz).
  - `BonePoseBlender` performs local-space crossfades for `LOD0` using 3×4 affine
    matrix hierarchy reconstruction (parent-first boneOrder walk) and Shepherd's
    quaternion extraction (matrix-to-quat with trace-based branch selection).
    The `dynamicPoseRows` pool (64 rows) covers the `LOD0` budget (48), preventing
    pool exhaustion; `beginFrame()` / `endFrame()` upload each written dynamic row
    as its own row-aligned texture update range.
  - Lazy CPU progress (`EnemySystem`): `animProgress` is stepped on the CPU only
    during `STATE_ATTACK` (for sound triggers and clip completion); dance and
    chase run purely on the GPU from `uTime - startTime` and resolve progress
    lazily on state transitions via `computeGpuAnimProgress`. Crossfade candidate
    buffers are sized to `maxCrossfadeCandidates`.

### Memory, Asset Caching & Render Loop Optimizations

  - Analytical terrain sampler (`Terrain.ts`): the 1 MB 512×512 `GroundHeightfield`
    LUT was replaced with an exact AABB-guarded analytical hill height sampler
    (`createTerrainHeightSampler` — early-outs on `dx <= -r || dx >= r`, then dSq >=
    `rSq`, then the smoothstep bell curve). The rendered hill mesh
    (`createHillGeometry`) samples the same function, so visuals and walkable
    heights match.
  - Session bake caching & GLB release (`DemoApp.ts`, `AssetLoader.ts`):
    `CombinedBakedAnimations` (`cachedBaked`) is retained across menu restarts,
    eliminating synchronous GLB re-baking when changing enemy count, and
    `assets.releaseEnemyGlbs()` frees source GLB scenes/geometries/clips
    immediately after baking. `prepareLodGeometry()` builds clean 5-attribute
    BufferGeometry directly without cloning unused source attributes.
  - Power-friendly pause & zero-`innerHTML` HUD: the `requestAnimationFrame` loop
    halts behind the mobile pause gate (`MobileGate` → `MobileControls.isBlocked` →
    `DemoApp.setPaused`), and `DemoUi` updates cached DOM `textContent` nodes instead
    of rebuilding `innerHTML` every frame.
  - Compressed `KTX2` `Texture2DArray` / ground maps, `Draco`-compressed `GLTF/GLB`
    meshes, `HDR` skybox/IBL (`skybox1k.hdr`), and pooled non-blocking Web Audio
    (`AudioPoolManager` with voice capping and cooldown throttling).

## Controls & HUD

  - Desktop: Click scene to lock pointer for first-person look, WASD / Arrow
    keys to move, Shift to sprint, Esc to unlock.
  - Mobile / Touch: Landscape + fullscreen gate (`MobileGate`, gracefully falling
    back to windowed landscape if `requestFullscreen` is blocked), virtual analog
    left thumbstick (`VirtualJoystick`), right-half touch drag to look
    (`TouchLookPad`), orchestrated by `MobileControls`. Mobile presets
    (`ENEMIES_PER_TYPE_CONFIG`): 50 enemies per type by default (`mobileDefault`),
    up to 10000 per type (`mobileMax`).
  - HUD: Real-time FPS, draw calls, triangles, enemy grid dimensions (cols ×
    rows), ground size, and per-LOD instance counts (`LOD0` … `LOD3+`).

## Project Structure

```text
├── `.github/workflows/deploy.yml`      # GitHub Actions build & Pages deployment
├── `main.ts`                           # Entry point
├── src/
│   ├── `DemoApp.ts`                    # App lifecycle, render loop, session management, cachedBaked session bake caching
│   ├── config/
│   │   ├── `aiConfig.ts`               # AI_CONFIG: aggro/deaggro radii, chase/turn speed, attack thresholds
│   │   ├── `animationConfig.ts`        # ANIMATION_CONFIG & bone/instance buffer stride constants
│   │   ├── `assetsConfig.ts`           # DECODER_PATHS & SHARED_ASSETS paths
│   │   ├── `audioConfig.ts`            # AUDIO_CONFIG: voice pool size, cooldown & randomization
│   │   ├── `controlsConfig.ts`         # PLAYER_CONFIG & MOBILE_CONFIG (keyboard/mouse, touch & fullscreen policy)
│   │   ├── `enemiesConfig.ts`          # ENEMY_DEFS, ENEMIES_PER_TYPE_CONFIG & animation state enums
│   │   ├── `lodConfig.ts`              # LOD_CONFIG: spatial chunk size, hysteresis & per-tier budgets/materials
│   │   ├── `rendererConfig.ts`         # RENDERER_CONFIG: WebGLRenderer, camera frustum, tone mapping & DPR caps
│   │   ├── `uiConfig.ts`               # UI_CONFIG: HUD intervals, formatting & localized UI strings
│   │   ├── `worldConfig.ts`            # GRID_CONFIG, HILL_CONFIG, SCENE_CONFIG & grid layout math
│   │   └── `index.ts`                  # Barrel re-exporting all modular config modules
│   ├── loaders/
│   │   └── `AssetLoader.ts`            # KTX2, Draco/GLTF, HDR & Web Audio loading + releaseEnemyGlbs cleanup
│   ├── animation/
│   │   ├── `SkeletonAnimationBaker.ts` # Clip baking at 30 FPS, clean 5-attr LOD geometry prep, hierarchy rest pose & bounds
│   │   └── `BonePoseBlender.ts`        # Local-space CPU crossfades for LOD0 (3x4 affine hierarchy, Shepherd quat extraction, dynamic pose rows pool)
│   ├── materials/
│   │   └── `BatchedSkinnedMaterial.ts` # Per-LOD tiered shader patches, zero-weight bone skip, safe normal normalization & flat vMapLayer
│   ├── meshes/
│   │   ├── `SkinnedBatchedMeshLod.ts`  # Multi-tier BatchedMesh manager, compact slot free-lists, cascading LOD, dirtyMatrixList, flushDirtyRowRanges
│   │   └── `SpatialChunkGrid.ts`       # 20×20 m intrusive doubly-linked spatial grid for chunk culling & sleeping-AI broadphase (chunkAiActiveCount)
│   ├── systems/
│   │   ├── `EnemySystem.ts`            # Crowd AI, state machine (dance/chase/attack), lazy CPU anim progress, chunk broadphase skip
│   │   ├── `PlayerController.ts`       # First-person movement & pointer lock
│   │   ├── `MobileControls.ts`         # Landscape/fullscreen gate orchestration & touch input routing (gate + joystick + look pad)
│   │   └── `deviceInfo.ts`             # Touch / iOS / fullscreen capability detection
│   ├── audio/
│   │   └── `AudioPoolManager.ts`       # Pooled Web Audio attack SFX with voice capping & cooldown throttling
│   ├── world/
│   │   ├── `SceneSetup.ts`             # Lights, skybox, ground & hill mesh setup
│   │   └── `Terrain.ts`                # Procedural hill shape & AABB-bounded analytical height sampler (createTerrainHeightSampler, no LUT)
│   ├── ui/
│   │   ├── `DemoUi.ts`                 # Startup configurator & runtime stats HUD (cached textContent updates)
│   │   ├── `MobileGate.ts`             # Landscape / fullscreen blocker overlay for touch devices
│   │   ├── `TouchLookPad.ts`           # Right-half touch drag look area
│   │   └── `VirtualJoystick.ts`        # Left analog thumbstick
│   ├── styles/
│   │   └── `demo.css`                  # UI styles
│   └── `types.d.ts`                    # Global type declarations
```

---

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

---

## Deployment

Deployment to GitHub Pages is automated via `.github/workflows/deploy.yml` on every push to `main` (or manually via `workflow_dispatch`):

1. Enable GitHub Actions as the source under **Settings → Pages** in your repository.
2. Push to `main` — the workflow runs `npm run typecheck`, builds with the correct `--base` path, and publishes `./dist`.

---

## Tech Stack

| Dependency | Version  |
| ---------- | -------- |
| Three.js   | ^0.187.0 |
| TypeScript | ^7.0.2   |
| Vite       | ^7.0.6   |
