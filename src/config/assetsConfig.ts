import {
  HalfFloatType,
  LinearFilter,
  LinearMipmapLinearFilter,
} from "three";

export const DECODER_PATHS = {
  basis: "basis/",
  draco: "draco/gltf/",
} as const;

export const SHARED_ASSETS = {
  enemiesDiffuseArray: "assets/enemies/enemiesDiffuseArray.ktx2",
  groundDiff: "assets/groundDiff.ktx2",
  groundNorm: "assets/groundNorm.ktx2",
  skyboxHdr: "assets/hdrSkybox/skybox1k.hdr",
} as const;

export const ASSET_LOADER_CONFIG = {
  hdrDataType: HalfFloatType,
  ktx2MinFilter: LinearMipmapLinearFilter,
  ktx2MagFilter: LinearFilter,
  ktx2GenerateMipmaps: false,
} as const;
