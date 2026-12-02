import * as THREE from "three";
import { DEMO_CONFIG } from "../config/demoConfig";
import {
  getLodInfluenceCount,
  type CombinedBakedAnimations,
} from "../animation/SkeletonAnimationBaker";
import { BonePoseBlender } from "../animation/BonePoseBlender";
import { BatchedSkinnedMaterial } from "../materials/BatchedSkinnedMaterial";

export interface GridLayoutInfo {
  cols: number;
  rows: number;
  gridWidth: number;
  gridDepth: number;
  totalEnemies: number;
}

const INSTANCE_DATA_TEX_WIDTH = 256;
const UP_AXIS = new THREE.Vector3(0, 1, 0);
const ANIM_STATES = ["dance", "chase", "attack"] as const;
const ANIM_STATE_COUNT = ANIM_STATES.length;
/** Upper bound used to clamp the per-frame simulation delta. */

/**
 * Renders the whole enemy crowd with one THREE.BatchedMesh per absolute LOD
 * level. Each level gets a material specialized for its bone-influence count,
 * so distant levels run shader code with fewer texture fetches and no dynamic
 * pose branch. Splitting costs a handful of draw calls but turns the LOD
 * switching into pure visibility toggling.
 *
 * Animation is driven mostly on the GPU: the CPU writes an instance texel only
 * when an enemy changes state or is mid-crossfade, and the vertex shader
 * resolves the current frame from a shared `uTime` uniform.
 */
export class SkinnedBatchedMeshLod extends THREE.Group {
  public readonly totalEnemies: number;
  public readonly gridInfo: GridLayoutInfo;
  /** Builds hierarchy-correct crossfade poses for nearby enemies. */
  public readonly poseBlender: BonePoseBlender;

  // SoA transform & metadata arrays
  public readonly posX: Float32Array;
  public readonly posY: Float32Array;
  public readonly posZ: Float32Array;
  public readonly rotY: Float32Array;
  public readonly scaleVal: Float32Array;
  public readonly footOffset: Float32Array;
  public readonly enemyType: Uint8Array;
  public readonly texLayer: Uint8Array;
  public readonly currentLod: Uint8Array;
  public readonly matrixDirty: Uint8Array;

  /** Visible/assigned LOD breakdown updated every frame by updateLodAndSync */
  public readonly lodCounts: Uint32Array;

  /** Monotonic simulation clock shared with the shaders (seconds). */
  public elapsed = 0;

  /** BatchedMesh per absolute LOD level; index 0 = highest detail. */
  private readonly lodMeshes: THREE.BatchedMesh[] = [];
  private readonly materials: BatchedSkinnedMaterial[] = [];
  /** Geometry id inside `lodMeshes[lod]` for each (type, lod); -1 when absent. */
  private readonly geomIdByTypeLod: number[][] = [];
  /** Placeholder geometry id per level for types that lack that level. */
  private readonly defaultGeomIdByLod: number[] = [];

  private readonly lodDistSqByType: Float32Array[];

  private readonly instanceDataArray: Float32Array;
  private readonly instanceDataTexture: THREE.DataTexture;
  private readonly boneTexture: THREE.DataTexture;
  private readonly timeUniform = { value: 0 };
  private readonly clipDescUniform: { value: Float32Array };
  private instanceTexturePrimed = false;

  // Reusable scratch objects (Zero-GC hot path)
  private readonly _tempPos = new THREE.Vector3();
  private readonly _tempQuat = new THREE.Quaternion();
  private readonly _tempScale = new THREE.Vector3();
  private readonly _tempMat = new THREE.Matrix4();

  constructor(
    baked: CombinedBakedAnimations,
    enemiesDiffuseArray: THREE.CompressedTexture,
    enemiesPerType: number,
    spacing: number,
  ) {
    super();

    const typeCount = baked.rigs.length;
    const totalEnemies = enemiesPerType * typeCount;
    this.totalEnemies = totalEnemies;
    this.boneTexture = baked.boneTexture;

    // Per-instance animation descriptor: one RGBA texel per instance.
    const texHeight = Math.max(
      1,
      Math.ceil(totalEnemies / INSTANCE_DATA_TEX_WIDTH),
    );
    const instanceDataArray = new Float32Array(
      INSTANCE_DATA_TEX_WIDTH * texHeight * 4,
    );
    const instanceDataTexture = new THREE.DataTexture(
      instanceDataArray,
      INSTANCE_DATA_TEX_WIDTH,
      texHeight,
      THREE.RGBAFormat,
      THREE.FloatType,
    );
    instanceDataTexture.name = "batchedInstanceDataTexture";
    instanceDataTexture.minFilter = THREE.NearestFilter;
    instanceDataTexture.magFilter = THREE.NearestFilter;
    instanceDataTexture.generateMipmaps = false;
    instanceDataTexture.flipY = false;
    instanceDataTexture.needsUpdate = true;
    this.instanceDataArray = instanceDataArray;
    this.instanceDataTexture = instanceDataTexture;

    // Clip descriptors: (frameOffset, lastFrame, duration, loop) per type+state.
    const clipDesc = new Float32Array(typeCount * ANIM_STATE_COUNT * 4);
    for (let t = 0; t < typeCount; t++) {
      const rig = baked.rigs[t];
      for (let s = 0; s < ANIM_STATE_COUNT; s++) {
        const clip = rig.clips[ANIM_STATES[s]];
        const o = (t * ANIM_STATE_COUNT + s) * 4;
        clipDesc[o + 0] = clip.frameOffset;
        clipDesc[o + 1] = Math.max(0, clip.frameCount - 1);
        clipDesc[o + 2] = Math.max(clip.duration, 1e-5);
        clipDesc[o + 3] = clip.loop ? 1 : 0;
      }
    }
    this.clipDescUniform = { value: clipDesc };

    const poseBlender = new BonePoseBlender(
      baked,
      Math.min(totalEnemies, baked.dynamicRowCount),
    );
    this.poseBlender = poseBlender;

    let maxLod = 1;
    for (let t = 0; t < typeCount; t++) {
      maxLod = Math.max(maxLod, baked.rigs[t].lodGeometries.length);
    }
    for (let t = 0; t < typeCount; t++) {
      this.geomIdByTypeLod.push(new Array<number>(maxLod).fill(-1));
    }

    // One specialized BatchedMesh per LOD level.
    for (let lod = 0; lod < maxLod; lod++) {
      let maxVertexCount = 0;
      let maxIndexCount = 0;
      let typesAtLod = 0;
      for (let t = 0; t < typeCount; t++) {
        const geo = baked.rigs[t].lodGeometries[lod];
        if (!geo) continue;
        maxVertexCount += geo.getAttribute("position").count;
        const index = geo.index;
        maxIndexCount += index ? index.count : 0;
        typesAtLod++;
      }
      if (typesAtLod === 0) continue;

      const material = new BatchedSkinnedMaterial({
        map: enemiesDiffuseArray,
        boneTexture: baked.boneTexture,
        instanceDataTexture,
        instanceDataTexWidth: INSTANCE_DATA_TEX_WIDTH,
        influenceCount: getLodInfluenceCount(lod),
        useDynamicPose: lod === 0,
        typeCount,
        stateCount: ANIM_STATE_COUNT,
        timeUniform: this.timeUniform,
        clipDescUniform: this.clipDescUniform,
        roughness: 0.78,
        metalness: 0.08,
        envMapIntensity: 0.9,
      });
      const mesh = new THREE.BatchedMesh(
        Math.max(1, totalEnemies),
        Math.max(1, maxVertexCount),
        Math.max(1, maxIndexCount),
        material,
      );
      mesh.frustumCulled = false;
      mesh.perObjectFrustumCulled = true;
      mesh.sortObjects = false;
      mesh.name = `enemyLod${lod}`;

      let defaultGeomId = -1;
      for (let t = 0; t < typeCount; t++) {
        const geo = baked.rigs[t].lodGeometries[lod];
        if (!geo) continue;
        const id = mesh.addGeometry(geo);
        this.geomIdByTypeLod[t][lod] = id;
        if (defaultGeomId < 0) defaultGeomId = id;
      }

      this.materials.push(material);
      this.lodMeshes.push(mesh);
      this.defaultGeomIdByLod.push(defaultGeomId);
      this.add(mesh);
    }

    // Per-type squared LOD distance thresholds.
    this.lodDistSqByType = [];
    for (let t = 0; t < typeCount; t++) {
      const distSq = new Float32Array(baked.rigs[t].lodDistances.length);
      for (let l = 0; l < distSq.length; l++) {
        const d = baked.rigs[t].lodDistances[l];
        distSq[l] = d * d;
      }
      this.lodDistSqByType.push(distSq);
    }

    this.posX = new Float32Array(totalEnemies);
    this.posY = new Float32Array(totalEnemies);
    this.posZ = new Float32Array(totalEnemies);
    this.rotY = new Float32Array(totalEnemies);
    this.scaleVal = new Float32Array(totalEnemies);
    this.footOffset = new Float32Array(totalEnemies);
    this.enemyType = new Uint8Array(totalEnemies);
    this.texLayer = new Uint8Array(totalEnemies);
    this.currentLod = new Uint8Array(totalEnemies);
    this.matrixDirty = new Uint8Array(totalEnemies);
    this.lodCounts = new Uint32Array(this.lodMeshes.length);

    // Compute a square-ish grid laid out in triplets (mutant/soldier/zombie).
    const groupsPerRow = Math.max(
      1,
      Math.round(Math.sqrt(totalEnemies) / typeCount),
    );
    const cols = groupsPerRow * typeCount;
    const rows = Math.ceil(totalEnemies / cols);
    const gridWidth = Math.max(0, (cols - 1) * spacing);
    const gridDepth = Math.max(0, (rows - 1) * spacing);
    this.gridInfo = { cols, rows, gridWidth, gridDepth, totalEnemies };

    const halfCols = (cols - 1) * 0.5;
    const halfRows = (rows - 1) * 0.5;
    const lodCount = this.lodMeshes.length;

    for (let i = 0; i < totalEnemies; i++) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const typeIdx = col % typeCount;
      const rig = baked.rigs[typeIdx];

      const x = (col - halfCols) * spacing;
      const z = (row - halfRows) * spacing;

      // Add one instance per LOD mesh in the same global order so that the
      // returned instance id equals `i` across every level.
      for (let lod = 0; lod < lodCount; lod++) {
        const gid = this.geomIdByTypeLod[typeIdx][lod];
        const geomId = gid >= 0 ? gid : this.defaultGeomIdByLod[lod];
        const instId = this.lodMeshes[lod].addInstance(geomId);
        if (lod !== 0) this.lodMeshes[lod].setVisibleAt(instId, false);
      }

      this.posX[i] = x;
      this.posY[i] = 0;
      this.posZ[i] = z;
      this.rotY[i] = 0;
      this.scaleVal[i] = rig.worldScale;
      this.footOffset[i] = rig.footOffset;
      this.enemyType[i] = typeIdx;
      this.texLayer[i] = rig.def.texLayer;
      this.currentLod[i] = 0;
      this.matrixDirty[i] = 1;
    }

    this.syncDirtyMatrices();
  }

  public markTransformDirty(instanceId: number): void {
    this.matrixDirty[instanceId] = 1;
  }

  /** Advances the shared GPU clock. Call once per frame before enemy updates. */
  public advanceTime(dt: number): void {
    const d = Math.min(dt, DEMO_CONFIG.animation.maxFrameDt);
    if (d > 0) this.elapsed += d;
    this.timeUniform.value = this.elapsed;
    // Start every frame with a clean range list: the per-frame writes below
    // re-register only the texels that actually changed this frame.
    if (this.instanceTexturePrimed) {
      this.instanceDataTexture.clearUpdateRanges();
    }
  }

  /**
   * Fully uploads the static bone rows and the initial instance data once, so
   * later partial `updateRanges` uploads can never leave untouched data stale.
   */
  public primeRender(renderer: THREE.WebGLRenderer): void {
    renderer.initTexture(this.boneTexture);
    renderer.initTexture(this.instanceDataTexture);
    this.instanceTexturePrimed = true;
  }

  /**
   * Writes one instance animation descriptor:
   * `(dynamicRow, startTime, descriptorIndex, texLayer)`.
   * `dynamicRow` is -1 when no CPU crossfade pose is active.
   */
  public writeInstanceAnim(
    instanceId: number,
    dynamicRow: number,
    startTime: number,
    descriptorIndex: number,
    texLayer: number,
  ): void {
    const base = instanceId * 4;
    const arr = this.instanceDataArray;
    arr[base + 0] = dynamicRow;
    arr[base + 1] = startTime;
    arr[base + 2] = descriptorIndex;
    arr[base + 3] = texLayer;
    if (this.instanceTexturePrimed) {
      this.instanceDataTexture.addUpdateRange(base, 4);
    }
  }

  public updateLods(cameraPos: THREE.Vector3): void {
    const cx = cameraPos.x;
    const cy = cameraPos.y;
    const cz = cameraPos.z;

    this.lodCounts.fill(0);

    for (let i = 0; i < this.totalEnemies; i++) {
      const dx = this.posX[i] - cx;
      const dy = this.posY[i] - cy;
      const dz = this.posZ[i] - cz;
      const distSq = dx * dx + dy * dy + dz * dz;

      const typeIdx = this.enemyType[i];
      const thresholds = this.lodDistSqByType[typeIdx];

      // First threshold the instance is inside of; beyond all of them it uses
      // the lowest detail level of its own type.
      let targetLod = thresholds.length;
      for (let l = 0; l < thresholds.length; l++) {
        if (distSq <= thresholds[l]) {
          targetLod = l;
          break;
        }
      }
      this.lodCounts[targetLod]++;

      if (targetLod !== this.currentLod[i]) {
        const prevLod = this.currentLod[i];
        this.lodMeshes[prevLod].setVisibleAt(i, false);
        this.lodMeshes[targetLod].setVisibleAt(i, true);
        this.currentLod[i] = targetLod;
        // Republish the world matrix into the newly visible level.
        this.matrixDirty[i] = 1;
      }
    }

    this.syncDirtyMatrices();
  }

  public syncRenderData(): void {
    if (this.instanceDataTexture.updateRanges.length > 0) {
      this.instanceDataTexture.needsUpdate = true;
    }
  }

  public updateLodAndSync(cameraPos: THREE.Vector3): void {
    this.updateLods(cameraPos);
    this.syncRenderData();
  }

  private syncDirtyMatrices(): void {
    for (let i = 0; i < this.totalEnemies; i++) {
      if (this.matrixDirty[i] === 0) continue;
      this.matrixDirty[i] = 0;

      this._tempPos.set(
        this.posX[i],
        this.posY[i] + this.footOffset[i],
        this.posZ[i],
      );
      this._tempQuat.setFromAxisAngle(UP_AXIS, this.rotY[i]);
      this._tempScale.setScalar(this.scaleVal[i]);
      this._tempMat.compose(this._tempPos, this._tempQuat, this._tempScale);
      this.lodMeshes[this.currentLod[i]].setMatrixAt(i, this._tempMat);
    }
  }

  public dispose(): void {
    this.poseBlender.dispose();
    this.instanceDataTexture.dispose();
    for (let l = 0; l < this.lodMeshes.length; l++) {
      this.materials[l].dispose();
      this.remove(this.lodMeshes[l]);
      this.lodMeshes[l].dispose();
    }
    this.lodMeshes.length = 0;
    this.materials.length = 0;
  }
}

