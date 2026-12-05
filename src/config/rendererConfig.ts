import {
  ACESFilmicToneMapping,
  type EulerOrder,
  type ToneMapping,
} from "three";

export const RENDERER_CONFIG = {
  rootElementId: "app",
  canvasClass: "demo-canvas",
  antialias: true,
  reversedDepthBuffer: true,
  powerPreference: "high-performance" as WebGLPowerPreference,
  fov: 60,
  near: 0.1,
  far: 1000,
  farMargin: 64,
  cameraRotationOrder: "YXZ" as EulerOrder,
  toneMapping: ACESFilmicToneMapping as ToneMapping,
  toneMappingExposure: 1.0,
  maxPixelRatioDesktop: 1,
  maxPixelRatioMobile: 1.5,
  maxAnisotropy: 8,
  fallbackFrameDt: 1 / 60,
} as const;
