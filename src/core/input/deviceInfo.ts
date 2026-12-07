export interface DeviceInfo {
  readonly isTouch: boolean;
  readonly isIOS: boolean;
  readonly supportsElementFullscreen: boolean;
}

export interface DetectDeviceOptions {
  readonly coarsePointerMediaQuery?: string;
  readonly iosPattern?: RegExp;
  readonly mobilePattern?: RegExp;
  readonly iPadDesktopPattern?: RegExp;
}

export function detectDevice(options: DetectDeviceOptions = {}): DeviceInfo {
  const nav = window.navigator;
  const ua = nav.userAgent ?? "";

  const iPadDesktopPattern = options.iPadDesktopPattern ?? /Macintosh/i;
  const iosPattern = options.iosPattern ?? /iPhone|iPad|iPod/;
  const mobilePattern =
    options.mobilePattern ??
    /Android|iPhone|iPad|iPod|Mobile|Silk|Opera Mini|IEMobile/i;
  const coarseQuery =
    options.coarsePointerMediaQuery ?? "(hover: none) and (pointer: coarse)";

  const isIPadDesktopUa =
    iPadDesktopPattern.test(ua) && (nav.maxTouchPoints ?? 0) > 1;
  const isIOS = iosPattern.test(ua) || isIPadDesktopUa;

  const hasTouch = (nav.maxTouchPoints ?? 1) > 0;
  const coarsePointer = window.matchMedia?.(coarseQuery).matches ?? false;
  const isTouch =
    mobilePattern.test(ua) || isIPadDesktopUa || (hasTouch && coarsePointer);

  const supportsElementFullscreen =
    typeof document.documentElement.requestFullscreen === "function" &&
    document.fullscreenEnabled !== false;

  return { isTouch, isIOS, supportsElementFullscreen };
}