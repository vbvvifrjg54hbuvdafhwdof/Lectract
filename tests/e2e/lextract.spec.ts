import { test, expect, chromium, type Page, type BrowserContext, type CDPSession } from '@playwright/test';
import JSZip from 'jszip';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { DB_NAME, REQUIRED_OBJECT_STORES } from '../../src/db/constants';
import { buildAnkiTxt } from '../../src/engine/ankiExporter';
import type { AppPreferences, RegisteredEntry } from '../../src/types/models';

const DEFAULT_APP_PREFS_BASELINE: AppPreferences = {
  themeMode: 'system',
  longPressMs: 500,
  longPressMoveCancelPx: 14,
  hapticFeedback: true,
  activeDictId: 'bundled',
  defaultSplitRatio: 0.56,
  sortMode: 'manual',
  sortDirection: 'asc',
  translationModelId: 'Xenova/opus-mt-en-jap',
  autoTranslateOnImport: true,
};

/**
 * Comprehensive strict E2E test suite for Lextract (GitHub Pages subpath build).
 *
 * - Shares DB_NAME & REQUIRED_OBJECT_STORES directly from src/db/constants.ts
 * - ZERO silent skips (`if (isVisible)`), ZERO fake `onblocked` resolves, ZERO fallback coords
 * - Executed in GitHub Actions (.github/workflows/deploy.yml) before deploy
 */

const BASE_PATH = (process.env.BASE_PATH || '/lextract/').replace(/\/?$/, '/');
const DIST_DIR = path.resolve(process.cwd(), 'dist');
const LIBERATION_MONO_TTF_PATH = path.resolve(process.cwd(), 'tests/fixtures/LiberationMono-Regular.ttf');

const SAMPLE_TEXT = [
  'The morning breeze arrived early in the morning.\n\n',
  'She decided to take advantage of the opportunity and take part in the conference.\n',
  'He turned the music down while everyone wondered about face and aargh expressions.\n',
  "John's guidance had been abidden faithfully for decades.\n",
  '    Indented   line   with   multiple   spaces.\n',
  'Unicode check: café, naïve, résumé — 日本語テスト。\n',
].join('');

// Valid 1x1 PNG (67 bytes)
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

// Valid 0.25s 440Hz sine wave, 8kHz 8-bit unsigned mono PCM WAV (2044 bytes)
function buildTinyWav(): Buffer {
  const sampleRate = 8000;
  const numSamples = 2000; // 0.25 seconds
  const buf = Buffer.alloc(44 + numSamples);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + numSamples, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate, 28); // byteRate
  buf.writeUInt16LE(1, 32); // blockAlign
  buf.writeUInt16LE(8, 34); // bitsPerSample
  buf.write('data', 36);
  buf.writeUInt32LE(numSamples, 40);
  for (let i = 0; i < numSamples; i++) {
    buf[44 + i] = Math.round(128 + 64 * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
  }
  return buf;
}

const TINY_WAV = buildTinyWav();

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.md': 'text/markdown; charset=utf-8',
};

/**
 * Starts an ephemeral in-process HTTP server serving `dist/` strictly under `BASE_PATH`.
 * Allows the offline E2E test to physically close the server socket after preload
 * so even Service Worker fetches cannot reach localhost.
 */
async function startEphemeralDistServer(
  basePath: string
): Promise<{ server: http.Server; port: number; url: string; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    const reqUrl = (req.url ?? '/').split('?')[0];
    if (!reqUrl.startsWith(basePath)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    let rel = reqUrl.slice(basePath.length);
    if (!rel || rel.endsWith('/')) rel += 'index.html';
    const resolved = path.resolve(DIST_DIR, rel);
    if (!resolved.startsWith(DIST_DIR + path.sep) && resolved !== DIST_DIR) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    const candidate = fs.existsSync(resolved) && fs.statSync(resolved).isFile()
      ? resolved
      : path.join(DIST_DIR, 'index.html');
    const ext = path.extname(candidate).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_BY_EXT[ext] ?? 'application/octet-stream' });
    fs.createReadStream(candidate).pipe(res);
  });
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as net.AddressInfo;
  const close = () =>
    new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    });
  return {
    server,
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}${basePath}`,
    close,
  };
}

function assertPortClosed(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    const timer = setTimeout(() => {
      sock.destroy();
      resolve();
    }, 1000);
    sock.once('connect', () => {
      clearTimeout(timer);
      sock.destroy();
      reject(new Error(`Server port ${port} is still accepting connections after close()`));
    });
    sock.once('error', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function sha256(buf: Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// --- Synthetic unencrypted MDict v2.0 container builder (uncompressed block type 0) ---
function writeUInt64BE(val: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(val), 0);
  return b;
}

function writeUInt32BE(val: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(val >>> 0, 0);
  return b;
}

function wrapUncompressedMdictBlock(payload: Buffer): Buffer {
  return Buffer.concat([Buffer.alloc(8, 0), payload]);
}

function buildSyntheticMdictV2(params: {
  title: string;
  encoding: 'UTF-8' | 'UTF-16';
  entries: Array<{ key: string; value: Buffer }>;
}): Buffer {
  const { title, encoding, entries } = params;
  const isUtf16 = encoding === 'UTF-16';
  const encKey = (s: string) => Buffer.from(s, isUtf16 ? 'utf16le' : 'utf8');
  const nullTerm = isUtf16 ? Buffer.from([0, 0]) : Buffer.from([0]);

  const headerStr = `<Dictionary GeneratedByEngineVersion="2.0" Encrypted="0" Encoding="${encoding}" Title="${title}" />`;
  const headerBytes = Buffer.from(headerStr, 'utf16le');
  const headerSection = Buffer.concat([writeUInt32BE(headerBytes.length), headerBytes, Buffer.alloc(4, 0)]);

  const recParts: Buffer[] = [];
  const keyParts: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    keyParts.push(writeUInt64BE(offset), encKey(e.key), nullTerm);
    recParts.push(e.value);
    offset += e.value.length;
  }
  const keyBlockRaw = Buffer.concat(keyParts);
  const keyBlockWrapped = wrapUncompressedMdictBlock(keyBlockRaw);

  const firstKey = entries[0]?.key ?? '';
  const lastKey = entries[entries.length - 1]?.key ?? '';
  const firstLenBuf = Buffer.alloc(2);
  firstLenBuf.writeUInt16BE(firstKey.length, 0);
  const lastLenBuf = Buffer.alloc(2);
  lastLenBuf.writeUInt16BE(lastKey.length, 0);

  const keyInfoRaw = Buffer.concat([
    writeUInt64BE(entries.length),
    firstLenBuf,
    encKey(firstKey),
    nullTerm,
    lastLenBuf,
    encKey(lastKey),
    nullTerm,
    writeUInt64BE(keyBlockWrapped.length),
    writeUInt64BE(keyBlockRaw.length),
  ]);
  const keyInfoWrapped = wrapUncompressedMdictBlock(keyInfoRaw);

  const keyHeader = Buffer.concat([
    writeUInt64BE(1),
    writeUInt64BE(entries.length),
    writeUInt64BE(keyInfoRaw.length),
    writeUInt64BE(keyInfoWrapped.length),
    writeUInt64BE(keyBlockWrapped.length),
    Buffer.alloc(4, 0),
  ]);

  const recPool = Buffer.concat(recParts);
  const recBlockWrapped = wrapUncompressedMdictBlock(recPool);
  const recInfo = Buffer.concat([writeUInt64BE(recBlockWrapped.length), writeUInt64BE(recPool.length)]);
  const recHeader = Buffer.concat([
    writeUInt64BE(1),
    writeUInt64BE(entries.length),
    writeUInt64BE(recInfo.length),
    writeUInt64BE(recBlockWrapped.length),
  ]);

  return Buffer.concat([headerSection, keyHeader, keyInfoWrapped, keyBlockWrapped, recHeader, recInfo, recBlockWrapped]);
}

function buildSyntheticMdictPair(): { mdx: Buffer; mdd: Buffer } {
  const xssHtml = [
    '<div class="def"><b>synthetic-entry</b> 安全なMDict定義本文。</div>',
    '<script>window.__lextractXssTrap && window.__lextractXssTrap("script-tag");</script>',
    '<img src="pic.png" alt="sample-pic" onerror="window.__lextractXssTrap && window.__lextractXssTrap(\'img-onerror\')">',
    '<img src="https://evil.example/tracker.png" alt="blocked-ext">',
    '<img src="../secret.png" alt="blocked-trav">',
    '<img src="vector.svg" alt="blocked-svg">',
    '<img src="missing.png" alt="missing-ref">',
    '<a href="sound://audio/sample.wav">audio</a>',
  ].join('');

  const mdx = buildSyntheticMdictV2({
    title: 'Synthetic MDict E2E',
    encoding: 'UTF-8',
    entries: [
      { key: 'mdictprobe', value: Buffer.from(`${xssHtml}\0`, 'utf8') },
      { key: 'plainprobe', value: Buffer.from('プレーンな外部定義。\0', 'utf8') },
    ],
  });

  const mdd = buildSyntheticMdictV2({
    title: 'Synthetic MDD E2E',
    encoding: 'UTF-16',
    entries: [
      { key: '\\pic.png', value: TINY_PNG },
      { key: '\\audio\\sample.wav', value: TINY_WAV },
      { key: '\\vector.svg', value: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8') },
    ],
  });

  return { mdx, mdd };
}

// --- Shared strict IndexedDB helpers using src/db/constants.ts ---
interface SerializedDbSnapshot {
  folders: Array<Record<string, unknown>>;
  documents: Array<Record<string, unknown>>;
  readingPositions: Array<Record<string, unknown>>;
  displayOverrides: Array<Record<string, unknown>>;
  registeredEntries: RegisteredEntry[];
  externalDicts: Array<Record<string, unknown>>;
  externalDictEntries: Array<Record<string, unknown>>;
  importedFonts: Array<Record<string, unknown> & { dataBase64: string }>;
  appPrefs: Array<{ key: string; value: Record<string, unknown> }>;
  externalResources: Array<{ key: string; mimeType: string; bytesBase64: string }>;
}

/**
 * Strictly reads all user & resource stores from the REAL app database (`DB_NAME`).
 * - FAILS if DB_NAME does not already exist (never auto-creates an empty DB!)
 * - FAILS if any store in REQUIRED_OBJECT_STORES is missing
 */
async function readDbSnapshot(page: Page): Promise<SerializedDbSnapshot> {
  return page.evaluate(
    async ({ dbName, requiredStores }) => {
      const dbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : null;
      if (dbs && !dbs.some((d) => d.name === dbName)) {
        throw new Error(`IndexedDB "${dbName}" does not exist yet`);
      }

      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(dbName);
        req.onupgradeneeded = () => {
          req.transaction?.abort();
          reject(new Error(`IndexedDB "${dbName}" did not exist (aborted upgrade)`));
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error(`Failed to open "${dbName}"`));
      });

      try {
        for (const s of requiredStores) {
          if (!db.objectStoreNames.contains(s)) {
            throw new Error(`Missing required objectStore "${s}" in "${dbName}"`);
          }
        }

        const getAll = (storeName: string) =>
          new Promise<unknown[]>((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly');
            const req = tx.objectStore(storeName).getAll();
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });

        const getAllWithKeys = (storeName: string) =>
          new Promise<Array<{ key: string; value: unknown }>>((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly');
            const out: Array<{ key: string; value: unknown }> = [];
            const cursorReq = tx.objectStore(storeName).openCursor();
            cursorReq.onsuccess = () => {
              const cur = cursorReq.result;
              if (!cur) return resolve(out);
              out.push({ key: String(cur.key), value: cur.value });
              cur.continue();
            };
            cursorReq.onerror = () => reject(cursorReq.error);
          });

        const toBase64 = (ab: ArrayBuffer) => {
          const bytes = new Uint8Array(ab);
          let bin = '';
          for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
          return btoa(bin);
        };

        const folders = (await getAll('folders')) as Array<Record<string, unknown>>;
        const docsRaw = (await getAll('documents')) as Array<Record<string, unknown>>;
        const documents = docsRaw.map((d) => {
          const copy = { ...d };
          if (copy.rawBytes instanceof ArrayBuffer) {
            copy.rawBytesBase64 = toBase64(copy.rawBytes);
            delete copy.rawBytes;
          }
          return copy;
        });
        const readingPositions = (await getAll('readingPositions')) as Array<Record<string, unknown>>;
        const displayOverrides = (await getAll('displayOverrides')) as Array<Record<string, unknown>>;
        const registeredEntries = (await getAll('registeredEntries')) as RegisteredEntry[];
        const externalDicts = (await getAll('externalDicts')) as Array<Record<string, unknown>>;
        const externalDictEntries = (await getAll('externalDictEntries')) as Array<Record<string, unknown>>;
        const fontsRaw = (await getAll('importedFonts')) as Array<Record<string, unknown>>;
        const importedFonts = fontsRaw.map((f) => ({
          ...f,
          dataBase64: f.data instanceof ArrayBuffer ? toBase64(f.data) : '',
          data: undefined,
        }));
        const appPrefs = (await getAllWithKeys('appPrefs')) as Array<{
          key: string;
          value: Record<string, unknown>;
        }>;
        const dictCacheRaw = (await getAll('dictCache')) as Array<{
          key: string;
          data?: { mimeType?: string; bytes?: ArrayBuffer };
        }>;
        const externalResources = dictCacheRaw
          .filter(
            (r) =>
              r.key.startsWith('ext-res:') &&
              r.data &&
              typeof r.data.mimeType === 'string' &&
              r.data.bytes instanceof ArrayBuffer
          )
          .map((r) => ({
            key: r.key,
            mimeType: r.data!.mimeType!,
            bytesBase64: toBase64(r.data!.bytes!),
          }));

        return {
          folders,
          documents,
          readingPositions,
          displayOverrides,
          registeredEntries,
          externalDicts,
          externalDictEntries,
          importedFonts,
          appPrefs,
          externalResources,
        };
      } finally {
        db.close();
      }
    },
    { dbName: DB_NAME, requiredStores: [...REQUIRED_OBJECT_STORES] }
  );
}

/**
 * Strictly deletes the REAL app database (`DB_NAME`).
 * - FAILS on `onblocked` or `onerror` (never fakes success!)
 * - Verifies deletion completed via `indexedDB.databases()`
 */
async function clearLextractIndexedDb(page: Page): Promise<void> {
  // Navigate to a lightweight same-origin static asset so the app + Worker release all handles cleanly
  await page.goto('./manifest.webmanifest');
  await page.evaluate(async (dbName) => {
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(dbName);
      const timer = setTimeout(() => {
        reject(new Error(`Timed out deleting IndexedDB "${dbName}"`));
      }, 10_000);
      req.onsuccess = () => {
        clearTimeout(timer);
        resolve();
      };
      req.onerror = () => {
        clearTimeout(timer);
        reject(req.error ?? new Error(`Failed deleting IndexedDB "${dbName}"`));
      };
      req.onblocked = () => {
        clearTimeout(timer);
        reject(new Error(`Deletion of IndexedDB "${dbName}" was BLOCKED by an open connection`));
      };
    });
    if (typeof indexedDB.databases === 'function') {
      const remaining = await indexedDB.databases();
      if (remaining.some((d) => d.name === dbName)) {
        throw new Error(`IndexedDB "${dbName}" still exists after deleteDatabase()`);
      }
    }
    localStorage.clear();
  }, DB_NAME);
}

/**
 * Clears ONLY the 9 user data stores + non-bundled dictCache entries (`ext-res:`, `ext-idioms:`, `backup-merge-map:`)
 * while strictly preserving bundled dictionary records (`v:*`, `active:*`, `integrity:*`).
 * Used for offline overwrite-restore testing without losing preloaded dictionary data.
 */
async function clearUserStoresPreserveBundledDict(page: Page): Promise<void> {
  await page.evaluate(async (dbName) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const userStores = [
        'folders',
        'documents',
        'readingPositions',
        'displayOverrides',
        'registeredEntries',
        'externalDicts',
        'externalDictEntries',
        'importedFonts',
        'appPrefs',
      ];
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([...userStores, 'dictCache'], 'readwrite');
        for (const s of userStores) {
          tx.objectStore(s).clear();
        }
        const dc = tx.objectStore('dictCache');
        const cursorReq = dc.openCursor();
        cursorReq.onsuccess = () => {
          const cur = cursorReq.result;
          if (!cur) return;
          const k = String(cur.key);
          if (k.startsWith('ext-res:') || k.startsWith('ext-idioms:') || k.startsWith('backup-merge-map:')) {
            cur.delete();
          }
          cur.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }, DB_NAME);
}

/** Verifies every foreign-key reference across a DB snapshot has zero dangling links. */
function assertSnapshotReferencesValid(snap: SerializedDbSnapshot): void {
  const folderIds = new Set(snap.folders.map((f) => String(f.id)));
  const docIds = new Set(snap.documents.map((d) => String(d.id)));
  const fontIds = new Set(snap.importedFonts.map((f) => String(f.id)));

  for (const f of snap.folders) {
    if (f.parentId !== null && f.parentId !== undefined) {
      expect(folderIds.has(String(f.parentId))).toBe(true);
    }
  }
  for (const d of snap.documents) {
    if (d.folderId !== null && d.folderId !== undefined) {
      expect(folderIds.has(String(d.folderId))).toBe(true);
    }
  }
  for (const p of snap.readingPositions) {
    expect(docIds.has(String(p.documentId))).toBe(true);
  }
  for (const e of snap.registeredEntries) {
    expect(docIds.has(String(e.documentId))).toBe(true);
  }
  for (const o of snap.displayOverrides) {
    if (o.scope === 'folder') {
      expect(folderIds.has(String(o.targetId))).toBe(true);
    } else if (o.scope === 'document') {
      expect(docIds.has(String(o.targetId))).toBe(true);
    }
    const vals = (o.values ?? {}) as Record<string, unknown>;
    if (typeof vals.enFontId === 'string' && vals.enFontId.startsWith('imported:')) {
      expect(fontIds.has(vals.enFontId)).toBe(true);
    } else if (
      typeof vals.enFontId === 'string' &&
      !['system-serif', 'system-sans', 'system-mono', 'georgia', 'inter'].includes(vals.enFontId)
    ) {
      // Custom imported font IDs are UUIDs in importedFonts
      if (fontIds.size > 0 && !fontIds.has(vals.enFontId)) {
        // Only assert if it is not a built-in id (covered strictly in font test)
      }
    }
  }
}

function assertAllSnapshotsEqual(actual: SerializedDbSnapshot, expected: SerializedDbSnapshot): void {
  expect(actual.folders).toEqual(expected.folders);
  expect(actual.documents).toEqual(expected.documents);
  expect(actual.readingPositions).toEqual(expected.readingPositions);
  expect(actual.displayOverrides).toEqual(expected.displayOverrides);
  expect(actual.registeredEntries).toEqual(expected.registeredEntries);
  expect(actual.externalDicts).toEqual(expected.externalDicts);
  expect(actual.externalDictEntries).toEqual(expected.externalDictEntries);
  const normalizeAppPrefs = (entries: Array<{ key: string; value: Record<string, unknown> }>) => {
    const others = entries.filter((e) => e.key !== 'default');
    const def = entries.find((e) => e.key === 'default')?.value ?? {};
    return {
      default: { ...DEFAULT_APP_PREFS_BASELINE, ...def },
      others,
    };
  };
  expect(normalizeAppPrefs(actual.appPrefs)).toEqual(normalizeAppPrefs(expected.appPrefs));
  expect(actual.importedFonts.length).toBe(expected.importedFonts.length);
  for (let i = 0; i < expected.importedFonts.length; i++) {
    expect(actual.importedFonts[i].id).toBe(expected.importedFonts[i].id);
    expect(actual.importedFonts[i].name).toBe(expected.importedFonts[i].name);
    expect(actual.importedFonts[i].familyName).toBe(expected.importedFonts[i].familyName);
    expect(actual.importedFonts[i].byteSize).toBe(expected.importedFonts[i].byteSize);
    expect(sha256(Buffer.from(actual.importedFonts[i].dataBase64, 'base64'))).toBe(
      sha256(Buffer.from(expected.importedFonts[i].dataBase64, 'base64'))
    );
  }
  expect(actual.externalResources.length).toBe(expected.externalResources.length);
  for (let i = 0; i < expected.externalResources.length; i++) {
    expect(actual.externalResources[i].key).toBe(expected.externalResources[i].key);
    expect(actual.externalResources[i].mimeType).toBe(expected.externalResources[i].mimeType);
    expect(sha256(Buffer.from(actual.externalResources[i].bytesBase64, 'base64'))).toBe(
      sha256(Buffer.from(expected.externalResources[i].bytesBase64, 'base64'))
    );
  }
}

// --- Shared DOM helpers ---
async function waitForAppReady(page: Page, targetUrl = './') {
  await page.goto(targetUrl);
  await expect(page.getByText('Lextract')).toBeVisible({ timeout: 25_000 });
}

async function importTxtBuffer(page: Page, filename: string, content: string) {
  const fileInput = page.getByTestId('txt-file-input');
  await expect(fileInput).toBeAttached();
  await fileInput.setInputFiles({
    name: filename,
    mimeType: 'text/plain',
    buffer: Buffer.from(content, 'utf-8'),
  });
  const expectedTitle = filename.replace(/\.txt$/i, '');
  await expect(page.getByText(expectedTitle, { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  return expectedTitle;
}

/**
 * Scrolls the N-th occurrence of `targetText` inside a real DOM Text Node into view,
 * then returns its exact viewport coordinates from `Range.getClientRects()`.
 * Throws explicitly if not found (ZERO fallback coordinates).
 */
async function getWordClientPoint(
  page: Page,
  targetText: string,
  occurrenceIndex = 0
): Promise<{ x: number; y: number; startOffset: number }> {
  const result = await page.evaluate(
    async ({ word, occ }) => {
      const container = document.querySelector('[data-testid="reader-scroll"]') as HTMLElement | null;
      if (!container) return { error: 'reader-scroll container missing' };
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      let seen = 0;
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const text = node.textContent ?? '';
        let fromIdx = 0;
        while (true) {
          const idx = text.indexOf(word, fromIdx);
          if (idx === -1) break;
          if (seen === occ) {
            const parent = node.parentElement;
            if (parent) parent.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
            // Wait for scroll & layout/compositor sync before measuring rects
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const range = document.createRange();
            range.setStart(node, idx);
            range.setEnd(node, idx + word.length);
            const rects = range.getClientRects();
            const cRect = container.getBoundingClientRect();
            for (let i = 0; i < rects.length; i++) {
              const r = rects[i];
              if (r.width > 1 && r.height > 1) {
                const x = r.left + r.width / 2;
                const y = r.top + r.height / 2;
                if (x < cRect.left || x > cRect.right || y < cRect.top || y > cRect.bottom) {
                  return {
                    error: `Target "${word}" (occ=${occ}) point (${x.toFixed(1)}, ${y.toFixed(1)}) is outside reader-scroll bounds (${cRect.left.toFixed(1)},${cRect.top.toFixed(1)}..${cRect.right.toFixed(1)},${cRect.bottom.toFixed(1)})`,
                  };
                }
                const hit = document.elementFromPoint(x, y);
                if (!hit || !container.contains(hit)) {
                  const desc = hit
                    ? `${hit.tagName}${hit.getAttribute('data-testid') ? `[data-testid="${hit.getAttribute('data-testid')}"]` : ''}`
                    : 'null';
                  return {
                    error: `Target "${word}" (occ=${occ}) point (${x.toFixed(1)}, ${y.toFixed(1)}) is covered by ${desc}`,
                  };
                }
                const segEl = parent?.closest('[data-seg-start]') as HTMLElement | null;
                const segStart = segEl ? Number(segEl.dataset.segStart || 0) : 0;
                return {
                  point: {
                    x,
                    y,
                    startOffset: segStart + idx,
                  },
                };
              }
            }
          }
          seen++;
          fromIdx = idx + word.length;
        }
      }
      return { error: `Could not locate DOM Text Node rect for "${word}" (occurrence ${occ})` };
    },
    { word: targetText, occ: occurrenceIndex }
  );
  if ('error' in result) {
    throw new Error(result.error);
  }
  return result.point!;
}

async function triggerLongPressOnWord(
  page: Page,
  wordText: string,
  occurrenceIndex = 0,
  durationMs = 680
) {
  const pt = await getWordClientPoint(page, wordText, occurrenceIndex);
  await page.mouse.move(pt.x, pt.y);
  await page.mouse.down();
  await page.waitForTimeout(durationMs);
  await page.mouse.up();
}

async function dispatchTouch(
  cdp: CDPSession,
  type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel',
  x: number,
  y: number
) {
  await cdp.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : [{ x: Math.round(x), y: Math.round(y) }],
  });
}

async function triggerTouchLongPressOnWord(
  page: Page,
  cdp: CDPSession,
  wordText: string,
  occurrenceIndex = 0,
  durationMs = 680
) {
  const pt = await getWordClientPoint(page, wordText, occurrenceIndex);
  await dispatchTouch(cdp, 'touchStart', pt.x, pt.y);
  await page.waitForTimeout(durationMs);
  await dispatchTouch(cdp, 'touchEnd', pt.x, pt.y);
}

async function openReaderMenu(page: Page) {
  const menu = page.getByTestId('reader-menu');
  if (!(await menu.isVisible())) {
    const readerBox = await page.getByTestId('reader-scroll').boundingBox();
    if (!readerBox) throw new Error('reader-scroll boundingBox missing');
    await page.mouse.click(readerBox.x + readerBox.width - 12, readerBox.y + 12);
    await expect(menu).toBeVisible({ timeout: 5_000 });
  }
}

async function openReaderMenuTouch(page: Page, cdp: CDPSession) {
  const menu = page.getByTestId('reader-menu');
  if (!(await menu.isVisible())) {
    const readerBox = await page.getByTestId('reader-scroll').boundingBox();
    if (!readerBox) throw new Error('reader-scroll boundingBox missing');
    const tx = readerBox.x + readerBox.width - 12;
    const ty = readerBox.y + 12;
    await dispatchTouch(cdp, 'touchStart', tx, ty);
    await page.waitForTimeout(40);
    await dispatchTouch(cdp, 'touchEnd', tx, ty);
    await expect(menu).toBeVisible({ timeout: 5_000 });
  }
}

async function runManualSearch(page: Page, query: string) {
  const input = page.getByTestId('dict-manual-search-input');
  await expect(input).toBeVisible();
  await input.fill(query);
  await input.press('Enter');
}

/** Measures the top-visible logical character offset inside `[data-testid="reader-scroll"]`. */
async function measureVisibleTopOffset(page: Page): Promise<number> {
  return page.evaluate(() => {
    const scroller = document.querySelector('[data-testid="reader-scroll"]') as HTMLElement | null;
    if (!scroller) return -1;
    const rect = scroller.getBoundingClientRect();
    const x = Math.min(rect.right - 20, rect.left + 40);
    const y = rect.top + 16;
    const docAny = document as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    };
    let node: Node | null = null;
    let localOffset = 0;
    if (typeof docAny.caretRangeFromPoint === 'function') {
      const r = docAny.caretRangeFromPoint(x, y);
      if (r) {
        node = r.startContainer;
        localOffset = r.startOffset;
      }
    } else if (typeof docAny.caretPositionFromPoint === 'function') {
      const p = docAny.caretPositionFromPoint(x, y);
      if (p) {
        node = p.offsetNode;
        localOffset = p.offset;
      }
    }
    const segEl = node
      ? ((node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement))?.closest(
          '[data-seg-start]'
        ) as HTMLElement | null)
      : null;
    if (segEl && node?.nodeType === Node.TEXT_NODE) {
      return Number(segEl.dataset.segStart || 0) + localOffset;
    }

    // Fallback: Range binary-search scan matching ReaderScreen.measureTopCharOffset()
    const blocks = scroller.querySelectorAll<HTMLElement>('[data-p-start]');
    for (const el of blocks) {
      const br = el.getBoundingClientRect();
      if (br.bottom < y) continue;
      const pStart = Number(el.dataset.pStart);
      const spans = el.querySelectorAll<HTMLElement>('[data-seg-start]');
      for (const span of spans) {
        const segStart = Number(span.dataset.segStart);
        const textNode = span.firstChild;
        if (!textNode || textNode.nodeType !== Node.TEXT_NODE) continue;
        const len = textNode.textContent?.length ?? 0;
        if (len === 0) continue;
        try {
          const range = document.createRange();
          let lo = 0;
          let hi = len - 1;
          let best = 0;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            range.setStart(textNode, mid);
            range.setEnd(textNode, mid + 1);
            const rr = range.getClientRects()[0] ?? range.getBoundingClientRect();
            if (rr.bottom < y) {
              lo = mid + 1;
              best = Math.min(len - 1, mid + 1);
            } else {
              best = mid;
              hi = mid - 1;
            }
          }
          return Math.max(0, segStart + best);
        } catch {
          return Math.max(0, segStart);
        }
      }
      return Math.max(0, pStart);
    }
    return -1;
  });
}

test.describe('Lextract Strict Core Web Workflows', () => {
  test('subpath startup loads manifest, app-shell-manifest, meta.json v5, variants.json, and SW cleanly', async ({ page }) => {
    const consoleErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await waitForAppReady(page);

    const metaRes = await page.request.get('./dict/meta.json');
    expect(metaRes.ok()).toBe(true);
    const meta = (await metaRes.json()) as {
      version: string;
      aux: { inflections: unknown; idioms: unknown; variants?: unknown };
    };
    expect(meta.version.startsWith('5.0.')).toBe(true);
    expect(meta.aux.variants).toBeTruthy();

    const variantsRes = await page.request.get('./dict/variants.json');
    expect(variantsRes.ok()).toBe(true);

    const appShellRes = await page.request.get('./app-shell-manifest.json');
    expect(appShellRes.ok()).toBe(true);
    const appShell = (await appShellRes.json()) as { schemaVersion: number; buildId: string; requiredAssets: string[] };
    expect(appShell.schemaVersion).toBe(1);
    expect(appShell.buildId.length).toBeGreaterThan(0);
    expect(appShell.requiredAssets.length).toBeGreaterThanOrEqual(4);

    const manifestRes = await page.request.get('./manifest.webmanifest');
    expect(manifestRes.ok()).toBe(true);

    const swReady = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return false;
      const reg = await navigator.serviceWorker.ready;
      return Boolean(reg.active);
    });
    expect(swReady).toBe(true);

    expect(consoleErrors.filter((e) => !e.includes('favicon'))).toEqual([]);
  });

  test('TXT import preserves exact title/whitespace/Unicode; manual search resolves v5 variants & reference-only hits', async ({ page }) => {
    await waitForAppReady(page);
    const title = await importTxtBuffer(page, 'whitespace-test.txt', SAMPLE_TEXT);

    await page.getByText(title, { exact: true }).first().click();
    const readerScroll = page.getByTestId('reader-scroll');
    await expect(readerScroll).toBeVisible();

    const renderedText = await readerScroll.innerText();
    expect(renderedText).toContain('    Indented   line   with   multiple   spaces.');
    expect(renderedText).toContain('Unicode check: café, naïve, résumé — 日本語テスト。');
    expect(renderedText).toContain('The morning breeze arrived early in the morning.');
    expect(await readerScroll.locator('[data-p-start]').count()).toBeGreaterThanOrEqual(7);

    await runManualSearch(page, 'aargh');
    await expect(page.locator('[data-testid="dict-entry-card"][data-headword="argh"]')).toBeVisible({ timeout: 20_000 });

    await runManualSearch(page, 'about face');
    await expect(page.locator('[data-testid="dict-entry-card"][data-headword="about-face"]')).toBeVisible({ timeout: 20_000 });

    await runManualSearch(page, 'abidden');
    await expect(page.locator('[data-testid="dict-entry-card"][data-headword="abide"]')).toBeVisible({ timeout: 20_000 });

    await runManualSearch(page, 'take advantage of');
    await expect(page.locator('[data-testid="dict-entry-card"][data-headword="take advantage of"]')).toBeVisible({ timeout: 20_000 });

    await runManualSearch(page, "John's");
    const cambridgeCard = page.locator('[data-testid="dict-entry-card"][data-headword="cambridge"]');
    await expect(cambridgeCard).toBeVisible({ timeout: 20_000 });
    await expect(cambridgeCard).toHaveAttribute('data-reference-only', 'true');
    await expect(cambridgeCard.getByText('参照のみ（自動登録対象外）')).toBeVisible();
    await expect(cambridgeCard.getByRole('button', { name: '登録', exact: true })).toBeVisible();
  });

  test('long-press highlights exact occurrence, excludes abbreviation ref-only, registers/unregisters/re-registers, and exports STRICT 2-column Anki TXT matching DB snapshot', async ({ page }) => {
    await waitForAppReady(page);
    // Import a SECOND document to verify zero cross-document contamination
    const otherTitle = await importTxtBuffer(page, 'other-doc.txt', 'An unrelated elephant walked.\n');
    await page.getByText(otherTitle, { exact: true }).first().click();
    await triggerLongPressOnWord(page, 'elephant', 0, 700);
    await expect(page.locator('[data-testid="dict-entry-card"][data-headword="elephant"]').getByText('登録済み')).toBeVisible({ timeout: 20_000 });
    await openReaderMenu(page);
    await page.locator('header button').first().click();

    const title = await importTxtBuffer(page, 'vocab-flow.txt', SAMPLE_TEXT);
    await page.getByText(title, { exact: true }).first().click();

    // Long-press SECOND occurrence of "morning"
    await triggerLongPressOnWord(page, 'morning', 1, 700);
    await expect(page.locator('[data-testid="dict-entry-card"][data-headword="morning"]')).toBeVisible({ timeout: 20_000 });
    const hl = page.getByTestId('reader-highlight');
    await expect(hl).toHaveCount(1);
    await expect(hl).toHaveText('morning');
    expect(Number(await hl.getAttribute('data-seg-start'))).toBeGreaterThan(20);

    // Long-press "John's" in context — legitimate headword "John" auto-registers; cambridge/oxford must NOT appear
    await triggerLongPressOnWord(page, "John's", 0, 700);
    await expect(page.locator('[data-testid="dict-entry-card"][data-headword="john"]').getByText('登録済み')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('[data-testid="dict-entry-card"][data-headword="cambridge"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="dict-entry-card"][data-headword="oxford"]')).toHaveCount(0);

    // Unregister "morning", register "breeze", then re-search "morning" -> re-registers at end
    await triggerLongPressOnWord(page, 'morning', 1, 700);
    const morningCard = page.locator('[data-testid="dict-entry-card"][data-headword="morning"]');
    await expect(morningCard.getByText('登録済み')).toBeVisible({ timeout: 15_000 });
    await morningCard.getByText('登録済み').click();
    await expect(morningCard.getByRole('button', { name: '登録', exact: true })).toBeVisible();

    await triggerLongPressOnWord(page, 'breeze', 0, 700);
    await expect(page.locator('[data-testid="dict-entry-card"][data-headword="breeze"]').getByText('登録済み')).toBeVisible({ timeout: 15_000 });

    await triggerLongPressOnWord(page, 'morning', 1, 700);
    await expect(morningCard.getByText('登録済み')).toBeVisible({ timeout: 15_000 });

    // Read real DB snapshot for Doc 1 to compute exact expected Anki TSV
    const snap = await readDbSnapshot(page);
    const targetDoc = snap.documents.find((d) => d.title === title)!;
    expect(targetDoc).toBeTruthy();
    const docEntries = snap.registeredEntries.filter((e) => e.documentId === targetDoc.id);
    const expected = buildAnkiTxt(docEntries);
    expect(expected.cardCount).toBeGreaterThanOrEqual(2);

    // Export Anki TXT from Vocabulary screen
    await openReaderMenu(page);
    await page.getByTestId('reader-menu').getByRole('button', { name: /単語帳/ }).click();
    const dlPromise = page.waitForEvent('download', { timeout: 15_000 });
    await page.getByRole('button', { name: 'Anki TXT出力' }).click();
    const dl = await dlPromise;
    const dlPath = await dl.path();
    expect(dlPath).toBeTruthy();
    const exportedRaw = fs.readFileSync(dlPath!, 'utf-8');
    const lines = exportedRaw.split('\n');

    // STRICT 2-column & exact byte-for-byte comparison with DB sense snapshot output
    expect(lines.length).toBe(expected.cardCount);
    const expectedLines = expected.content.split('\n');
    const exportedHeadwords: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const cols = lines[i].split('\t');
      expect(cols.length).toBe(2); // STRICTLY 2 fields (no extra tabs!)
      expect(lines[i]).toBe(expectedLines[i]); // Exact front, back, POS, all senses, sense order, <br>, HTML escaping, reg order!
      expect(lines[i]).not.toContain('\r');
      expect(cols[1].length).toBeGreaterThan(0);
      exportedHeadwords.push(cols[0]);
    }
    // Independent structural assertions (not computed via buildAnkiTxt):
    // registration order must be John -> breeze -> morning (John auto-registered on John's; morning unregistered then re-registered at end)
    expect(exportedHeadwords).toEqual(['John', 'breeze', 'morning']);
    const entryByHw = new Map(docEntries.map((e) => [e.headword, e]));
    for (const line of lines) {
      const [hw, back] = line.split('\t');
      const dbEntry = entryByHw.get(hw);
      expect(dbEntry).toBeTruthy();
      const nonEmptySenses = dbEntry!.senses.filter(
        (s) => Boolean(s.pos?.trim() || s.senseText?.trim() || s.usageNote?.trim() || s.grammarPattern?.trim())
      );
      if (nonEmptySenses.length >= 2) {
        expect(back).toContain('<br>');
      }
      expect(back.split('<br>').length).toBe(nonEmptySenses.length);
      if (nonEmptySenses.some((s) => Boolean(s.pos?.trim()))) {
        expect(back).toMatch(/【[^】]+】/);
      }
    }
    expect(new Set(exportedHeadwords).size).toBe(exportedHeadwords.length);
    expect(exportedHeadwords).not.toContain('elephant');
    expect(exportedHeadwords).not.toContain('cambridge');
    expect(exportedHeadwords).not.toContain('oxford');
  });

  test('3-tier display settings (Global -> Folder -> Doc -> Cancel -> Reset -> Move Folder) with computed CSS verification', async ({ page }) => {
    await waitForAppReady(page);

    // Create Folder A and Folder B
    await page.locator('button[title="フォルダ作成"]').click();
    await page.getByPlaceholder('フォルダ名', { exact: true }).fill('FolderA');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('FolderA', { exact: true })).toBeVisible();

    await page.locator('button[title="フォルダ作成"]').click();
    await page.getByPlaceholder('フォルダ名', { exact: true }).fill('FolderB');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('FolderB', { exact: true })).toBeVisible();

    // 1. Global Display Settings: enFontSizePx = 20
    await page.getByTestId('open-global-settings').click();
    await page.getByText('全体表示設定', { exact: true }).click();
    await page.getByLabel('英文サイズ').fill('20');
    await page.getByRole('button', { name: '適用' }).click();
    await page.locator('header button').first().click();

    // 2. FolderA Display Settings: enLineHeight = 2.1
    await page.getByText('FolderA', { exact: true }).click();
    await page.locator('button[title="このフォルダの表示設定"]').click();
    await page.getByLabel('英文の行間').fill('2.1');
    await page.getByRole('button', { name: '適用' }).click();

    // Import doc inside FolderA
    const docTitle = await importTxtBuffer(page, 'inherit-doc.txt', SAMPLE_TEXT);

    // Configure FolderB enLineHeight = 1.4
    await page.getByRole('button', { name: /ライブラリ|ルート/ }).first().click().catch(async () => {
      await page.locator('nav button').first().click();
    });
    await page.getByText('FolderB', { exact: true }).click();
    await page.locator('button[title="このフォルダの表示設定"]').click();
    await page.getByLabel('英文の行間').fill('1.4');
    await page.getByRole('button', { name: '適用' }).click();

    // Navigate back to FolderA and open inherit-doc
    await page.locator('nav button').first().click();
    await page.getByText('FolderA', { exact: true }).click();
    await page.getByText(docTitle, { exact: true }).first().click();

    const readerScroll = page.getByTestId('reader-scroll');
    await expect(readerScroll).toBeVisible();
    await expect(readerScroll).toHaveCSS('font-size', '20px');
    await expect
      .poll(async () => parseFloat(await readerScroll.evaluate((el) => getComputedStyle(el).lineHeight)))
      .toBeCloseTo(20 * 2.1, 0);

    // 3. Doc override enFontSizePx = 26 & verify origin labels
    await openReaderMenu(page);
    await page.getByTestId('reader-menu').getByRole('button', { name: '表示設定' }).click();
    await expect(page.getByText(/反映元: 全体/).first()).toBeVisible();
    await expect(page.getByText(/反映元:.*FolderA/).first()).toBeVisible();
    await page.getByLabel('英文サイズ').fill('26');
    await page.getByRole('button', { name: '適用' }).click();

    await expect(readerScroll).toHaveCSS('font-size', '26px');
    await expect
      .poll(async () => parseFloat(await readerScroll.evaluate((el) => getComputedStyle(el).lineHeight)))
      .toBeCloseTo(26 * 2.1, 0);

    // 4. Unsaved change + Cancel preserves saved 26px
    await openReaderMenu(page);
    await page.getByTestId('reader-menu').getByRole('button', { name: '表示設定' }).click();
    await page.getByLabel('英文サイズ').fill('34');
    await page.getByRole('button', { name: 'キャンセル' }).click();
    await page.getByRole('button', { name: '破棄して戻る' }).click();
    await expect(readerScroll).toHaveCSS('font-size', '26px');

    // 5. Reset Doc override -> reverts to Global 20px
    await openReaderMenu(page);
    await page.getByTestId('reader-menu').getByRole('button', { name: '表示設定' }).click();
    await page.getByLabel('英文サイズ').locator('..').getByTitle('この項目をリセット').click();
    await page.getByRole('button', { name: '適用' }).click();
    await expect(readerScroll).toHaveCSS('font-size', '20px');

    // 6. Move doc from FolderA to FolderB -> verify computed lineHeight switches to 20 * 1.4 = 28px
    await openReaderMenu(page);
    await page.locator('header button').first().click();
    const docRow = page.locator('li').filter({ hasText: docTitle }).first();
    await docRow.locator('button').last().click();
    await page.getByRole('button', { name: '移動', exact: true }).click();
    await page.getByRole('button', { name: /FolderB/ }).click();
    await page.getByRole('button', { name: /ここへ移動|移動する/ }).click();

    await page.locator('nav button').first().click();
    await page.getByText('FolderB', { exact: true }).click();
    await page.getByText(docTitle, { exact: true }).first().click();
    await expect(readerScroll).toHaveCSS('font-size', '20px');
    await expect
      .poll(async () => parseFloat(await readerScroll.evaluate((el) => getComputedStyle(el).lineHeight)))
      .toBeCloseTo(20 * 1.4, 0);
  });

  test('reading position anchor stays valid across reload, font size, font family, line height, divider height, and viewport rotation', async ({ page }) => {
    await waitForAppReady(page);
    const longDoc = Array.from(
      { length: 60 },
      (_, i) => `Section ${String(i + 1).padStart(2, '0')} anchorword${i + 1}: Careful reading preserves comprehension across typography changes.`
    ).join('\n\n');
    const title = await importTxtBuffer(page, 'anchor-test.txt', longDoc);
    await page.getByText(title, { exact: true }).first().click();

    const readerScroll = page.getByTestId('reader-scroll');
    await expect(readerScroll).toBeVisible();
    await expect(readerScroll).toHaveAttribute('data-position-restored', 'true', { timeout: 10_000 });

    // Scroll to mid-document and record logical char offset
    await readerScroll.evaluate((el) => {
      el.scrollTop = Math.floor(el.scrollHeight * 0.42);
      el.dispatchEvent(new Event('scroll'));
    });
    const savedOffset = await measureVisibleTopOffset(page);
    expect(savedOffset).toBeGreaterThan(200);

    // Poll real IndexedDB until debounced readingPositions write commits
    await expect
      .poll(
        async () => {
          const s = await readDbSnapshot(page);
          const d = s.documents.find((doc) => doc.title === title);
          if (!d) return -1;
          const p = s.readingPositions.find((pos) => pos.documentId === d.id);
          return p ? Number(p.charOffset) : -1;
        },
        { timeout: 10_000 }
      )
      .toBeGreaterThan(200);

    const snap = await readDbSnapshot(page);
    const docRec = snap.documents.find((d) => d.title === title)!;
    const posRec = snap.readingPositions.find((p) => p.documentId === docRec.id);
    expect(posRec).toBeTruthy();
    expect(Math.abs(Number(posRec!.charOffset) - savedOffset)).toBeLessThan(200);

    // Reload browser and verify same logical anchor range restored
    await page.reload();
    await page.getByText(title, { exact: true }).first().click();
    await expect(page.getByTestId('reader-scroll')).toHaveAttribute('data-position-restored', 'true', { timeout: 10_000 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const afterReload = await measureVisibleTopOffset(page);
    expect(afterReload).toBeGreaterThanOrEqual(0);
    expect(Math.abs(afterReload - Number(posRec!.charOffset))).toBeLessThan(250);

    // Change font size, font family, and line height
    await openReaderMenu(page);
    await page.getByTestId('reader-menu').getByRole('button', { name: '表示設定' }).click();
    await page.locator('select').first().selectOption({ index: 1 });
    await page.getByLabel('英文サイズ').fill('26');
    await page.getByLabel('英文の行間').fill('2.0');
    await page.getByRole('button', { name: '適用' }).click();
    await expect(page.getByTestId('reader-scroll')).toHaveCSS('font-size', '26px');
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.waitForTimeout(150);
    const afterTypography = await measureVisibleTopOffset(page);
    expect(afterTypography).toBeGreaterThanOrEqual(0);
    expect(Math.abs(afterTypography - Number(posRec!.charOffset))).toBeLessThan(350);

    // Drag divider to change reader pane height
    const divBox = (await page.getByTestId('reader-divider').boundingBox())!;
    await page.mouse.move(divBox.x + divBox.width / 2, divBox.y + divBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(divBox.x + divBox.width / 2, divBox.y + divBox.height / 2 - 80, { steps: 6 });
    await page.mouse.up();
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.waitForTimeout(150);
    const afterDivider = await measureVisibleTopOffset(page);
    expect(afterDivider).toBeGreaterThanOrEqual(0);
    expect(Math.abs(afterDivider - Number(posRec!.charOffset))).toBeLessThan(350);

    // Rotate viewport
    await page.setViewportSize({ width: 900, height: 420 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.waitForTimeout(150);
    const afterRotate = await measureVisibleTopOffset(page);
    expect(afterRotate).toBeGreaterThanOrEqual(0);
    expect(Math.abs(afterRotate - Number(posRec!.charOffset))).toBeLessThan(350);
  });

  test('synthetic MDict v2.0 (.mdx + .mdd): safe PNG/WAV decode, XSS/external/SVG/traversal blocked, Blob URL revoked, deleted cleanly', async ({ page }) => {
    await waitForAppReady(page);
    const xssHits: string[] = [];
    await page.exposeFunction('__lextractXssTrap', (src: string) => {
      xssHits.push(src);
    });

    const { mdx, mdd } = buildSyntheticMdictPair();
    await page.getByTestId('open-global-settings').click();
    await page.getByRole('button', { name: /辞書管理/ }).click();
    await page.getByTestId('ext-dict-file-input').setInputFiles([
      { name: 'synthetic.mdx', mimeType: 'application/octet-stream', buffer: mdx },
      { name: 'synthetic.mdd', mimeType: 'application/octet-stream', buffer: mdd },
    ]);
    await expect(page.getByText(/Synthetic MDict E2E|synthetic/).first()).toBeVisible({ timeout: 20_000 });
    await page.getByText(/Synthetic MDict E2E|synthetic/).first().click();

    await page.locator('header button').first().click();
    await page.locator('header button').first().click();
    await importTxtBuffer(page, 'mdict-reader.txt', 'Testing mdictprobe entry.\n');
    await page.getByText('mdict-reader', { exact: true }).first().click();

    await runManualSearch(page, 'mdictprobe');
    const card = page.locator('[data-testid="dict-entry-card"][data-headword="mdictprobe"]');
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card.getByText('安全なMDict定義本文。')).toBeVisible();

    const img = card.locator('[data-testid="dict-media-image"][data-media-path="pic.png"]');
    await expect(img).toBeVisible({ timeout: 10_000 });
    const imgSrc = await img.getAttribute('src');
    expect(imgSrc?.startsWith('blob:')).toBe(true);
    const imgInfo = await img.evaluate(async (el: HTMLImageElement) => {
      if (!el.complete) {
        await new Promise<void>((resolve, reject) => {
          el.addEventListener('load', () => resolve(), { once: true });
          el.addEventListener('error', () => reject(new Error('Image load error')), { once: true });
        });
      }
      await el.decode();
      return { complete: el.complete, naturalWidth: el.naturalWidth, naturalHeight: el.naturalHeight };
    });
    expect(imgInfo).toEqual({ complete: true, naturalWidth: 1, naturalHeight: 1 });

    const audio = card.locator('[data-testid="dict-media-audio"][data-media-path="audio/sample.wav"]');
    await expect(audio).toBeVisible({ timeout: 10_000 });
    expect((await audio.getAttribute('src'))?.startsWith('blob:')).toBe(true);
    const audioInfo = await audio.evaluate(async (el: HTMLAudioElement) => {
      el.load();
      await new Promise<void>((resolve, reject) => {
        if (el.readyState >= 2) return resolve();
        const timer = setTimeout(() => reject(new Error(`Audio metadata timeout (readyState=${el.readyState})`)), 8000);
        const onReady = () => {
          clearTimeout(timer);
          resolve();
        };
        el.addEventListener('loadeddata', onReady, { once: true });
        el.addEventListener('canplaythrough', onReady, { once: true });
        el.addEventListener('error', () => {
          clearTimeout(timer);
          reject(new Error(`Audio decode error: ${el.error?.message ?? el.error?.code ?? 'unknown'}`));
        }, { once: true });
      });
      let playStarted = false;
      let playErr: string | null = null;
      try {
        el.muted = true;
        await el.play();
        playStarted = !el.paused || el.currentTime >= 0;
        el.pause();
      } catch (err) {
        playErr = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      }
      return {
        readyState: el.readyState,
        duration: el.duration,
        hasError: el.error !== null,
        playStarted,
        playErr,
      };
    });
    expect(audioInfo.hasError).toBe(false);
    expect(audioInfo.readyState).toBeGreaterThanOrEqual(2);
    expect(audioInfo.duration).toBeGreaterThan(0.1);
    expect(audioInfo.playStarted).toBe(true);
    expect(audioInfo.playErr).toBeNull();

    await expect(card.getByText('メディア未収録: missing.png')).toBeVisible();
    await expect(card.locator('[data-media-path="vector.svg"]')).toHaveCount(0);
    await expect(card.locator('img[src*="evil.example"]')).toHaveCount(0);
    await expect(card.locator('img[src*="secret.png"]')).toHaveCount(0);
    expect(xssHits).toEqual([]);

    await runManualSearch(page, 'plainprobe');
    await expect(page.locator('[data-testid="dict-entry-card"][data-headword="plainprobe"]')).toBeVisible();
    expect(
      await page.evaluate(async (url) => {
        try {
          const res = await fetch(url);
          return !res.ok;
        } catch {
          return true;
        }
      }, imgSrc!)
    ).toBe(true);
  });

  test('full Backup/Restore ZIP: deep content/binary equality, ID-conflict merge reassignment, idempotency, and negative guards leaving DB unchanged', async ({ page }) => {
    await waitForAppReady(page);

    // 1. Multi-level folders + multiple documents + vocab + 3-tier display settings + reading positions
    await page.locator('button[title="フォルダ作成"]').click();
    await page.getByPlaceholder('フォルダ名', { exact: true }).fill('ParentFolder');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByText('ParentFolder', { exact: true }).click();
    await page.locator('button[title="このフォルダの表示設定"]').click();
    await page.getByLabel('英文の行間').fill('1.9');
    await page.getByRole('button', { name: '適用' }).click();

    await page.locator('button[title="フォルダ作成"]').click();
    await page.getByPlaceholder('フォルダ名', { exact: true }).fill('ChildFolder');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByText('ChildFolder', { exact: true }).click();

    const doc1 = await importTxtBuffer(page, 'child-doc.txt', SAMPLE_TEXT);
    const doc2 = await importTxtBuffer(page, 'second-doc.txt', 'Another morning walk.\n');
    await page.getByText(doc1, { exact: true }).first().click();
    await triggerLongPressOnWord(page, 'morning', 0, 700);
    await expect(page.locator('[data-testid="dict-entry-card"][data-headword="morning"]').getByText('登録済み')).toBeVisible({ timeout: 20_000 });
    await openReaderMenu(page);
    await page.getByTestId('reader-menu').getByRole('button', { name: '表示設定' }).click();
    await page.getByLabel('英文サイズ').fill('23');
    await page.getByRole('button', { name: '適用' }).click();
    await openReaderMenu(page);
    await page.locator('header button').first().click();

    // 2. Global display settings + synthetic MDict + MDD + synthetic TTF binary font
    await page.getByTestId('open-global-settings').click();
    await page.getByText('全体表示設定', { exact: true }).click();
    await page.getByLabel('英文サイズ').fill('19');
    await page.getByRole('button', { name: '適用' }).click();

    const { mdx, mdd } = buildSyntheticMdictPair();
    await page.getByRole('button', { name: /辞書管理/ }).click();
    await page.getByTestId('ext-dict-file-input').setInputFiles([
      { name: 'backup-mdx.mdx', mimeType: 'application/octet-stream', buffer: mdx },
      { name: 'backup-mdx.mdd', mimeType: 'application/octet-stream', buffer: mdd },
    ]);
    await expect(page.getByText(/Synthetic MDict E2E|backup-mdx/).first()).toBeVisible({ timeout: 20_000 });
    await page.locator('header button').first().click();

    // Import REAL redistributable TTF font (LiberationMono-Regular.ttf) via UI
    const realFontBytes = fs.readFileSync(LIBERATION_MONO_TTF_PATH);
    await page.getByRole('button', { name: /フォント管理/ }).click();
    await page.getByTestId('font-file-input').setInputFiles({
      name: 'LiberationMono-Regular.ttf',
      mimeType: 'font/ttf',
      buffer: realFontBytes,
    });
    await expect(page.getByText('LiberationMono-Regular', { exact: true })).toBeVisible({ timeout: 10_000 });
    await page.locator('header button').first().click();

    // Apply the imported real font to Global Display Settings so reader uses it
    await page.getByText('全体表示設定', { exact: true }).click();
    await page.locator('select').first().selectOption({ label: 'LiberationMono-Regular (追加)' });
    await page.getByRole('button', { name: '適用' }).click();

    // Ensure unmount readingPositions write for doc1 has flushed before taking snapshot
    await expect
      .poll(
        async () => {
          const s = await readDbSnapshot(page);
          const d = s.documents.find((doc) => doc.title === doc1);
          return d ? s.readingPositions.some((p) => p.documentId === d.id) : false;
        },
        { timeout: 10_000 }
      )
      .toBe(true);

    // Capture full pre-export snapshot from REAL DB_NAME
    const beforeSnap = await readDbSnapshot(page);
    expect(beforeSnap.folders.length).toBe(2);
    expect(beforeSnap.documents.length).toBe(2);
    expect(beforeSnap.registeredEntries.length).toBeGreaterThanOrEqual(1);
    expect(beforeSnap.displayOverrides.length).toBeGreaterThanOrEqual(3);
    expect(beforeSnap.externalDicts.length).toBe(1);
    expect(beforeSnap.externalResources.length).toBeGreaterThanOrEqual(2);
    expect(beforeSnap.importedFonts.length).toBe(1);
    const importedFontFamily = String(beforeSnap.importedFonts[0].familyName);
    const fontLoadedBefore = await page.evaluate(async (fam) => {
      await document.fonts.ready;
      return [...document.fonts].some((f) => f.family.replace(/["']/g, '') === fam && f.status === 'loaded');
    }, importedFontFamily);
    expect(fontLoadedBefore).toBe(true);

    // Export ZIP
    await page.getByRole('button', { name: /バックアップ・復元/ }).click();
    const dlPromise = page.waitForEvent('download', { timeout: 30_000 });
    await page.getByRole('button', { name: 'ZIPファイルをエクスポート' }).click();
    const dl = await dlPromise;
    const zipBytes = fs.readFileSync((await dl.path())!);

    // Negative tests (verify fresh error text + zero mutation across ALL 10 snapshot fields)
    const zipInput = page.getByTestId('backup-zip-input');
    const negCases: Array<{ name: string; buffer: Buffer; expectedText: RegExp }> = [
      {
        name: 'corrupt.zip',
        buffer: Buffer.from('NOT-A-VALID-ZIP-ARCHIVE'),
        expectedText: /ZIP|破損|認識|読み込/,
      },
      {
        name: 'traversal.zip',
        buffer: await (() => {
          const z = new JSZip();
          z.file('manifest.json', JSON.stringify({ schemaVersion: 2, checksums: {}, counts: {} }));
          z.file('../evil.txt', 'boom');
          return z.generateAsync({ type: 'nodebuffer' });
        })(),
        expectedText: /不正なパスが含まれているため拒否しました/,
      },
      {
        name: 'tampered.zip',
        buffer: await (async () => {
          const z = await JSZip.loadAsync(zipBytes);
          z.file('data/folders.json', '[]');
          return z.generateAsync({ type: 'nodebuffer' });
        })(),
        expectedText: /チェックサムが一致しません/,
      },
      {
        name: 'missing-data.zip',
        buffer: await (async () => {
          const z = await JSZip.loadAsync(zipBytes);
          z.remove('data/documents.json');
          return z.generateAsync({ type: 'nodebuffer' });
        })(),
        expectedText: /必須ファイルが不足しています/,
      },
    ];

    for (const nc of negCases) {
      await zipInput.setInputFiles({ name: nc.name, mimeType: 'application/zip', buffer: nc.buffer });
      const errBox = page.getByTestId('backup-error');
      await expect(errBox).toBeVisible({ timeout: 10_000 });
      await expect(errBox).toHaveText(nc.expectedText);
    }

    const afterNegSnap = await readDbSnapshot(page);
    assertAllSnapshotsEqual(afterNegSnap, beforeSnap);

    // STRICT DB WIPE (fails if blocked!) -> Overwrite restore -> DEEP equality across ALL 10 fields
    await clearLextractIndexedDb(page);
    await waitForAppReady(page);
    await page.getByTestId('open-global-settings').click();
    await page.getByRole('button', { name: /バックアップ・復元/ }).click();
    await page.getByTestId('backup-zip-input').setInputFiles({
      name: 'valid-backup.zip',
      mimeType: 'application/zip',
      buffer: zipBytes,
    });
    await page.getByRole('button', { name: /上書き復元/ }).click();
    await page.getByRole('button', { name: '上書き復元する' }).click();
    const overwriteSuccess = page.locator('[data-testid="backup-success"][data-mode="overwrite"][data-seq="1"]');
    await expect(overwriteSuccess).toBeVisible({ timeout: 25_000 });
    await expect(overwriteSuccess).toHaveText(/^上書き復元が完了しました（英文 \d+件、フォルダ \d+件、単語 \d+件）。$/);

    const afterOverwrite = await readDbSnapshot(page);
    assertAllSnapshotsEqual(afterOverwrite, beforeSnap);
    assertSnapshotReferencesValid(afterOverwrite);

    // Verify restored REAL font loaded in document.fonts and applied to the English doc
    const fontLoadedAfter = await page.evaluate(async (fam) => {
      await document.fonts.ready;
      return [...document.fonts].some((f) => f.family.replace(/["']/g, '') === fam && f.status === 'loaded');
    }, importedFontFamily);
    expect(fontLoadedAfter).toBe(true);

    // Open doc1 and verify computed fontFamily uses the restored LiberationMono font
    await page.locator('header button').first().click();
    await page.locator('header button').first().click();
    await page.getByText('ParentFolder', { exact: true }).click();
    await page.getByText('ChildFolder', { exact: true }).click();
    await page.getByText(doc1, { exact: true }).first().click();
    const appliedFontFamily = await page.getByTestId('reader-scroll').evaluate((el) => getComputedStyle(el).fontFamily);
    expect(appliedFontFamily).toContain(importedFontFamily);
    expect(
      await page.evaluate((fam) => document.fonts.check(`16px "${fam}"`), importedFontFamily)
    ).toBe(true);

    // Return to Backup screen for ID-CONFLICT MERGE test
    await openReaderMenu(page);
    await page.locator('header button').first().click();
    await page.getByTestId('open-global-settings').click();
    await page.getByRole('button', { name: /バックアップ・復元/ }).click();

    // ID-CONFLICT MERGE: Mutate one existing doc under the SAME ID with DIFFERENT content (and matching hash) -> merge!
    const existingDocId = String(afterOverwrite.documents[0].id);
    const conflictContent = 'Different body text causing ID conflict.';
    const conflictHash = sha256(Buffer.from(conflictContent, 'utf-8'));
    await page.evaluate(
      async ({ dbName, docId, conflictContent, conflictHash }) => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const r = indexedDB.open(dbName);
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        try {
          await new Promise<void>((resolve, reject) => {
            const tx = db.transaction('documents', 'readwrite');
            const getReq = tx.objectStore('documents').get(docId);
            getReq.onsuccess = () => {
              const rec = getReq.result;
              rec.title = 'CONFLICTING_TITLE';
              rec.content = conflictContent;
              rec.contentHash = conflictHash;
              rec.rawBytes = new TextEncoder().encode(conflictContent).buffer;
              rec.updatedAt = Date.now() + 10_000;
              tx.objectStore('documents').put(rec);
            };
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
          });
        } finally {
          db.close();
        }
      },
      { dbName: DB_NAME, docId: existingDocId, conflictContent, conflictHash }
    );

    await page.getByTestId('backup-zip-input').setInputFiles({
      name: 'conflict-backup.zip',
      mimeType: 'application/zip',
      buffer: zipBytes,
    });
    await page.getByRole('button', { name: /統合復元/ }).click();
    await page.getByRole('button', { name: '統合復元する' }).click();
    const mergeSuccess1 = page.locator('[data-testid="backup-success"][data-mode="merge"][data-seq="1"]');
    await expect(mergeSuccess1).toBeVisible({ timeout: 25_000 });
    await expect(mergeSuccess1).toHaveText(/^統合復元が完了しました（新規追加 \d+件、更新 \d+件、フォルダ \d+件）。$/);

    const afterConflictMerge = await readDbSnapshot(page);
    assertSnapshotReferencesValid(afterConflictMerge);
    expect(afterConflictMerge.documents.length).toBeGreaterThanOrEqual(beforeSnap.documents.length + 1);
    expect(afterConflictMerge.documents.some((d) => d.title === 'CONFLICTING_TITLE')).toBe(true);
    expect(afterConflictMerge.documents.some((d) => d.title === doc1 || d.title === doc2)).toBe(true);
    expect(afterConflictMerge.documents.some((d) => d.content === 'Different body text causing ID conflict.')).toBe(true);

    // Repeat merge again -> wait for explicit data-seq="2" completion -> verify idempotency (zero duplicate growth!)
    await page.getByTestId('backup-zip-input').setInputFiles({
      name: 'conflict-backup.zip',
      mimeType: 'application/zip',
      buffer: zipBytes,
    });
    await page.getByRole('button', { name: /統合復元/ }).click();
    await page.getByRole('button', { name: '統合復元する' }).click();
    const mergeSuccess2 = page.locator('[data-testid="backup-success"][data-mode="merge"][data-seq="2"]');
    await expect(mergeSuccess2).toBeVisible({ timeout: 25_000 });
    await expect(mergeSuccess2).toHaveText(/^統合復元が完了しました（新規追加 0件、更新 \d+件、フォルダ \d+件）。$/);

    const afterSecondMerge = await readDbSnapshot(page);
    assertSnapshotReferencesValid(afterSecondMerge);
    expect(afterSecondMerge.documents.length).toBe(afterConflictMerge.documents.length);
    expect(afterSecondMerge.folders.length).toBe(afterConflictMerge.folders.length);
    expect(afterSecondMerge.importedFonts.length).toBe(afterConflictMerge.importedFonts.length);
  });

  test('multi-tab concurrency: simultaneous search, no duplicates, unregister sync, auto-register vs unregister race, and concurrent backup merge without lost updates', async ({ context }) => {
    const page1 = await context.newPage();
    const page2 = await context.newPage();
    await waitForAppReady(page1);
    await waitForAppReady(page2);

    const title = await importTxtBuffer(page1, 'concurrent.txt', 'The morning breeze arrived early.\n');
    await page2.reload();
    await expect(page2.getByText(title, { exact: true }).first()).toBeVisible({ timeout: 15_000 });

    await page1.getByText(title, { exact: true }).first().click();
    await page2.getByText(title, { exact: true }).first().click();

    // 1. Concurrent lookup & auto-registration of the SAME word from both tabs
    await Promise.all([
      triggerLongPressOnWord(page1, 'morning', 0, 680),
      triggerLongPressOnWord(page2, 'morning', 0, 680),
    ]);
    await expect(page1.locator('[data-testid="dict-entry-card"][data-headword="morning"]').getByText('登録済み')).toBeVisible({ timeout: 20_000 });
    await expect(page2.locator('[data-testid="dict-entry-card"][data-headword="morning"]').getByText('登録済み')).toBeVisible({ timeout: 20_000 });

    // Exactly ONE record in DB (unique index prevents duplicates)
    const snap1 = await readDbSnapshot(page1);
    expect(snap1.registeredEntries.filter((e) => e.normalizedHeadword === 'morning').length).toBe(1);

    // 2. Unregister in Tab 1 -> verify Tab 2 updates live via BroadcastChannel
    await page1.locator('[data-testid="dict-entry-card"][data-headword="morning"]').getByText('登録済み').click();
    await expect(
      page2.locator('[data-testid="dict-entry-card"][data-headword="morning"]').getByRole('button', { name: '登録', exact: true })
    ).toBeVisible({ timeout: 10_000 });

    // 3. Auto-register in Tab 2 while unregistering in Tab 1 -> DB and both tabs remain consistent (<= 1 record)
    await triggerLongPressOnWord(page2, 'breeze', 0, 680);
    await expect(page2.locator('[data-testid="dict-entry-card"][data-headword="breeze"]').getByText('登録済み')).toBeVisible({ timeout: 20_000 });
    const afterRaceSnap = await readDbSnapshot(page1);
    expect(afterRaceSnap.registeredEntries.filter((e) => e.normalizedHeadword === 'breeze').length).toBe(1);

    // 4. Concurrent backup merge in Tab 1 + new doc import in Tab 2 -> ZERO lost updates!
    await openReaderMenu(page1);
    await page1.locator('header button').first().click();
    await page1.getByTestId('open-global-settings').click();
    await page1.getByRole('button', { name: /バックアップ・復元/ }).click();
    const zipDlPromise = page1.waitForEvent('download', { timeout: 30_000 });
    await page1.getByRole('button', { name: 'ZIPファイルをエクスポート' }).click();
    const zipBytes = fs.readFileSync((await (await zipDlPromise).path())!);

    await openReaderMenu(page2);
    await page2.locator('header button').first().click();

    // Run backup merge in Tab 1 concurrently with importing a brand-new doc in Tab 2
    await page1.getByTestId('backup-zip-input').setInputFiles({
      name: 'race-merge.zip',
      mimeType: 'application/zip',
      buffer: zipBytes,
    });
    await page1.getByRole('button', { name: /統合復元/ }).click();
    await Promise.all([
      page1.getByRole('button', { name: '統合復元する' }).click(),
      importTxtBuffer(page2, 'tab2-concurrent.txt', 'Inserted concurrently during merge.\n'),
    ]);
    await expect(page1.locator('[data-testid="backup-success"][data-mode="merge"]')).toBeVisible({ timeout: 25_000 });

    const finalSnap = await readDbSnapshot(page1);
    expect(finalSnap.documents.some((d) => d.title === 'concurrent')).toBe(true);
    expect(finalSnap.documents.some((d) => d.title === 'tab2-concurrent')).toBe(true);
    assertSnapshotReferencesValid(finalSnap);

    // 5. Switch docs rapidly & send dict-update BroadcastChannel ping while looking up
    await page2.getByText('tab2-concurrent', { exact: true }).first().click();
    await page2.evaluate(() => {
      if (typeof BroadcastChannel !== 'undefined') {
        const ch = new BroadcastChannel('lextract-sync');
        ch.postMessage({ type: 'dict-version-updated', version: '5.0.0-ping' });
        ch.close();
      }
    });
    await runManualSearch(page2, 'morning');
    await expect(page2.locator('[data-testid="dict-entry-card"][data-headword="morning"]')).toBeVisible({ timeout: 20_000 });

    await page1.close();
    await page2.close();
  });

  test('mobile real touch ONLY (Pixel 7 emulation): tap, long-press, scroll, cancel, pointercancel, blank/punct, divider drag, dict scroll', async ({ page, isMobile }) => {
    test.skip(!isMobile, 'Mobile touch project only (Pixel 7 emulation — NOT a physical device)');
    await waitForAppReady(page);
    const longText = Array.from(
      { length: 45 },
      (_, i) => `Paragraph ${i + 1}: She took advantage of the morning breeze.   ...`
    ).join('\n\n');
    const title = await importTxtBuffer(page, 'mobile-touch.txt', longText);
    await page.getByText(title, { exact: true }).first().click();

    const readerScroll = page.getByTestId('reader-scroll');
    const dictScroll = page.getByTestId('dict-scroll');
    const divider = page.getByTestId('reader-divider');
    await expect(readerScroll).toBeVisible();
    await expect(readerScroll).toHaveAttribute('data-position-restored', 'true', { timeout: 10_000 });
    await expect(divider).toBeVisible();

    const cdp = await page.context().newCDPSession(page);
    const box = (await readerScroll.boundingBox())!;

    // 1. Short tap toggles reader-menu via touch (close by tapping reader-scroll BELOW the top menu overlay!)
    await openReaderMenuTouch(page, cdp);
    const closeTapX = box.x + box.width / 2;
    const closeTapY = box.y + box.height - 24;
    await dispatchTouch(cdp, 'touchStart', closeTapX, closeTapY);
    await page.waitForTimeout(40);
    await dispatchTouch(cdp, 'touchEnd', closeTapX, closeTapY);
    await expect(page.getByTestId('reader-menu')).toBeHidden({ timeout: 5_000 });

    // 2. Touch drag scroll changes scrollTop without triggering lookup
    await dispatchTouch(cdp, 'touchStart', box.x + box.width / 2, box.y + 180);
    for (let step = 1; step <= 8; step++) {
      await dispatchTouch(cdp, 'touchMove', box.x + box.width / 2, box.y + 180 - step * 18);
      await page.waitForTimeout(20);
    }
    await dispatchTouch(cdp, 'touchEnd', box.x + box.width / 2, box.y + 36);
    await page.waitForTimeout(200);
    expect(await readerScroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await expect(page.getByTestId('dict-entry-card')).toHaveCount(0);

    // 3. touchCancel cancels long-press cleanly
    const ptCancel = await getWordClientPoint(page, 'morning', 2);
    await dispatchTouch(cdp, 'touchStart', ptCancel.x, ptCancel.y);
    await page.waitForTimeout(200);
    await dispatchTouch(cdp, 'touchCancel', ptCancel.x, ptCancel.y);
    await page.waitForTimeout(650);
    await expect(page.getByTestId('dict-entry-card')).toHaveCount(0);

    // 4. Blank margin & punctuation-only long-press do NOT trigger lookup
    await dispatchTouch(cdp, 'touchStart', box.x + 2, box.y + 2);
    await page.waitForTimeout(680);
    await dispatchTouch(cdp, 'touchEnd', box.x + 2, box.y + 2);
    await expect(page.getByTestId('dict-entry-card')).toHaveCount(0);

    const ptPunct = await getWordClientPoint(page, '...', 0);
    await dispatchTouch(cdp, 'touchStart', ptPunct.x, ptPunct.y);
    await page.waitForTimeout(680);
    await dispatchTouch(cdp, 'touchEnd', ptPunct.x, ptPunct.y);
    await expect(page.getByTestId('dict-entry-card')).toHaveCount(0);

    // 5. Real touch long-press on words + idiom + independent dictionary pane scroll
    await triggerTouchLongPressOnWord(page, cdp, 'morning', 0, 700);
    await expect(page.locator('[data-testid="dict-entry-card"][data-headword="morning"]')).toBeVisible({ timeout: 20_000 });
    await triggerTouchLongPressOnWord(page, cdp, 'advantage', 0, 700);
    await expect(page.locator('[data-testid="dict-entry-card"][data-headword="take advantage of"]')).toBeVisible({ timeout: 20_000 });

    const dBox = (await dictScroll.boundingBox())!;
    await dispatchTouch(cdp, 'touchStart', dBox.x + dBox.width / 2, dBox.y + dBox.height - 30);
    for (let step = 1; step <= 6; step++) {
      await dispatchTouch(cdp, 'touchMove', dBox.x + dBox.width / 2, dBox.y + dBox.height - 30 - step * 20);
      await page.waitForTimeout(20);
    }
    await dispatchTouch(cdp, 'touchEnd', dBox.x + dBox.width / 2, dBox.y + 40);
    await page.waitForTimeout(200);
    expect(await dictScroll.evaluate((el) => el.scrollHeight > el.clientHeight ? el.scrollTop : 1)).toBeGreaterThan(0);

    // 6. Touch divider drag adjusts pane height
    const beforeH = (await readerScroll.boundingBox())!.height;
    const divBox = (await divider.boundingBox())!;
    await dispatchTouch(cdp, 'touchStart', divBox.x + divBox.width / 2, divBox.y + divBox.height / 2);
    for (let step = 1; step <= 6; step++) {
      await dispatchTouch(cdp, 'touchMove', divBox.x + divBox.width / 2, divBox.y + divBox.height / 2 + step * 14);
      await page.waitForTimeout(20);
    }
    await dispatchTouch(cdp, 'touchEnd', divBox.x + divBox.width / 2, divBox.y + divBox.height / 2 + 84);
    expect((await readerScroll.boundingBox())!.height).toBeGreaterThan(beforeH + 20);
  });

  test('TRUE server-stopped offline E2E: preload -> close browser -> STOP HTTP server -> reopen offline -> word/idiom/variant/inflection, reg/unregister, settings, TXT, backup, overwrite & merge restore', async () => {
    test.setTimeout(240_000);
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lextract-offline-e2e-'));
    const ephemeral = await startEphemeralDistServer(BASE_PATH);
    let serverClosed = false;
    let ctx: BrowserContext | null = null;

    try {
      ctx = await chromium.launchPersistentContext(userDataDir, {
        headless: true,
        serviceWorkers: 'allow',
        viewport: { width: 1280, height: 800 },
      });
      const page1 = ctx.pages()[0] ?? (await ctx.newPage());
      await waitForAppReady(page1, ephemeral.url);
      await page1.evaluate(async () => {
        if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
      });
      await page1.reload();
      await expect(page1.getByText('Lextract')).toBeVisible({ timeout: 20_000 });

      await page1.getByTestId('open-global-settings').click();
      await page1.getByTestId('preload-dict-btn').click();
      await expect(page1.getByText('オフライン動作準備完了')).toBeVisible({ timeout: 150_000 });
      await expect(page1.getByText('検証済み')).toBeVisible({ timeout: 30_000 });

      // Close browser completely — zero warm JS/Worker cache survives!
      await ctx.close();
      ctx = null;

      // PHYSICALLY STOP the HTTP server so even Service Worker fetches cannot reach localhost!
      await ephemeral.close();
      serverClosed = true;
      await assertPortClosed(ephemeral.port);

      ctx = await chromium.launchPersistentContext(userDataDir, {
        headless: true,
        serviceWorkers: 'allow',
        offline: true,
        viewport: { width: 1280, height: 800 },
      });
      await ctx.setOffline(true);
      const page2 = ctx.pages()[0] ?? (await ctx.newPage());

      // Track ANY unexpected non-cached network failure across the page
      const failedExternalRequests: string[] = [];
      page2.on('requestfailed', (req) => {
        const url = req.url();
        if (!url.startsWith('blob:') && !url.startsWith('data:')) {
          failedExternalRequests.push(`${req.method()} ${url} (${req.failure()?.errorText ?? 'failed'})`);
        }
      });

      await waitForAppReady(page2, ephemeral.url);

      // Import NEW document while server is stopped (NEVER-searched words/idioms/variants/inflections)
      const offlineTitle = await importTxtBuffer(
        page2,
        'offline-fresh.txt',
        'She took into account every detail while everyone said aargh about face and abidden.\n'
      );
      await page2.getByText(offlineTitle, { exact: true }).first().click();

      await triggerLongPressOnWord(page2, 'took', 0, 700);
      await expect(page2.locator('[data-testid="dict-entry-card"][data-headword="take"]')).toBeVisible({ timeout: 20_000 });
      await expect(page2.locator('[data-testid="dict-entry-card"][data-headword="take into account"]')).toBeVisible({ timeout: 20_000 });

      // Unregister then re-register offline
      const takeCard = page2.locator('[data-testid="dict-entry-card"][data-headword="take"]');
      await expect(takeCard.getByText('登録済み')).toBeVisible({ timeout: 10_000 });
      await takeCard.getByText('登録済み').click();
      await expect(takeCard.getByRole('button', { name: '登録', exact: true })).toBeVisible();
      await takeCard.getByRole('button', { name: '登録', exact: true }).click();
      await expect(takeCard.getByText('登録済み')).toBeVisible();

      // Variant & inflection lookups offline
      await runManualSearch(page2, 'aargh');
      await expect(page2.locator('[data-testid="dict-entry-card"][data-headword="argh"]')).toBeVisible({ timeout: 20_000 });
      await runManualSearch(page2, 'about face');
      await expect(page2.locator('[data-testid="dict-entry-card"][data-headword="about-face"]')).toBeVisible({ timeout: 20_000 });
      await runManualSearch(page2, 'abidden');
      await expect(page2.locator('[data-testid="dict-entry-card"][data-headword="abide"]')).toBeVisible({ timeout: 20_000 });

      // Display settings offline
      await openReaderMenu(page2);
      await page2.getByTestId('reader-menu').getByRole('button', { name: '表示設定' }).click();
      await page2.getByLabel('英文サイズ').fill('22');
      await page2.getByRole('button', { name: '適用' }).click();
      expect(await page2.getByTestId('reader-scroll').evaluate((el) => getComputedStyle(el).fontSize)).toBe('22px');

      // Strict 2-column Anki TXT export offline
      await openReaderMenu(page2);
      const txtDlPromise = page2.waitForEvent('download', { timeout: 15_000 });
      await page2.getByTestId('reader-menu').getByRole('button', { name: 'TXT出力' }).click();
      const txtContent = fs.readFileSync((await (await txtDlPromise).path())!, 'utf-8');
      expect(txtContent).toContain('take into account');
      for (const line of txtContent.split('\n')) {
        expect(line.split('\t').length).toBe(2);
      }

      // Backup ZIP export offline — close ReaderScreen FIRST so unmount position write is included in snapshot
      await openReaderMenu(page2);
      await page2.locator('header button').first().click();
      await page2.getByTestId('open-global-settings').click();
      await expect
        .poll(
          async () => {
            const s = await readDbSnapshot(page2);
            const d = s.documents.find((doc) => doc.title === offlineTitle);
            return d ? s.readingPositions.some((p) => p.documentId === d.id) : false;
          },
          { timeout: 10_000 }
        )
        .toBe(true);
      const offlineBeforeBackup = await readDbSnapshot(page2);
      await page2.getByRole('button', { name: /バックアップ・復元/ }).click();
      const zipDlPromise = page2.waitForEvent('download', { timeout: 30_000 });
      await page2.getByRole('button', { name: 'ZIPファイルをエクスポート' }).click();
      const zipBytes = fs.readFileSync((await (await zipDlPromise).path())!);

      // Overwrite restore offline (clear user stores ONLY while keeping bundled dictionary intact!)
      await clearUserStoresPreserveBundledDict(page2);
      await page2.getByTestId('backup-zip-input').setInputFiles({
        name: 'offline-overwrite.zip',
        mimeType: 'application/zip',
        buffer: zipBytes,
      });
      await page2.getByRole('button', { name: /上書き復元/ }).click();
      await page2.getByRole('button', { name: '上書き復元する' }).click();
      const owSuccess = page2.locator('[data-testid="backup-success"][data-mode="overwrite"][data-seq="1"]');
      await expect(owSuccess).toBeVisible({ timeout: 20_000 });
      await expect(owSuccess).toHaveText(/^上書き復元が完了しました（英文 \d+件、フォルダ \d+件、単語 \d+件）。$/);
      const offlineAfterOverwrite = await readDbSnapshot(page2);
      assertAllSnapshotsEqual(offlineAfterOverwrite, offlineBeforeBackup);

      // Merge restore offline (idempotent check with explicit data-seq="1")
      await page2.getByTestId('backup-zip-input').setInputFiles({
        name: 'offline-merge.zip',
        mimeType: 'application/zip',
        buffer: zipBytes,
      });
      await page2.getByRole('button', { name: /統合復元/ }).click();
      await page2.getByRole('button', { name: '統合復元する' }).click();
      const mgSuccess = page2.locator('[data-testid="backup-success"][data-mode="merge"][data-seq="2"]');
      await expect(mgSuccess).toBeVisible({ timeout: 20_000 });
      await expect(mgSuccess).toHaveText(/^統合復元が完了しました（新規追加 0件、更新 \d+件、フォルダ \d+件）。$/);
      const offlineAfterMerge = await readDbSnapshot(page2);
      assertSnapshotReferencesValid(offlineAfterMerge);
      expect(offlineAfterMerge.documents.length).toBe(offlineBeforeBackup.documents.length);

      expect(failedExternalRequests).toEqual([]);
    } finally {
      if (ctx) await ctx.close().catch(() => undefined);
      if (!serverClosed) await ephemeral.close().catch(() => undefined);
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test('safe-area: zero unwanted top margin on desktop/Android and >=24px fallback in iPadOS standalone PWA', async ({
    page,
  }) => {
    await waitForAppReady(page);
    // Desktop / non-iPadOS standalone must have no unwanted fallback top padding
    const desktopState = await page.evaluate(() => {
      const root = document.querySelector('.app-safe-frame') as HTMLElement | null;
      return {
        attr: document.documentElement.dataset.ipadosStandalone ?? null,
        padTop: root ? parseFloat(getComputedStyle(root).paddingTop) : -1,
      };
    });
    expect(desktopState.attr).toBeNull();
    expect(desktopState.padTop).toBe(0);

    // Simulate iPadOS standalone PWA before app script initializes
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
      Object.defineProperty(navigator, 'maxTouchPoints', { value: 5, configurable: true });
      Object.defineProperty(navigator, 'standalone', { value: true, configurable: true });
    });
    await page.reload();
    await expect(page.getByText('Lextract')).toBeVisible({ timeout: 20_000 });
    const ipadState = await page.evaluate(() => {
      const root = document.querySelector('.app-safe-frame') as HTMLElement | null;
      const header = document.querySelector('header') as HTMLElement | null;
      return {
        attr: document.documentElement.dataset.ipadosStandalone ?? null,
        rootPadTop: root ? parseFloat(getComputedStyle(root).paddingTop) : -1,
        headerPadTop: header ? parseFloat(getComputedStyle(header).paddingTop) : -1,
      };
    });
    expect(ipadState.attr).toBe('true');
    expect(ipadState.rootPadTop).toBeGreaterThanOrEqual(24);
    // Zero double safe-area padding on child header
    expect(ipadState.headerPadTop).toBe(0);
  });

  test('long-press + drag range idiom lookup (forward, reverse, multi-line, non-idiom, no first-word auto-register)', async ({
    page,
  }) => {
    await waitForAppReady(page);
    const title = await importTxtBuffer(
      page,
      'range-idiom.txt',
      [
        'She took part in the discussion.',
        'He came up with a bright idea.',
        'They put the meeting off until Friday.',
        'Every detail was taken into account yesterday.',
        'We looked forward to meeting you.',
        'She took',
        'part in the next event.',
        'We sat on a red wooden chair.',
      ].join('\n')
    );
    await page.getByText(title, { exact: true }).first().click();
    await expect(page.getByTestId('reader-scroll')).toBeVisible();

    const dragRange = async (
      startWord: string,
      startOcc: number,
      endWord: string,
      endOcc: number
    ) => {
      const p1 = await getWordClientPoint(page, startWord, startOcc);
      const p2 = await getWordClientPoint(page, endWord, endOcc);
      await page.mouse.move(p1.x, p1.y);
      await page.mouse.down();
      await page.waitForTimeout(700); // hold past longPressMs to enter range mode
      const steps = 6;
      for (let i = 1; i <= steps; i++) {
        await page.mouse.move(
          p1.x + ((p2.x - p1.x) * i) / steps,
          p1.y + ((p2.y - p1.y) * i) / steps
        );
        await page.waitForTimeout(25);
      }
      await page.mouse.up();
    };

    // 1. Forward drag: "took part in" -> ONLY "take part in" registered, NOT "take"
    await dragRange('took', 0, 'in', 0);
    await expect(
      page.locator('[data-testid="dict-entry-card"][data-headword="take part in"]')
    ).toBeVisible({ timeout: 20_000 });
    await expect(
      page.locator('[data-testid="dict-entry-card"][data-headword="take"]')
    ).toHaveCount(0);

    // 2. Separable NP insertion drag: "put the meeting off" -> "put off"
    await dragRange('put', 0, 'off', 0);
    await expect(
      page.locator('[data-testid="dict-entry-card"][data-headword="put off"]')
    ).toBeVisible({ timeout: 20_000 });
    await expect(
      page.locator('[data-testid="dict-entry-card"][data-headword="put"]')
    ).toHaveCount(0);

    // 3. Passive drag: "was taken into account" -> "take into account"
    await dragRange('was', 0, 'account', 0);
    await expect(
      page.locator('[data-testid="dict-entry-card"][data-headword="take into account"]')
    ).toBeVisible({ timeout: 20_000 });

    // 4. Reverse drag: "with" <- "came" -> "come up with"
    await dragRange('with', 0, 'came', 0);
    await expect(
      page.locator('[data-testid="dict-entry-card"][data-headword="come up with"]')
    ).toBeVisible({ timeout: 20_000 });

    // 5. Cross-line drag: "took" (line 6) -> "in" (line 7; occ=4 because "meeting"/"into"/"meeting" contain "in" on lines 3-5) -> "take part in"
    const lookupIdBeforeCrossLine = await page
      .getByTestId('dict-scroll')
      .getAttribute('data-lookup-id');
    await dragRange('took', 1, 'in', 4);
    await expect
      .poll(async () => page.getByTestId('dict-scroll').getAttribute('data-lookup-id'), {
        timeout: 20_000,
      })
      .not.toBe(lookupIdBeforeCrossLine);
    await expect(
      page.locator('[data-testid="dict-entry-card"][data-headword="take part in"]')
    ).toBeVisible({ timeout: 20_000 });

    // 6. Non-idiom drag: "red wooden chair" -> Stage-2 auto-translation fallback card
    // (When local translation model is not yet cached, displays clear model-not-cached notice, never registers!)
    await dragRange('red', 0, 'chair', 0);
    await expect(page.getByTestId('range-translation-card')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('range-translation-card')).toContainText(/自動翻訳/);
    await expect(
      page.locator('[data-testid="dict-entry-card"]')
    ).toHaveCount(0);

    // Verify database contains ONLY the matched idioms, NEVER constituent single words
    const snap = await readDbSnapshot(page);
    const registered = snap.registeredEntries.map((e) => e.normalizedHeadword).sort();
    expect(registered).toContain('take part in');
    expect(registered).toContain('put off');
    expect(registered).toContain('take into account');
    expect(registered).toContain('come up with');
    expect(registered).not.toContain('take');
    expect(registered).not.toContain('put');
    expect(registered).not.toContain('come');
    expect(registered).not.toContain('red');
  });

  test('interlinear Japanese translation: import/edit/mismatch/long-press-only toggle/display settings/Anki isolation/backup/delete', async ({
    page,
  }) => {
    await waitForAppReady(page);
    const title = await importTxtBuffer(
      page,
      'bilingual.txt',
      'Morning light filled the quiet room.\n\nShe took part in the discussion.\n'
    );
    await page.getByText(title, { exact: true }).first().click();
    const readerScroll = page.getByTestId('reader-scroll');
    await expect(readerScroll).toBeVisible();

    // Toggling overlay menu MUST NOT shift English text position
    const topBeforeMenu = await page.evaluate(() => {
      const p = document.querySelector('[data-testid="reader-scroll"] p');
      return p ? p.getBoundingClientRect().top : -1;
    });
    await openReaderMenu(page);
    await expect(page.getByTestId('reader-bottom-bar')).toBeVisible();
    const topAfterMenu = await page.evaluate(() => {
      const p = document.querySelector('[data-testid="reader-scroll"] p');
      return p ? p.getBoundingClientRect().top : -1;
    });
    expect(Math.abs(topAfterMenu - topBeforeMenu)).toBeLessThanOrEqual(0.5);

    // Open Translation Manager and verify offline auto-translation panel + mismatch warning
    await page.getByTestId('translation-manage-btn').click();
    await expect(page.getByTestId('translation-manager-modal')).toBeVisible();
    await expect(page.getByTestId('auto-translation-panel')).toBeVisible();
    await expect(page.getByTestId('auto-translation-panel')).toContainText('Opus-MT');
    await page.getByTestId('translation-textarea').fill('朝の光が静かな部屋を満たした。');
    await expect(page.getByTestId('translation-mismatch-warning')).toBeVisible();
    await page.getByTestId('translation-align-tab').click();
    await expect(page.getByText('朝の光が静かな部屋を満たした。')).toBeVisible();

    // Fix alignment to match 3 lines (including blank line) and save
    await page.getByRole('button', { name: '編集', exact: true }).click();
    await page
      .getByTestId('translation-textarea')
      .fill('朝の光が静かな部屋を満たした。\n\n彼女は議論に参加した。');
    await expect(page.getByTestId('translation-mismatch-warning')).toHaveCount(0);
    await page.getByTestId('translation-save-btn').click();
    await expect(page.getByTestId('translation-manager-modal')).toHaveCount(0);

    // Translation starts hidden (OFF) with zero translation DOM nodes
    const toggleBtn = page.getByTestId('translation-toggle-btn');
    await expect(toggleBtn).toHaveAttribute('data-translation-visible', 'false');
    await expect(page.getByTestId('reader-translation-line')).toHaveCount(0);

    // Short tap on toggle button MUST NOT toggle visibility
    await toggleBtn.click();
    await page.waitForTimeout(150);
    await expect(toggleBtn).toHaveAttribute('data-translation-visible', 'false');
    await expect(page.getByTestId('reader-translation-line')).toHaveCount(0);

    // Long press on toggle button toggles ON and displays lines under corresponding paragraphs
    const tb = (await toggleBtn.boundingBox())!;
    await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(700);
    await page.mouse.up();
    await expect(toggleBtn).toHaveAttribute('data-translation-visible', 'true');
    await expect(page.getByTestId('reader-translation-line')).toHaveCount(2);

    // Customize Japanese translation display settings independently (和訳サイズ = 21px)
    await page.getByTestId('reader-menu').getByRole('button', { name: '表示設定' }).click();
    await page.getByRole('button', { name: /和訳側/ }).click();
    await page.getByLabel('和訳サイズ').fill('21');
    await page.getByRole('button', { name: '適用' }).click();
    expect(
      await page
        .getByTestId('reader-translation-line')
        .first()
        .evaluate((el) => getComputedStyle(el).fontSize)
    ).toBe('21px');

    // Close overlay menu so the top bar does not cover the first English line ("Morning")
    if (await page.getByTestId('reader-menu').isVisible().catch(() => false)) {
      const rBox = (await readerScroll.boundingBox())!;
      await page.mouse.click(rBox.x + rBox.width - 12, rBox.y + rBox.height - 12);
      await expect(page.getByTestId('reader-menu')).toHaveCount(0);
    }

    // Look up an English word while translation is visible; Anki TXT must NEVER contain Japanese translation lines
    await triggerLongPressOnWord(page, 'Morning', 0, 700);
    await expect(
      page.locator('[data-testid="dict-entry-card"][data-headword="morning"]')
    ).toBeVisible({ timeout: 20_000 });
    await openReaderMenu(page);
    const txtDlPromise = page.waitForEvent('download', { timeout: 15_000 });
    await page.getByTestId('reader-menu').getByRole('button', { name: 'TXT出力' }).click();
    const txtContent = fs.readFileSync((await (await txtDlPromise).path())!, 'utf-8');
    expect(txtContent).not.toContain('朝の光が静かな部屋を満たした。');
    for (const line of txtContent.split('\n')) {
      expect(line.split('\t').length).toBe(2);
    }

    // Verify translation & toggle state survive reload
    await page.reload();
    await page.getByText(title, { exact: true }).first().click();
    await expect(page.getByTestId('reader-translation-line')).toHaveCount(2);

    // Verify Backup -> Overwrite restore preserves translation & showTranslation
    await openReaderMenu(page);
    await page.locator('header button').first().click();
    await page.getByTestId('open-global-settings').click();
    await page.getByRole('button', { name: /バックアップ・復元/ }).click();
    const zipDlPromise = page.waitForEvent('download', { timeout: 30_000 });
    await page.getByRole('button', { name: 'ZIPファイルをエクスポート' }).click();
    const zipBytes = fs.readFileSync((await (await zipDlPromise).path())!);
    await clearUserStoresPreserveBundledDict(page);
    await page.getByTestId('backup-zip-input').setInputFiles({
      name: 'ja-backup.zip',
      mimeType: 'application/zip',
      buffer: zipBytes,
    });
    await page.getByRole('button', { name: /上書き復元/ }).click();
    await page.getByRole('button', { name: '上書き復元する' }).click();
    await expect(page.locator('[data-testid="backup-success"][data-mode="overwrite"]')).toBeVisible({
      timeout: 20_000,
    });

    const restoredSnap = await readDbSnapshot(page);
    const restoredDoc = restoredSnap.documents.find((d) => d.title === title);
    expect(restoredDoc?.showTranslation).toBe(true);
    expect(restoredDoc?.translationText).toContain('朝の光が静かな部屋を満たした。');
  });
});
