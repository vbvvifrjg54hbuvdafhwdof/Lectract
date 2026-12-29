import {
  computeFastContentDigest,
  getAllCachedDictKeys,
  getCachedDictData,
  getCachedDictRecord,
} from '../db/indexedDb';
import type { DictionaryMetaJson } from '../types/models';

export interface StorageStatus {
  supported: boolean;
  persisted: boolean;
  usageBytes: number | null;
  quotaBytes: number | null;
  warning: string | null;
}

export interface OfflineReadinessReport {
  activeVersion: string | null;
  latestMetaVersion: string | null;
  updateAvailable: boolean;
  cachedShards: number;
  totalShards: number;
  hasInflections: boolean;
  hasIdioms: boolean;
  hasVariants?: boolean;
  dictComplete: boolean;
  swActive: boolean;
  appShellCached: boolean;
  appShellBuildId?: string;
  missingAssets?: string[];
  corruptedKeys?: string[];
  storedIntegrityVerified?: boolean;
  offlineReady: boolean;
  storage: StorageStatus;
}

export async function getStorageStatus(): Promise<StorageStatus> {
  if (typeof navigator === 'undefined' || !navigator.storage) {
    return {
      supported: false,
      persisted: false,
      usageBytes: null,
      quotaBytes: null,
      warning: 'このブラウザは StorageManager API に対応していません。ブラウザの容量不足時に保存データが消去される可能性があります。',
    };
  }

  let persisted = false;
  let usageBytes: number | null = null;
  let quotaBytes: number | null = null;

  try {
    if (typeof navigator.storage.persisted === 'function') {
      persisted = await navigator.storage.persisted();
    }
  } catch {
    persisted = false;
  }

  try {
    if (typeof navigator.storage.estimate === 'function') {
      const est = await navigator.storage.estimate();
      usageBytes = typeof est.usage === 'number' ? est.usage : null;
      quotaBytes = typeof est.quota === 'number' ? est.quota : null;
    }
  } catch {
    // Ignore estimate failure
  }

  const warning = persisted
    ? null
    : '永続ストレージ保護（persist）がまだ許可されていません。端末の空き容量が少なくなった際、OSやブラウザによってオフラインデータが消去される可能性があります。';

  return {
    supported: true,
    persisted,
    usageBytes,
    quotaBytes,
    warning,
  };
}

export async function requestPersistentStorage(): Promise<StorageStatus> {
  if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
    try {
      await navigator.storage.persist();
    } catch {
      // Ignore permission rejection
    }
  }
  return getStorageStatus();
}

interface AppShellManifest {
  schemaVersion: number;
  buildId: string;
  base: string;
  requiredAssets: string[];
}

const EXPECTED_SHELL_MANIFEST_VERSION = 1;

function isProductionBuild(): boolean {
  try {
    return Boolean(import.meta.env?.PROD);
  } catch {
    return true;
  }
}

export async function checkServiceWorkerAndAppShell(): Promise<{
  swActive: boolean;
  appShellCached: boolean;
  buildId?: string;
  missingAssets?: string[];
}> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return { swActive: false, appShellCached: false, missingAssets: ['serviceWorker'] };
  }

  let swActive = false;
  let scopePrefix = '/';
  let regScope = '';
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    swActive = Boolean(reg?.active);
    if (reg?.scope) {
      regScope = reg.scope;
      scopePrefix = new URL(reg.scope).pathname;
      if (!scopePrefix.endsWith('/')) scopePrefix += '/';
    } else if (typeof location !== 'undefined') {
      const base = location.pathname;
      scopePrefix = base.endsWith('/') ? base : base.slice(0, base.lastIndexOf('/') + 1);
      regScope = new URL(scopePrefix, location.origin).href;
    }
  } catch {
    swActive = false;
  }

  if (typeof caches === 'undefined') {
    return { swActive, appShellCached: false, missingAssets: ['CacheStorage'] };
  }

  const isProd = isProductionBuild();

  try {
    // Load the build-generated app-shell manifest (served from SW precache when offline)
    let shellManifest: AppShellManifest | null = null;
    let manifestError: string | null = null;
    try {
      const manifestUrl = new URL(`${scopePrefix}app-shell-manifest.json`, location.origin).href;
      const res = await fetch(manifestUrl, { cache: 'no-cache' });
      if (!res.ok) {
        manifestError = `app-shell-manifest.json:${res.status}`;
      } else {
        const json = (await res.json()) as Partial<AppShellManifest>;
        if (
          json &&
          json.schemaVersion === EXPECTED_SHELL_MANIFEST_VERSION &&
          typeof json.buildId === 'string' &&
          json.buildId.length > 0 &&
          typeof json.base === 'string' &&
          Array.isArray(json.requiredAssets) &&
          json.requiredAssets.length > 0 &&
          json.requiredAssets.every((a) => typeof a === 'string' && a.length > 0)
        ) {
          shellManifest = json as AppShellManifest;
        } else {
          manifestError = 'app-shell-manifest.json:invalid-schema';
        }
      }
    } catch {
      manifestError = 'app-shell-manifest.json:unavailable';
    }

    // In production builds, app-shell-manifest.json is MANDATORY.
    // Never fall back to a weak heuristic check that can miss JS/worker/asset chunks!
    if (!shellManifest) {
      return {
        swActive,
        appShellCached: false,
        missingAssets: [isProd ? manifestError || 'app-shell-manifest.json:missing' : 'dev-mode:no-manifest'],
      };
    }

    const names = await caches.keys();
    // Strictly inspect Workbox precache buckets belonging to this exact scope.
    // Never combine assets across different/outdated buckets or unrelated caches!
    const precacheNames = names.filter((n) => {
      if (!n.startsWith('workbox-precache')) return false;
      if (!regScope) return true;
      return n.endsWith(`-${regScope}`) || n.endsWith(regScope);
    });

    if (precacheNames.length === 0) {
      return {
        swActive,
        appShellCached: false,
        buildId: shellManifest.buildId,
        missingAssets: ['no-matching-workbox-precache'],
      };
    }

    const manifestPath = `${scopePrefix}app-shell-manifest.json`;

    const evaluateBucket = async (cacheName: string) => {
      const cache = await caches.open(cacheName);
      const keys = await cache.keys();
      const scopedPathnames = new Set<string>();
      for (const req of keys) {
        try {
          const u = new URL(req.url);
          if (typeof location !== 'undefined' && u.origin !== location.origin) continue;
          if (!u.pathname.startsWith(scopePrefix)) continue;
          scopedPathnames.add(u.pathname);
        } catch {
          // ignore malformed cache URL
        }
      }

      const missing: string[] = [];

      // Verify the cached app-shell-manifest.json inside THIS bucket matches the fetched buildId
      if (!scopedPathnames.has(manifestPath)) {
        missing.push('app-shell-manifest.json');
      } else {
        try {
          const cachedManifestRes = await cache.match(new URL(manifestPath, location.origin).href, {
            ignoreSearch: true,
          });
          if (!cachedManifestRes) {
            missing.push('app-shell-manifest.json:unreadable');
          } else {
            const cachedJson = (await cachedManifestRes.json()) as Partial<AppShellManifest>;
            if (cachedJson.buildId !== shellManifest!.buildId) {
              missing.push(`buildId-mismatch:${cachedJson.buildId ?? 'none'}!=${shellManifest!.buildId}`);
            }
          }
        } catch {
          missing.push('app-shell-manifest.json:corrupt');
        }
      }

      for (const rel of shellManifest!.requiredAssets) {
        const cleanRel = rel.replace(/^\/+/, '');
        const expectedPath = `${scopePrefix}${cleanRel}`;
        if (!scopedPathnames.has(expectedPath)) {
          missing.push(cleanRel);
        }
      }

      // Cross-check currently active DOM entry script & stylesheet URLs against THIS single bucket
      if (typeof document !== 'undefined') {
        const scriptEls = Array.from(document.querySelectorAll('script[src]'));
        for (const el of scriptEls) {
          const src = el.getAttribute('src');
          if (!src || (/^https?:\/\//i.test(src) && !src.startsWith(location.origin))) continue;
          try {
            const path = new URL(src, location.href).pathname;
            if (path.startsWith(scopePrefix) && !scopedPathnames.has(path)) {
              missing.push(`script:${path.split('/').pop() || src}`);
            }
          } catch {
            // ignore
          }
        }
        const cssEls = Array.from(document.querySelectorAll('link[rel="stylesheet"][href]'));
        for (const el of cssEls) {
          const href = el.getAttribute('href');
          if (!href || (/^https?:\/\//i.test(href) && !href.startsWith(location.origin))) continue;
          try {
            const path = new URL(href, location.href).pathname;
            if (path.startsWith(scopePrefix) && !scopedPathnames.has(path)) {
              missing.push(`css:${path.split('/').pop() || href}`);
            }
          } catch {
            // ignore
          }
        }
      }

      return { cacheName, missing, count: scopedPathnames.size };
    };

    // Require ONE single cache bucket that satisfies the manifest buildId and ALL required assets
    let best: { cacheName: string; missing: string[]; count: number } | null = null;
    for (const name of precacheNames) {
      const ev = await evaluateBucket(name);
      if (ev.missing.length === 0) {
        return {
          swActive,
          appShellCached: true,
          buildId: shellManifest.buildId,
        };
      }
      if (!best || ev.missing.length < best.missing.length) {
        best = ev;
      }
    }

    return {
      swActive,
      appShellCached: false,
      buildId: shellManifest.buildId,
      missingAssets: best?.missing ?? ['app-shell-incomplete'],
    };
  } catch {
    return { swActive, appShellCached: false, missingAssets: ['cache-read-error'] };
  }
}

export interface InspectOfflineReadinessOptions {
  deepVerifyDigests?: boolean;
  verifyViaWorker?: (
    meta: DictionaryMetaJson,
    version: string
  ) => Promise<{ valid: boolean; corruptedKeys: string[]; verifiedCount: number }>;
  onDeepVerified?: (version: string, verifiedCount: number) => Promise<void>;
}

/**
 * Strictly inspects IndexedDB (never memory cache) + single-cache Service Worker App Shell
 * + StorageManager to report true offline readiness.
 * Checks ALL shards and aux files for activeVersion match, REQUIRED source SHA-256 metadata,
 * and storedDigest presence. Runs full payload digest verification via Web Worker when requested
 * or when the persisted `deepVerified` marker is missing.
 */
export async function inspectOfflineReadiness(
  latestMeta?: DictionaryMetaJson | null,
  options?: InspectOfflineReadinessOptions
): Promise<OfflineReadinessReport> {
  const deepVerify = options?.deepVerifyDigests ?? false;

  const [activeVersion, activeMeta, allKeys, swInfo, storage] = await Promise.all([
    getCachedDictData<string>('active:version').catch(() => undefined),
    getCachedDictData<DictionaryMetaJson>('active:meta').catch(() => undefined),
    getAllCachedDictKeys().catch(() => [] as string[]),
    checkServiceWorkerAndAppShell(),
    getStorageStatus(),
  ]);

  const keySet = new Set(allKeys);
  const referenceMeta = activeMeta ?? latestMeta ?? null;
  const shardKeys = referenceMeta ? Object.keys(referenceMeta.shards) : [];
  const prefix = activeVersion ? `v:${activeVersion}:` : '';

  const expectsVariants = Boolean(referenceMeta?.aux?.variants);
  let cachedShards = 0;
  let hasInflections = false;
  let hasIdioms = false;
  let hasVariants = false;
  const corruptedKeys: string[] = [];
  const localDeepVerify = deepVerify && !options?.verifyViaWorker;

  if (activeVersion && activeMeta && activeMeta.version === activeVersion) {
    // Check ALL shard records (version, REQUIRED sha256 when expected, storedDigest)
    const shardChecks = await Promise.all(
      shardKeys.map(async (sk) => {
        const key = `${prefix}shard:${sk}`;
        if (!keySet.has(key)) return { sk, present: false, valid: false };
        const rec = await getCachedDictRecord(key).catch(() => undefined);
        const expectedSha = activeMeta.shards[sk]?.sha256;
        const shaOk =
          !expectedSha ||
          (typeof rec?.sha256 === 'string' && rec.sha256.length > 0 && rec.sha256 === expectedSha);
        const metaOk = Boolean(
          rec &&
            rec.data !== undefined &&
            rec.data !== null &&
            typeof rec.data === 'object' &&
            typeof rec.version === 'string' &&
            rec.version === activeVersion &&
            typeof rec.storedDigest === 'string' &&
            rec.storedDigest.length > 0 &&
            shaOk
        );
        if (!metaOk) return { sk, present: true, valid: false };
        if (localDeepVerify && rec) {
          const actualDigest = computeFastContentDigest(rec.data);
          if (actualDigest !== rec.storedDigest) {
            return { sk, present: true, valid: false };
          }
        }
        return { sk, present: true, valid: true };
      })
    );

    for (const sc of shardChecks) {
      if (sc.present && sc.valid) {
        cachedShards++;
      } else if (sc.present && !sc.valid) {
        corruptedKeys.push(`shard:${sc.sk}`);
      }
    }

    hasInflections = keySet.has(`${prefix}inflections`);
    hasIdioms = keySet.has(`${prefix}idioms`);
    hasVariants = expectsVariants ? keySet.has(`${prefix}variants`) : true;
  }

  const totalShards = shardKeys.length;
  const expectedMinKeys = totalShards + (expectsVariants ? 3 : 2);

  // Verify persisted integrity marker AND aux records (version, REQUIRED sha256, storedDigest)
  const [storedIntegrityRecord, infRec, idmRec, varRec] = activeVersion
    ? await Promise.all([
        getCachedDictData<{
          version: string;
          verifiedKeys: number;
          deepVerified?: boolean;
          deepVerifiedAt?: number;
        }>(`integrity:${activeVersion}`).catch(() => undefined),
        getCachedDictRecord(`${prefix}inflections`).catch(() => undefined),
        getCachedDictRecord(`${prefix}idioms`).catch(() => undefined),
        expectsVariants ? getCachedDictRecord(`${prefix}variants`).catch(() => undefined) : Promise.resolve(undefined),
      ])
    : [undefined, undefined, undefined, undefined];

  const checkAuxRec = (
    name: string,
    rec: typeof infRec,
    expectedSha?: string
  ): boolean => {
    if (!rec || rec.data === undefined || rec.data === null || typeof rec.data !== 'object') {
      corruptedKeys.push(name);
      return false;
    }
    if (
      typeof rec.version !== 'string' ||
      rec.version !== activeVersion ||
      typeof rec.storedDigest !== 'string' ||
      rec.storedDigest.length === 0
    ) {
      corruptedKeys.push(name);
      return false;
    }
    if (expectedSha) {
      if (typeof rec.sha256 !== 'string' || rec.sha256.length === 0 || rec.sha256 !== expectedSha) {
        corruptedKeys.push(name);
        return false;
      }
    }
    if (localDeepVerify && computeFastContentDigest(rec.data) !== rec.storedDigest) {
      corruptedKeys.push(name);
      return false;
    }
    return true;
  };

  const auxOk =
    Boolean(activeVersion && activeMeta && activeMeta.version === activeVersion) &&
    checkAuxRec('inflections', infRec, activeMeta?.aux.inflections.sha256) &&
    checkAuxRec('idioms', idmRec, activeMeta?.aux.idioms.sha256) &&
    (!expectsVariants || checkAuxRec('variants', varRec, activeMeta?.aux.variants?.sha256));

  const dictComplete =
    Boolean(activeVersion) &&
    Boolean(activeMeta && activeMeta.version === activeVersion) &&
    totalShards > 0 &&
    cachedShards === totalShards &&
    hasInflections &&
    hasIdioms &&
    hasVariants;

  const markerHasDeepVerify = Boolean(
    storedIntegrityRecord &&
      storedIntegrityRecord.version === activeVersion &&
      storedIntegrityRecord.verifiedKeys >= expectedMinKeys &&
      storedIntegrityRecord.deepVerified === true
  );

  let deepDigestVerified = false;
  if (dictComplete && auxOk && corruptedKeys.length === 0 && activeVersion && activeMeta) {
    if (localDeepVerify) {
      deepDigestVerified = true;
    } else if (options?.verifyViaWorker && (deepVerify || !markerHasDeepVerify)) {
      try {
        const res = await options.verifyViaWorker(activeMeta, activeVersion);
        if (res.valid && res.verifiedCount >= expectedMinKeys) {
          deepDigestVerified = true;
          await options.onDeepVerified?.(activeVersion, res.verifiedCount).catch(() => undefined);
        } else {
          for (const ck of res.corruptedKeys) {
            if (!corruptedKeys.includes(ck)) corruptedKeys.push(ck);
          }
          deepDigestVerified = false;
        }
      } catch {
        deepDigestVerified = false;
      }
    } else {
      deepDigestVerified = markerHasDeepVerify;
    }
  }

  const storedIntegrityVerified = Boolean(
    dictComplete && auxOk && corruptedKeys.length === 0 && deepDigestVerified
  );

  const updateAvailable = Boolean(
    latestMeta?.version &&
      activeVersion &&
      latestMeta.version !== activeVersion
  );

  return {
    activeVersion: activeVersion ?? null,
    latestMetaVersion: latestMeta?.version ?? null,
    updateAvailable,
    cachedShards,
    totalShards,
    hasInflections,
    hasIdioms,
    hasVariants,
    dictComplete,
    swActive: swInfo.swActive,
    appShellCached: swInfo.appShellCached,
    appShellBuildId: swInfo.buildId,
    missingAssets: swInfo.missingAssets,
    corruptedKeys: corruptedKeys.length > 0 ? corruptedKeys : undefined,
    storedIntegrityVerified,
    offlineReady: dictComplete && storedIntegrityVerified && swInfo.swActive && swInfo.appShellCached,
    storage,
  };
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return '不明';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
