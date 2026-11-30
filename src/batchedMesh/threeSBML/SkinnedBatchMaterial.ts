import * as THREE from "three";
import { BatchedMeshLod } from "./BatchedMeshLod";
import { SkeletonAnimationBaker } from "./SkeletonAnimationBaker";
import type {
  AnimationFrameEvent,
  AnimationMode,
  DistanceStateEvent,
  MaterialDataUnit,
  SkinnedBatchMaterialOptions,
  UnitAnimationInput,
} from "./types";

const _stateEvent: DistanceStateEvent = {
  unitName: "",
  instanceId: 0,
  matrix: new THREE.Matrix4(),
  distance: 0,
  stateName: "",
  distanceState: "",
  animName: "",
  speed: 0,
};

const eventMatrix = new THREE.Matrix4();

export class SkinnedBatchMaterial extends THREE.MeshStandardMaterial {
  batchedMesh: BatchedMeshLod | null;
  textures: {
    mapsArray: THREE.Texture | null;
    normalMapsArray: THREE.Texture | null;
    ormMapsArray: THREE.Texture | null;
  };
  unitsData: Record<string, UnitAnimationInput>;
  animLodDistance: THREE.Vector2;
  useAO: boolean;
  defines: Record<string, unknown>;
  instanceManageTexture: THREE.DataTexture | null;
  instanceManageArr: Float32Array | null;
  instanceMetaTexture: THREE.DataTexture | null;
  boneAtlas: THREE.DataTexture | null;
  bindPoseTexture: THREE.DataTexture | null;
  maxBones: number;
  unitFrameOffset: Record<string, number>;
  unitFrameCount: Record<string, number>;
  materialData: Record<string, MaterialDataUnit>;
  frameEvents: Record<string, (e: AnimationFrameEvent) => void>;
  _transitionEvents: Record<string, (e: AnimationFrameEvent) => void>;

  constructor({
    maps,
    unitsData,
    animLodDistance,
    useAO = false,
    ...options
  }: SkinnedBatchMaterialOptions) {
    const userDefines = (options as { defines?: Record<string, unknown> }).defines || {};
    const newDefines: Record<string, unknown> = {
      USE_NORMAL_MAP: !!maps.normalMapsArray,
      USE_TANGENT: !!maps.normalMapsArray,
      USE_ROUGHNESS_MAP: !!maps.ormMapsArray,
      USE_METALNESS_MAP: !!maps.ormMapsArray,
      USE_AO_MAP: !!useAO,
      ...userDefines,
    };

    super({ ...options });

    this.batchedMesh = null;

    this.textures = { ...maps };
    this.unitsData = unitsData;
    this.animLodDistance = animLodDistance;
    this.useAO = useAO;
    this.defines = newDefines;

    this.instanceManageTexture = null;
    this.instanceManageArr = null;
    this.instanceMetaTexture = null;

    this.boneAtlas = null;
    this.bindPoseTexture = null;
    this.maxBones = 0;
    this.unitFrameOffset = {};
    this.unitFrameCount = {};

    this.materialData = {};

    this.frameEvents = {};

    this._unitsSetup(this.unitsData);

    this._patchMaterial();
    this._createInstancesManageTexture(unitsData);

    this._transitionEvents = {};
  }

  // ==============================================
  //              PRIVATE METHODS
  // ==============================================
  _unitsSetup(unitsData: Record<string, UnitAnimationInput>): void {
    const unitNames = Object.keys(unitsData);

    // Pass 1 – compute per-unit frame ranges, max bone count and total frames.
    const unitFrameOffset: Record<string, number> = {};
    const unitFrameCount: Record<string, number> = {};
    let maxBones = 0;
    let totalFrames = 0;

    for (const name of unitNames) {
      const data = unitsData[name];
      const bonesAmount = data.bonesAmount;
      let framesAmount = 0;
      if (data.bakedData) {
        framesAmount = data.frameCount ?? data.bakedData.length / (bonesAmount * 8);
      } else if (data.rawMatrices) {
        framesAmount = data.rawMatrices.length / (bonesAmount * 16);
      }
      unitFrameOffset[name] = totalFrames;
      unitFrameCount[name] = framesAmount;
      totalFrames += framesAmount;
      if (bonesAmount > maxBones) maxBones = bonesAmount;
    }

    this.maxBones = maxBones;
    this.unitFrameOffset = unitFrameOffset;
    this.unitFrameCount = unitFrameCount;

    // Pass 2 – build one shared boneAtlas and one shared bindPoseTexture.
    const atlasWidth = Math.max(1, maxBones * 2);
    const atlasHeight = Math.max(1, totalFrames);
    const atlasData = new Float32Array(atlasWidth * atlasHeight * 4); // RGBA

    const bindPoseWidth = Math.max(1, maxBones);
    const bindPoseHeight = Math.max(1, unitNames.length);
    const bindPoseData = new Float32Array(bindPoseWidth * bindPoseHeight * 4); // RGBA

    Object.entries(unitsData).forEach(([name, data], unitIndex) => {
      const bonesAmount = data.bonesAmount;
      const boneInverses = data.boneInverses;
      const bindPos = SkeletonAnimationBaker.computeBindWorldPositionsFromInverses(
        boneInverses
      );

      let frameData: Float32Array;
      let frameCount: number;
      if (data.bakedData) {
        frameData = data.bakedData;
        frameCount = data.frameCount ?? frameData.length / (bonesAmount * 8);
      } else if (data.rawMatrices) {
        const result = SkeletonAnimationBaker.decomposeMatrixFrames(
          data.rawMatrices,
          boneInverses,
          bonesAmount
        );
        frameData = result.data;
        frameCount = result.frameCount;
      } else {
        frameData = new Float32Array(0);
        frameCount = 0;
      }

      const offset = unitFrameOffset[name];
      const floatsPerBone = 8; // quat(4) + translation(4)
      const floatsPerFrame = bonesAmount * floatsPerBone;
      const rowFloats = atlasWidth * 4; // RGBA floats per row

      for (let f = 0; f < frameCount; f++) {
        const srcFrame = f * floatsPerFrame;
        const dstBase = (offset + f) * rowFloats;
        for (let b = 0; b < bonesAmount; b++) {
          const srcBone = srcFrame + b * floatsPerBone;
          const x = b * 2;
          // texel 0: unit quaternion (qx, qy, qz, qw)
          atlasData[dstBase + x * 4 + 0] = frameData[srcBone + 0];
          atlasData[dstBase + x * 4 + 1] = frameData[srcBone + 1];
          atlasData[dstBase + x * 4 + 2] = frameData[srcBone + 2];
          atlasData[dstBase + x * 4 + 3] = frameData[srcBone + 3];
          // texel 1: pivot-space translation (tx, ty, tz, 1.0)
          const tX = x + 1;
          atlasData[dstBase + tX * 4 + 0] = frameData[srcBone + 4];
          atlasData[dstBase + tX * 4 + 1] = frameData[srcBone + 5];
          atlasData[dstBase + tX * 4 + 2] = frameData[srcBone + 6];
          atlasData[dstBase + tX * 4 + 3] = frameData[srcBone + 7];
        }
      }

      // Bind-pose pivot column for this unit (y = unitIndex row).
      for (let b = 0; b < bonesAmount; b++) {
        const bpOffset = (b * bindPoseHeight + unitIndex) * 4;
        bindPoseData[bpOffset + 0] = bindPos[b * 3 + 0];
        bindPoseData[bpOffset + 1] = bindPos[b * 3 + 1];
        bindPoseData[bpOffset + 2] = bindPos[b * 3 + 2];
        bindPoseData[bpOffset + 3] = 1.0;
      }

      this.materialData[name] = {
        unitIndex,
        bonesAmount,
        frameCount,
        unitFrameOffset: offset,
        animations: {},
      };
    });

    const boneAtlas = new THREE.DataTexture(
      atlasData,
      atlasWidth,
      atlasHeight,
      THREE.RGBAFormat,
      THREE.FloatType
    );
    boneAtlas.needsUpdate = true;
    boneAtlas.flipY = false;
    boneAtlas.minFilter = THREE.NearestFilter;
    boneAtlas.magFilter = THREE.NearestFilter;
    boneAtlas.generateMipmaps = false;
    this.boneAtlas = boneAtlas;

    const bindPoseTexture = new THREE.DataTexture(
      bindPoseData,
      bindPoseWidth,
      bindPoseHeight,
      THREE.RGBAFormat,
      THREE.FloatType
    );
    bindPoseTexture.needsUpdate = true;
    bindPoseTexture.flipY = false;
    bindPoseTexture.minFilter = THREE.NearestFilter;
    bindPoseTexture.magFilter = THREE.NearestFilter;
    bindPoseTexture.generateMipmaps = false;
    this.bindPoseTexture = bindPoseTexture;
  }
  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  _createInstancesManageTexture(unitsData: Record<string, UnitAnimationInput>): void {
    let totalInstancesAllUnits = 0;

    Object.values(unitsData).forEach((unit) => {
      totalInstancesAllUnits += unit.instancesAmount;
    });

    const instanceManageArr = new Float32Array(totalInstancesAllUnits * 4);

    const instanceManageTexture = new THREE.DataTexture(
      instanceManageArr,
      1,
      totalInstancesAllUnits,
      THREE.RGBAFormat,
      THREE.FloatType
    );
    instanceManageTexture.needsUpdate = true;
    instanceManageTexture.flipY = false;
    instanceManageTexture.minFilter = THREE.NearestFilter;
    instanceManageTexture.magFilter = THREE.NearestFilter;
    instanceManageTexture.generateMipmaps = false;

    this.instanceManageTexture = instanceManageTexture;
    this.instanceManageArr = instanceManageArr;
  }
  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  _triggerTransitionEvent(
    unitName: string,
    animName: string,
    frame: number,
    callback: (e: AnimationFrameEvent) => void
  ): void {
    if (!this.materialData[unitName]) {
      console.warn(`Unit ${unitName} not found`);
      return;
    }

    if (!this.materialData[unitName].animations?.[animName]) {
      console.warn(`Animation ${animName} not found for unit ${unitName}`);
      return;
    }

    const anim = this.materialData[unitName].animations[animName];
    const clampedFrame = Math.min(Math.max(0, frame), anim.frameCount - 2);

    // Create private event key with instance-specific prefix
    const eventKey = `_transition|${unitName}|${animName}|${clampedFrame}`;
    this._transitionEvents[eventKey] = callback;
  }

  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  _removeTransitionEvent(unitName: string, animName: string, frame: number): void {
    const eventKey = `_transition|${unitName}|${animName}|${frame}`;
    delete this._transitionEvents[eventKey];
  }

  // ==============================================
  //              MAIN SHADER
  // ==============================================

  _patchMaterial(): void {
    (this as unknown as {
      onBeforeCompile: (
        shader: THREE.WebGLProgramParametersWithUniforms
      ) => void;
    }).onBeforeCompile = (
      shader: THREE.WebGLProgramParametersWithUniforms
    ) => {
      Object.assign(shader.defines as Record<string, unknown>, this.defines);

      // Declare static uniforms and attributes
      const uniformDeclarations = `
        uniform sampler2D instanceManageTexture;
        uniform vec2 animLodDistance;
        uniform sampler2D instanceMetaTexture;
        uniform sampler2D boneAtlas;
        uniform sampler2D bindPoseTexture;

        attribute vec4 skinIndex;
        attribute vec4 skinWeight;
        varying float vMapIndex;
        varying vec2 vUv;
      `;

      // Shared bone skinning functions (quaternion + pivot-space translation).
      // Replaces the old mat4 getBoneMatrix / skinVertex* pipeline.
      const skinningFunctions = `
        vec3 rotateByQuat(vec4 q, vec3 v) {
          return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v);
        }

        void getBlendedBoneTransform(int boneIndex, float frameA, float frameB, float mixFactor, float unitIndex,
                                     out vec4 outQ, out vec3 outT, out vec3 outBindPos) {
          int x = boneIndex * 2;
          vec4 qA = texelFetch(boneAtlas, ivec2(x, int(frameA + 0.5)), 0);
          vec4 tA = texelFetch(boneAtlas, ivec2(x + 1, int(frameA + 0.5)), 0);
          vec4 qB = texelFetch(boneAtlas, ivec2(x, int(frameB + 0.5)), 0);
          vec4 tB = texelFetch(boneAtlas, ivec2(x + 1, int(frameB + 0.5)), 0);
          vec3 bindPos = texelFetch(bindPoseTexture, ivec2(boneIndex, int(unitIndex + 0.5)), 0).xyz;
          // shortest-arc correction for NLERP crossfade
          vec4 qBcorr = dot(qA, qB) < 0.0 ? -qB : qB;
          outQ = normalize(mix(qA, qBcorr, mixFactor));
          outT = mix(tA.xyz, tB.xyz, mixFactor);
          outBindPos = bindPos;
        }

        void getSingleBoneTransform(int boneIndex, float frame, float unitIndex,
                                    out vec4 outQ, out vec3 outT, out vec3 outBindPos) {
          int x = boneIndex * 2;
          outQ = texelFetch(boneAtlas, ivec2(x, int(frame + 0.5)), 0);
          outT = texelFetch(boneAtlas, ivec2(x + 1, int(frame + 0.5)), 0).xyz;
          outBindPos = texelFetch(bindPoseTexture, ivec2(boneIndex, int(unitIndex + 0.5)), 0).xyz;
        }

        vec3 getInstanceData(float index, float textureHeight) {
          // Since texture width is 4 (RGBA), we sample at x=0.5 (center of first texel)
          // and move down rows based on instanceIndex
          vec4 data = texture2D(instanceManageTexture, vec2(0.5, ((index) + 0.5) / textureHeight));
          // Assuming data.r = frame, data.g = nextFrame, data.b = mixFactor
          return vec3(data.r, data.g, data.b);
        }
      `;

      // Final vertex shader
      shader.vertexShader =
        uniformDeclarations +
        skinningFunctions +
        shader.vertexShader;

      shader.uniforms.instanceManageTexture = {
        value: this.instanceManageTexture,
      };
      shader.uniforms.instanceMetaTexture = {
        value: this.instanceMetaTexture,
      };
      shader.uniforms.animLodDistance = {
        value: this.animLodDistance || new THREE.Vector2(2000, 5000),
      };
      shader.uniforms.boneAtlas = {
        value: this.boneAtlas,
      };
      shader.uniforms.bindPoseTexture = {
        value: this.bindPoseTexture,
      };
      shader.uniforms.maps = { value: this.textures.mapsArray };
      shader.uniforms.normalMaps = { value: this.textures.normalMapsArray };
      shader.uniforms.ormMapsArray = { value: this.textures.ormMapsArray };
      shader.uniforms.normalScale = { value: new THREE.Vector2(1.0, 1.0) };
      shader.uniforms.aoMapIntensity = { value: 1.0 };

      // Gather instance / LOD data, cache bone transforms and skin the normal
      // inside <beginnormal_vertex> so <begin_vertex> reuses them (no extra texelFetch).
      shader.vertexShader = shader.vertexShader.replace(
        `#include <beginnormal_vertex>`,
        `
        #include <beginnormal_vertex>
        // --- LOD / instance data gathering (shared with <begin_vertex>) ---
        vec4 distanceCheckPos = vec4(position, 1.0);

        #ifdef USE_BATCHING
          distanceCheckPos = batchingMatrix * distanceCheckPos;

          // Resolve the BatchedMesh instance id for the current draw call and
          // read its meta data (unitIndex, mapIndex, globalManageRow, localInstanceId).
          int logicalId = int(getIndirectIndex(gl_DrawID));
          vec4 instMeta = texelFetch(
            instanceMetaTexture,
            ivec2(logicalId & 127, logicalId >> 7),
            0
          );
          float unitIndex = instMeta.r;
          float mapIndex = instMeta.g;
          float finalInstanceIndex = instMeta.b;
        #endif

        #ifdef USE_INSTANCING
          distanceCheckPos = instanceMatrix * distanceCheckPos;
        #endif

        distanceCheckPos = modelMatrix * distanceCheckPos;

        vec3 delta = distanceCheckPos.xyz - cameraPosition;
        float dist2 = dot(delta, delta);
        float lodClose = animLodDistance.x * animLodDistance.x;
        float lodFar = animLodDistance.y * animLodDistance.y;

        // Get frame data from texture
        // (finalInstanceIndex is read from the instance meta texture above)
        float textureHeight = float(textureSize(instanceManageTexture, 0).y);
        vec3 instanceData = getInstanceData(finalInstanceIndex, textureHeight);
        // instanceData: r = currentFrame (global row), g = nextFrame (global row), b = mixFactor

        vMapIndex = mapIndex;
        vUv = uv;

        // --- bone transform cache (reused by <begin_vertex>) ---
        vec4 g_boneQ[4];
        vec3 g_boneT[4];
        vec3 g_boneBP[4];
        float g_w[4];
        int g_boneCount = 0;

        if (dist2 >= lodFar) {
          // far – 1 bone, no interpolation (skinIndex.x is strongest after CPU sort)
          vec4 q;
          vec3 t;
          vec3 bp;
          getSingleBoneTransform(int(skinIndex.x), instanceData.x, unitIndex, q, t, bp);
          g_boneQ[0] = q;
          g_boneT[0] = t;
          g_boneBP[0] = bp;
          g_w[0] = 1.0;
          g_boneCount = 1;
        } else if (dist2 >= lodClose) {
          // mid – 2 strongest bones (CPU pre-sorted), interpolated
          vec4 q0, q1;
          vec3 t0, t1;
          vec3 bp0, bp1;
          getBlendedBoneTransform(
            int(skinIndex.x),
            instanceData.x,
            instanceData.y,
            instanceData.z,
            unitIndex,
            q0,
            t0,
            bp0
          );
          getBlendedBoneTransform(
            int(skinIndex.y),
            instanceData.x,
            instanceData.y,
            instanceData.z,
            unitIndex,
            q1,
            t1,
            bp1
          );
          g_boneQ[0] = q0;
          g_boneT[0] = t0;
          g_boneBP[0] = bp0;
          g_w[0] = skinWeight.x;
          g_boneQ[1] = q1;
          g_boneT[1] = t1;
          g_boneBP[1] = bp1;
          g_w[1] = skinWeight.y;
          g_boneCount = 2;
        } else {
          // close – 4 bones, interpolated (CPU pre-sorted by weight)
          for (int k = 0; k < 4; k++) {
            vec4 q;
            vec3 t;
            vec3 bp;
            getBlendedBoneTransform(
              int(skinIndex[k]),
              instanceData.x,
              instanceData.y,
              instanceData.z,
              unitIndex,
              q,
              t,
              bp
            );
            g_boneQ[k] = q;
            g_boneT[k] = t;
            g_boneBP[k] = bp;
            g_w[k] = skinWeight[k];
          }
          g_boneCount = 4;
        }

        // --- skin normal: object (bind-pose) space -> animated space ---
        vec3 skinnedNormal = vec3(0.0);
        for (int k = 0; k < 4; k++) {
          if (k >= g_boneCount) break;
          skinnedNormal += rotateByQuat(g_boneQ[k], objectNormal) * g_w[k];
        }
        if (dot(skinnedNormal, skinnedNormal) > 1e-6) {
          objectNormal = normalize(skinnedNormal);
        }
        `
      );

      // Skinned position: reuse cached bone transforms (no extra texelFetch).
      shader.vertexShader = shader.vertexShader.replace(
        `#include <begin_vertex>`,
        `
        vec3 pos = position;
        vec3 skinnedPos = vec3(0.0);
        for (int k = 0; k < 4; k++) {
          if (k >= g_boneCount) break;
          skinnedPos +=
            (g_boneBP[k] +
             rotateByQuat(g_boneQ[k], pos - g_boneBP[k]) +
             g_boneT[k]) *
            g_w[k];
        }
        vec3 transformed = skinnedPos;
        `
      );
      shader.fragmentShader = shader.fragmentShader.replace(
        `#include <map_pars_fragment>`,
        `
         uniform sampler2DArray maps;
         uniform sampler2DArray normalMaps;
         uniform sampler2DArray ormMapsArray;

         uniform vec2 normalScale;
         uniform float aoMapIntensity;

         varying float vMapIndex;
         varying vec2 vUv;
        `
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        `#include <map_fragment>`,
        `
         diffuseColor *= texture(maps, vec3(vUv.x, vUv.y, vMapIndex));
        `
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        `#include <normal_fragment_begin>`,
        `
        float faceDirection = gl_FrontFacing ? 1.0 : - 1.0;

        vec3 normal = normalize( vNormal );

        #ifdef DOUBLE_SIDED
          normal *= faceDirection;
        #endif

        #ifdef USE_NORMAL_MAP 
          mat3 tbn = mat3( normalize( vTangent ), normalize( vBitangent ), normal );

          #if defined( DOUBLE_SIDED ) && ! defined( FLAT_SHADED )

            tbn[0] *= faceDirection;
            tbn[1] *= faceDirection;

          #endif
        #endif

        vec3 nonPerturbedNormal = normal;
        `
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        `#include <normal_fragment_maps>`,
        `
        #ifdef USE_NORMAL_MAP 
          vec3 mapN = texture( normalMaps, vec3(vUv.x, vUv.y, vMapIndex)).xyz * 2.0 - 1.0;
          mapN.xy *= normalScale;

          normal = normalize( tbn * mapN );
        #endif
        `
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        `#include <roughnessmap_fragment>`,
        `
        float roughnessFactor = roughness;
        float metalnessFactor = metalness;

        #if defined(USE_ROUGHNESS_MAP) || defined(USE_METALNESS_MAP)
          vec4 texelOrm = texture(ormMapsArray, vec3(vUv.x, vUv.y, vMapIndex));

          // reads channel R - ao, G- rough, B - metal, compatible with a combined OcclusionRoughnessMetallic (RGB) texture
          roughnessFactor *= texelOrm.g;
          metalnessFactor *= texelOrm.b;
        #endif
        `
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        `#include <metalnessmap_fragment>`,
        `
        `
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        `#include <aomap_fragment>`,
        `
        #if defined(USE_AO_MAP) || defined(USE_ROUGHNESS_MAP) 
          float ambientOcclusion = ( texelOrm.r - 1.0 ) * aoMapIntensity + 1.0;
          // float ambientOcclusion = ( texture(ormMapsArray, vec3(vUv.x, vUv.y, vMapIndex)).r - 1.0 ) * aoMapIntensity + 1.0;
          reflectedLight.indirectDiffuse *= ambientOcclusion;
        #endif    
        `
      );
    };
  }
  // ==============================================
  //              BASIC METHODS
  // ==============================================
  setAnimationFrames(
    unitName: string,
    animName: string,
    startFrame: number,
    endFrame: number,
    fps = 30,
    transit = false
  ): void {
    if (!this.materialData[unitName]) {
      console.warn(`Unit ${unitName} not found`);
      return;
    }

    if (!this.materialData[unitName].animations) {
      this.materialData[unitName].animations = {};
    }

    const frameCount = Math.abs(endFrame - startFrame) + 1;
    const duration = frameCount / fps;

    this.materialData[unitName].animations[animName] = {
      startFrame,
      endFrame,
      fps,
      frameCount,
      duration,
      isTransit: transit,
      isReversed: startFrame > endFrame,
      transitions: {},
    };
  }
  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  setAnimationTransitions(unitName: string, animName: string, transitions: Record<string, string> = {}): void {
    if (!this.materialData[unitName]?.animations?.[animName]) {
      console.warn(
        !this.materialData[unitName]
          ? `Unit ${unitName} not found`
          : "Set animation frames first!"
      );
      return;
    }

    Object.assign(
      this.materialData[unitName].animations[animName].transitions,
      transitions
    );
  }

  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  playAnimation(
    unitName: string,
    localInstanceId: number,
    animName: string,
    mode: AnimationMode = "loop",
    speed = 1
  ): void {
    if (!this.materialData[unitName]) {
      console.warn(`Unit ${unitName} not found`);
      return;
    }

    if (!["loop", "once", "pingpong"].includes(mode)) {
      console.warn(`Invalid animation mode: ${mode}`);
      return;
    }

    const anim = this.materialData[unitName].animations?.[animName];
    if (!anim) {
      console.warn(`Animation ${animName} not found for unit ${unitName}`);
      return;
    }

    const instanceDataTexture = this.instanceManageTexture!;
    const instanceDataArr = this.instanceManageArr!;

    const unitOffset =
      this.materialData[unitName].unitIndex! *
      this.unitsData[unitName].instancesAmount *
      4;
    const instanceOffset = localInstanceId * 4;
    const finalOffset = unitOffset + instanceOffset;
    const unitFrameOff = this.materialData[unitName].unitFrameOffset ?? 0;

    // Initialize frames based on direction (global rows in the shared boneAtlas)
    if (anim.isReversed) {
      instanceDataArr[finalOffset] = anim.startFrame + unitFrameOff;
      instanceDataArr[finalOffset + 1] = anim.startFrame - 1 + unitFrameOff;
    } else {
      instanceDataArr[finalOffset] = anim.startFrame + unitFrameOff;
      instanceDataArr[finalOffset + 1] = anim.startFrame + 1 + unitFrameOff;
    }
    instanceDataArr[finalOffset + 2] = 0;
    instanceDataArr[finalOffset + 3] = speed;

    // Store animation metadata
    let instanceStates = this.materialData[unitName].instanceStates;
    if (!instanceStates) {
      instanceStates = {} as NonNullable<MaterialDataUnit["instanceStates"]>;
      this.materialData[unitName].instanceStates = instanceStates;
    }

    instanceStates[localInstanceId] ??= {
      animName: "",
      mode: "loop",
      speed: 0,
      currentTime: 0,
      currentFrame: 0,
      nextFrame: 0,
      mixFactor: 0,
    };

    const state = instanceStates[localInstanceId];

    Object.assign(state, {
      animName,
      mode,
      speed,
      currentTime: 0,
      currentFrame: anim.startFrame,
      nextFrame: anim.isReversed ? anim.startFrame - 1 : anim.startFrame + 1,
      mixFactor: 0,
    });

    instanceDataTexture.needsUpdate = true;
  }

  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  playAnimationBatched(
    unitName: string,
    startInstanceId: number,
    endInstanceId: number,
    animName: string,
    mode: AnimationMode = "loop",
    speed = 1
  ): void {
    if (!this.materialData[unitName]) {
      console.warn(`Unit ${unitName} not found`);
      return;
    }

    if (!["loop", "once", "pingpong"].includes(mode)) {
      console.warn(`Invalid animation mode: ${mode}`);
      return;
    }

    const anim = this.materialData[unitName].animations?.[animName];
    if (!anim) {
      console.warn(`Animation ${animName} not found for unit ${unitName}`);
      return;
    }

    // Validate instance range
    const maxInstances = this.unitsData[unitName].instancesAmount;
    if (startInstanceId < 0 || startInstanceId > endInstanceId) {
      console.warn(
        `Invalid instance range: ${startInstanceId}-${endInstanceId}`
      );
      return;
    }

    let lastInstance = endInstanceId;

    if (endInstanceId >= maxInstances) lastInstance = maxInstances - 1;

    // Apply animation to each instance in the range
    for (let i = startInstanceId; i <= lastInstance; i++) {
      this.playAnimation(unitName, i, animName, mode, speed);
    }
  }
  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  stopAnimation(unitName: string, localInstanceId: number): void {
    if (!this.materialData[unitName]) {
      console.warn(`Unit ${unitName} not found`);
      return;
    }

    const instanceDataTexture = this.instanceManageTexture!;
    const instanceDataArr = this.instanceManageArr!;

    const unitOffset =
      this.materialData[unitName].unitIndex! *
      this.unitsData[unitName].instancesAmount *
      4;
    const instanceOffset = localInstanceId * 4;
    const finalOffset = unitOffset + instanceOffset;

    // Reset animation data in the texture
    instanceDataArr[finalOffset] = 0; // current frame
    instanceDataArr[finalOffset + 1] = 0; // next frame
    instanceDataArr[finalOffset + 2] = 0; // mix factor
    instanceDataArr[finalOffset + 3] = 0; // speed

    // Remove the instance state if it exists
    if (this.materialData[unitName].instanceStates) {
      delete this.materialData[unitName].instanceStates[localInstanceId];
    }

    instanceDataTexture.needsUpdate = true;
  }

  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  stopAnimationBatched(unitName: string, startInstanceId: number, endInstanceId: number): void {
    if (!this.materialData[unitName]) {
      console.warn(`Unit ${unitName} not found`);
      return;
    }

    // Validate instance range
    const maxInstances = this.unitsData[unitName].instancesAmount;
    if (startInstanceId < 0 || startInstanceId > endInstanceId) {
      console.warn(
        `Invalid instance range: ${startInstanceId}-${endInstanceId}`
      );
      return;
    }

    let lastInstance = endInstanceId;
    if (endInstanceId >= maxInstances) lastInstance = maxInstances - 1;

    // Stop animation for each instance in the range
    for (let i = startInstanceId; i <= lastInstance; i++) {
      this.stopAnimation(unitName, i);
    }
  }

  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  pauseAnimation(unitName: string, localInstanceId: number): void {
    if (!this.materialData[unitName]) {
      console.warn(`Unit ${unitName} not found`);
      return;
    }

    // Get the current animation state
    const state = this.materialData[unitName].instanceStates?.[localInstanceId];
    if (!state) {
      console.warn(`No active animation for instance ${localInstanceId}`);
      return;
    }

    // Set speed to 0 while preserving all other state
    const instanceDataTexture = this.instanceManageTexture!;
    const instanceDataArr = this.instanceManageArr!;

    const unitOffset =
      this.materialData[unitName].unitIndex! *
      this.unitsData[unitName].instancesAmount *
      4;
    const instanceOffset = localInstanceId * 4;
    const finalOffset = unitOffset + instanceOffset;

    // Keep current frame data but set speed to 0
    instanceDataArr[finalOffset + 3] = 0;

    // Update the instance state
    state.speed = 0;

    // Update the texture
    instanceDataTexture.needsUpdate = true;
  }
  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  resumeAnimation(unitName: string, localInstanceId: number, newSpeed = 1): void {
    if (!this.materialData[unitName]) {
      console.warn(`Unit ${unitName} not found`);
      return;
    }

    // Get the current animation state
    const state = this.materialData[unitName].instanceStates?.[localInstanceId];
    if (!state) {
      console.warn(`No paused animation for instance ${localInstanceId}`);
      return;
    }

    const instanceDataTexture = this.instanceManageTexture!;
    const instanceDataArr = this.instanceManageArr!;

    const unitOffset =
      this.materialData[unitName].unitIndex! *
      this.unitsData[unitName].instancesAmount *
      4;
    const instanceOffset = localInstanceId * 4;
    const finalOffset = unitOffset + instanceOffset;

    // Restore speed
    instanceDataArr[finalOffset + 3] = newSpeed;

    // Update the instance state
    state.speed = newSpeed;

    // Update the texture
    instanceDataTexture.needsUpdate = true;
  }

  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  isPaused(unitName: string, localInstanceId: number): boolean {
    if (!this.materialData[unitName]) {
      console.warn(`Unit ${unitName} not found`);
      return false;
    }

    const state = this.materialData[unitName].instanceStates?.[localInstanceId];
    if (!state) return false;

    // Speed 0 = paused
    return state.speed === 0 && !!state.animName;
  }

  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  isStopped(unitName: string, localInstanceId: number): boolean {
    if (!this.materialData[unitName]) return true;

    const unitOffset =
      this.materialData[unitName].unitIndex! *
      this.unitsData[unitName].instancesAmount *
      4;
    const instanceOffset = localInstanceId * 4;
    const finalOffset = unitOffset + instanceOffset;

    const arr = this.instanceManageArr!;
    // All animation fields zeroed out ⇒ stopped
    return (
      arr[finalOffset] === 0 &&
      arr[finalOffset + 1] === 0 &&
      arr[finalOffset + 2] === 0 &&
      arr[finalOffset + 3] === 0
    );
  }

  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  isPlaying(unitName: string, localInstanceId: number): boolean {
    if (!this.materialData[unitName]) {
      console.warn(`Unit ${unitName} not found`);
      return false;
    }

    const state = this.materialData[unitName].instanceStates?.[localInstanceId];
    return !!(state && state.animName && state.speed > 0);
  }
  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  transitionToAnimation(
    unitName: string,
    localInstanceId: number,
    targetAnimName: string,
    targetAnimMode: AnimationMode = "loop",
    targetAnimSpeed = 1.0,
    transitionClipName: string | null = null,
    transitionClipSpeed = 1.0,
    onComplete: ((
      e: {
        unitName: string;
        instanceId: number;
        sourceAnimation: string;
        targetAnimation: string;
        transitionAnimation: string;
        timestamp: number;
      }
    ) => void
  ) | null = null
  ): void {
    if (!this.materialData[unitName]) {
      console.warn(`Unit ${unitName} not found`);
      return;
    }

    if (!transitionClipName || !targetAnimName) return;

    const currentAnim =
      this.materialData[unitName].instanceStates?.[localInstanceId]?.animName;

    if (currentAnim === targetAnimName) return;

    const currentLastFrame =
      (this.materialData[unitName].animations?.[currentAnim!]?.frameCount ?? 0) -
      2;

    const transitionLastFrame = transitionClipName
      ? (this.materialData[unitName].animations?.[transitionClipName]?.frameCount ??
          0) -
        2
      : 0;

    if (currentAnim) {
      this._triggerTransitionEvent(
        unitName,
        currentAnim,
        currentLastFrame,
        (e: AnimationFrameEvent) => {
          this.pauseAnimation(e.unitName, e.instanceId);

          this._triggerTransitionEvent(
            e.unitName,
            transitionClipName,
            transitionLastFrame,
            (transitionEvent: AnimationFrameEvent) => {
              this.playAnimation(
                transitionEvent.unitName,
                transitionEvent.instanceId,
                targetAnimName,
                targetAnimMode,
                targetAnimSpeed
              );
              if (onComplete)
                onComplete({
                  unitName: transitionEvent.unitName,
                  instanceId: transitionEvent.instanceId,
                  sourceAnimation: currentAnim,
                  targetAnimation: targetAnimName,
                  transitionAnimation: transitionClipName,
                  timestamp: performance.now(),
                });
            }
          );

          this.playAnimation(
            e.unitName,
            e.instanceId,
            transitionClipName,
            "once",
            transitionClipSpeed
          );
        }
      );
    }
  }

  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  createEvent(
    unitName: string,
    animName: string,
    frame: number,
    callback: (e: AnimationFrameEvent) => void
  ): void {
    if (!this.materialData[unitName]) {
      console.warn(`Unit ${unitName} not found`);
      return;
    }

    if (!this.materialData[unitName].animations?.[animName]) {
      console.warn(`Animation ${animName} not found for unit ${unitName}`);
      return;
    }

    const anim = this.materialData[unitName].animations[animName];

    // Clamp the frame number to valid range
    const clampedFrame = Math.min(Math.max(0, frame), anim.frameCount - 2);

    // Create event key and store callback
    const eventKey = `${unitName}|${animName}|${clampedFrame}`;
    this.frameEvents[eventKey] = callback;
  }

  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  removeEvent(unitName: string, animName: string, frame: number): void {
    const eventKey = `${unitName}|${animName}|${frame}`;
    delete this.frameEvents[eventKey];
  }

  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  getInstanceAnimationData(unitName: string, instanceIndex: number): string | undefined {
    if (
      !this.materialData ||
      !this.materialData[unitName] ||
      !this.materialData[unitName].instanceStates ||
      !(instanceIndex in this.materialData[unitName].instanceStates)
    )
      return;

    return this.materialData[unitName].instanceStates[instanceIndex].animName;
  }

  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  setBatchedMesh(batchedMesh: BatchedMeshLod): void {
    if (!batchedMesh) return;

    this.batchedMesh = batchedMesh;
    this.instanceMetaTexture = batchedMesh.instanceMetaTexture;

    // If the shader has already been compiled, point the uniform at the new texture.
    const shader = (this as unknown as {
      shader?: { uniforms?: Record<string, { value: unknown }> };
    }).shader;
    if (shader?.uniforms?.instanceMetaTexture) {
      shader.uniforms.instanceMetaTexture.value = this.instanceMetaTexture;
    }
  }
  // ==============================================
  //              UPDATE LOOP METHOD
  // ==============================================
  updateAnimations(delta: number): void {
    const batchedMesh = this.batchedMesh;
    const instanceDataTexture = this.instanceManageTexture!;
    const instanceDataArr = this.instanceManageArr!;

    Object.entries(this.materialData).forEach(([unitName, unitData]) => {
      if (!unitData.instanceStates) return;

      const unitOffset =
        unitData.unitIndex! * this.unitsData[unitName].instancesAmount * 4;

      Object.entries(unitData.instanceStates).forEach(([instanceId, state]) => {
        const instanceOffset = parseInt(instanceId) * 4;
        const finalOffset = unitOffset + instanceOffset;
        const instanceIndex = parseInt(instanceId);
        const unitFrameOff = unitData.unitFrameOffset ?? 0;

        if (!state) return;

        // Normal animation update
        const anim = unitData.animations?.[state.animName];
        if (!anim) return;

        // Store previous time for event checking
        const prevTime = state.currentTime;
        state.currentTime += delta * state.speed;

        // Calculate current frame based on animation mode
        let relativeFrame: number;
        let framePosition: number;
        if (state.mode === "pingpong") {
          const cycleDuration = anim.duration * 2;
          state.currentTime = state.currentTime % cycleDuration;
          const t =
            state.currentTime < anim.duration
              ? state.currentTime / anim.duration
              : 2 - state.currentTime / anim.duration;
          framePosition = t * (anim.frameCount - 1);
        } else {
          if (state.mode === "loop") {
            state.currentTime = state.currentTime % anim.duration;
          } else if (state.mode === "once") {
            state.currentTime = Math.min(state.currentTime, anim.duration);
          }
          framePosition = (state.currentTime / anim.duration) * (anim.frameCount - 1);
        }

        // Handle frame calculation based on direction
        if (anim.isReversed) {
          state.currentFrame =
            anim.startFrame -
            Math.min(Math.floor(framePosition), anim.frameCount - 1);
          state.nextFrame =
            anim.startFrame -
            Math.min(Math.ceil(framePosition), anim.frameCount - 1);
        } else {
          state.currentFrame =
            anim.startFrame +
            Math.min(Math.floor(framePosition), anim.frameCount - 1);
          state.nextFrame =
            anim.startFrame +
            Math.min(Math.ceil(framePosition), anim.frameCount - 1);
        }
        state.mixFactor = framePosition - Math.floor(framePosition);

        // Check for frame events
        const prevRelativeFrame = Math.floor(
          (prevTime / anim.duration) * (anim.frameCount - 1)
        );

        relativeFrame = Math.floor(framePosition);

        if (relativeFrame >= anim.frameCount) {
          relativeFrame = anim.frameCount - 1;
        }

        const matrixArray = batchedMesh?.matrices?.[unitName];
        const offset = instanceIndex * 16;

        if (prevRelativeFrame !== relativeFrame) {
          const eventKey = `${unitName}|${state.animName}|${relativeFrame}`;
          if (this.frameEvents[eventKey]) {
            this.frameEvents[eventKey]({
              unitName,
              instanceId: instanceIndex,
              animName: state.animName,
              frame: relativeFrame,
              absoluteFrame: anim.isReversed
                ? anim.startFrame - relativeFrame
                : anim.startFrame + relativeFrame,
              framesAmount: anim.frameCount,
              lastFrame: anim.frameCount - 1,
              matrix: matrixArray
                ? eventMatrix.fromArray(matrixArray, offset)
                : null,
              distance:
                batchedMesh?.lodInfo[unitName].unitDist[instanceIndex] ??
                null,
            });
          }

          const privateEventKey = `_transition|${unitName}|${state.animName}|${relativeFrame}`;
          if (this._transitionEvents[privateEventKey]) {
            this._transitionEvents[privateEventKey]({
              unitName,
              instanceId: instanceIndex,
              animName: state.animName,
              frame: relativeFrame,
              absoluteFrame: anim.isReversed
                ? anim.startFrame - relativeFrame
                : anim.startFrame + relativeFrame,
              framesAmount: anim.frameCount,
              lastFrame: anim.frameCount - 1,
              matrix: matrixArray
                ? eventMatrix.fromArray(matrixArray, offset)
                : null,
              distance:
                batchedMesh?.lodInfo[unitName].unitDist[instanceIndex] ??
                null,
            });
            // Remove the private event after triggering
            this._removeTransitionEvent(
              unitName,
              state.animName,
              relativeFrame
            );
          }
        }

        state.localFrame = relativeFrame;

        this._checkStates(unitName, instanceIndex);

        // Update instance data texture (global rows in the shared boneAtlas)
        instanceDataArr[finalOffset] = state.currentFrame + unitFrameOff;
        instanceDataArr[finalOffset + 1] = state.nextFrame + unitFrameOff;
        instanceDataArr[finalOffset + 2] = state.mixFactor;
        instanceDataArr[finalOffset + 3] = state.speed;
      });
    });

    instanceDataTexture.needsUpdate = true;
  }
  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  /* ======================> STATES LOGIC <========================*/
  /* ------------------------------------------------------------- */
  /* ------------------------------------------------------------- */
  setState(unitName: string, instanceId: number, stateName: string): void {
    if (
      !unitName ||
      !instanceId ||
      !stateName ||
      !this.materialData?.[unitName]?.instanceStates?.[instanceId]
    )
      return;

    const unitStates = this.materialData[unitName].instanceStates!;

    if (!unitStates[instanceId].currentDistanceState) {
      Object.assign(unitStates[instanceId], {
        currentDistanceState: null,
        currentState: "default",
        lastDistanceState: null,
        transitionTriggered: false,
        transitionActive: false,
      });
    }

    unitStates[instanceId].currentState = stateName || "";
  }

  getState(unitName: string, instanceId: number): string | undefined {
    if (
      !unitName ||
      !instanceId ||
      !this.materialData?.[unitName]?.instanceStates?.[instanceId]?.currentState
    )
      return;

    const unitState =
      this.materialData[unitName].instanceStates[instanceId].currentState;

    return unitState;
  }

  setDistanceState(
    unitName: string,
    config: {
      distName: string;
      min?: number;
      max?: number;
      states: Record<string, { anim: string; mode: AnimationMode; speed: string | number }>;
    },
    callBack: ((e: DistanceStateEvent) => void) | null = null
  ): void {
    if (
      !this.materialData?.[unitName] ||
      !unitName ||
      !config?.distName
    ) {
      console.warn("Invalid parameters for setDistanceState");
      return;
    }

    this.materialData[unitName].stateTypes ??= { distance: {} };

    const { distName, min = 0, max = Infinity, states = {} } = config;

    if (Object.keys(states).length === 0) {
      console.warn("No states defined in setDistanceState");
      return;
    }

    const processedStates: Record<string, { anim: string; mode: AnimationMode; speed: string | number }> = {};
    for (const [stateName, stateConfig] of Object.entries(states)) {
      processedStates[stateName] = {
        anim: stateConfig.anim,
        mode: stateConfig.mode || "loop",
        speed: stateConfig.speed || "1",
      };
    }

    this.materialData[unitName].stateTypes.distance[distName] = {
      distName,
      min,
      max,
      states: processedStates,
      logic: callBack,
    };
  }
  getDistanceState(
    unitName: string,
    instanceId: number
  ): { instanceStates: MaterialDataUnit["instanceStates"] } | undefined {
    if (!this.batchedMesh) {
      console.warn("Set batched mesh first!");
      return;
    }
    if (
      !this.materialData?.[unitName]?.stateTypes ||
      !unitName ||
      !instanceId
    )
      return;
    if (!this.materialData?.[unitName]?.instanceStates?.[instanceId]) return;

    const { batchedMesh } = this;
    const unitLodInfo = batchedMesh.lodInfo?.[unitName];

    if (!unitLodInfo?.unitDist) return;

    const unitStateTypes = this.materialData[unitName].stateTypes;
    const unitStates = this.materialData[unitName].instanceStates;

    if (!unitStateTypes?.distance) {
      console.warn("Use setDistanceState first!");
      return;
    }

    if (!unitStates![instanceId].currentDistanceState) {
      Object.assign(unitStates![instanceId], {
        currentDistanceState: null,
        currentState: "default",
        lastDistanceState: null,
        transitionTriggered: false,
        transitionActive: false,
      });
    }

    const instanceStates = unitStates![instanceId];

    const currentInstanceDistance = unitLodInfo.unitDist[instanceId];
    const statesDistance = unitStateTypes.distance;

    const [newState] =
      Object.entries(statesDistance).find(
        ([_, data]) =>
          currentInstanceDistance <= data.max &&
          currentInstanceDistance >= data.min
      ) || [];

    if (newState && instanceStates.currentDistanceState !== newState) {
      instanceStates.lastDistanceState =
        instanceStates.currentDistanceState || newState;

      instanceStates.currentDistanceState = newState;
    }

    return {
      instanceStates,
    };
  }

  _checkStates(unitName: string, instanceId: number): void {
    if (!this.materialData[unitName]) {
      console.warn(`Unit ${unitName} not found`);
      return;
    }

    if (!this.materialData[unitName]?.stateTypes) {
      return;
    }

    const distanceResult = this.getDistanceState(unitName, instanceId);
    if (!distanceResult) return;
    const instanceStates = distanceResult.instanceStates;
    if (!instanceStates) return;

    const { currentDistanceState, currentState } = instanceStates[instanceId]!;

    if (instanceStates) {
      const unitStates = this.materialData[unitName].stateTypes!;

      const statesDistance = unitStates.distance;

      if (
        !currentState &&
        !statesDistance?.[currentDistanceState!]?.states?.default
      ) {
        console.warn("Set default or any other state in setDistanceState");
        return;
      }

      const currentAnim =
        this.materialData[unitName].instanceStates?.[instanceId]?.animName;

      if (
        !currentDistanceState ||
        !statesDistance?.[currentDistanceState!]?.states?.[currentState!]?.anim
      ) {
        return;
      }

      const currentStateData =
        statesDistance[currentDistanceState].states[currentState!];

      // setDistanceState callback is here
      if (statesDistance[currentDistanceState].logic) {
        const { batchedMesh } = this;
        const matrixArray = batchedMesh?.matrices?.[unitName];
        const offset = instanceId * 16;

        _stateEvent.unitName = unitName;
        _stateEvent.instanceId = instanceId;
        _stateEvent.matrix!.fromArray(matrixArray!, offset);
        _stateEvent.distance =
          batchedMesh?.lodInfo[unitName]?.unitDist?.[instanceId] ?? null;
        _stateEvent.distanceState = currentDistanceState || "";
        _stateEvent.stateName = currentState || "";
        _stateEvent.animName = currentAnim || "";
        _stateEvent.speed =
          this.materialData[unitName].instanceStates?.[instanceId]?.speed ?? 0;
        _stateEvent.custom =
          this.materialData[unitName].instanceStates?.[instanceId];

        statesDistance[currentDistanceState].logic(_stateEvent);
      }

      // Transition logic is here
      const finalAnimName = currentStateData.anim;
      const finalAnimSpeed = currentStateData.speed || 0.5;
      const finalAnimMode = currentStateData.mode || "loop";

      if (currentAnim === finalAnimName) return;

      const isCurrentAnimTransit =
        this.materialData[unitName].animations?.[currentAnim!]?.isTransit;

      const currentFrameLocal =
        this.materialData[unitName].instanceStates?.[instanceId]?.localFrame;

      const currentAnimLastFrame =
        (this.materialData[unitName].animations?.[currentAnim!]?.frameCount ??
          0) -
        2;

      const instState = instanceStates[instanceId]!;
      const { transitionTriggered, transitionActive } = instState;

      if (!transitionTriggered && !transitionActive) {
        if (
          !isCurrentAnimTransit &&
          currentFrameLocal !== undefined &&
          currentFrameLocal >= currentAnimLastFrame
        ) {
          instState.transitionTriggered ||= true;
          instState.transitionActive ||= true;

          this.pauseAnimation(unitName, instanceId);

          const currentAnimTransition =
            this.materialData[unitName].animations?.[currentAnim!]?.transitions?.[
              finalAnimName
            ];

          if (!currentAnimTransition) return;

          this.playAnimation(
            unitName,
            instanceId,
            currentAnimTransition,
            "once",
            1.5
          );
        }
      } else if (transitionTriggered && transitionActive) {
        if (isCurrentAnimTransit) {
          if (currentFrameLocal !== undefined && currentFrameLocal >= currentAnimLastFrame) {
            instState.transitionTriggered = false;
            instState.transitionActive = false;

            this.playAnimation(
              unitName,
              instanceId,
              finalAnimName,
              finalAnimMode,
              Number(finalAnimSpeed)
            );
          }
        }
      }
    }
  }
}