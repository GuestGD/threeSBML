import { GLTFLoader, GLTF } from "three/examples/jsm/loaders/GLTFLoader";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader";
import * as THREE from "three";

const draco = new DRACOLoader();
draco.setDecoderPath("draco/gltf/");

const gltfLoader = new GLTFLoader();
gltfLoader.setDRACOLoader(draco);

export async function loadGlb(scene: THREE.Scene, gltfPath: string): Promise<THREE.Group> {
  const gltf = await new Promise<GLTF>((resolve, reject) => {
    gltfLoader.load(gltfPath, resolve, undefined, reject);
  });

  return gltf.scene;
}
