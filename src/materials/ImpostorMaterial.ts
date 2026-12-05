import * as THREE from "three";
import type { BakedImpostorAtlas } from "../animation/ImpostorAtlasBaker";
import { ANIMATION_CONFIG } from "../config/animationConfig";
import { ANIM_STATE_COUNT } from "../config/enemiesConfig";
import { IMPOSTOR_CONFIG } from "../config/impostorConfig";

function toGlslFloat(value: number): string {
  return Number.isInteger(value) ? `${value}.0` : String(value);
}

export interface ImpostorMaterialOptions {
  atlas: BakedImpostorAtlas;
  typeCount: number;
  timeUniform: { value: number };
}

export function createImpostorMaterial(
  options: ImpostorMaterialOptions,
): THREE.ShaderMaterial {
  const { atlas, typeCount, timeUniform } = options;
  const clipDescCount = Math.max(1, typeCount * ANIM_STATE_COUNT);

  const typeBounds = new Float32Array(typeCount * 2);
  for (let t = 0; t < typeCount; t++) {
    typeBounds[t * 2 + 0] = atlas.quadSizes[t];
    typeBounds[t * 2 + 1] = atlas.centerOffsets[t];
  }

  return new THREE.ShaderMaterial({
    uniforms: {
      uAtlas: { value: atlas.texture },
      uTime: timeUniform,
      uClipDesc: { value: atlas.clipDesc },
      uTypeBounds: { value: typeBounds },
    },
    defines: {
      TYPE_COUNT: typeCount,
      CLIP_DESC_COUNT: clipDescCount,
      AZIMUTH_COUNT: atlas.azimuthCount,
      ELEVATION_COUNT: atlas.elevationsDeg.length,
      ATLAS_COLS: atlas.atlasCols,
      ATLAS_ROWS: atlas.atlasRows,
      ATLAS_WIDTH: atlas.atlasWidth,
      ATLAS_HEIGHT: atlas.atlasHeight,
      ELEV_SWITCH_DEG: toGlslFloat(IMPOSTOR_CONFIG.elevationSwitchDeg),
      ALPHA_TEST: toGlslFloat(IMPOSTOR_CONFIG.alphaTest),
      ATLAS_TEXEL_PAD: toGlslFloat(IMPOSTOR_CONFIG.atlasTexelPad),
      MIN_PLAY_DUR: toGlslFloat(ANIMATION_CONFIG.minPlaybackDurationSec),
    },
    vertexShader: /* glsl */ `
attribute vec4 aInstancePosScale;
attribute vec4 aInstanceAnim;

uniform float uTime;
uniform vec4 uClipDesc[CLIP_DESC_COUNT];
uniform vec2 uTypeBounds[TYPE_COUNT];

varying vec2 vAtlasUv;

void main() {
  vec3 basePos = aInstancePosScale.xyz;
  float rotY = aInstancePosScale.w;
  int typeIdx = int(aInstanceAnim.z + 0.5);
  vec2 bounds = uTypeBounds[typeIdx];

  vec3 centerWorld = basePos + vec3(0.0, bounds.y, 0.0);
  vec3 toCam = cameraPosition - centerWorld;
  float distToCam = length(toCam);
  vec3 toCamDir = distToCam > 1e-4 ? toCam / distToCam : vec3(0.0, 0.0, 1.0);

  vec3 rightVec = cross(vec3(0.0, 1.0, 0.0), toCamDir);
  float rightLenSq = dot(rightVec, rightVec);
  rightVec = rightLenSq > 1e-6 ? rightVec * inversesqrt(rightLenSq) : vec3(1.0, 0.0, 0.0);
  vec3 upVec = cross(toCamDir, rightVec);

  vec3 worldPos = centerWorld
    + rightVec * (position.x * bounds.x)
    + upVec * (position.y * bounds.x);

  gl_Position = projectionMatrix * modelViewMatrix * vec4(worldPos, 1.0);

  // Rotate view vector into enemy local space (-rotY around Y)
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
  int elIdx = elevDeg >= ELEV_SWITCH_DEG ? 1 : 0;

  vec4 desc = uClipDesc[int(aInstanceAnim.y + 0.5)];
  float rawProg = max(0.0, uTime - aInstanceAnim.x) / max(desc.z, MIN_PLAY_DUR);
  int frameCount = int(desc.y + 0.5);
  int frameStep = desc.w > 0.5
    ? int(floor(fract(rawProg) * float(frameCount)))
    : int(floor(clamp(rawProg, 0.0, 1.0) * float(max(0, frameCount - 1)) + 0.5));
  frameStep = clamp(frameStep, 0, max(0, frameCount - 1));
  int globalFrame = int(desc.x + 0.5) + frameStep;

  int viewIdx = elIdx * AZIMUTH_COUNT + azIdx;
  int cellIdx = globalFrame * (AZIMUTH_COUNT * ELEVATION_COUNT) + viewIdx;
  int col = cellIdx % ATLAS_COLS;
  int row = cellIdx / ATLAS_COLS;

  vec2 cellScale = vec2(1.0 / float(ATLAS_COLS), 1.0 / float(ATLAS_ROWS));
  vec2 cellOrigin = vec2(float(col), float(row)) * cellScale;
  vec2 texelPad = vec2(ATLAS_TEXEL_PAD) / vec2(float(ATLAS_WIDTH), float(ATLAS_HEIGHT));
  vAtlasUv = cellOrigin + texelPad + uv * (cellScale - 2.0 * texelPad);
}
`,
    fragmentShader: /* glsl */ `
uniform sampler2D uAtlas;
varying vec2 vAtlasUv;

void main() {
  vec4 texel = texture2D(uAtlas, vAtlasUv);
  if (texel.a < ALPHA_TEST) discard;
  gl_FragColor = vec4(texel.rgb, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`,
    transparent: false,
    depthWrite: true,
    depthTest: true,
    side: THREE.DoubleSide,
    toneMapped: true,
  });
}
