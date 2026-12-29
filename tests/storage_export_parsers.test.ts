import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildAnkiTxt,
  sanitizeExportFilename,
} from '../src/engine/ankiExporter';
import {
  detectFolderGraphIssues,
  hasValidFontMagicBytes,
  sortFoldersTopologically,
} from '../src/engine/backup';
import {
  flattenResolved,
  resolveDisplaySettings,
} from '../src/engine/displaySettings';
import {
  decompressLzo1x,
  detectSafeMdictResourceMime,
  estimateMddStorageBudget,
  extractSafeMdictMediaRefs,
  normalizeMdictMediaPath,
  parseDelimitedRecords,
  parseMdictResourceMap,
  parseStarDictEntryData,
  sanitizeDictHtmlToText,
} from '../src/engine/externalDictParsers';
import type {
  DisplayOverrideRecord,
  FolderItem,
  RegisteredEntry,
} from '../src/types/models';
import {
  getDictAssetUrl,
  getLicenseAssetUrl,
  getServiceWorkerScope,
  normalizeBaseUrl,
  resolveAppAssetUrl,
} from '../src/utils/paths';

describe('Anki TXT exporter', () => {
  it('escapes HTML, removes literal newlines/tabs, deduplicates, and preserves order', () => {
    const baseEntry = (over: Partial<RegisteredEntry>): RegisteredEntry => ({
      id: over.id ?? '1',
      documentId: 'doc-1',
      headword: over.headword ?? 'a & b <c>',
      normalizedHeadword: over.normalizedHeadword ?? 'a & b <c>',
      ipa: '',
      primaryPos: 'n',
      isIdiom: false,
      senses: over.senses ?? [
        { sourceId: 'ejdict', sourceOrder: 0, senseOrder: 0, pos: '名', senseText: 'line1\nline2\tval & <tag>' },
        { sourceId: 'wnja', sourceOrder: 2, senseOrder: 1, pos: '', senseText: 'second sense' },
      ],
      dictId: 'bundled',
      dictName: '内蔵統合英和辞書',
      registeredAt: 1,
      registeredOrder: over.registeredOrder ?? 1,
    });

    const entries: RegisteredEntry[] = [
      baseEntry({ id: '2', headword: 'second', normalizedHeadword: 'second', registeredOrder: 2 }),
      baseEntry({ id: '1', registeredOrder: 1 }),
      baseEntry({ id: '3', headword: 'SECOND', normalizedHeadword: 'second', registeredOrder: 3 }),
    ];

    const { content, cardCount } = buildAnkiTxt(entries);
    assert.equal(cardCount, 2);
    const lines = content.split('\n');
    assert.equal(lines.length, 2);
    assert.ok(lines[0].startsWith('a &amp; b &lt;c&gt;\t'));
    assert.ok(lines[0].includes('line1 line2 val &amp; &lt;tag&gt;<br>second sense'));
    assert.ok(lines[1].startsWith('second\t'));
    assert.equal(sanitizeExportFilename('my/bad:file*name?.txt.'), 'my_bad_file_name_.txt.txt');
  });

  it('matches exact independent literal TSV output (2 cols, POS tags, all senses, order, escaping, <br>, dedupe)', () => {
    const entries: RegisteredEntry[] = [
      {
        id: 'r-2',
        documentId: 'doc-1',
        headword: 'run & gun <v>',
        normalizedHeadword: 'run & gun <v>',
        ipa: 'rʌn',
        primaryPos: '動',
        isIdiom: true,
        senses: [
          { sourceId: 'ejdict', sourceOrder: 0, senseOrder: 0, pos: '動', senseText: '速攻で\t攻撃する\n戦法' },
          { sourceId: 'wikt', sourceOrder: 1, senseOrder: 1, pos: '【名】', senseText: '速攻 <A&B>', usageNote: '俗 & 略', grammarPattern: 'S+V' },
          { sourceId: 'wnja', sourceOrder: 2, senseOrder: 2, pos: '', senseText: '走り回る' },
        ],
        dictId: 'bundled',
        dictName: '内蔵統合英和辞書',
        registeredAt: 20,
        registeredOrder: 2,
      },
      {
        id: 'r-1',
        documentId: 'doc-1',
        headword: 'take advantage of',
        normalizedHeadword: 'take advantage of',
        ipa: '',
        primaryPos: '熟',
        isIdiom: true,
        senses: [
          { sourceId: 'ejdict', sourceOrder: 0, senseOrder: 0, pos: '熟', senseText: '〜を利用する' },
          { sourceId: 'ejdict', sourceOrder: 0, senseOrder: 1, pos: '熟', senseText: '〜に付け込む' },
        ],
        dictId: 'bundled',
        dictName: '内蔵統合英和辞書',
        registeredAt: 10,
        registeredOrder: 1,
      },
      {
        id: 'r-3',
        documentId: 'doc-1',
        headword: 'Take Advantage Of',
        normalizedHeadword: 'take advantage of',
        ipa: '',
        primaryPos: '熟',
        isIdiom: true,
        senses: [
          { sourceId: 'ejdict', sourceOrder: 0, senseOrder: 0, pos: '熟', senseText: 'DUPLICATE SHOULD BE IGNORED' },
        ],
        dictId: 'bundled',
        dictName: '内蔵統合英和辞書',
        registeredAt: 30,
        registeredOrder: 3,
      },
    ];

    const expectedLiteral = [
      'take advantage of\t【熟】 〜を利用する<br>【熟】 〜に付け込む',
      'run &amp; gun &lt;v&gt;\t【動】 速攻で 攻撃する 戦法<br>【名】 速攻 &lt;A&amp;B&gt; (俗 &amp; 略) [S+V]<br>走り回る',
    ].join('\n');

    const result = buildAnkiTxt(entries);
    assert.equal(result.cardCount, 2);
    assert.equal(result.content, expectedLiteral);

    // Independently check strict 2-field TSV invariant on every line
    for (const line of result.content.split('\n')) {
      assert.equal(line.split('\t').length, 2);
      assert.ok(!line.includes('\r'));
    }
  });
});

describe('External dictionary parsers', () => {
  it('parses RFC-4180 multiline quoted CSV records accurately', () => {
    const csv = 'headword,meaning\n"take, care","注意する\n""気をつける"""\n"alpha","最初"\n';
    const rows = parseDelimitedRecords(csv, ',');
    assert.equal(rows.length, 3);
    assert.deepEqual(rows[1], ['take, care', '注意する\n"気をつける"']);
    assert.deepEqual(rows[2], ['alpha', '最初']);
  });

  it('strips dangerous HTML tags while preserving readable text', () => {
    const html = '<style>body{color:red}</style><script>alert(1)</script><div>Hello <b>world</b><br/>line 2 &amp; more</div>';
    const cleaned = sanitizeDictHtmlToText(html);
    assert.ok(!cleaned.includes('alert(1)'));
    assert.ok(!cleaned.includes('color:red'));
    assert.ok(cleaned.includes('Hello world'));
    assert.ok(cleaned.includes('line 2 & more'));
  });

  it('parses StarDict sametypesequence="tm" binary payloads', () => {
    const enc = new TextEncoder();
    const ipaBytes = enc.encode('tɛst\0');
    const defBytes = enc.encode('テスト\n試験');
    const payload = new Uint8Array(ipaBytes.length + defBytes.length);
    payload.set(ipaBytes, 0);
    payload.set(defBytes, ipaBytes.length);

    const parsed = parseStarDictEntryData(payload, 'tm', new TextDecoder('utf-8'));
    assert.equal(parsed.ipa, 'tɛst');
    assert.equal(parsed.senses.length, 2);
    assert.equal(parsed.senses[0].senseText, 'テスト');
    assert.equal(parsed.senses[1].senseText, '試験');
  });

  it('decompresses valid LZO1X literal streams and rejects corrupt/empty-bounds anomalies', () => {
    assert.deepEqual(decompressLzo1x(new Uint8Array(0)), new Uint8Array(0));

    // LZO1X-1 literal-only stream: first byte (17 + 5 = 22) emits 5 literal bytes "hello",
    // followed by EOF marker (0x11, 0x00, 0x00).
    const payload = new TextEncoder().encode('hello');
    const stream = new Uint8Array([17 + payload.length, ...payload, 0x11, 0x00, 0x00]);
    const out = decompressLzo1x(stream, 64);
    assert.equal(new TextDecoder().decode(out), 'hello');

    // Corrupt back-reference offset (mPos < 0) must throw
    const corrupt = new Uint8Array([0x20, 0x00, 0x00]);
    assert.throws(() => decompressLzo1x(corrupt, 64));

    // Literal run exceeding expectedSize safety bound must throw
    assert.throws(() => decompressLzo1x(stream, 2));
  });

  it('validates MDict .mdd resource MIME allowlist and magic bytes while rejecting SVG/HTML/spoofed files', () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const jpgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00]);
    const oggBytes = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00]);
    const svgBytes = new TextEncoder().encode('<svg><script>alert(1)</script></svg>');

    assert.equal(detectSafeMdictResourceMime('\\img\\a.png', pngBytes), 'image/png');
    assert.equal(detectSafeMdictResourceMime('/img/b.jpg', jpgBytes), 'image/jpeg');
    assert.equal(detectSafeMdictResourceMime('c.gif', gifBytes), 'image/gif');
    assert.equal(detectSafeMdictResourceMime('sound/d.mp3', mp3Bytes), 'audio/mpeg');
    assert.equal(detectSafeMdictResourceMime('e.ogg', oggBytes), 'audio/ogg');

    // Reject spoofed extension & executable markup formats
    assert.equal(detectSafeMdictResourceMime('fake.png', svgBytes), null);
    assert.equal(detectSafeMdictResourceMime('icon.svg', svgBytes), null);
    assert.equal(detectSafeMdictResourceMime('page.html', new TextEncoder().encode('<html>')), null);
    assert.equal(detectSafeMdictResourceMime('app.js', new TextEncoder().encode('alert(1)')), null);
  });

  it('parses an unencrypted synthetic MDict v2.0 .mdd container and skips unsafe entries', () => {
    const encUtf16 = (s: string) => {
      const buf = new Uint8Array(s.length * 2);
      const dv = new DataView(buf.buffer);
      for (let i = 0; i < s.length; i++) dv.setUint16(i * 2, s.charCodeAt(i), true);
      return buf;
    };
    const u32be = (n: number) => {
      const b = new Uint8Array(4);
      new DataView(b.buffer).setUint32(0, n, false);
      return b;
    };
    const u64be = (n: number) => {
      const b = new Uint8Array(8);
      new DataView(b.buffer).setUint32(4, n, false);
      return b;
    };
    const u16be = (n: number) => {
      const b = new Uint8Array(2);
      new DataView(b.buffer).setUint16(0, n, false);
      return b;
    };
    const concat = (...arrs: Uint8Array[]) => {
      const len = arrs.reduce((s, a) => s + a.length, 0);
      const out = new Uint8Array(len);
      let off = 0;
      for (const a of arrs) {
        out.set(a, off);
        off += a.length;
      }
      return out;
    };
    const wrapUncomp = (data: Uint8Array) => concat(new Uint8Array(8), data);

    const header = encUtf16('<Library_Data GeneratedByEngineVersion="2.0" Encrypted="0" Encoding="UTF-16" Title="Test" />\0');
    const pngData = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const svgData = new TextEncoder().encode('<svg onload="alert(1)"/>');
    const recPool = concat(pngData, svgData);

    const k1 = '\\a.png';
    const k2 = '\\bad.svg';
    const keyBlockPayload = concat(
      u64be(0), encUtf16(k1 + '\0'),
      u64be(pngData.length), encUtf16(k2 + '\0')
    );
    const keyBlock = wrapUncomp(keyBlockPayload);

    const keyInfoPayload = concat(
      u64be(2),
      u16be(k1.length), encUtf16(k1 + '\0'),
      u16be(k2.length), encUtf16(k2 + '\0'),
      u64be(keyBlock.length),
      u64be(keyBlockPayload.length)
    );
    const keyInfoBlock = wrapUncomp(keyInfoPayload);

    const recBlock = wrapUncomp(recPool);
    const recInfo = concat(u64be(recBlock.length), u64be(recPool.length));

    const mdd = concat(
      u32be(header.length),
      header,
      new Uint8Array(4), // Adler32 placeholder
      u64be(1), // numKeyBlocks
      u64be(2), // numEntries
      u64be(keyInfoPayload.length),
      u64be(keyInfoBlock.length),
      u64be(keyBlock.length),
      new Uint8Array(4), // v2 Adler32 placeholder
      keyInfoBlock,
      keyBlock,
      u64be(1), // numRecordBlocks
      u64be(2), // numEntries
      u64be(recInfo.length),
      u64be(recBlock.length),
      recInfo,
      recBlock
    );

    const parsed = parseMdictResourceMap(mdd);
    assert.equal(parsed.resources.length, 1);
    assert.equal(parsed.resources[0].path, 'a.png');
    assert.equal(parsed.resources[0].mimeType, 'image/png');
    assert.equal(parsed.resources[0].bytes.byteLength, pngData.length);
    assert.equal(parsed.skippedUnsafe, 1);
    assert.equal(parsed.skippedOversized, 0);
  });

  it('normalizes safe MDX media paths and extracts image/audio refs while rejecting unsafe schemes/SVG/traversal', () => {
    assert.equal(normalizeMdictMediaPath('\\Images\\Cat.PNG'), 'images/cat.png');
    assert.equal(normalizeMdictMediaPath('sound://audio/pron.mp3'), 'audio/pron.mp3');
    assert.equal(normalizeMdictMediaPath('../secret.png'), null);
    assert.equal(normalizeMdictMediaPath('https://example.com/a.png'), null);
    assert.equal(normalizeMdictMediaPath('data:image/png;base64,AAA'), null);
    assert.equal(normalizeMdictMediaPath('javascript:alert(1)'), null);
    assert.equal(normalizeMdictMediaPath('icon.svg'), null);

    const html = [
      '<img src="/img/apple.png" alt="Apple">',
      '<img src="https://evil.example/track.png">',
      '<img src="../etc/passwd.png">',
      '<img src="vector.svg">',
      '<a href="sound://pron/apple.mp3">Play</a>',
      '[sound:uk/apple.ogg]',
      '<script>const x = "<img src=\\"fake.png\\">";</script>',
    ].join(' ');
    const refs = extractSafeMdictMediaRefs(html);
    assert.deepEqual(refs, [
      { kind: 'image', path: 'img/apple.png', alt: 'Apple' },
      { kind: 'audio', path: 'pron/apple.mp3' },
      { kind: 'audio', path: 'uk/apple.ogg' },
    ]);
  });

  it('computes dynamic MDD storage budgets bounded by safe OOM ceilings', async () => {
    const small = await estimateMddStorageBudget(async () => ({ quota: 20 * 1024 * 1024, usage: 0 }));
    assert.equal(small.source, 'estimate');
    assert.equal(small.totalMaxBytes, 5 * 1024 * 1024);

    const huge = await estimateMddStorageBudget(async () => ({ quota: 100 * 1024 * 1024 * 1024, usage: 0 }));
    assert.equal(huge.totalMaxBytes, 256 * 1024 * 1024);
    assert.equal(huge.singleMaxBytes, 32 * 1024 * 1024);

    const fb = await estimateMddStorageBudget(async () => {
      throw new Error('unsupported');
    });
    assert.equal(fb.source, 'fallback');
  });
});

describe('Backup validation & folder graph helpers', () => {
  const mkFolder = (id: string, name: string, parentId: string | null): FolderItem => ({
    id,
    name,
    parentId,
    manualOrder: 0,
    createdAt: 0,
    updatedAt: 0,
  });

  it('validates font magic bytes for TTF, OTF, WOFF, WOFF2, TTC and rejects invalid files', () => {
    const makeBuf = (header: number[], totalLen = 16) => {
      const b = new Uint8Array(totalLen);
      b.set(header, 0);
      return b.buffer;
    };
    const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

    assert.equal(hasValidFontMagicBytes(makeBuf([0x00, 0x01, 0x00, 0x00])), true); // TTF
    assert.equal(hasValidFontMagicBytes(makeBuf(ascii('OTTO'))), true); // OTF
    assert.equal(hasValidFontMagicBytes(makeBuf(ascii('wOFF'))), true); // WOFF
    assert.equal(hasValidFontMagicBytes(makeBuf(ascii('wOF2'))), true); // WOFF2
    assert.equal(hasValidFontMagicBytes(makeBuf(ascii('ttcf'))), true); // TTC

    assert.equal(hasValidFontMagicBytes(makeBuf(ascii('NOTAFONT'))), false);
    assert.equal(hasValidFontMagicBytes(makeBuf([0, 0, 0, 0])), false);
    assert.equal(hasValidFontMagicBytes(makeBuf([0x00, 0x01, 0x00, 0x00], 8)), false); // too short
  });

  it('detects self-cycles, multi-node cycles, and dangling parentId references', () => {
    const selfCyclic = [mkFolder('s', 'Self', 's')];
    assert.ok(detectFolderGraphIssues(selfCyclic).some((m) => m.includes('循環')));

    const cyclic = [mkFolder('a', 'A', 'b'), mkFolder('b', 'B', 'c'), mkFolder('c', 'C', 'a')];
    assert.ok(detectFolderGraphIssues(cyclic).some((m) => m.includes('循環')));

    const dangling = [mkFolder('x', 'X', 'missing-parent')];
    assert.ok(detectFolderGraphIssues(dangling).some((m) => m.includes('存在しません')));
  });

  it('sorts folders topologically (parents before children)', () => {
    const unsorted = [
      mkFolder('child', 'Child', 'mid'),
      mkFolder('root', 'Root', null),
      mkFolder('mid', 'Mid', 'root'),
      mkFolder('leaf', 'Leaf', 'child'),
    ];
    const sorted = sortFoldersTopologically(unsorted);
    assert.deepEqual(
      sorted.map((f) => f.id),
      ['root', 'mid', 'child', 'leaf']
    );
  });
});

describe('GitHub Pages subpath URL helpers', () => {
  it('resolves dict, license, and SW URLs for both root and subpath deployments', () => {
    assert.equal(normalizeBaseUrl('/'), '/');
    assert.equal(normalizeBaseUrl('/lextract'), '/lextract/');
    assert.equal(normalizeBaseUrl('./'), './');

    assert.equal(resolveAppAssetUrl('/pwa-192x192.png', '/'), '/pwa-192x192.png');
    assert.equal(resolveAppAssetUrl('pwa-192x192.png', '/lextract/'), '/lextract/pwa-192x192.png');
    assert.equal(getDictAssetUrl('meta.json', '/'), '/dict/meta.json');
    assert.equal(getDictAssetUrl('meta.json', '/my-repo/'), '/my-repo/dict/meta.json');
    assert.equal(
      getLicenseAssetUrl('THIRD_PARTY_NOTICES.md', '/my-repo/'),
      '/my-repo/licenses/THIRD_PARTY_NOTICES.md'
    );
    assert.equal(getServiceWorkerScope('/my-repo/'), '/my-repo/');
  });
});

describe('3-tier display settings inheritance', () => {
  it('resolves Document > Parent Folder > Ancestor Folder > Global > Default', () => {
    const folders: FolderItem[] = [
      { id: 'f-root', name: 'Root', parentId: null, manualOrder: 0, createdAt: 0, updatedAt: 0 },
      { id: 'f-sub', name: 'Sub', parentId: 'f-root', manualOrder: 0, createdAt: 0, updatedAt: 0 },
    ];
    const overrides: DisplayOverrideRecord[] = [
      {
        id: 'global',
        scope: 'global',
        targetId: 'global',
        values: { enFontSizePx: 20, dictFontSizePx: 15, enLineHeight: 1.9 },
        updatedAt: 0,
      },
      {
        id: 'folder:f-root',
        scope: 'folder',
        targetId: 'f-root',
        values: { enFontSizePx: 22, enLineHeight: 2.0 },
        updatedAt: 0,
      },
      {
        id: 'folder:f-sub',
        scope: 'folder',
        targetId: 'f-sub',
        values: { enFontSizePx: 24 },
        updatedAt: 0,
      },
      {
        id: 'document:doc-1',
        scope: 'document',
        targetId: 'doc-1',
        values: { enFontSizePx: 26 },
        updatedAt: 0,
      },
    ];

    const resolved = resolveDisplaySettings({
      scope: 'document',
      targetId: 'doc-1',
      folderId: 'f-sub',
      folders,
      overrides,
    });
    const flat = flattenResolved(resolved);

    assert.equal(flat.enFontSizePx, 26);
    assert.equal(resolved.enFontSizePx.originScope, 'document');

    assert.equal(flat.enLineHeight, 2.0);
    assert.equal(resolved.enLineHeight.originScope, 'folder');
    assert.equal(resolved.enLineHeight.originTargetId, 'f-root');

    assert.equal(flat.dictFontSizePx, 15);
    assert.equal(resolved.dictFontSizePx.originScope, 'global');

    assert.equal(resolved.enMarginLeftPx.originScope, 'default');
  });
});
