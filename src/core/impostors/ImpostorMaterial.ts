import * as THREE from "three";
import { DEFAULT_BAKE_CONFIG } from "../skinning";
import type { BakedImpostorAtlas } from "./ImpostorAtlasBaker";

function toGlslFloat(value: number): string {
  return Number.isInteger(value) ? `${value}.0` : String(value);
}

export interface ImpostorMaterialOptions {
  atlas: BakedImpostorAtlas;
  timeUniform: { value: number };
  typeCount?: number;
  elevationSwitchDeg?: number;
  alphaTest?: number;
  mipBias?: number;
  atlasTexelPad?: number;
  minPlaybackDurationSec?: number;
}

export function createImpostorMaterial(
  options: ImpostorMaterialOptions,
): THREE.ShaderMaterial {
  const { atlas, timeUniform } = options;
  const typeCount = Math.max(1, options.typeCount ?? atlas.quadSizes.length);
  const clipDescCount = Math.max(1, atlas.clipDesc.length >> 2);
  const elevationCount = Math.max(1, atlas.elevationsDeg.length);
  const defaultSwitchDeg =
    elevationCount >= 2
      ? (atlas.elevationsDeg[0] + atlas.elevationsDeg[1]) * 0.5
      : atlas.elevationsDeg[0] ?? 0;

  const elevationSwitchDeg = options.elevationSwitchDeg ?? defaultSwitchDeg;
  const alphaTest = options.alphaTest ?? 0.38;
  const mipBias = options.mipBias ?? -0.5;
  const atlasTexelPad = options.atlasTexelPad ?? 0.5;
  const minPlaybackDurationSec =
    options.minPlaybackDurationSec ?? DEFAULT_BAKE_CONFIG.minPlaybackDurationSec;

  const typeBounds = new Float32Array(typeCount * 2);
  for (let t = 0; t < typeCount; t++) {
    typeBounds[t * 2 + 0] = atlas.quadSizes[t] ?? 1;
    typeBounds[t * 2 + 1] = atlas.centerOffsets[t] ?? 0.5;
  }

  const elevationsUniform = new Float32Array(elevationCount);
  for (let e = 0; e < elevationCount; e++) {
    elevationsUniform[e] = atlas.elevationsDeg[e] ?? 0;
  }

  return new THREE.ShaderMaterial({
    uniforms: {
      uAtlas: { value: atlas.texture },
      uTime: timeUniform,
      uClipDesc: { value: atlas.clipDesc },
      uTypeBounds: { value: typeBounds },
      uElevationsDeg: { value: elevationsUniform },
    },
    defines: {
      TYPE_COUNT: typeCount,
      CLIP_DESC_COUNT: clipDescCount,
      AZIMUTH_COUNT: atlas.azimuthCount,
      ELEVATION_COUNT: elevationCount,
      LAYER_WIDTH: atlas.layerWidth,
      LAYER_HEIGHT: atlas.layerHeight,
      ELEV_SWITCH_DEG: toGlslFloat(elevationSwitchDeg),
      ALPHA_TEST: toGlslFloat(alphaTest),
      MIP_BIAS: toGlslFloat(mipBias),
      ATLAS_TEXEL_PAD: toGlslFloat(atlasTexelPad),
      MIN_PLAY_DUR: toGlslFloat(minPlaybackDurationSec),
    },
    vertexShader: /* glsl */ `
attribute vec4 aInstancePosScale;
attribute vec4 aInstanceAnim;

uniform float uTime;
uniform vec4 uClipDesc[CLIP_DESC_COUNT];
uniform vec2 uTypeBounds[TYPE_COUNT];
uniform float uElevationsDeg[ELEVATION_COUNT];

varying vec2 vAtlasUv;
flat varying int vAtlasLayer;

void main() {
  vec3 basePos = aInstancePosScale.xyz;
  float rotY = aInstancePosScale.w;
  int typeIdx = int(aInstanceAnim.z + 0.5);
  vec2 bounds = uTypeBounds[typeIdx];
  float instScale = aInstanceAnim.w > 0.0 ? aInstanceAnim.w : 1.0;

  vec3 centerWorld = basePos + vec3(0.0, bounds.y * instScale, 0.0);
  vec3 toCam = cameraPosition - centerWorld;
  float distToCam = length(toCam);
  vec3 toCamDir = distToCam > 1e-4 ? toCam / distToCam : vec3(0.0, 0.0, 1.0);

  vec3 rightVec = cross(vec3(0.0, 1.0, 0.0), toCamDir);
  float rightLenSq = dot(rightVec, rightVec);
  rightVec = rightLenSq > 1e-6 ? rightVec * inversesqrt(rightLenSq) : vec3(1.0, 0.0, 0.0);
  vec3 upVec = cross(toCamDir, rightVec);

  float quadSize = bounds.x * instScale;
  vec3 worldPos = centerWorld
    + rightVec * (position.x * quadSize)
    + upVec * (position.y * quadSize);

  gl_Position = projectionMatrix * modelViewMatrix * vec4(worldPos, 1.0);

  float c = cos(rotY);
  float s = sin(rotY);
  vec3 localCam = vec3(
    toCamDir.x * c - toCamDir.z * s,
    toCamDir.y,
    toCamDir.x * s + toCamDir.z * c
  );

  float az = atan(localCam.x, localCam.z);
  float azNorm = fract(az * 0.15915494309);
  int azIdx = int(floor(azNorm * float(AZIMUTH_COUNT) + 0.5));
  if (azIdx >= AZIMUTH_COUNT) azIdx -= AZIMUTH_COUNT;

  float horizLen = length(localCam.xz);
  float elevDeg = degrees(atan(localCam.y, max(horizLen, 1e-4)));
  #if ELEVATION_COUNT <= 1
    int elIdx = 0;
  #elif ELEVATION_COUNT == 2
    int elIdx = elevDeg >= ELEV_SWITCH_DEG ? 1 : 0;
  #else
    int elIdx = 0;
    float bestElDiff = abs(elevDeg - uElevationsDeg[0]);
    for (int e = 1; e < ELEVATION_COUNT; e++) {
      float diff = abs(elevDeg - uElevationsDeg[e]);
      if (diff < bestElDiff) {
        bestElDiff = diff;
        elIdx = e;
      }
    }
  #endif

  vec4 desc = uClipDesc[int(aInstanceAnim.y + 0.5)];
  float rawProg = max(0.0, uTime - aInstanceAnim.x) / max(desc.z, MIN_PLAY_DUR);
  int frameCount = int(desc.y + 0.5);
  int frameStep = desc.w > 0.5
    ? int(floor(fract(rawProg) * float(frameCount)))
    : int(floor(clamp(rawProg, 0.0, 1.0) * float(max(0, frameCount - 1)) + 0.5));
  frameStep = clamp(frameStep, 0, max(0, frameCount - 1));
  vAtlasLayer = int(desc.x + 0.5) + frameStep;

  vec2 cellScale = vec2(1.0 / float(AZIMUTH_COUNT), 1.0 / float(ELEVATION_COUNT));
  vec2 cellOrigin = vec2(float(azIdx), float(elIdx)) * cellScale;
  vec2 texelPad = vec2(ATLAS_TEXEL_PAD) / vec2(float(LAYER_WIDTH), float(LAYER_HEIGHT));
  vAtlasUv = cellOrigin + texelPad + uv * (cellScale - 2.0 * texelPad);
}
`,
    fragmentShader: /* glsl */ `
uniform highp sampler2DArray uAtlas;
varying vec2 vAtlasUv;
flat varying int vAtlasLayer;

void main() {
  vec4 texel = texture(uAtlas, vec3(vAtlasUv, float(vAtlasLayer)), MIP_BIAS);
  if (texel.a < ALPHA_TEST) discard;
  gl_FragColor = vec4(texel.rgb, 1.0);
  #include <colorspace_fragment>
}
`,
    transparent: false,
    depthWrite: true,
    depthTest: true,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
}