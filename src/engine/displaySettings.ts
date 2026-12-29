import type {
  DisplayOverrideRecord,
  DisplaySettingKey,
  DisplaySettings,
  FolderItem,
  ImportedFontMeta,
  ResolvedDisplaySettings,
  SettingsScope,
} from '../types/models';

export const BUILT_IN_FONTS: Array<{
  id: string;
  name: string;
  cssFamily: string;
  availableWeights: number[];
}> = [
  {
    id: 'builtin:serif',
    name: 'システム明朝 / Serif',
    cssFamily: 'Georgia, "Times New Roman", "Hiragino Mincho ProN", "Yu Mincho", "Noto Serif JP", serif',
    availableWeights: [400, 600, 700],
  },
  {
    id: 'builtin:sans',
    name: 'システムゴシック / Sans',
    cssFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Kaku Gothic ProN", "Yu Gothic", "Noto Sans JP", sans-serif',
    availableWeights: [400, 500, 600, 700],
  },
  {
    id: 'builtin:literary',
    name: 'ブックセリフ (Palatino / Charter)',
    cssFamily: 'Charter, "Bitstream Charter", "Palatino Linotype", Palatino, Georgia, "Hiragino Mincho ProN", serif',
    availableWeights: [400, 700],
  },
  {
    id: 'builtin:mono',
    name: '等幅フォント / Monospace',
    cssFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    availableWeights: [400, 700],
  },
];

export const DEFAULT_DISPLAY_SETTINGS: DisplaySettings = {
  // 17 English Reader properties
  enFontId: 'builtin:serif',
  enFontSizePx: 19,
  enFontWeight: 400,
  enLineHeight: 1.75,
  enLetterSpacingEm: 0,
  enWordSpacingEm: 0,
  enParagraphSpacingPx: 14,
  enMarginTopPx: 18,
  enMarginBottomPx: 28,
  enMarginLeftPx: 20,
  enMarginRightPx: 20,
  enBgColor: '#FAF9F5',
  enTextColor: '#1A1C20',
  enTextAlign: 'left',
  enShowScrollbar: true,
  enHighlightColor: '#F5D565',
  enHighlightAlpha: 0.45,

  // 8 Interlinear Japanese Translation properties
  jaFontId: 'builtin:sans',
  jaFontSizePx: 15,
  jaFontWeight: 400,
  jaTextColor: '#4A505C',
  jaLetterSpacingEm: 0,
  jaLineHeight: 1.6,
  enJaGapPx: 4,
  jaNextEnGapPx: 14,

  // 15 Dictionary Panel properties
  dictFontId: 'builtin:sans',
  dictFontSizePx: 14,
  dictFontWeight: 400,
  dictLineHeight: 1.6,
  dictLetterSpacingEm: 0,
  dictWordSpacingEm: 0,
  dictParagraphSpacingPx: 8,
  dictMarginTopPx: 14,
  dictMarginBottomPx: 20,
  dictMarginLeftPx: 16,
  dictMarginRightPx: 16,
  dictBgColor: '#FFFFFF',
  dictTextColor: '#14171D',
  dictTextAlign: 'left',
  dictShowScrollbar: true,

  // 4 View / Device properties
  keepScreenOn: false,
  orientationPref: 'auto',
  fullscreenReader: false,
  showReadingProgress: true,
};

export const DARK_MODE_DEFAULT_COLORS: Partial<DisplaySettings> = {
  enBgColor: '#14161B',
  enTextColor: '#E6E7EC',
  enHighlightColor: '#B58900',
  jaTextColor: '#B0B7C5',
  dictBgColor: '#0F1115',
  dictTextColor: '#DFE2EA',
};

export const DISPLAY_SETTING_KEYS: DisplaySettingKey[] = Object.keys(
  DEFAULT_DISPLAY_SETTINGS
) as DisplaySettingKey[];

export const DISPLAY_SETTING_LABELS: Record<DisplaySettingKey, string> = {
  enFontId: '英文フォント',
  enFontSizePx: '英文サイズ (px)',
  enFontWeight: '英文の太さ',
  enLineHeight: '英文の行間 (倍率)',
  enLetterSpacingEm: '英文の文字間隔 (em)',
  enWordSpacingEm: '英文の単語間隔 (em)',
  enParagraphSpacingPx: '英文の段落間隔 (px)',
  enMarginTopPx: '英文の上余白 (px)',
  enMarginBottomPx: '英文の下余白 (px)',
  enMarginLeftPx: '英文の左余白 (px)',
  enMarginRightPx: '英文の右余白 (px)',
  enBgColor: '英文の背景色',
  enTextColor: '英文の文字色',
  enTextAlign: '英文の配置',
  enShowScrollbar: '英文スクロールバー表示',
  enHighlightColor: 'ハイライト色',
  enHighlightAlpha: 'ハイライト透明度',

  jaFontId: '和訳フォント',
  jaFontSizePx: '和訳サイズ (px)',
  jaFontWeight: '和訳の太さ',
  jaTextColor: '和訳の文字色',
  jaLetterSpacingEm: '和訳の文字間隔 (em)',
  jaLineHeight: '和訳の行間 (倍率)',
  enJaGapPx: '英文と和訳の間隔 (px)',
  jaNextEnGapPx: '和訳と次の英文の間隔 (px)',

  dictFontId: '辞書フォント',
  dictFontSizePx: '辞書サイズ (px)',
  dictFontWeight: '辞書の太さ',
  dictLineHeight: '辞書の行間 (倍率)',
  dictLetterSpacingEm: '辞書の文字間隔 (em)',
  dictWordSpacingEm: '辞書の単語間隔 (em)',
  dictParagraphSpacingPx: '辞書の段落間隔 (px)',
  dictMarginTopPx: '辞書の上余白 (px)',
  dictMarginBottomPx: '辞書の下余白 (px)',
  dictMarginLeftPx: '辞書の左余白 (px)',
  dictMarginRightPx: '辞書の右余白 (px)',
  dictBgColor: '辞書の背景色',
  dictTextColor: '辞書の文字色',
  dictTextAlign: '辞書の配置',
  dictShowScrollbar: '辞書スクロールバー表示',

  keepScreenOn: '画面の常時点灯 (Wake Lock)',
  orientationPref: '画面向きの指定',
  fullscreenReader: '全画面表示',
  showReadingProgress: '読書位置（％）表示',
};

export function overrideRecordId(scope: SettingsScope, targetId: string): string {
  return scope === 'global' ? 'global' : `${scope}:${targetId}`;
}

/**
 * Returns folder lineage ordered from root ancestor -> ... -> immediate folder.
 */
export function getFolderLineage(
  folderId: string | null,
  folders: FolderItem[]
): FolderItem[] {
  if (!folderId) return [];
  const map = new Map(folders.map((f) => [f.id, f]));
  const lineage: FolderItem[] = [];
  const visited = new Set<string>();
  let curr = map.get(folderId);
  while (curr && !visited.has(curr.id)) {
    visited.add(curr.id);
    lineage.unshift(curr);
    curr = curr.parentId ? map.get(curr.parentId) : undefined;
  }
  return lineage;
}

/**
 * Resolves 3-tier item-level inheritance:
 * Document > Parent Folder > Ancestor Folder(s) > Global > Built-in Default
 */
export function resolveDisplaySettings(params: {
  scope: SettingsScope;
  targetId: string;
  folderId: string | null;
  folders: FolderItem[];
  overrides: DisplayOverrideRecord[];
  draftValues?: Partial<DisplaySettings>;
  isDarkTheme?: boolean;
}): ResolvedDisplaySettings {
  const { scope, targetId, folderId, folders, overrides, draftValues, isDarkTheme } = params;
  const ovMap = new Map(overrides.map((o) => [o.id, o]));

  const baseDefaults: DisplaySettings = isDarkTheme
    ? { ...DEFAULT_DISPLAY_SETTINGS, ...DARK_MODE_DEFAULT_COLORS }
    : { ...DEFAULT_DISPLAY_SETTINGS };

  const chain: Array<{
    scope: SettingsScope;
    targetId: string;
    label: string;
    values: Partial<DisplaySettings>;
  }> = [];

  // 1. Global override
  const globalOv = ovMap.get('global');
  if (globalOv) {
    chain.push({
      scope: 'global',
      targetId: 'global',
      label: '全体設定',
      values: globalOv.values,
    });
  }

  // 2. Folder chain (root -> immediate parent)
  const effectiveFolderId = scope === 'folder' ? targetId : folderId;
  const lineage = getFolderLineage(effectiveFolderId, folders);
  for (const f of lineage) {
    // If editing this exact folder, skip stored record when draftValues is supplied
    if (scope === 'folder' && f.id === targetId) {
      if (draftValues) continue;
    }
    const fov = ovMap.get(overrideRecordId('folder', f.id));
    if (fov) {
      chain.push({
        scope: 'folder',
        targetId: f.id,
        label: `フォルダ: ${f.name}`,
        values: fov.values,
      });
    }
  }

  // 3. Document override (only when scope is document)
  if (scope === 'document' && !draftValues) {
    const dov = ovMap.get(overrideRecordId('document', targetId));
    if (dov) {
      chain.push({
        scope: 'document',
        targetId,
        label: '個別設定',
        values: dov.values,
      });
    }
  }

  // 4. Draft values (live editing)
  if (draftValues) {
    const draftLabel =
      scope === 'global'
        ? '全体設定'
        : scope === 'folder'
          ? 'このフォルダ'
          : 'この英文';
    chain.push({
      scope,
      targetId,
      label: draftLabel,
      values: draftValues,
    });
  }

  const result = {} as Record<DisplaySettingKey, ResolvedDisplaySettings[DisplaySettingKey]>;
  for (const key of DISPLAY_SETTING_KEYS) {
    let resolved: ResolvedDisplaySettings[DisplaySettingKey] = {
      value: baseDefaults[key],
      originScope: 'default',
      originTargetId: 'default',
      originLabel: '初期値',
    };
    for (const layer of chain) {
      const val = layer.values[key];
      if (val !== undefined) {
        resolved = {
          value: val as never,
          originScope: layer.scope,
          originTargetId: layer.targetId,
          originLabel: layer.label,
        };
      }
    }
    result[key] = resolved;
  }

  return result as ResolvedDisplaySettings;
}

export function flattenResolved(resolved: ResolvedDisplaySettings): DisplaySettings {
  const flat = {} as Record<DisplaySettingKey, DisplaySettings[DisplaySettingKey]>;
  for (const key of DISPLAY_SETTING_KEYS) {
    flat[key] = resolved[key].value;
  }
  return flat as DisplaySettings;
}

export function resolveFontFamily(
  fontId: string,
  importedFonts: ImportedFontMeta[]
): { cssFamily: string; label: string; isCustom: boolean; supportsWeight: (w: number) => boolean } {
  const builtin = BUILT_IN_FONTS.find((f) => f.id === fontId);
  if (builtin) {
    return {
      cssFamily: builtin.cssFamily,
      label: builtin.name,
      isCustom: false,
      supportsWeight: (w: number) => builtin.availableWeights.includes(w),
    };
  }
  const custom = importedFonts.find((f) => f.id === fontId);
  if (custom) {
    return {
      cssFamily: `"${custom.familyName}", Georgia, "Hiragino Mincho ProN", serif`,
      label: custom.name,
      isCustom: true,
      supportsWeight: (w: number) => w === 400 || w === 700,
    };
  }
  // Safe fallback if custom font was deleted
  const fallback = BUILT_IN_FONTS[0];
  return {
    cssFamily: fallback.cssFamily,
    label: `${fallback.name} (代替)`,
    isCustom: false,
    supportsWeight: (w: number) => fallback.availableWeights.includes(w),
  };
}

export function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '').trim();
  let r = 245;
  let g = 213;
  let b = 101;
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    r = parseInt(clean.slice(0, 2), 16);
    g = parseInt(clean.slice(2, 4), 16);
    b = parseInt(clean.slice(4, 6), 16);
  } else if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    r = parseInt(clean[0] + clean[0], 16);
    g = parseInt(clean[1] + clean[1], 16);
    b = parseInt(clean[2] + clean[2], 16);
  }
  const clamped = Math.max(0, Math.min(1, alpha));
  return `rgba(${r}, ${g}, ${b}, ${clamped.toFixed(2)})`;
}

export function normalizeHexColor(input: string, fallback = '#000000'): string {
  const trimmed = input.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed.toUpperCase();
  if (/^[0-9a-fA-F]{6}$/.test(trimmed)) return `#${trimmed.toUpperCase()}`;
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const c = trimmed.slice(1).toUpperCase();
    return `#${c[0]}${c[0]}${c[1]}${c[1]}${c[2]}${c[2]}`;
  }
  return fallback;
}
