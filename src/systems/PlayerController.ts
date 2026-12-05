import * as THREE from "three";
import { MOBILE_CONFIG, PLAYER_CONFIG } from "../config/controlsConfig";
import { RENDERER_CONFIG } from "../config/rendererConfig";

const MAX_PITCH = Math.PI * 0.5 - PLAYER_CONFIG.pitchClampMargin;

export class PlayerController {
  private readonly heldKeys = new Set<string>();
  private yaw = 0;
  private pitch: number = PLAYER_CONFIG.initialPitch;
  private isPointerLocked = false;
  private enabled = true;
  private disposed = false;

  /** Analog touch input: -1..1, forward positive. */
  private touchForward = 0;
  /** Analog touch input: -1..1, right positive. */
  private touchStrafe = 0;

  private readonly halfBound: number;

  // Scratch vectors (Zero-GC in update)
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
    groundSize: number,
    spawnZ: number,
    private readonly terrainHeight: (x: number, z: number) => number,
    /** Desktop-only: touch devices use the look pad instead of pointer lock. */
    private readonly pointerLockEnabled: boolean = true,
  ) {
    this.halfBound = Math.max(
      PLAYER_CONFIG.minHalfBound,
      groundSize * 0.5 - PLAYER_CONFIG.boundaryPadding,
    );

    this.camera.rotation.order = RENDERER_CONFIG.cameraRotationOrder;
    this.camera.position.set(
      PLAYER_CONFIG.spawnX,
      terrainHeight(PLAYER_CONFIG.spawnX, spawnZ) + PLAYER_CONFIG.eyeHeight,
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

  /** Feeds the virtual joystick input; components are -1..1. */
  public setTouchMove(strafe: number, forward: number): void {
    if (!this.enabled || this.disposed) return;
    this.touchStrafe = THREE.MathUtils.clamp(strafe, -1, 1);
    this.touchForward = THREE.MathUtils.clamp(forward, -1, 1);
  }

  /** Feeds a touch look drag in CSS pixels. */
  public applyTouchLook(dx: number, dy: number): void {
    if (!this.enabled || this.disposed) return;
    const sens = MOBILE_CONFIG.touchLookSensitivity;
    this.yaw -= dx * sens;
    this.pitch = THREE.MathUtils.clamp(
      this.pitch - dy * sens,
      -MAX_PITCH,
      MAX_PITCH,
    );
    this.applyRotation();
  }

  public update(dt: number): void {
    if (!this.enabled || this.disposed) return;

    // Keyboard and touch add up; a stick pushed halfway walks half speed.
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

    // Three.js camera looks down -Z when yaw = 0
    this._forward.set(-sinY, 0, -cosY);
    this._right.set(cosY, 0, -sinY);

    this._move
      .set(0, 0, 0)
      .addScaledVector(this._forward, fwdInput)
      .addScaledVector(this._right, strafeInput);

    // Keep analog magnitude for partial stick travel, but never exceed unit
    // length (diagonal keyboard input would otherwise be 1.41x faster).
    const lenSq = this._move.lengthSq();
    if (lenSq > 1) {
      this._move.multiplyScalar(1 / Math.sqrt(lenSq));
    }

    const sprinting = this.hasAnyKey(PLAYER_CONFIG.keys.sprint);
    const speed = sprinting
      ? PLAYER_CONFIG.sprintSpeed
      : PLAYER_CONFIG.walkSpeed;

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
      PLAYER_CONFIG.eyeHeight;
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
    return this.hasAnyKey(PLAYER_CONFIG.keys.forward);
  }

  private isBackward(): boolean {
    return this.hasAnyKey(PLAYER_CONFIG.keys.backward);
  }

  private isLeft(): boolean {
    return this.hasAnyKey(PLAYER_CONFIG.keys.left);
  }

  private isRight(): boolean {
    return this.hasAnyKey(PLAYER_CONFIG.keys.right);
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
    const sens = PLAYER_CONFIG.mouseSensitivity;
    this.yaw -= e.movementX * sens;
    this.pitch = THREE.MathUtils.clamp(
      this.pitch - e.movementY * sens,
      -MAX_PITCH,
      MAX_PITCH,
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
    if (!this.pointerLockEnabled || !this.enabled || this.disposed || this.isPointerLocked) {
      return;
    }
    try {
      Promise.resolve(this.canvas.requestPointerLock?.()).catch(() => {});
    } catch {
      // Ignore synchronous SecurityError / sandbox rejection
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
