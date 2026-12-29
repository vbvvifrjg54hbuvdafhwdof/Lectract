import { useCallback, useSyncExternalStore } from 'react';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export interface PWAState {
  canInstall: boolean;
  isInstalled: boolean;
  isOnline: boolean;
  isIOS: boolean;
  isAndroid: boolean;
  lastInstallOutcome: 'idle' | 'accepted' | 'dismissed' | 'unavailable';
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
let listenersInitialized = false;
const subscribers = new Set<() => void>();

function detectStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: window-controls-overlay)').matches ||
    Boolean(nav.standalone)
  );
}

function detectPlatform(): { isIOS: boolean; isAndroid: boolean } {
  if (typeof window === 'undefined') return { isIOS: false, isAndroid: false };
  const ua = window.navigator.userAgent;
  const isIOS =
    (/iPad|iPhone|iPod/.test(ua) && !('MSStream' in window)) ||
    (window.navigator.platform === 'MacIntel' && window.navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(ua);
  return { isIOS, isAndroid };
}

const SERVER_SNAPSHOT: PWAState = {
  canInstall: false,
  isInstalled: false,
  isOnline: true,
  isIOS: false,
  isAndroid: false,
  lastInstallOutcome: 'idle',
};

let snapshot: PWAState =
  typeof window === 'undefined'
    ? SERVER_SNAPSHOT
    : (() => {
        const isInstalled = detectStandalone();
        const { isIOS, isAndroid } = detectPlatform();
        return {
          canInstall: false,
          isInstalled,
          isOnline: navigator.onLine,
          isIOS: isIOS && !isInstalled,
          isAndroid: isAndroid && !isInstalled,
          lastInstallOutcome: 'idle',
        };
      })();

function emitChange(): void {
  for (const listener of subscribers) {
    listener();
  }
}

function updateSnapshot(patch: Partial<Omit<PWAState, 'canInstall' | 'isIOS' | 'isAndroid'>>): void {
  const nextInstalled = patch.isInstalled ?? snapshot.isInstalled;
  const { isIOS, isAndroid } = detectPlatform();
  const nextSnapshot: PWAState = {
    isInstalled: nextInstalled,
    isOnline: patch.isOnline ?? snapshot.isOnline,
    lastInstallOutcome: patch.lastInstallOutcome ?? snapshot.lastInstallOutcome,
    canInstall: Boolean(deferredPrompt) && !nextInstalled,
    isIOS: isIOS && !nextInstalled,
    isAndroid: isAndroid && !nextInstalled,
  };

  if (
    nextSnapshot.canInstall === snapshot.canInstall &&
    nextSnapshot.isInstalled === snapshot.isInstalled &&
    nextSnapshot.isOnline === snapshot.isOnline &&
    nextSnapshot.isIOS === snapshot.isIOS &&
    nextSnapshot.isAndroid === snapshot.isAndroid &&
    nextSnapshot.lastInstallOutcome === snapshot.lastInstallOutcome
  ) {
    return;
  }

  snapshot = nextSnapshot;
  emitChange();
}

/**
 * Registers global PWA lifecycle listeners exactly once for the entire app lifetime.
 * Safe to invoke both at app bootstrap (`src/main.tsx`) and lazily from `usePWA()`.
 */
export function initPWAListeners(): void {
  if (typeof window === 'undefined' || listenersInitialized) return;
  listenersInitialized = true;

  const standaloneMedia = window.matchMedia('(display-mode: standalone)');
  const wcoMedia = window.matchMedia('(display-mode: window-controls-overlay)');

  const handleStandaloneChange = () => {
    const installed = detectStandalone();
    if (installed) {
      deferredPrompt = null;
    }
    updateSnapshot({ isInstalled: installed });
  };

  const handleBeforeInstall = (e: Event) => {
    e.preventDefault();
    deferredPrompt = e as BeforeInstallPromptEvent;
    updateSnapshot({ lastInstallOutcome: 'idle' });
  };

  const handleAppInstalled = () => {
    deferredPrompt = null;
    updateSnapshot({ isInstalled: true, lastInstallOutcome: 'accepted' });
  };

  const handleOnline = () => updateSnapshot({ isOnline: true });
  const handleOffline = () => updateSnapshot({ isOnline: false });

  window.addEventListener('beforeinstallprompt', handleBeforeInstall);
  window.addEventListener('appinstalled', handleAppInstalled);
  window.addEventListener('online', handleOnline);
  window.addEventListener('offline', handleOffline);
  standaloneMedia.addEventListener?.('change', handleStandaloneChange);
  wcoMedia.addEventListener?.('change', handleStandaloneChange);

  // Sync initial snapshot in case state changed before listeners attached
  handleStandaloneChange();
}

function subscribePWA(listener: () => void): () => void {
  initPWAListeners();
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

function getPWASnapshot(): PWAState {
  return snapshot;
}

function getPWAServerSnapshot(): PWAState {
  return SERVER_SNAPSHOT;
}

export async function installPWA(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  initPWAListeners();
  const promptEvent = deferredPrompt;
  if (!promptEvent || snapshot.isInstalled) {
    updateSnapshot({ lastInstallOutcome: 'unavailable' });
    return 'unavailable';
  }

  // A BeforeInstallPromptEvent can only be prompted once per browser spec.
  deferredPrompt = null;
  updateSnapshot({});

  try {
    await promptEvent.prompt();
    const { outcome } = await promptEvent.userChoice;
    if (outcome === 'accepted') {
      updateSnapshot({ isInstalled: true, lastInstallOutcome: 'accepted' });
    } else {
      updateSnapshot({ lastInstallOutcome: 'dismissed' });
    }
    return outcome;
  } catch {
    updateSnapshot({ lastInstallOutcome: 'unavailable' });
    return 'unavailable';
  }
}

export function usePWA() {
  const state = useSyncExternalStore(subscribePWA, getPWASnapshot, getPWAServerSnapshot);
  const installApp = useCallback(() => installPWA(), []);

  return {
    ...state,
    installApp,
  };
}
