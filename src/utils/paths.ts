/**
 * Base-path utilities for GitHub Pages subpath deployment.
 * Always resolves against Vite's dynamic BASE_URL (never hardcodes repo/username).
 */

export function normalizeBaseUrl(rawBase: string | undefined): string {
  if (!rawBase || rawBase === './' || rawBase === '.') {
    return './';
  }
  const withLeading = rawBase.startsWith('/') ? rawBase : `/${rawBase}`;
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`;
}

export function resolveAppAssetUrl(relativePath: string, baseUrl?: string): string {
  const cleanRel = relativePath.replace(/^\/+/, '');
  const base =
    baseUrl !== undefined
      ? normalizeBaseUrl(baseUrl)
      : normalizeBaseUrl(
          typeof import.meta !== 'undefined' && import.meta.env
            ? import.meta.env.BASE_URL
            : '/'
        );
  if (base === './') {
    return `./${cleanRel}`;
  }
  return `${base}${cleanRel}`;
}

export function getDictAssetUrl(filename: string, baseUrl?: string): string {
  return resolveAppAssetUrl(`dict/${filename.replace(/^\/+/, '')}`, baseUrl);
}

export function getLicenseAssetUrl(filename: string, baseUrl?: string): string {
  return resolveAppAssetUrl(`licenses/${filename.replace(/^\/+/, '')}`, baseUrl);
}

export function getServiceWorkerScope(baseUrl?: string): string {
  const base =
    baseUrl !== undefined
      ? normalizeBaseUrl(baseUrl)
      : normalizeBaseUrl(
          typeof import.meta !== 'undefined' && import.meta.env
            ? import.meta.env.BASE_URL
            : '/'
        );
  return base === './' ? './' : base;
}
