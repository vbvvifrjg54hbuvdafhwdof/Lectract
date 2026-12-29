/**
 * Consistent safe-area management across devices, with an explicit fallback
 * for iPadOS installed PWAs where `env(safe-area-inset-top)` can report 0px
 * and cause the status bar to overlap interactive controls.
 */

export function isIPadOS(): boolean {
  if (typeof navigator === 'undefined') return false;
  if (/iPad/i.test(navigator.userAgent)) return true;
  // iPadOS 13+ identifies itself as macOS Safari with touch support
  return navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1;
}

export function isStandalonePWA(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  if (typeof window.matchMedia !== 'function') return false;
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: fullscreen)').matches
  );
}

export function applySafeAreaAttributes(): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (isIPadOS() && isStandalonePWA()) {
    root.dataset.ipadosStandalone = 'true';
  } else {
    delete root.dataset.ipadosStandalone;
  }
}

let initialized = false;

export function initSafeAreaHandling(): void {
  if (typeof window === 'undefined' || initialized) return;
  initialized = true;

  applySafeAreaAttributes();

  if (typeof window.matchMedia === 'function') {
    const standaloneMedia = window.matchMedia('(display-mode: standalone)');
    const fullscreenMedia = window.matchMedia('(display-mode: fullscreen)');
    const onChange = () => applySafeAreaAttributes();
    if (typeof standaloneMedia.addEventListener === 'function') {
      standaloneMedia.addEventListener('change', onChange);
      fullscreenMedia.addEventListener('change', onChange);
    }
  }

  window.addEventListener('resize', applySafeAreaAttributes, { passive: true });
  window.addEventListener('orientationchange', applySafeAreaAttributes, { passive: true });
}
