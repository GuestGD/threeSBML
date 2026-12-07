import * as THREE from "three";

export interface PlayerKeyBindings {
  readonly forward?: readonly string[];
  readonly backward?: readonly string[];
  readonly left?: readonly string[];
  readonly right?: readonly string[];
  readonly sprint?: readonly string[];
}

export interface PlayerControllerOptions {
  readonly groundSize?: number;
  readonly halfBound?: number;
  readonly spawnX?: number;
  readonly spawnZ?: number;
  readonly terrainHeight?: (x: number, z: number) => number;
  readonly pointerLockEnabled?: boolean;
  readonly eyeHeight?: number;
  readonly walkSpeed?: number;
  readonly sprintSpeed?: number;
  readonly mouseSensitivity?: number;
  readonly touchLookSensitivity?: number;
  readonly initialPitch?: number;
  readonly pitchClampMargin?: number;
  readonly boundaryPadding?: number;
  readonly minHalfBound?: number;
  readonly cameraRotationOrder?: THREE.EulerOrder;
  readonly keys?: PlayerKeyBindings;
}

export class PlayerController {
  private readonly heldKeys = new Set<string>();
  private yaw = 0;
  private pitch: number;
  private isPointerLocked = false;
  private enabled = true;
  private disposed = false;

  private touchForward = 0;
  private touchStrafe = 0;

  private readonly halfBound: number;
  private readonly maxPitch: number;
  private readonly eyeHeight: number;
  private readonly walkSpeed: number;
  private readonly sprintSpeed: number;
  private readonly mouseSensitivity: number;
  private readonly touchLookSensitivity: number;
  private readonly terrainHeight: (x: number, z: number) => number;
  private readonly pointerLockEnabled: boolean;

  private readonly forwardKeys: readonly string[];
  private readonly backwardKeys: readonly string[];
  private readonly leftKeys: readonly string[];
  private readonly rightKeys: readonly string[];
  private readonly sprintKeys: readonly string[];

  private readonly _forward = new THREE.Vector3();
  private readonly _right = new THREE.Vector3();
  private readonly _move = new THREE.Vector3();

  private readonly onKeyDownBound: (e: KeyboardEvent) => void;
  private readonly onKeyUpBound: (e: KeyboardEvent) => void;
  private readonly onMouseMoveBound: (e: MouseEvent) => void;
  private readonly onPointerLockChangeBound: () => void;
  private readonly onCanvasClickBound: () => void;
  private readonly onWindowBlurBound: () => void;
  private readonly onContextMenuBound: () => void;

  constructor(
    private readonly camera: THREE.PerspectiveCamera,
    private readonly canvas: HTMLCanvasElement,
    options: PlayerControllerOptions = {},
  ) {
    const minHalfBound = options.minHalfBound ?? 4.0;
    const boundaryPadding = options.boundaryPadding ?? 2.0;
    const groundSize = options.groundSize ?? 128;

    this.halfBound =
      options.halfBound ??
      Math.max(minHalfBound, groundSize * 0.5 - boundaryPadding);
    this.maxPitch = Math.PI * 0.5 - (options.pitchClampMargin ?? 0.05);
    this.eyeHeight = options.eyeHeight ?? 1.65;
    this.walkSpeed = options.walkSpeed ?? 8.0;
    this.sprintSpeed = options.sprintSpeed ?? 15.0;
    this.mouseSensitivity = options.mouseSensitivity ?? 0.0022;
    this.touchLookSensitivity = options.touchLookSensitivity ?? 0.005;
    this.pitch = options.initialPitch ?? -0.05;
    this.terrainHeight = options.terrainHeight ?? (() => 0);
    this.pointerLockEnabled = options.pointerLockEnabled ?? true;

    this.forwardKeys = options.keys?.forward ?? ["KeyW", "ArrowUp"];
    this.backwardKeys = options.keys?.backward ?? ["KeyS", "ArrowDown"];
    this.leftKeys = options.keys?.left ?? ["KeyA", "ArrowLeft"];
    this.rightKeys = options.keys?.right ?? ["KeyD", "ArrowRight"];
    this.sprintKeys = options.keys?.sprint ?? ["ShiftLeft", "ShiftRight"];

    const spawnX = options.spawnX ?? 0;
    const spawnZ = options.spawnZ ?? 0;

    this.camera.rotation.order = options.cameraRotationOrder ?? "YXZ";
    this.camera.position.set(
      spawnX,
      this.terrainHeight(spawnX, spawnZ) + this.eyeHeight,
      spawnZ,
    );
    this.applyRotation();

    this.onKeyDownBound = this.handleKeyDown.bind(this);
    this.onKeyUpBound = this.handleKeyUp.bind(this);
    this.onMouseMoveBound = this.handleMouseMove.bind(this);
    this.onPointerLockChangeBound = this.handlePointerLockChange.bind(this);
    this.onCanvasClickBound = this.handleCanvasClick.bind(this);
    this.onWindowBlurBound = this.handleWindowBlur.bind(this);
    this.onContextMenuBound = this.handleWindowBlur.bind(this);

    document.addEventListener("keydown", this.onKeyDownBound);
    document.addEventListener("keyup", this.onKeyUpBound);
    document.addEventListener("mousemove", this.onMouseMoveBound);
    document.addEventListener("pointerlockchange", this.onPointerLockChangeBound);
    window.addEventListener("blur", this.onWindowBlurBound);
    window.addEventListener("contextmenu", this.onContextMenuBound);
    this.canvas.addEventListener("click", this.onCanvasClickBound);
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.heldKeys.clear();
      this.touchForward = 0;
      this.touchStrafe = 0;
    }
  }

  public setTouchMove(strafe: number, forward: number): void {
    if (!this.enabled || this.disposed) return;
    this.touchStrafe = THREE.MathUtils.clamp(strafe, -1, 1);
    this.touchForward = THREE.MathUtils.clamp(forward, -1, 1);
  }

  public applyTouchLook(dx: number, dy: number): void {
    if (!this.enabled || this.disposed) return;
    this.yaw -= dx * this.touchLookSensitivity;
    this.pitch = THREE.MathUtils.clamp(
      this.pitch - dy * this.touchLookSensitivity,
      -this.maxPitch,
      this.maxPitch,
    );
    this.applyRotation();
  }

  public update(dt: number): void {
    if (!this.enabled || this.disposed) return;

    const fwdInput = THREE.MathUtils.clamp(
      (this.isForward() ? 1 : 0) -
        (this.isBackward() ? 1 : 0) +
        this.touchForward,
      -1,
      1,
    );
    const strafeInput = THREE.MathUtils.clamp(
      (this.isRight() ? 1 : 0) -
        (this.isLeft() ? 1 : 0) +
        this.touchStrafe,
      -1,
      1,
    );

    if (fwdInput === 0 && strafeInput === 0) return;

    const sinY = Math.sin(this.yaw);
    const cosY = Math.cos(this.yaw);

    this._forward.set(-sinY, 0, -cosY);
    this._right.set(cosY, 0, -sinY);

    this._move
      .set(0, 0, 0)
      .addScaledVector(this._forward, fwdInput)
      .addScaledVector(this._right, strafeInput);

    const lenSq = this._move.lengthSq();
    if (lenSq > 1) {
      this._move.multiplyScalar(1 / Math.sqrt(lenSq));
    }

    const sprinting = this.hasAnyKey(this.sprintKeys);
    const speed = sprinting ? this.sprintSpeed : this.walkSpeed;

    this.camera.position.x = THREE.MathUtils.clamp(
      this.camera.position.x + this._move.x * speed * dt,
      -this.halfBound,
      this.halfBound,
    );
    this.camera.position.z = THREE.MathUtils.clamp(
      this.camera.position.z + this._move.z * speed * dt,
      -this.halfBound,
      this.halfBound,
    );
    this.camera.position.y =
      this.terrainHeight(this.camera.position.x, this.camera.position.z) +
      this.eyeHeight;
  }

  private applyRotation(): void {
    this.camera.rotation.y = this.yaw;
    this.camera.rotation.x = this.pitch;
    this.camera.rotation.z = 0;
  }

  private hasAnyKey(codes: readonly string[]): boolean {
    for (let i = 0; i < codes.length; i++) {
      if (this.heldKeys.has(codes[i])) return true;
    }
    return false;
  }

  private isForward(): boolean {
    return this.hasAnyKey(this.forwardKeys);
  }

  private isBackward(): boolean {
    return this.hasAnyKey(this.backwardKeys);
  }

  private isLeft(): boolean {
    return this.hasAnyKey(this.leftKeys);
  }

  private isRight(): boolean {
    return this.hasAnyKey(this.rightKeys);
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (!this.enabled) return;
    this.heldKeys.add(e.code);
  }

  private handleKeyUp(e: KeyboardEvent): void {
    this.heldKeys.delete(e.code);
  }

  private handleMouseMove(e: MouseEvent): void {
    if (!this.enabled || !this.isPointerLocked) return;
    this.yaw -= e.movementX * this.mouseSensitivity;
    this.pitch = THREE.MathUtils.clamp(
      this.pitch - e.movementY * this.mouseSensitivity,
      -this.maxPitch,
      this.maxPitch,
    );
    this.applyRotation();
  }

  private handlePointerLockChange(): void {
    this.isPointerLocked = document.pointerLockElement === this.canvas;
    if (!this.isPointerLocked) {
      this.heldKeys.clear();
    }
  }

  private handleCanvasClick(): void {
    if (
      !this.pointerLockEnabled ||
      !this.enabled ||
      this.disposed ||
      this.isPointerLocked
    ) {
      return;
    }
    try {
      Promise.resolve(this.canvas.requestPointerLock?.()).catch(() => {});
    } catch {
      /* ignore */
    }
  }

  private handleWindowBlur(): void {
    this.heldKeys.clear();
    this.touchForward = 0;
    this.touchStrafe = 0;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    document.removeEventListener("keydown", this.onKeyDownBound);
    document.removeEventListener("keyup", this.onKeyUpBound);
    document.removeEventListener("mousemove", this.onMouseMoveBound);
    document.removeEventListener(
      "pointerlockchange",
      this.onPointerLockChangeBound,
    );
    window.removeEventListener("blur", this.onWindowBlurBound);
    window.removeEventListener("contextmenu", this.onContextMenuBound);
    this.canvas.removeEventListener("click", this.onCanvasClickBound);

    if (document.pointerLockElement === this.canvas) {
      document.exitPointerLock?.();
    }
    this.heldKeys.clear();
  }
}