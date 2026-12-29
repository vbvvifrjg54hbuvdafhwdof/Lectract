import React, { useMemo, useState } from 'react';
import { ArrowLeft, RotateCcw } from 'lucide-react';
import { ColorSettingRow } from '../components/ColorSettingRow';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { DictionaryResultsView } from '../components/DictionaryResultsView';
import { NumericSettingRow } from '../components/NumericSettingRow';
import {
  BUILT_IN_FONTS,
  flattenResolved,
  hexToRgba,
  overrideRecordId,
  resolveDisplaySettings,
  resolveFontFamily,
} from '../engine/displaySettings';
import type {
  DictionaryEntry,
  DictionarySourceMeta,
  DisplayOverrideRecord,
  DisplaySettingKey,
  DisplaySettings,
  FolderItem,
  ImportedFontMeta,
  OrientationPref,
  SettingsScope,
  TextAlignment,
} from '../types/models';

const EN_BG_SWATCHES = ['#FAF9F5', '#FFFFFF', '#F3EDE0', '#ECEFF1', '#14161B', '#0D0E12', '#1C221E'];
const EN_TEXT_SWATCHES = ['#1A1C20', '#000000', '#38302A', '#E6E7EC', '#FFFFFF', '#D4D9C9'];
const HIGHLIGHT_SWATCHES = ['#F5D565', '#A7D8F5', '#C7E8B4', '#F5C1C1', '#B58900', '#3B82F6'];
const DICT_BG_SWATCHES = ['#FFFFFF', '#F8F8F5', '#F3EDE0', '#0F1115', '#171A21'];
const DICT_TEXT_SWATCHES = ['#14171D', '#2C313A', '#DFE2EA', '#FFFFFF', '#C9D1D9'];

const SAMPLE_ENGLISH_HEAD = 'When reading carefully, scholars take ';
const SAMPLE_ENGLISH_HIGHLIGHT = 'important';
const SAMPLE_ENGLISH_TAIL =
  ' notes into account before drawing any final conclusion. Every word carries multiple nuances across different contexts.\n\nGood typography keeps the reader focused for long sessions without fatigue.';

const SAMPLE_DICT_ENTRIES: DictionaryEntry[] = [
  {
    headword: 'important',
    normalizedHeadword: 'important',
    ipa: 'ɪmˈpɔːrtənt',
    primaryPos: '形',
    isIdiom: false,
    dictId: 'sample',
    dictName: 'サンプル表示',
    senses: [
      { sourceId: 'ejdict', sourceOrder: 0, senseOrder: 0, pos: '形', senseText: '重要な、大切な、重大な' },
      { sourceId: 'ejdict', sourceOrder: 0, senseOrder: 1, pos: '形', senseText: '有力な、影響力のある' },
    ],
  },
];

interface DisplaySettingsScreenProps {
  scope: SettingsScope;
  targetId: string;
  targetLabel: string;
  folderId: string | null;
  folders: FolderItem[];
  overrides: DisplayOverrideRecord[];
  importedFonts: ImportedFontMeta[];
  sourcesMeta?: DictionarySourceMeta[];
  isDarkTheme: boolean;
  previewText?: string;
  liveInlineMode?: boolean;
  onDraftChange?: (draft: Partial<DisplaySettings>) => void;
  onApply: (scope: SettingsScope, targetId: string, values: Partial<DisplaySettings>) => Promise<void>;
  onCancel: () => void;
}

export const DisplaySettingsScreen: React.FC<DisplaySettingsScreenProps> = ({
  scope,
  targetId,
  targetLabel,
  folderId,
  folders,
  overrides,
  importedFonts,
  sourcesMeta,
  isDarkTheme,
  previewText,
  liveInlineMode = false,
  onDraftChange,
  onApply,
  onCancel,
}) => {
  const existingRecord = useMemo(
    () => overrides.find((o) => o.id === overrideRecordId(scope, targetId)),
    [overrides, scope, targetId]
  );

  const [draft, setDraft] = useState<Partial<DisplaySettings>>(() => ({
    ...(existingRecord?.values ?? {}),
  }));
  const [tab, setTab] = useState<'en' | 'ja' | 'dict' | 'view'>('en');
  const [showUnsavedDialog, setShowUnsavedDialog] = useState(false);
  const [showResetAllConfirm, setShowResetAllConfirm] = useState(false);

  const isDirty = useMemo(() => {
    const initial = existingRecord?.values ?? {};
    const keys = new Set([...Object.keys(initial), ...Object.keys(draft)]);
    for (const k of keys) {
      const key = k as DisplaySettingKey;
      if (initial[key] !== draft[key]) return true;
    }
    return false;
  }, [existingRecord, draft]);

  const resolved = useMemo(
    () =>
      resolveDisplaySettings({
        scope,
        targetId,
        folderId,
        folders,
        overrides,
        draftValues: draft,
        isDarkTheme,
      }),
    [scope, targetId, folderId, folders, overrides, draft, isDarkTheme]
  );

  const flat = useMemo(() => flattenResolved(resolved), [resolved]);

  const setKey = <K extends DisplaySettingKey>(key: K, value: DisplaySettings[K]) => {
    setDraft((prev) => {
      const next = { ...prev, [key]: value };
      onDraftChange?.(next);
      return next;
    });
  };

  const resetKey = (key: DisplaySettingKey) => {
    setDraft((prev) => {
      const next = { ...prev };
      delete next[key];
      onDraftChange?.(next);
      return next;
    });
  };

  const isOverridden = (key: DisplaySettingKey) => draft[key] !== undefined;

  const enFont = resolveFontFamily(flat.enFontId, importedFonts);
  const jaFont = resolveFontFamily(flat.jaFontId, importedFonts);
  const dictFont = resolveFontFamily(flat.dictFontId, importedFonts);
  const allFontOptions = [
    ...BUILT_IN_FONTS.map((f) => ({ id: f.id, label: f.name })),
    ...importedFonts.map((f) => ({ id: f.id, label: `${f.name} (追加)` })),
  ];

  const handleBack = () => {
    if (isDirty) setShowUnsavedDialog(true);
    else onCancel();
  };

  const scopeBadgeText =
    scope === 'global'
      ? '全体設定（すべての英文の基準）'
      : scope === 'folder'
        ? `フォルダ設定: ${targetLabel}`
        : `個別設定: ${targetLabel}`;

  const previewSampleDoc = previewText || null;

  return (
    <div className="flex h-full flex-col bg-[#F8F8F6] text-[#14171D] dark:bg-[#0F1115] dark:text-[#E8EAF0]">
      {/* Header */}
      <header className="shrink-0 border-b border-[#E2E2DC] bg-[#F8F8F6] dark:border-[#242934] dark:bg-[#0F1115]">
        <div className="mx-auto flex h-14 max-w-4xl items-center justify-between gap-2 px-4">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={handleBack}
              className="rounded p-2 hover:bg-[#ECECE6] dark:hover:bg-[#1E232D]"
              title="戻る"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <div className="min-w-0">
              <h1 className="truncate text-base font-semibold">表示設定</h1>
              <div className="truncate text-xs text-[#6B707B] dark:text-[#8E96A6]">
                {scopeBadgeText}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setShowResetAllConfirm(true)}
              title="このスコープの全項目をリセット"
              className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded border border-[#D2D4D9] px-2.5 py-1.5 text-xs text-[#3B404C] hover:bg-[#EFEFEA] dark:border-[#323846] dark:text-[#C5CBD6] dark:hover:bg-[#1E232D]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              全リセット
            </button>
            <button
              type="button"
              onClick={handleBack}
              className="whitespace-nowrap shrink-0 rounded border border-[#D2D4D9] px-3 py-1.5 text-xs hover:bg-[#EFEFEA] dark:border-[#323846] dark:hover:bg-[#1E232D]"
            >
              キャンセル
            </button>
            <button
              type="button"
              onClick={() => void onApply(scope, targetId, draft)}
              className="whitespace-nowrap shrink-0 rounded bg-[#1F2A44] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#161F33] dark:bg-[#3A518C] dark:hover:bg-[#4661A6]"
            >
              適用
            </button>
          </div>
        </div>

        {/* Tabs */}
        <div className="mx-auto flex max-w-4xl border-t border-[#E5E5DF] px-4 dark:border-[#242934]">
          {[
            { id: 'en' as const, label: '英文側 (17)' },
            { id: 'ja' as const, label: '和訳側 (8)' },
            { id: 'dict' as const, label: '辞書側 (15)' },
            { id: 'view' as const, label: '画面設定 (4)' },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`whitespace-nowrap shrink-0 border-b-2 px-4 py-2.5 text-xs font-medium transition-colors ${
                tab === t.id
                  ? 'border-[#1F2A44] text-[#1F2A44] dark:border-[#7B9BFF] dark:text-[#8FB0FF]'
                  : 'border-transparent text-[#6B707B] hover:text-[#14171D] dark:text-[#8E96A6] dark:hover:text-[#E8EAF0]'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </header>

      {/* Live Preview Panel (hidden when docked directly beneath the live ReaderScreen) */}
      {!liveInlineMode && (
      <div className="shrink-0 border-b border-[#D8D8D2] bg-[#ECECE6] px-4 py-2.5 dark:border-[#2A303D] dark:bg-[#161921]">
        <div className="mx-auto max-w-4xl overflow-hidden rounded border border-[#D4D4CE] dark:border-[#2C313C]">
          {tab === 'ja' ? (
            <div
              className="max-h-40 overflow-y-auto"
              style={{
                backgroundColor: flat.enBgColor,
                color: flat.enTextColor,
                paddingTop: `${Math.min(18, flat.enMarginTopPx)}px`,
                paddingBottom: `${Math.min(18, flat.enMarginBottomPx)}px`,
                paddingLeft: `${flat.enMarginLeftPx}px`,
                paddingRight: `${flat.enMarginRightPx}px`,
              }}
            >
              <p
                style={{
                  marginTop: 0,
                  marginBottom: `${flat.enJaGapPx}px`,
                  fontFamily: enFont.cssFamily,
                  fontSize: `${flat.enFontSizePx}px`,
                  fontWeight: flat.enFontWeight,
                  lineHeight: flat.enLineHeight,
                  letterSpacing: `${flat.enLetterSpacingEm}em`,
                  wordSpacing: `${flat.enWordSpacingEm}em`,
                  textAlign: flat.enTextAlign,
                }}
              >
                Scholars take important notes into account before concluding.
              </p>
              <div
                style={{
                  marginTop: 0,
                  marginBottom: `${flat.jaNextEnGapPx}px`,
                  fontFamily: jaFont.cssFamily,
                  fontSize: `${flat.jaFontSizePx}px`,
                  fontWeight: flat.jaFontWeight,
                  color: flat.jaTextColor,
                  letterSpacing: `${flat.jaLetterSpacingEm}em`,
                  lineHeight: flat.jaLineHeight,
                }}
              >
                研究者は結論を出す前に重要なメモを考慮に入れます。
              </div>
              <p
                style={{
                  marginTop: 0,
                  marginBottom: `${flat.enJaGapPx}px`,
                  fontFamily: enFont.cssFamily,
                  fontSize: `${flat.enFontSizePx}px`,
                  fontWeight: flat.enFontWeight,
                  lineHeight: flat.enLineHeight,
                  letterSpacing: `${flat.enLetterSpacingEm}em`,
                  wordSpacing: `${flat.enWordSpacingEm}em`,
                  textAlign: flat.enTextAlign,
                }}
              >
                Good typography keeps the reader focused.
              </p>
              <div
                style={{
                  marginTop: 0,
                  marginBottom: 0,
                  fontFamily: jaFont.cssFamily,
                  fontSize: `${flat.jaFontSizePx}px`,
                  fontWeight: flat.jaFontWeight,
                  color: flat.jaTextColor,
                  letterSpacing: `${flat.jaLetterSpacingEm}em`,
                  lineHeight: flat.jaLineHeight,
                }}
              >
                整った組版は読者の集中力を保ちます。
              </div>
            </div>
          ) : tab === 'en' || tab === 'view' ? (
            <div
              className={`max-h-36 overflow-y-auto ${flat.enShowScrollbar ? '' : 'no-scrollbar'}`}
              style={{
                backgroundColor: flat.enBgColor,
                color: flat.enTextColor,
                fontFamily: enFont.cssFamily,
                fontSize: `${flat.enFontSizePx}px`,
                fontWeight: flat.enFontWeight,
                lineHeight: flat.enLineHeight,
                letterSpacing: `${flat.enLetterSpacingEm}em`,
                wordSpacing: `${flat.enWordSpacingEm}em`,
                textAlign: flat.enTextAlign,
                paddingTop: `${flat.enMarginTopPx}px`,
                paddingBottom: `${flat.enMarginBottomPx}px`,
                paddingLeft: `${flat.enMarginLeftPx}px`,
                paddingRight: `${flat.enMarginRightPx}px`,
              }}
            >
              {previewSampleDoc ? (
                <p className="whitespace-pre-wrap" style={{ margin: 0 }}>
                  {previewSampleDoc}
                </p>
              ) : (
                <p className="whitespace-pre-wrap" style={{ margin: 0 }}>
                  {SAMPLE_ENGLISH_HEAD}
                  <span
                    style={{
                      backgroundColor: hexToRgba(flat.enHighlightColor, flat.enHighlightAlpha),
                      borderRadius: '2px',
                    }}
                  >
                    {SAMPLE_ENGLISH_HIGHLIGHT}
                  </span>
                  {SAMPLE_ENGLISH_TAIL}
                </p>
              )}
            </div>
          ) : (
            <div
              className={`max-h-36 overflow-y-auto ${flat.dictShowScrollbar ? '' : 'no-scrollbar'}`}
              style={{
                backgroundColor: flat.dictBgColor,
                color: flat.dictTextColor,
                fontFamily: dictFont.cssFamily,
                fontSize: `${flat.dictFontSizePx}px`,
                fontWeight: flat.dictFontWeight,
                lineHeight: flat.dictLineHeight,
                letterSpacing: `${flat.dictLetterSpacingEm}em`,
                wordSpacing: `${flat.dictWordSpacingEm}em`,
                textAlign: flat.dictTextAlign,
                paddingTop: `${flat.dictMarginTopPx}px`,
                paddingBottom: `${flat.dictMarginBottomPx}px`,
                paddingLeft: `${flat.dictMarginLeftPx}px`,
                paddingRight: `${flat.dictMarginRightPx}px`,
              }}
            >
              <DictionaryResultsView
                entries={SAMPLE_DICT_ENTRIES}
                registeredHeadwords={new Set()}
                sourcesMeta={sourcesMeta}
                readOnly
                paragraphSpacingPx={flat.dictParagraphSpacingPx}
                textColor={flat.dictTextColor}
              />
            </div>
          )}
        </div>
      </div>
      )}

      {/* Settings Controls */}
      <main className="flex-1 overflow-y-auto px-4 pb-8">
        <div className="mx-auto max-w-4xl">
          {tab === 'en' && (
            <>
              {/* Font family */}
              <div className="border-b border-[#E5E5DF] py-3.5 dark:border-[#252A34]">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-medium">英文フォント</div>
                    <div className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                      反映元: {resolved.enFontId.originLabel}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <select
                      value={flat.enFontId}
                      onChange={(e) => setKey('enFontId', e.target.value)}
                      className="rounded border border-[#D2D4D9] bg-white px-2.5 py-1.5 text-xs dark:border-[#323846] dark:bg-[#12151B] dark:text-[#E8EAF0]"
                    >
                      {allFontOptions.map((fo) => (
                        <option key={fo.id} value={fo.id}>
                          {fo.label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={!isOverridden('enFontId')}
                      onClick={() => resetKey('enFontId')}
                      className="rounded p-1.5 text-[#5D6370] hover:bg-[#EFEFEA] disabled:opacity-30 dark:hover:bg-[#232731]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>

              <NumericSettingRow
                label="英文サイズ"
                value={flat.enFontSizePx}
                sliderMin={10}
                sliderMax={42}
                step={0.5}
                unit="px"
                originLabel={resolved.enFontSizePx.originLabel}
                isOverridden={isOverridden('enFontSizePx')}
                onChange={(v) => setKey('enFontSizePx', v)}
                onReset={() => resetKey('enFontSizePx')}
              />

              {/* Font weight */}
              <div className="border-b border-[#E5E5DF] py-3.5 dark:border-[#252A34]">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-medium">英文の太さ</div>
                    <div className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                      反映元: {resolved.enFontWeight.originLabel}
                      {!enFont.supportsWeight(flat.enFontWeight) &&
                        ' · このフォントでは近傍の太さで表示されます'}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <select
                      value={flat.enFontWeight}
                      onChange={(e) => setKey('enFontWeight', Number(e.target.value))}
                      className="rounded border border-[#D2D4D9] bg-white px-2.5 py-1.5 text-xs dark:border-[#323846] dark:bg-[#12151B] dark:text-[#E8EAF0]"
                    >
                      {[300, 400, 500, 600, 700, 800].map((w) => (
                        <option key={w} value={w}>
                          {w}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={!isOverridden('enFontWeight')}
                      onClick={() => resetKey('enFontWeight')}
                      className="rounded p-1.5 text-[#5D6370] hover:bg-[#EFEFEA] disabled:opacity-30 dark:hover:bg-[#232731]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>

              <NumericSettingRow
                label="英文の行間"
                value={flat.enLineHeight}
                sliderMin={1.0}
                sliderMax={3.0}
                step={0.05}
                unit="倍"
                originLabel={resolved.enLineHeight.originLabel}
                isOverridden={isOverridden('enLineHeight')}
                onChange={(v) => setKey('enLineHeight', v)}
                onReset={() => resetKey('enLineHeight')}
              />
              <NumericSettingRow
                label="英文の文字間隔"
                value={flat.enLetterSpacingEm}
                sliderMin={-0.05}
                sliderMax={0.25}
                step={0.005}
                unit="em"
                allowNegative
                originLabel={resolved.enLetterSpacingEm.originLabel}
                isOverridden={isOverridden('enLetterSpacingEm')}
                onChange={(v) => setKey('enLetterSpacingEm', v)}
                onReset={() => resetKey('enLetterSpacingEm')}
              />
              <NumericSettingRow
                label="英文の単語間隔"
                value={flat.enWordSpacingEm}
                sliderMin={-0.1}
                sliderMax={0.6}
                step={0.01}
                unit="em"
                allowNegative
                originLabel={resolved.enWordSpacingEm.originLabel}
                isOverridden={isOverridden('enWordSpacingEm')}
                onChange={(v) => setKey('enWordSpacingEm', v)}
                onReset={() => resetKey('enWordSpacingEm')}
              />
              <NumericSettingRow
                label="英文の段落間隔"
                value={flat.enParagraphSpacingPx}
                sliderMin={0}
                sliderMax={48}
                step={1}
                unit="px"
                originLabel={resolved.enParagraphSpacingPx.originLabel}
                isOverridden={isOverridden('enParagraphSpacingPx')}
                onChange={(v) => setKey('enParagraphSpacingPx', v)}
                onReset={() => resetKey('enParagraphSpacingPx')}
              />
              <NumericSettingRow
                label="英文の上余白"
                value={flat.enMarginTopPx}
                sliderMin={0}
                sliderMax={80}
                step={1}
                unit="px"
                originLabel={resolved.enMarginTopPx.originLabel}
                isOverridden={isOverridden('enMarginTopPx')}
                onChange={(v) => setKey('enMarginTopPx', v)}
                onReset={() => resetKey('enMarginTopPx')}
              />
              <NumericSettingRow
                label="英文の下余白"
                value={flat.enMarginBottomPx}
                sliderMin={0}
                sliderMax={80}
                step={1}
                unit="px"
                originLabel={resolved.enMarginBottomPx.originLabel}
                isOverridden={isOverridden('enMarginBottomPx')}
                onChange={(v) => setKey('enMarginBottomPx', v)}
                onReset={() => resetKey('enMarginBottomPx')}
              />
              <NumericSettingRow
                label="英文の左余白"
                value={flat.enMarginLeftPx}
                sliderMin={0}
                sliderMax={100}
                step={1}
                unit="px"
                originLabel={resolved.enMarginLeftPx.originLabel}
                isOverridden={isOverridden('enMarginLeftPx')}
                onChange={(v) => setKey('enMarginLeftPx', v)}
                onReset={() => resetKey('enMarginLeftPx')}
              />
              <NumericSettingRow
                label="英文の右余白"
                value={flat.enMarginRightPx}
                sliderMin={0}
                sliderMax={100}
                step={1}
                unit="px"
                originLabel={resolved.enMarginRightPx.originLabel}
                isOverridden={isOverridden('enMarginRightPx')}
                onChange={(v) => setKey('enMarginRightPx', v)}
                onReset={() => resetKey('enMarginRightPx')}
              />
              <ColorSettingRow
                label="英文の背景色"
                value={flat.enBgColor}
                swatches={EN_BG_SWATCHES}
                originLabel={resolved.enBgColor.originLabel}
                isOverridden={isOverridden('enBgColor')}
                onChange={(v) => setKey('enBgColor', v)}
                onReset={() => resetKey('enBgColor')}
              />
              <ColorSettingRow
                label="英文の文字色"
                value={flat.enTextColor}
                swatches={EN_TEXT_SWATCHES}
                originLabel={resolved.enTextColor.originLabel}
                isOverridden={isOverridden('enTextColor')}
                onChange={(v) => setKey('enTextColor', v)}
                onReset={() => resetKey('enTextColor')}
              />
              {/* Alignment */}
              <div className="border-b border-[#E5E5DF] py-3.5 dark:border-[#252A34]">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-medium">英文の配置</div>
                    <div className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                      反映元: {resolved.enTextAlign.originLabel}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {(['left', 'justify'] as TextAlignment[]).map((align) => (
                      <button
                        key={align}
                        type="button"
                        onClick={() => setKey('enTextAlign', align)}
                        className={`rounded border px-3 py-1 text-xs ${
                          flat.enTextAlign === align
                            ? 'border-[#1F2A44] bg-[#1F2A44] text-white dark:border-[#3A518C] dark:bg-[#3A518C]'
                            : 'border-[#D2D4D9] dark:border-[#323846]'
                        }`}
                      >
                        {align === 'left' ? '左揃え' : '両端揃え'}
                      </button>
                    ))}
                    <button
                      type="button"
                      disabled={!isOverridden('enTextAlign')}
                      onClick={() => resetKey('enTextAlign')}
                      className="rounded p-1.5 text-[#5D6370] hover:bg-[#EFEFEA] disabled:opacity-30 dark:hover:bg-[#232731]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>
              {/* Scrollbar */}
              <div className="border-b border-[#E5E5DF] py-3.5 dark:border-[#252A34]">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-medium">英文スクロールバー表示</div>
                    <div className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                      反映元: {resolved.enShowScrollbar.originLabel}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={flat.enShowScrollbar}
                      onChange={(e) => setKey('enShowScrollbar', e.target.checked)}
                      className="h-4 w-4 accent-[#1F2A44] dark:accent-[#5A7BE0]"
                    />
                    <button
                      type="button"
                      disabled={!isOverridden('enShowScrollbar')}
                      onClick={() => resetKey('enShowScrollbar')}
                      className="rounded p-1.5 text-[#5D6370] hover:bg-[#EFEFEA] disabled:opacity-30 dark:hover:bg-[#232731]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>
              <ColorSettingRow
                label="ハイライト色"
                value={flat.enHighlightColor}
                swatches={HIGHLIGHT_SWATCHES}
                originLabel={resolved.enHighlightColor.originLabel}
                isOverridden={isOverridden('enHighlightColor')}
                onChange={(v) => setKey('enHighlightColor', v)}
                onReset={() => resetKey('enHighlightColor')}
              />
              <NumericSettingRow
                label="ハイライト透明度"
                value={flat.enHighlightAlpha}
                sliderMin={0.05}
                sliderMax={1.0}
                step={0.05}
                originLabel={resolved.enHighlightAlpha.originLabel}
                isOverridden={isOverridden('enHighlightAlpha')}
                onChange={(v) => setKey('enHighlightAlpha', Math.max(0, Math.min(1, v)))}
                onReset={() => resetKey('enHighlightAlpha')}
              />
            </>
          )}

          {tab === 'ja' && (
            <>
              <div className="border-b border-[#E5E5DF] py-3.5 dark:border-[#252A34]">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-medium">和訳フォント</div>
                    <div className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                      反映元: {resolved.jaFontId.originLabel}
                    </div>
                  </div>
                  {isOverridden('jaFontId') && (
                    <button
                      type="button"
                      onClick={() => resetKey('jaFontId')}
                      className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded border border-[#D2D4D9] px-2 py-1 text-xs text-[#4B515E] hover:bg-[#EFEFEA] dark:border-[#323846] dark:text-[#B4BAC6] dark:hover:bg-[#1E232D]"
                    >
                      <RotateCcw className="h-3 w-3" />
                      リセット
                    </button>
                  )}
                </div>
                <select
                  aria-label="和訳フォント"
                  value={flat.jaFontId}
                  onChange={(e) => setKey('jaFontId', e.target.value)}
                  className="mt-2 w-full rounded border border-[#D2D4D9] bg-white px-2.5 py-2 text-sm dark:border-[#323846] dark:bg-[#161921]"
                >
                  {allFontOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <NumericSettingRow
                label="和訳サイズ"
                value={flat.jaFontSizePx}
                unit="px"
                sliderMin={10}
                sliderMax={36}
                step={1}
                originLabel={resolved.jaFontSizePx.originLabel}
                isOverridden={isOverridden('jaFontSizePx')}
                onChange={(v) => setKey('jaFontSizePx', v)}
                onReset={() => resetKey('jaFontSizePx')}
              />

              <div className="border-b border-[#E5E5DF] py-3.5 dark:border-[#252A34]">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-medium">和訳の太さ</div>
                    <div className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                      反映元: {resolved.jaFontWeight.originLabel}
                    </div>
                  </div>
                  {isOverridden('jaFontWeight') && (
                    <button
                      type="button"
                      onClick={() => resetKey('jaFontWeight')}
                      className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded border border-[#D2D4D9] px-2 py-1 text-xs text-[#4B515E] hover:bg-[#EFEFEA] dark:border-[#323846] dark:text-[#B4BAC6] dark:hover:bg-[#1E232D]"
                    >
                      <RotateCcw className="h-3 w-3" />
                      リセット
                    </button>
                  )}
                </div>
                <div className="mt-2 flex gap-1.5">
                  {[
                    { w: 400, label: '標準 (400)' },
                    { w: 500, label: '中 (500)' },
                    { w: 600, label: 'やや太 (600)' },
                    { w: 700, label: '太字 (700)' },
                  ].map((opt) => (
                    <button
                      key={opt.w}
                      type="button"
                      onClick={() => setKey('jaFontWeight', opt.w)}
                      className={`whitespace-nowrap shrink-0 rounded border px-2.5 py-1.5 text-xs ${
                        flat.jaFontWeight === opt.w
                          ? 'border-[#1F2A44] bg-[#1F2A44] text-white dark:border-[#5A7BE0] dark:bg-[#3A518C]'
                          : 'border-[#D2D4D9] bg-white hover:bg-[#F2F2EE] dark:border-[#323846] dark:bg-[#161921]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <ColorSettingRow
                label="和訳の文字色"
                value={flat.jaTextColor}
                swatches={EN_TEXT_SWATCHES}
                originLabel={resolved.jaTextColor.originLabel}
                isOverridden={isOverridden('jaTextColor')}
                onChange={(hex) => setKey('jaTextColor', hex)}
                onReset={() => resetKey('jaTextColor')}
              />

              <NumericSettingRow
                label="和訳の文字間隔"
                value={flat.jaLetterSpacingEm}
                unit="em"
                sliderMin={-0.05}
                sliderMax={0.25}
                step={0.01}
                originLabel={resolved.jaLetterSpacingEm.originLabel}
                isOverridden={isOverridden('jaLetterSpacingEm')}
                onChange={(v) => setKey('jaLetterSpacingEm', v)}
                onReset={() => resetKey('jaLetterSpacingEm')}
              />

              <NumericSettingRow
                label="和訳の行間"
                value={flat.jaLineHeight}
                sliderMin={1.0}
                sliderMax={3.0}
                step={0.05}
                originLabel={resolved.jaLineHeight.originLabel}
                isOverridden={isOverridden('jaLineHeight')}
                onChange={(v) => setKey('jaLineHeight', v)}
                onReset={() => resetKey('jaLineHeight')}
              />

              <NumericSettingRow
                label="英文と和訳の間隔"
                value={flat.enJaGapPx}
                unit="px"
                sliderMin={0}
                sliderMax={32}
                step={1}
                originLabel={resolved.enJaGapPx.originLabel}
                isOverridden={isOverridden('enJaGapPx')}
                onChange={(v) => setKey('enJaGapPx', v)}
                onReset={() => resetKey('enJaGapPx')}
              />

              <NumericSettingRow
                label="和訳と次の英文の間隔"
                value={flat.jaNextEnGapPx}
                unit="px"
                sliderMin={0}
                sliderMax={48}
                step={1}
                originLabel={resolved.jaNextEnGapPx.originLabel}
                isOverridden={isOverridden('jaNextEnGapPx')}
                onChange={(v) => setKey('jaNextEnGapPx', v)}
                onReset={() => resetKey('jaNextEnGapPx')}
              />
            </>
          )}

          {tab === 'dict' && (
            <>
              <div className="border-b border-[#E5E5DF] py-3.5 dark:border-[#252A34]">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-medium">辞書フォント</div>
                    <div className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                      反映元: {resolved.dictFontId.originLabel}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <select
                      value={flat.dictFontId}
                      onChange={(e) => setKey('dictFontId', e.target.value)}
                      className="rounded border border-[#D2D4D9] bg-white px-2.5 py-1.5 text-xs dark:border-[#323846] dark:bg-[#12151B] dark:text-[#E8EAF0]"
                    >
                      {allFontOptions.map((fo) => (
                        <option key={fo.id} value={fo.id}>
                          {fo.label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={!isOverridden('dictFontId')}
                      onClick={() => resetKey('dictFontId')}
                      className="rounded p-1.5 text-[#5D6370] hover:bg-[#EFEFEA] disabled:opacity-30 dark:hover:bg-[#232731]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>

              <NumericSettingRow
                label="辞書サイズ"
                value={flat.dictFontSizePx}
                sliderMin={10}
                sliderMax={32}
                step={0.5}
                unit="px"
                originLabel={resolved.dictFontSizePx.originLabel}
                isOverridden={isOverridden('dictFontSizePx')}
                onChange={(v) => setKey('dictFontSizePx', v)}
                onReset={() => resetKey('dictFontSizePx')}
              />

              <div className="border-b border-[#E5E5DF] py-3.5 dark:border-[#252A34]">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-medium">辞書の太さ</div>
                    <div className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                      反映元: {resolved.dictFontWeight.originLabel}
                      {!dictFont.supportsWeight(flat.dictFontWeight) &&
                        ' · 近傍の太さで表示されます'}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <select
                      value={flat.dictFontWeight}
                      onChange={(e) => setKey('dictFontWeight', Number(e.target.value))}
                      className="rounded border border-[#D2D4D9] bg-white px-2.5 py-1.5 text-xs dark:border-[#323846] dark:bg-[#12151B] dark:text-[#E8EAF0]"
                    >
                      {[300, 400, 500, 600, 700, 800].map((w) => (
                        <option key={w} value={w}>
                          {w}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={!isOverridden('dictFontWeight')}
                      onClick={() => resetKey('dictFontWeight')}
                      className="rounded p-1.5 text-[#5D6370] hover:bg-[#EFEFEA] disabled:opacity-30 dark:hover:bg-[#232731]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>

              <NumericSettingRow
                label="辞書の行間"
                value={flat.dictLineHeight}
                sliderMin={1.0}
                sliderMax={2.8}
                step={0.05}
                unit="倍"
                originLabel={resolved.dictLineHeight.originLabel}
                isOverridden={isOverridden('dictLineHeight')}
                onChange={(v) => setKey('dictLineHeight', v)}
                onReset={() => resetKey('dictLineHeight')}
              />
              <NumericSettingRow
                label="辞書の文字間隔"
                value={flat.dictLetterSpacingEm}
                sliderMin={-0.05}
                sliderMax={0.25}
                step={0.005}
                unit="em"
                allowNegative
                originLabel={resolved.dictLetterSpacingEm.originLabel}
                isOverridden={isOverridden('dictLetterSpacingEm')}
                onChange={(v) => setKey('dictLetterSpacingEm', v)}
                onReset={() => resetKey('dictLetterSpacingEm')}
              />
              <NumericSettingRow
                label="辞書の単語間隔"
                value={flat.dictWordSpacingEm}
                sliderMin={-0.1}
                sliderMax={0.5}
                step={0.01}
                unit="em"
                allowNegative
                originLabel={resolved.dictWordSpacingEm.originLabel}
                isOverridden={isOverridden('dictWordSpacingEm')}
                onChange={(v) => setKey('dictWordSpacingEm', v)}
                onReset={() => resetKey('dictWordSpacingEm')}
              />
              <NumericSettingRow
                label="辞書の段落間隔"
                value={flat.dictParagraphSpacingPx}
                sliderMin={0}
                sliderMax={32}
                step={1}
                unit="px"
                originLabel={resolved.dictParagraphSpacingPx.originLabel}
                isOverridden={isOverridden('dictParagraphSpacingPx')}
                onChange={(v) => setKey('dictParagraphSpacingPx', v)}
                onReset={() => resetKey('dictParagraphSpacingPx')}
              />
              <NumericSettingRow
                label="辞書の上余白"
                value={flat.dictMarginTopPx}
                sliderMin={0}
                sliderMax={60}
                step={1}
                unit="px"
                originLabel={resolved.dictMarginTopPx.originLabel}
                isOverridden={isOverridden('dictMarginTopPx')}
                onChange={(v) => setKey('dictMarginTopPx', v)}
                onReset={() => resetKey('dictMarginTopPx')}
              />
              <NumericSettingRow
                label="辞書の下余白"
                value={flat.dictMarginBottomPx}
                sliderMin={0}
                sliderMax={60}
                step={1}
                unit="px"
                originLabel={resolved.dictMarginBottomPx.originLabel}
                isOverridden={isOverridden('dictMarginBottomPx')}
                onChange={(v) => setKey('dictMarginBottomPx', v)}
                onReset={() => resetKey('dictMarginBottomPx')}
              />
              <NumericSettingRow
                label="辞書の左余白"
                value={flat.dictMarginLeftPx}
                sliderMin={0}
                sliderMax={80}
                step={1}
                unit="px"
                originLabel={resolved.dictMarginLeftPx.originLabel}
                isOverridden={isOverridden('dictMarginLeftPx')}
                onChange={(v) => setKey('dictMarginLeftPx', v)}
                onReset={() => resetKey('dictMarginLeftPx')}
              />
              <NumericSettingRow
                label="辞書の右余白"
                value={flat.dictMarginRightPx}
                sliderMin={0}
                sliderMax={80}
                step={1}
                unit="px"
                originLabel={resolved.dictMarginRightPx.originLabel}
                isOverridden={isOverridden('dictMarginRightPx')}
                onChange={(v) => setKey('dictMarginRightPx', v)}
                onReset={() => resetKey('dictMarginRightPx')}
              />
              <ColorSettingRow
                label="辞書の背景色"
                value={flat.dictBgColor}
                swatches={DICT_BG_SWATCHES}
                originLabel={resolved.dictBgColor.originLabel}
                isOverridden={isOverridden('dictBgColor')}
                onChange={(v) => setKey('dictBgColor', v)}
                onReset={() => resetKey('dictBgColor')}
              />
              <ColorSettingRow
                label="辞書の文字色"
                value={flat.dictTextColor}
                swatches={DICT_TEXT_SWATCHES}
                originLabel={resolved.dictTextColor.originLabel}
                isOverridden={isOverridden('dictTextColor')}
                onChange={(v) => setKey('dictTextColor', v)}
                onReset={() => resetKey('dictTextColor')}
              />
              <div className="border-b border-[#E5E5DF] py-3.5 dark:border-[#252A34]">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-medium">辞書の配置</div>
                    <div className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                      反映元: {resolved.dictTextAlign.originLabel}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {(['left', 'justify'] as TextAlignment[]).map((align) => (
                      <button
                        key={align}
                        type="button"
                        onClick={() => setKey('dictTextAlign', align)}
                        className={`rounded border px-3 py-1 text-xs ${
                          flat.dictTextAlign === align
                            ? 'border-[#1F2A44] bg-[#1F2A44] text-white dark:border-[#3A518C] dark:bg-[#3A518C]'
                            : 'border-[#D2D4D9] dark:border-[#323846]'
                        }`}
                      >
                        {align === 'left' ? '左揃え' : '両端揃え'}
                      </button>
                    ))}
                    <button
                      type="button"
                      disabled={!isOverridden('dictTextAlign')}
                      onClick={() => resetKey('dictTextAlign')}
                      className="rounded p-1.5 text-[#5D6370] hover:bg-[#EFEFEA] disabled:opacity-30 dark:hover:bg-[#232731]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>
              <div className="border-b border-[#E5E5DF] py-3.5 dark:border-[#252A34]">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-medium">辞書スクロールバー表示</div>
                    <div className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                      反映元: {resolved.dictShowScrollbar.originLabel}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={flat.dictShowScrollbar}
                      onChange={(e) => setKey('dictShowScrollbar', e.target.checked)}
                      className="h-4 w-4 accent-[#1F2A44] dark:accent-[#5A7BE0]"
                    />
                    <button
                      type="button"
                      disabled={!isOverridden('dictShowScrollbar')}
                      onClick={() => resetKey('dictShowScrollbar')}
                      className="rounded p-1.5 text-[#5D6370] hover:bg-[#EFEFEA] disabled:opacity-30 dark:hover:bg-[#232731]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}

          {tab === 'view' && (
            <>
              <div className="border-b border-[#E5E5DF] py-3.5 dark:border-[#252A34]">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-medium">画面の常時点灯 (Wake Lock)</div>
                    <div className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                      反映元: {resolved.keepScreenOn.originLabel} · 対応ブラウザで有効
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={flat.keepScreenOn}
                      onChange={(e) => setKey('keepScreenOn', e.target.checked)}
                      className="h-4 w-4 accent-[#1F2A44] dark:accent-[#5A7BE0]"
                    />
                    <button
                      type="button"
                      disabled={!isOverridden('keepScreenOn')}
                      onClick={() => resetKey('keepScreenOn')}
                      className="rounded p-1.5 text-[#5D6370] hover:bg-[#EFEFEA] disabled:opacity-30 dark:hover:bg-[#232731]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>

              <div className="border-b border-[#E5E5DF] py-3.5 dark:border-[#252A34]">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-medium">画面向きの指定</div>
                    <div className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                      反映元: {resolved.orientationPref.originLabel} · 端末/PWA対応時のみ固定されます
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <select
                      value={flat.orientationPref}
                      onChange={(e) => setKey('orientationPref', e.target.value as OrientationPref)}
                      className="rounded border border-[#D2D4D9] bg-white px-2.5 py-1.5 text-xs dark:border-[#323846] dark:bg-[#12151B] dark:text-[#E8EAF0]"
                    >
                      <option value="auto">自動</option>
                      <option value="portrait">縦向き</option>
                      <option value="landscape">横向き</option>
                    </select>
                    <button
                      type="button"
                      disabled={!isOverridden('orientationPref')}
                      onClick={() => resetKey('orientationPref')}
                      className="rounded p-1.5 text-[#5D6370] hover:bg-[#EFEFEA] disabled:opacity-30 dark:hover:bg-[#232731]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>

              <div className="border-b border-[#E5E5DF] py-3.5 dark:border-[#252A34]">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-medium">全画面表示</div>
                    <div className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                      反映元: {resolved.fullscreenReader.originLabel}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={flat.fullscreenReader}
                      onChange={(e) => setKey('fullscreenReader', e.target.checked)}
                      className="h-4 w-4 accent-[#1F2A44] dark:accent-[#5A7BE0]"
                    />
                    <button
                      type="button"
                      disabled={!isOverridden('fullscreenReader')}
                      onClick={() => resetKey('fullscreenReader')}
                      className="rounded p-1.5 text-[#5D6370] hover:bg-[#EFEFEA] disabled:opacity-30 dark:hover:bg-[#232731]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>

              <div className="border-b border-[#E5E5DF] py-3.5 dark:border-[#252A34]">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-medium">読書位置（％）表示</div>
                    <div className="mt-0.5 text-xs text-[#6B707B] dark:text-[#8E96A6]">
                      反映元: {resolved.showReadingProgress.originLabel}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={flat.showReadingProgress}
                      onChange={(e) => setKey('showReadingProgress', e.target.checked)}
                      className="h-4 w-4 accent-[#1F2A44] dark:accent-[#5A7BE0]"
                    />
                    <button
                      type="button"
                      disabled={!isOverridden('showReadingProgress')}
                      onClick={() => resetKey('showReadingProgress')}
                      className="rounded p-1.5 text-[#5D6370] hover:bg-[#EFEFEA] disabled:opacity-30 dark:hover:bg-[#232731]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      </main>

      <ConfirmDialog
        open={showUnsavedDialog}
        title="未適用の変更があります"
        message="変更を破棄して戻りますか？"
        confirmLabel="破棄して戻る"
        destructive
        onCancel={() => setShowUnsavedDialog(false)}
        onConfirm={() => {
          setShowUnsavedDialog(false);
          onCancel();
        }}
      />

      <ConfirmDialog
        open={showResetAllConfirm}
        title="このスコープの設定をリセット"
        message="このスコープで個別に変更したすべての項目をクリアし、上位設定（または初期値）へ戻します。よろしいですか？"
        confirmLabel="リセット"
        destructive
        onCancel={() => setShowResetAllConfirm(false)}
        onConfirm={() => {
          setDraft({});
          onDraftChange?.({});
          setShowResetAllConfirm(false);
        }}
      />
    </div>
  );
};
