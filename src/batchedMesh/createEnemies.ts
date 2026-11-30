import * as THREE from "three";
import { BatchedMeshLod, sortSkinWeights } from "./threeSBML/BatchedMeshLod";
import { SkinnedBatchMaterial } from "./threeSBML/SkinnedBatchMaterial";
import { SkeletonAnimationBaker } from "./threeSBML/SkeletonAnimationBaker";
import { manageAnimationStates } from "./setupAnimations/manageAnimationStates";
import { loadKtx2 } from "../loaders/loadKtx2";
import { loadGlb } from "../loaders/loadGlb";
import { loadBinArray } from "../loaders/loadBinArray";
import setAnimations from "./setupAnimations/setAnimations";
import type { UnitAnimationInput } from "./threeSBML/types";

const glbLoaded: Record<string, THREE.Group> = {};
const glbAnims: Record<string, THREE.AnimationClip[]> = {};
const ktxLoaded: Record<string, THREE.Texture> = {};
const skinnedMeshesLods: Record<string, THREE.SkinnedMesh[]> = {};
const unitsData: Record<string, UnitAnimationInput> = {};
const animLodDistance = new THREE.Vector2(8000, 15000);
const geometryLodDistances = [2000, 4000, 7000, 20000];

export async function createEnemies(
  scene: THREE.Scene,
  renderer: THREE.WebGLRenderer,
  camera: THREE.Camera,
  instancesPerUnit: number,
  audioSources: Record<string, { count: number; src: THREE.PositionalAudio[] }>
): Promise<{ batchedEnemies: BatchedMeshLod }> {
  // ==============================================
  //   MAPS and GEOMETRY PREPARING
  // ==============================================

  const glbPaths: Record<string, string> = {
    soldier: "assets/enemies/soldier.glb",
    mutant: "assets/enemies/mutant.glb",
    zombie: "assets/enemies/zombie.glb",
  };

  const mapsPaths: Record<string, string> = {
    enemiesDiffArray: "assets/enemies/enemiesDiffArray.ktx2",
  };

  const matricesPaths: Record<string, string> = {
    soldier: "assets/binClips/soldier_animations.bin",
    mutant: "assets/binClips/mutant_animations.bin",
    zombie: "assets/binClips/zombie_animations.bin",
  };

  await Promise.all(
    Object.entries(glbPaths).map(async ([name, path]) => {
      const gltf = await loadGlb(scene, path);
      glbLoaded[name] = gltf.scene;
      glbAnims[name] = gltf.animations ?? [];
      skinnedMeshesLods[name] = [];
    })
  );

  await Promise.all(
    Object.entries(mapsPaths).map(async ([name, path]) => {
      ktxLoaded[name] = await loadKtx2(renderer, path);
    })
  );

  Object.entries(glbLoaded).forEach(([groupName, groupObj]) => {
    groupObj.traverse((child: THREE.Object3D) => {
      if ((child as THREE.SkinnedMesh).isSkinnedMesh) {
        skinnedMeshesLods[groupName].push(child as THREE.SkinnedMesh);
      }
    });
  });

  // ==============================================
  //   UNIT DATA SETUP
  // ==============================================

  await Promise.all(
    Object.entries(matricesPaths).map(async ([unitName, path]) => {
      unitsData[unitName] = {} as UnitAnimationInput;
      unitsData[unitName].rawMatrices = await loadBinArray(path);
      unitsData[unitName].instancesAmount = instancesPerUnit;
    })
  );

  Object.entries(skinnedMeshesLods).forEach(([unitName, unitGeometry]) => {
    // CPU pre-sort skin weights once per LOD geometry (removes shader bubble-sort)
    unitGeometry.forEach((mesh) => sortSkinWeights(mesh.geometry));
    unitsData[unitName]!.bonesAmount = unitGeometry[0].skeleton.bones.length;
    unitsData[unitName]!.boneInverses = unitGeometry[0].skeleton.boneInverses;
  });

  // ==============================================
  //   HYBRID ANIMATION BAKING
  // ==============================================
  // Prefer embedded GLB clips; fall back to the legacy .bin matrix converter.
  // In both cases the GPU receives the identical (quat, pos) bone-atlas format.
  Object.entries(skinnedMeshesLods).forEach(([unitName, unitGeometry]) => {
    const skinnedMesh = unitGeometry[0];
    const bonesAmount = unitsData[unitName]!.bonesAmount!;
    const boneInverses = unitsData[unitName]!.boneInverses!;
    const glbClips = glbAnims[unitName] ?? [];

    if (glbClips.length > 0) {
      // Bake every embedded clip and concatenate into one frame atlas per unit.
      const baked = glbClips.map((clip) =>
        SkeletonAnimationBaker.bakeClip(skinnedMesh, clip, 30)
      );
      const frameCount = baked.reduce((sum, c) => sum + c.frameCount, 0);
      const bakedData = new Float32Array(frameCount * bonesAmount * 8);
      let dst = 0;
      for (const b of baked) {
        bakedData.set(b.data, dst);
        dst += b.data.length;
      }
      unitsData[unitName]!.bakedData = bakedData;
      unitsData[unitName]!.frameCount = frameCount;
    } else {
      // Legacy .bin matrices -> same (quat, pos) GPU format.
      const result = SkeletonAnimationBaker.decomposeMatrixFrames(
        unitsData[unitName]!.rawMatrices!,
        boneInverses,
        bonesAmount
      );
      unitsData[unitName]!.bakedData = result.data;
      unitsData[unitName]!.frameCount = result.frameCount;
    }
  });

  // ==============================================
  //   SKINNED BATCHED MATERIAL SETUP
  // ==============================================
  ktxLoaded.enemiesDiffArray.colorSpace = THREE.SRGBColorSpace;

  const material = new SkinnedBatchMaterial({
    maps: {
      mapsArray: ktxLoaded.enemiesDiffArray,
      normalMapsArray: null,
      ormMapsArray: null,
    },
    unitsData,
    animLodDistance,
    useAO: false,
    metalness: 0.4,
    roughness: 0.5,
    envMap: scene.environment,
    envMapIntensity: 1.0,
  });

  // ==============================================
  //   BATCHED MESH SETUP
  // ==============================================
  const batchedEnemies = new BatchedMeshLod(
    {
      soldier: {
        geometries: [
          skinnedMeshesLods.soldier[0].geometry,
          skinnedMeshesLods.soldier[1].geometry,
          skinnedMeshesLods.soldier[2].geometry,
          skinnedMeshesLods.soldier[3].geometry,
          skinnedMeshesLods.soldier[4].geometry,
        ],
        distLod: geometryLodDistances,
        instancesAmount: instancesPerUnit,
      },
      mutant: {
        geometries: [
          skinnedMeshesLods.mutant[0].geometry,
          skinnedMeshesLods.mutant[1].geometry,
          skinnedMeshesLods.mutant[2].geometry,
          skinnedMeshesLods.mutant[3].geometry,
          skinnedMeshesLods.mutant[4].geometry,
        ],
        distLod: geometryLodDistances,
        instancesAmount: instancesPerUnit,
      },
      zombie: {
        geometries: [
          skinnedMeshesLods.zombie[0].geometry,
          skinnedMeshesLods.zombie[1].geometry,
          skinnedMeshesLods.zombie[2].geometry,
          skinnedMeshesLods.zombie[3].geometry,
          skinnedMeshesLods.zombie[4].geometry,
        ],
        distLod: geometryLodDistances,
        instancesAmount: instancesPerUnit,
      },
    },
    material
  );

  batchedEnemies.setMapIndex("soldier", 0.0);
  batchedEnemies.setMapIndex("mutant", 1.0);
  batchedEnemies.setMapIndex("zombie", 2.0);

  scene.add(batchedEnemies);

  // ==============================================
  //   BATCHED MESH INSTANCES MATRIX SETUP
  // ==============================================

  batchedEnemies.placeGrid("soldier", instancesPerUnit, {
    start: new THREE.Vector3(-12000, -100, 8000),
    spacing: new THREE.Vector3(3000, 0, -3000),
    columns: 10,
  });

  batchedEnemies.placeGrid("mutant", instancesPerUnit, {
    start: new THREE.Vector3(-11000, -100, 8000),
    spacing: new THREE.Vector3(3000, 0, -3000),
    columns: 10,
  });

  batchedEnemies.placeGrid("zombie", instancesPerUnit, {
    start: new THREE.Vector3(-10000, -100, 8000),
    spacing: new THREE.Vector3(3000, 0, -3000),
    columns: 10,
  });

  // ==============================================
  //   SKINNED BATCHED MATERIAL PATTERNS SETUP
  // ==============================================

  material.setBatchedMesh(batchedEnemies);

  setAnimations(material);
  manageAnimationStates(
    scene,
    camera,
    material,
    instancesPerUnit,
    audioSources
  );

  return { batchedEnemies };
}