export const PLAYER_CONFIG = {
  eyeHeight: 1.65,
  walkSpeed: 8.0,
  sprintSpeed: 15.0,
  mouseSensitivity: 0.0022,
  spawnX: 0,
  spawnPaddingFromGrid: 12.0,
  initialPitch: -0.05,
  pitchClampMargin: 0.05,
  boundaryPadding: 2.0,
  minHalfBound: 4.0,
  keys: {
    forward: ["KeyW", "ArrowUp"] as readonly string[],
    backward: ["KeyS", "ArrowDown"] as readonly string[],
    left: ["KeyA", "ArrowLeft"] as readonly string[],
    right: ["KeyD", "ArrowRight"] as readonly string[],
    sprint: ["ShiftLeft", "ShiftRight"] as readonly string[],
  },
} as const;

export const MOBILE_CONFIG = {
  requireFullscreen: true,
  fullscreenNavigationUI: "hide" as FullscreenNavigationUI,
  lockOrientation: "landscape" as const,
  portraitMediaQuery: "(orientation: portrait)",
  coarsePointerMediaQuery: "(hover: none) and (pointer: coarse)",
  userAgentPatterns: {
    ios: /iPhone|iPad|iPod/,
    mobile: /Android|iPhone|iPad|iPod|Mobile|Silk|Opera Mini|IEMobile/i,
    iPadDesktop: /Macintosh/i,
  },
  /** Radius of the virtual joystick base, CSS pixels. */
  joystickRadius: 74,
  /** Knob radius relative to joystick base radius. */
  joystickKnobRatio: 0.42,
  /** Fraction of the stick travel ignored around the center. */
  joystickDeadZone: 0.14,
  /** Camera rotation in radians per CSS pixel of touch drag. */
  touchLookSensitivity: 0.005,
} as const;
