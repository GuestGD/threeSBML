import { BatchedMeshLod } from "../threeSBML/BatchedMeshLod";
import * as THREE from "three";

export default function lookAtCamera(
  batchedMesh: BatchedMeshLod,
  unitName: string,
  instanceId: number | string,
  camera: THREE.Camera,
  rotation: number
): void {
  if (!batchedMesh || !unitName || !camera) {
    console.warn("lookAtCamera error! Set arguments!");
  }

  const indexValue = Number(instanceId);

  batchedMesh.unitLookAt(unitName, indexValue, camera.position, rotation);
}
