import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';
import {VitePWA} from 'vite-plugin-pwa';

function resolveBasePath(): string {
  const envBase = process.env.BASE_PATH || process.env.VITE_BASE_PATH;
  if (!envBase) return '/';
  if (envBase === './' || envBase === '.') return './';
  const withLeading = envBase.startsWith('/') ? envBase : `/${envBase}`;
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`;
}

export default defineConfig(() => {
  const base = resolveBasePath();
  const scope = base === './' ? './' : base;
  const startUrl = base === './' ? './' : base;
  const manifestId = base === './' ? './' : base;
  const navigateFallback = base === './' ? 'index.html' : `${base}index.html`;

  return {
    base,
    plugins: [
      react(),
      tailwindcss(),
      VitePWA({
        registerType: 'autoUpdate',
        base,
        scope,
        includeAssets: [
          'apple-touch-icon.png',
          'pwa-192x192.png',
          'pwa-512x512.png',
          'pwa-maskable-512x512.png',
          'licenses/*.txt',
          'licenses/*.md',
        ],
        manifest: {
          id: manifestId,
          name: 'Lextract',
          short_name: 'Lextract',
          description:
            '完全オフライン英文読解・英和辞書Webアプリ。長押し辞書検索、全語義表示、単語帳、Anki TXT出力に対応。',
          lang: 'ja',
          start_url: startUrl,
          scope,
          display: 'standalone',
          orientation: 'any',
          theme_color: '#081023',
          background_color: '#081023',
          icons: [
            {
              src: 'pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: 'pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: 'pwa-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          maximumFileSizeToCacheInBytes: 10 * 1024 * 1024,
          globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2,txt,md,webmanifest}', 'app-shell-manifest.json'],
          globIgnores: ['**/*.zip', '**/dict/*.json'],
          navigateFallback,
          cleanupOutdatedCaches: true,
          runtimeCaching: [
            {
              // Dictionary shards are persisted & SHA-256 verified in IndexedDB (versioned).
              // Do not serve stale cross-version JSON from an unversioned Workbox CacheFirst bucket.
              urlPattern: /\/dict\/meta\.json(\?.*)?$/i,
              handler: 'NetworkFirst',
              options: {
                cacheName: 'lextract-dict-meta-v2',
                expiration: {
                  maxEntries: 4,
                  maxAgeSeconds: 60 * 60 * 24 * 30,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
          ],
        },
        devOptions: {
          enabled: false,
        },
      }),
      // Emit strict same-version app-shell manifest listing every required precached asset
      // Runs in writeBundle so VitePWA's closeBundle generateSW precaches app-shell-manifest.json!
      {
        name: 'emit-app-shell-manifest',
        apply: 'build' as const,
        writeBundle(): void {
          const distDir = path.resolve(process.cwd(), 'dist');
          if (!fs.existsSync(distDir)) return;

          const requiredAssets: string[] = [];
          const walk = (dir: string, relPrefix: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
              const full = path.join(dir, entry.name);
              if (entry.isDirectory()) {
                if (rel === 'dict' || rel.startsWith('dict/')) continue;
                walk(full, rel);
              } else {
                if (
                  entry.name === 'sw.js' ||
                  entry.name.startsWith('workbox-') ||
                  entry.name === 'registerSW.js' ||
                  entry.name === 'app-shell-manifest.json' ||
                  entry.name.endsWith('.zip') ||
                  entry.name.endsWith('.map')
                ) {
                  continue;
                }
                if (/\.(js|css|html|ico|png|svg|woff2|txt|md|webmanifest)$/i.test(entry.name)) {
                  requiredAssets.push(rel);
                }
              }
            }
          };
          walk(distDir, '');
          requiredAssets.sort();

          const buildId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${requiredAssets.length}`;
          const manifest = {
            schemaVersion: 1,
            buildId,
            base,
            requiredAssets,
          };
          fs.writeFileSync(
            path.join(distDir, 'app-shell-manifest.json'),
            JSON.stringify(manifest, null, 2),
            'utf-8'
          );
        },
      },
      // Copies src/assets into dist/ if present
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build' as const,
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(process.cwd(), 'dist');
          const srcAssets = path.resolve(process.cwd(), 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    optimizeDeps: {
      include: ['react', 'react-dom', 'react-dom/client', 'lucide-react', 'idb', 'jszip', 'pako'],
    },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: {
        '@': path.resolve(process.cwd(), '.'),
      },
    },
    worker: {
      format: 'es' as const,
    },
    server: {
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
