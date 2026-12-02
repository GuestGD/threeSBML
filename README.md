# threeSBML — Skinned BatchedMesh LOD

A high-performance **Three.js (WebGL2)** crowd rendering demo showcasing **Skinned BatchedMesh LOD** — hundreds to thousands of skeletal-animated enemies across multiple character types rendered with minimal draw calls, GPU-driven animation playback, per-LOD shader specialization, and `Texture2DArray` diffuse mapping.

> **Live Demo:** [guestgd.github.io/threeSBML](https://guestgd.github.io/threeSBML/)

![Crowd rendering demo screenshot](assets/threeSBML.jpg)

---

## Features

### Per-LOD `THREE.BatchedMesh` Buckets (`SkinnedBatchedMeshLod`)

- Geometry is uploaded once per `(enemyType, LOD)` — never duplicated per instance.
- One `THREE.BatchedMesh` per absolute LOD tier (`LOD0`, `LOD1`, `LOD2+`), enabling pure visibility-based LOD switching (`setVisibleAt`) and per-instance frustum culling (`perObjectFrustumCulled = true`).
- Each tier compiles a specialized `BatchedSkinnedMaterial` (`SKIN_INFLUENCES` = `4` / `2` / `1`), avoiding unused bone fetches and branches on distant crowds.

### Baked Quaternion Skeletal Animation & GPU Playback

- `SkeletonAnimationBaker` bakes `dance`, `chase`, and `attack` clips at 30 FPS into a shared `RGBA32F` `boneTexture` (unit quaternion + translation = 2 texels per bone per frame).
- Steady-state animation frames are resolved directly in the vertex shader from a shared `uTime` uniform and `uClipDesc` table.
- Per-instance metadata is packed into a single RGBA texel `(dynamicRow, startTime, descriptorIndex, texLayer)` in `instanceDataTexture`, uploaded only on state changes or crossfades via partial `updateRanges`.

### Spaghetti-Free Crossfades (`BonePoseBlender`)

- Blending world-space skinning matrices directly causes bone chain stretching when joint angles diverge.
- For near-field (`LOD0`) transitions, `BonePoseBlender` blends parent-relative local transforms on the CPU, rebuilds world matrices root-to-leaves, and writes only the updated rows into the tail of the shared `boneTexture`. Distant LODs hard-cut on the GPU.

### Compressed Assets & Texture Arrays

- KTX2 (Basis Universal) `Texture2DArray` for enemy diffuse maps sampled via `vMapLayer`, plus KTX2 ground diffuse/normal maps.
- Draco-compressed GLTF/GLB character meshes with automatic LOD extraction sorted by vertex count.
- HDR equirectangular skybox/IBL environment (`skybox1k.hdr`).

### Crowd AI, Terrain & Pooled Audio

- Data-oriented (SoA) `EnemySystem` with `dance` / `chase` / `attack` state machine, per-type engagement distances (ranged `Soldier`, melee `Mutant` and `Zombie`), and deterministic phase desynchronization.
- Adaptive walkable ground and a climbable vantage hill backed by a bilinear `GroundHeightfield` LUT (`Terrain.ts`).
- Pooled Web Audio attack SFX (`AudioPoolManager`) with voice capping and cooldown throttling.

---

## Controls & HUD

- **Startup Screen:** Select the number of enemies per type (`3 × count` total) before launching.
- **Click scene:** Lock pointer for first-person look (`Esc` to unlock).
- **W / A / S / D** or **Arrow Keys:** Move.
- **Shift:** Sprint.
- **HUD:** Real-time FPS, draw calls, triangles, enemy grid dimensions, ground size, and per-LOD instance counts.

---

## Project Structure

```text
├── .github/workflows/deploy.yml      # GitHub Actions build & Pages deployment
├── main.ts                           # Entry point
├── src/
│   ├── DemoApp.ts                    # App lifecycle, render loop & session management
│   ├── config/
│   │   └── demoConfig.ts             # Enemy definitions, LOD thresholds, AI & renderer config
│   ├── loaders/
│   │   └── AssetLoader.ts            # KTX2, Draco/GLTF, HDR and Web Audio loading
│   ├── animation/
│   │   ├── SkeletonAnimationBaker.ts # Clip baking, LOD geometry prep & bone hierarchy capture
│   │   └── BonePoseBlender.ts        # Local-space CPU crossfades for LOD0
│   ├── materials/
│   │   └── BatchedSkinnedMaterial.ts # Specialized WebGL2 vertex/fragment shader patches
│   ├── meshes/
│   │   └── SkinnedBatchedMeshLod.ts  # Multi-tier BatchedMesh manager & SoA transforms
│   ├── systems/
│   │   ├── EnemySystem.ts            # Crowd AI, state transitions & audio triggers
│   │   └── PlayerController.ts       # First-person movement & pointer lock
│   ├── audio/
│   │   └── AudioPoolManager.ts       # Pooled attack sound playback
│   ├── world/
│   │   ├── SceneSetup.ts             # Lights, skybox, ground & hill mesh setup
│   │   └── Terrain.ts                # Procedural hill shape & bilinear heightfield LUT
│   └── ui/
│       └── DemoUi.ts                 # Startup configurator & runtime stats HUD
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
