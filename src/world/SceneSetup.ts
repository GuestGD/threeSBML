import * as THREE from "three";
import { DEMO_CONFIG } from "../config/demoConfig";
import type { LoadedAssets } from "../loaders/AssetLoader";
import type { GridLayoutInfo } from "../meshes/SkinnedBatchedMeshLod";
import {
  createHillGeometry,
  GroundHeightfield,
  type HillShape,
} from "./Terrain";

export interface DemoSceneHandle {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  groundSize: number;
  /** Cheap height lookup for the ground, including the hill */
  terrainHeight: (x: number, z: number) => number;
  resize: (width: number, height: number) => void;
  dispose: () => void;
}

export function createDemoScene(
  renderer: THREE.WebGLRenderer,
  assets: LoadedAssets,
  gridInfo: GridLayoutInfo,
  hill: HillShape,
): DemoSceneHandle {
  const scene = new THREE.Scene();
  scene.background = assets.skyboxHdr;
  scene.environment = assets.skyboxHdr;

  const width = window.innerWidth;
  const height = window.innerHeight;
  const camera = new THREE.PerspectiveCamera(
    DEMO_CONFIG.renderer.fov,
    width / Math.max(1, height),
    DEMO_CONFIG.renderer.near,
    DEMO_CONFIG.renderer.far,
  );
  camera.rotation.order = "YXZ";

  // Lighting: sky/ground ambient + directional sun light
  const hemiLight = new THREE.HemisphereLight(0xdbe8ff, 0x3b332b, 1.1);
  scene.add(hemiLight);

  const dirLight = new THREE.DirectionalLight(0xfff4e0, 2.2);
  dirLight.position.set(40, 70, 35);
  scene.add(dirLight);

  // Adaptive ground plane sized to fit the enemy square grid + margin
  const maxGridSpan = Math.max(gridInfo.gridWidth, gridInfo.gridDepth);
  const groundSize = maxGridSpan + DEMO_CONFIG.grid.groundMargin * 2;
  const repeatCount = Math.max(
    1,
    groundSize * DEMO_CONFIG.grid.groundTextureRepeatPerMeter,
  );

  assets.groundDiff.repeat.set(repeatCount, repeatCount);
  assets.groundNorm.repeat.set(repeatCount, repeatCount);

  const groundGeo = new THREE.PlaneGeometry(groundSize, groundSize, 1, 1);
  groundGeo.rotateX(-Math.PI * 0.5);

  const groundMat = new THREE.MeshStandardMaterial({
    map: assets.groundDiff,
    normalMap: assets.groundNorm,
    normalScale: new THREE.Vector2(
      DEMO_CONFIG.grid.groundNormalScale,
      DEMO_CONFIG.grid.groundNormalScale,
    ),
    roughness: 0.88,
    metalness: 0.04,
  });

  const groundMesh = new THREE.Mesh(groundGeo, groundMat);
  groundMesh.name = "demoGround";
  groundMesh.position.set(0, 0, 0);
  scene.add(groundMesh);

  // Climbable vantage hill behind the player spawn. It shares the ground
  // textures; polygon offset avoids z-fighting where both surfaces meet.
  const heightfield = new GroundHeightfield(
    hill,
    groundSize,
    DEMO_CONFIG.grid.groundHeightResolution,
  );
  const hillGeo = createHillGeometry(
    hill,
    groundSize,
    (x, z) => heightfield.heightAt(x, z),
  );
  const hillMat = groundMat.clone();
  hillMat.polygonOffset = true;
  hillMat.polygonOffsetFactor = -2;
  hillMat.polygonOffsetUnits = -2;
  const hillMesh = new THREE.Mesh(hillGeo, hillMat);
  hillMesh.name = "demoHill";
  scene.add(hillMesh);

  const resize = (w: number, h: number): void => {
    const safeH = Math.max(1, h);
    camera.aspect = w / safeH;
    camera.updateProjectionMatrix();
    renderer.setSize(w, safeH, false);
  };

  resize(width, height);

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    groundGeo.dispose();
    groundMat.dispose();
    hillGeo.dispose();
    hillMat.dispose();
    hemiLight.dispose();
    dirLight.dispose();
    scene.environment = null;
    scene.background = null;
    scene.clear();
  };

  return {
    scene,
    camera,
    groundSize,
    terrainHeight: (x, z) => heightfield.heightAt(x, z),
    resize,
    dispose,
  };
}