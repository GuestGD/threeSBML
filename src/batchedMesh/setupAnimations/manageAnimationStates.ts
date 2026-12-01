import * as THREE from "three";
import { SkinnedBatchMaterial } from "../threeSBML/SkinnedBatchMaterial";
import { AnimationFrameEvent, DistanceStateEvent } from "../threeSBML/types";
import lookAtCamera from "../behavior/lookAtCamera";
import moveToCamera from "../behavior/moveToCamera";

const dummyPosition = new THREE.Vector3();
const _scratchOffsetPos = new THREE.Vector3();

export function manageAnimationStates(
  scene: THREE.Scene,
  camera: THREE.Camera,
  material: SkinnedBatchMaterial,
  instancesPerUnit: number,
  audioSrc: Record<string, { count: number; src: THREE.PositionalAudio[] }>
): void {
  const batchedMesh = material.batchedMesh!;

  const distanceOffset = 100;

  // ==============================================
  //   Soldier animation states
  // ==============================================

  const soldierRunSpd = 0.02;
  const soldierCloseMax = 2000;

  const { src: soldierSrc, count: soldierCount } = audioSrc.soldierAttack;

  material.createEvent("soldier", "soldierFire", 10, (e: AnimationFrameEvent) => {
    const currentCount = audioSrc.soldierAttack.count;
    const unitSrc = soldierSrc[currentCount % soldierSrc.length];
    audioSrc.soldierAttack.count = (currentCount + 1) % soldierSrc.length;

    const unitPosition = dummyPosition.setFromMatrixPosition(e.matrix!);

    unitSrc.position.copy(unitPosition);
    unitSrc.stop();
    unitSrc.play();
  });

  material.setDistanceState(
    "soldier",
    {
      distName: "close",
      min: 0,
      max: soldierCloseMax,
      states: {
        default: {
          anim: "soldierFire",
          mode: "loop",
          speed: "0.5",
        },
      },
    },
    (e: DistanceStateEvent) => {
      lookAtCamera(batchedMesh!, e.unitName, e.instanceId, camera, Math.PI);

      if (e.animName.includes("Run")) {
        const targetPosition = camera.position;

        moveToCamera(
          batchedMesh,
          e.unitName,
          e.instanceId,
          targetPosition,
          soldierRunSpd,
          100,
          true
        );
      }
    }
  );

  material.setDistanceState(
    "soldier",
    {
      distName: "mid",
      min: soldierCloseMax + 1,
      max: 5000,
      states: {
        default: {
          anim: "soldierRun",
          mode: "loop",
          speed: "0.5",
        },
      },
    },
    (e: DistanceStateEvent) => {
      if (e.animName.includes("Run")) {
        const targetPosition = camera.position;

        moveToCamera(
          batchedMesh,
          e.unitName,
          e.instanceId,
          targetPosition,
          soldierRunSpd,
          0,
          true
        );
      }
    }
  );

  material.setDistanceState("soldier", {
    distName: "far",
    min: 5001,
    max: Infinity,
    states: {
      default: {
        anim: "soldierIdle",
        mode: "loop",
        speed: "0.5",
      },
    },
  });

  // ==============================================
  //   Mutant animation states
  // ==============================================
  const mutantRunSpd = 0.02;
  const mutantCloseMax = 600;
  const mutantOffset = new THREE.Vector3(-225, 0, -20).applyQuaternion(
    camera.quaternion
  );

  const { src: mutantSrc, count: mutantCount } = audioSrc.mutantAttack;

  material.createEvent("mutant", "mutantPunch", 1, (e: AnimationFrameEvent) => {
    const currentCount = audioSrc.mutantAttack.count;
    const unitSrc = mutantSrc[currentCount % mutantSrc.length];
    audioSrc.mutantAttack.count = (currentCount + 1) % mutantSrc.length;

    unitSrc.stop();
    unitSrc.play();
  });

  material.setDistanceState(
    "mutant",
    {
      distName: "close",
      min: 0,
      max: mutantCloseMax,
      states: {
        default: {
          anim: "mutantPunch",
          mode: "loop",
          speed: "0.5",
        },
      },
    },
    (e: DistanceStateEvent) => {
      lookAtCamera(batchedMesh!, e.unitName, e.instanceId, camera, Math.PI);

      if (e.animName.includes("Run")) {
        const targetPosition = _scratchOffsetPos.copy(camera.position).add(mutantOffset);
        moveToCamera(
          batchedMesh,
          e.unitName,
          e.instanceId,
          targetPosition,
          mutantRunSpd,
          distanceOffset,
          true
        );
      }
    }
  );

  material.setDistanceState(
    "mutant",
    {
      distName: "mid",
      min: mutantCloseMax + 1,
      max: 5000,
      states: {
        default: {
          anim: "mutantRun",
          mode: "loop",
          speed: "0.75",
        },
      },
    },
    (e: DistanceStateEvent) => {
      if (e.animName.includes("Run")) {
        const targetPosition = _scratchOffsetPos.copy(camera.position).add(mutantOffset);

        moveToCamera(
          batchedMesh,
          e.unitName,
          e.instanceId,
          targetPosition,
          mutantRunSpd,
          distanceOffset,
          true
        );
      }
    }
  );

  material.setDistanceState("mutant", {
    distName: "far",
    min: 5001,
    max: Infinity,
    states: {
      default: {
        anim: "mutantDance",
        mode: "loop",
        speed: "0.5",
      },
    },
  });
  // ==============================================
  //   Zombie animation states
  // ==============================================
  const zombieRunSpd = 0.015;
  const zombieCloseMax = 750;
  const zombieOffset = new THREE.Vector3(225, 0, -20).applyQuaternion(
    camera.quaternion
  );

  const { src: zombieSrc, count: zombieCount } = audioSrc.zombieAttack;

  material.createEvent("zombie", "zombiePunch", 3, (e: AnimationFrameEvent) => {
    const currentCount = audioSrc.zombieAttack.count;
    const unitSrc = zombieSrc[currentCount % zombieSrc.length];
    audioSrc.zombieAttack.count = (currentCount + 1) % zombieSrc.length;

    unitSrc.stop();
    unitSrc.play();
  });

  material.setDistanceState(
    "zombie",
    {
      distName: "close",
      min: 0,
      max: zombieCloseMax,
      states: {
        default: {
          anim: "zombiePunch",
          mode: "loop",
          speed: "0.5",
        },
        dead: {
          anim: "zombieIdle",
          mode: "once",
          speed: "0.5",
        },
        anyOther: {
          anim: "zombiePunch",
          mode: "once",
          speed: "0.5",
        },
      },
    },
    (e: DistanceStateEvent) => {
      lookAtCamera(batchedMesh!, e.unitName, e.instanceId, camera, Math.PI);

      if (e.animName.includes("Run")) {
        const targetPosition = _scratchOffsetPos.copy(camera.position).add(zombieOffset);

        moveToCamera(
          batchedMesh,
          e.unitName,
          e.instanceId,
          targetPosition,
          zombieRunSpd,
          distanceOffset,
          true
        );
      }
    }
  );

  material.setDistanceState(
    "zombie",
    {
      distName: "mid",
      min: zombieCloseMax + 1,
      max: 5000,
      states: {
        default: {
          anim: "zombieRun",
          mode: "loop",
          speed: "0.5",
        },
      },
    },
    (e: DistanceStateEvent) => {
      if (e.animName.includes("Run")) {
        const targetPosition = _scratchOffsetPos.copy(camera.position).add(zombieOffset);

        moveToCamera(
          batchedMesh,
          e.unitName,
          e.instanceId,
          targetPosition,
          zombieRunSpd,
          distanceOffset,
          true
        );
      }
    }
  );

  material.setDistanceState("zombie", {
    distName: "far",
    min: 5001,
    max: Infinity,
    states: {
      default: {
        anim: "zombieIdle",
        mode: "loop",
        speed: "0.75",
      },
    },
  });

  // ==============================================
  //   Play units animations
  // ==============================================
  material.playAnimationBatched(
    "soldier",
    0,
    instancesPerUnit,
    "soldierIdle",
    "loop",
    0.5
  );
  material.playAnimationBatched(
    "mutant",
    0,
    instancesPerUnit,
    "mutantDance",
    "loop",
    0.75
  );
  material.playAnimationBatched(
    "zombie",
    0,
    instancesPerUnit,
    "zombieIdle",
    "loop",
    0.75
  );
}