import {
  deleteImportedFont,
  generateId,
  getAllImportedFontsFull,
  putImportedFont,
} from '../db/indexedDb';
import type { ImportedFontMeta, ImportedFontRecord } from '../types/models';

const loadedFontFaces = new Map<string, FontFace>();

export async function loadCustomFontFace(font: ImportedFontRecord): Promise<void> {
  if (typeof FontFace === 'undefined' || !document.fonts) return;
  if (loadedFontFaces.has(font.id)) return;
  const copy = font.data.slice(0);
  const face = new FontFace(font.familyName, copy);
  await face.load();
  document.fonts.add(face);
  loadedFontFaces.set(font.id, face);
}

export async function initializeStoredFonts(): Promise<ImportedFontMeta[]> {
  const fonts = await getAllImportedFontsFull();
  const metas: ImportedFontMeta[] = [];
  for (const font of fonts) {
    try {
      await loadCustomFontFace(font);
    } catch {
      // Keep record so user can inspect or delete it
    }
    const { data: _omit, ...meta } = font;
    metas.push(meta);
  }
  return metas;
}

export async function importFontFile(file: File): Promise<ImportedFontMeta> {
  const lower = file.name.toLowerCase();
  let format: 'ttf' | 'otf';
  if (lower.endsWith('.ttf')) format = 'ttf';
  else if (lower.endsWith('.otf')) format = 'otf';
  else {
    throw new Error('対応しているフォント形式は TTF または OTF です。');
  }

  const data = await file.arrayBuffer();
  if (data.byteLength < 64) {
    throw new Error('フォントファイルが破損しているか空です。');
  }

  const id = generateId();
  const baseName = file.name.replace(/\.(ttf|otf)$/i, '').trim() || 'Custom Font';
  const familyName = `LextractCustom_${id.replace(/[^a-zA-Z0-9]/g, '')}`;

  const record: ImportedFontRecord = {
    id,
    name: baseName,
    familyName,
    fileName: file.name,
    format,
    byteSize: data.byteLength,
    importedAt: Date.now(),
    data,
  };

  // Verify font parses cleanly before persisting
  try {
    await loadCustomFontFace(record);
  } catch {
    throw new Error('このフォントファイルをブラウザで読み込めませんでした。別のTTF/OTFファイルを確認してください。');
  }

  await putImportedFont(record);
  const { data: _omit, ...meta } = record;
  return meta;
}

export async function removeImportedFont(id: string): Promise<void> {
  const face = loadedFontFaces.get(id);
  if (face && document.fonts) {
    document.fonts.delete(face);
    loadedFontFaces.delete(id);
  }
  await deleteImportedFont(id);
}
