import * as THREE from "three";
import { GLTFLoader, type GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { KTX2Loader } from "three/examples/jsm/loaders/KTX2Loader.js";
import { HDRLoader } from "three/examples/jsm/loaders/HDRLoader.js";
import {
  DECODER_PATHS,
  DEMO_CONFIG,
  ENEMY_DEFS,
  SHARED_ASSETS,
  type EnemyId,
} from "../config/demoConfig";

export interface LoadedAssets {
  enemiesDiffuseArray: THREE.CompressedTexture;
  groundDiff: THREE.CompressedTexture;
  groundNorm: THREE.CompressedTexture;
  skyboxHdr: THREE.DataTexture;
  enemyGlbs: Map<EnemyId, GLTF>;
  attackSounds: Map<EnemyId, AudioBuffer>;
  dispose: () => void;
}

export type AssetProgressCallback = (
  completed: number,
  total: number,
  label: string,
) => void;

function configureKtx2Texture(
  texture: THREE.CompressedTexture,
  options: {
    colorSpace: THREE.ColorSpace;
    repeat: boolean;
    anisotropy: number;
  },
): THREE.CompressedTexture {
  texture.colorSpace = options.colorSpace;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.anisotropy = options.anisotropy;
  if (options.repeat) {
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
  } else {
    texture.wrapS = THREE.ClampToEdgeWrapping;
    texture.wrapT = THREE.ClampToEdgeWrapping;
  }
  texture.needsUpdate = true;
  return texture;
}

function disposeObjectTree(root: THREE.Object3D): void {
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (mesh.geometry) {
      mesh.geometry.dispose();
    }
    if (mesh.material) {
      const mats = Array.isArray(mesh.material)
        ? mesh.material
        : [mesh.material];
      for (let i = 0; i < mats.length; i++) {
        const mat = mats[i];
        if (!mat) continue;
        const values = Object.values(mat);
        for (let j = 0; j < values.length; j++) {
          const val = values[j] as { isTexture?: boolean; dispose?: () => void } | null;
          if (val && val.isTexture && typeof val.dispose === "function") {
            val.dispose();
          }
        }
        mat.dispose();
      }
    }
  });
}

export async function loadAllDemoAssets(
  renderer: THREE.WebGLRenderer,
  onProgress?: AssetProgressCallback,
): Promise<LoadedAssets> {
  const ktx2Loader = new KTX2Loader();
  ktx2Loader.setTranscoderPath(DECODER_PATHS.basis);
  ktx2Loader.detectSupport(renderer);

  const dracoLoader = new DRACOLoader();
  dracoLoader.setDecoderPath(DECODER_PATHS.draco);

  const gltfLoader = new GLTFLoader();
  gltfLoader.setDRACOLoader(dracoLoader);

  const hdrLoader = new HDRLoader();
  hdrLoader.setDataType(THREE.HalfFloatType);

  const audioLoader = new THREE.AudioLoader();

  const maxAnisotropy = Math.min(
    DEMO_CONFIG.renderer.maxAnisotropy,
    renderer.capabilities.getMaxAnisotropy(),
  );
  const total = 4 + ENEMY_DEFS.length * 2;
  let completed = 0;

  const track = async <T>(label: string, promise: Promise<T>): Promise<T> => {
    const result = await promise;
    completed++;
    onProgress?.(completed, total, label);
    return result;
  };

  try {
    const enemyGlbs = new Map<EnemyId, GLTF>();
    const attackSounds = new Map<EnemyId, AudioBuffer>();

    const [
      enemiesDiffuseArray,
      groundDiff,
      groundNorm,
      skyboxHdr,
    ] = await Promise.all([
      track(
        "enemiesDiffuseArray.ktx2",
        ktx2Loader.loadAsync(SHARED_ASSETS.enemiesDiffuseArray).then((tex) =>
          configureKtx2Texture(tex, {
            colorSpace: THREE.SRGBColorSpace,
            repeat: false,
            anisotropy: maxAnisotropy,
          }),
        ),
      ),
      track(
        "groundDiff.ktx2",
        ktx2Loader.loadAsync(SHARED_ASSETS.groundDiff).then((tex) =>
          configureKtx2Texture(tex, {
            colorSpace: THREE.SRGBColorSpace,
            repeat: true,
            anisotropy: maxAnisotropy,
          }),
        ),
      ),
      track(
        "groundNorm.ktx2",
        ktx2Loader.loadAsync(SHARED_ASSETS.groundNorm).then((tex) =>
          configureKtx2Texture(tex, {
            colorSpace: THREE.NoColorSpace,
            repeat: true,
            anisotropy: maxAnisotropy,
          }),
        ),
      ),
      track(
        "skybox1k.hdr",
        (hdrLoader.loadAsync(SHARED_ASSETS.skyboxHdr) as Promise<THREE.DataTexture>).then((tex) => {
          tex.mapping = THREE.EquirectangularReflectionMapping;
          return tex;
        }),
      ),
      ...ENEMY_DEFS.map((def) =>
        track(
          `${def.id}.glb`,
          gltfLoader.loadAsync(def.glbPath).then((gltf) => {
            enemyGlbs.set(def.id, gltf);
            return gltf;
          }),
        ),
      ),
      ...ENEMY_DEFS.map((def) =>
        track(
          `${def.id}Attack.mp3`,
          audioLoader.loadAsync(def.attackSoundPath).then((buf) => {
            attackSounds.set(def.id, buf);
            return buf;
          }),
        ),
      ),
    ]);

    let disposed = false;

    const dispose = (): void => {
      if (disposed) return;
      disposed = true;

      enemiesDiffuseArray.dispose();
      groundDiff.dispose();
      groundNorm.dispose();
      skyboxHdr.dispose();

      enemyGlbs.forEach((gltf) => {
        if (gltf.scene) {
          disposeObjectTree(gltf.scene);
        }
        gltf.animations = [];
      });
      enemyGlbs.clear();
      attackSounds.clear();
    };

    return {
      enemiesDiffuseArray,
      groundDiff,
      groundNorm,
      skyboxHdr,
      enemyGlbs,
      attackSounds,
      dispose,
    };
  } finally {
    ktx2Loader.dispose();
    dracoLoader.dispose();
  }
}