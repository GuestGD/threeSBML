import { BatchedMeshLod } from "../threeSBML/BatchedMeshLod";
import * as THREE from "three";

export default function moveToCamera(
  batchedMesh: BatchedMeshLod,
  unitName: string,
  instanceId: number | string,
  targetPosition: THREE.Vector3,
  lerpFactor = 0.01,
  stopDistance = 0,
  lookAtTarget?: boolean
): void {
  if (!batchedMesh || !unitName || !targetPosition) {
    console.warn("lookAtCamera error! Set arguments!");
  }

  const indexValue = Number(instanceId);

  if (indexValue > 0) {
    return;
  }

  batchedMesh.unitMoveTowards(
    unitName,
    indexValue,
    targetPosition,
    lerpFactor,
    stopDistance,
    lookAtTarget ?? false
  );
}
