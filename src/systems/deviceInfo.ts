import { MOBILE_CONFIG } from "../config/controlsConfig";

/** Runtime summary of the device capabilities the demo reacts to. */
export interface DeviceInfo {
  /** Touch-first device: shows the virtual joystick and touch look pad. */
  readonly isTouch: boolean;
  /**
   * iPhone / iPad / iPod. Element fullscreen is unavailable on iPhone, so the
   * fullscreen pause rule must not apply there.
   */
  readonly isIOS: boolean;
  /** `Element.requestFullscreen` exists and is allowed in this document. */
  readonly supportsElementFullscreen: boolean;
}


export function detectDevice(): DeviceInfo {
  const nav = window.navigator;
  const ua = nav.userAgent ?? "";

  // iPadOS 13+ reports a desktop "Macintosh" user agent but keeps multi-touch.
  const isIPadDesktopUa =
    MOBILE_CONFIG.userAgentPatterns.iPadDesktop.test(ua) && (nav.maxTouchPoints ?? 0) > 1;
  const isIOS = MOBILE_CONFIG.userAgentPatterns.ios.test(ua) || isIPadDesktopUa;

  const hasTouch = (nav.maxTouchPoints ?? 1) > 0;
  const coarsePointer =
    window.matchMedia?.(MOBILE_CONFIG.coarsePointerMediaQuery).matches ??
    false;
  const isTouch =
    MOBILE_CONFIG.userAgentPatterns.mobile.test(ua) || isIPadDesktopUa || (hasTouch && coarsePointer);

  const supportsElementFullscreen =
    typeof document.documentElement.requestFullscreen === "function" &&
    document.fullscreenEnabled !== false;

  return { isTouch, isIOS, supportsElementFullscreen };
}
