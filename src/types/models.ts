export type CharsetName = 'UTF-8' | 'UTF-16LE' | 'UTF-16BE' | 'Shift_JIS' | 'EUC-JP';

export type SortMode = 'manual' | 'name' | 'createdAt' | 'lastReadAt';
export type SortDirection = 'asc' | 'desc';

export type ThemeMode = 'light' | 'dark' | 'system';

export type ScreenName =
  | 'library'
  | 'reader'
  | 'vocabulary'
  | 'displaySettings'
  | 'globalSettings'
  | 'dictionaryManager'
  | 'fontManager'
  | 'backupRestore';

export type SettingsScope = 'global' | 'folder' | 'document';

export type TextAlignment = 'left' | 'justify';
export type OrientationPref = 'auto' | 'portrait' | 'landscape';

export interface FolderItem {
  id: string;
  name: string;
  parentId: string | null;
  manualOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface DocumentItem {
  id: string;
  title: string;
  folderId: string | null;
  charset: CharsetName;
  rawBytes: ArrayBuffer;
  content: string;
  charCount: number;
  wordCount: number;
  manualOrder: number;
  createdAt: number;
  updatedAt: number;
  lastReadAt: number | null;
  contentHash: string;
  /** Optional interlinear Japanese translation text, aligned line-by-line by hard '\n' breaks (legacy/manual helper). Never alters English `content` or offsets. */
  translationText?: string;
  /** Optional per-document translation visibility toggle (default: false). */
  showTranslation?: boolean;
  /** Whether the stored translation was imported from AI JSON or edited manually. */
  translationSource?: 'ai' | 'auto' | 'manual';
  /** Content hash of the English document when the translation was saved. */
  translationContentHash?: string;
  /** Timestamp (ms) when the translation was last updated. */
  translationUpdatedAt?: number;
  /** Sentence-level AI translation & phrase alignment map (strictly offline in IndexedDB). */
  aiTranslation?: AiTranslationData;
}

export interface DocumentSummary {
  id: string;
  title: string;
  folderId: string | null;
  charset: CharsetName;
  charCount: number;
  wordCount: number;
  manualOrder: number;
  createdAt: number;
  updatedAt: number;
  lastReadAt: number | null;
  contentHash: string;
  hasTranslation?: boolean;
  showTranslation?: boolean;
  translationSource?: 'ai' | 'auto' | 'manual';
  translationUpToDate?: boolean;
  aiTranslatedCount?: number;
  aiPhraseCount?: number;
}

export interface ReadingPosition {
  documentId: string;
  charOffset: number;
  splitRatio: number;
  updatedAt: number;
}

export interface DictionarySourceMeta {
  source_id: string;
  name: string;
  version: string;
  license_name: string;
  source_url: string;
  fetched_date: string;
  data_nature: string;
  display_order: number;
  entry_count: number;
  idiom_count: number;
  sense_count: number;
}

export type EntryKind =
  | 'single_word'
  | 'phrasal_verb'
  | 'idiom'
  | 'fixed_expression'
  | 'compound'
  | 'technical_term'
  | 'proper_noun'
  | 'multi_word_unknown';

export interface RedirectTraceExample {
  inEntries: boolean;
  inflections: string[];
  variants: Array<{
    target: string;
    relation: string;
    source: string;
    targetInDict: boolean;
  }>;
  resolvesTo: string[];
  searchable: boolean;
}

export interface DictionaryMetaJson {
  schemaVersion?: number;
  version: string;
  builtAt: string;
  contentDigest?: string;
  sourceOrder: string[];
  sources: DictionarySourceMeta[];
  totals: {
    entries: number;
    singleWords: number;
    multiWordEntries?: number;
    idiomEntries: number;
    idiomsClassified?: number;
    senses: number;
    inflectionForms: number;
    inflectionPairs?: number;
    variantForms?: number;
    variantPairs?: number;
    idiomPatterns: number;
    idiomAnchors: number;
    separablePatterns?: number;
    passivePatterns?: number;
    entriesWithIpa?: number;
    rawIpaEntries?: number;
  };
  entryKindBreakdown?: Record<string, number>;
  patternTypeBreakdown?: Record<string, number>;
  redirectAudit?: {
    jawiktDeferredEntries: number;
    resolvedDirect: number;
    resolvedMultihop: number;
    retainedAsStandalone: number;
    cyclesBlocked: number;
    variantPairs: number;
    variantForms: number;
    variantRelationBreakdown: Record<string, number>;
    exampleTraces: Record<string, RedirectTraceExample>;
  };
  metaKv: Record<string, string>;
  licenseFiles?: string[];
  shards: Record<string, { raw: number; gz: number; count: number; sha256?: string }>;
  aux: {
    inflections: { raw: number; gz: number; sha256?: string };
    idioms: { raw: number; gz: number; sha256?: string };
    variants?: { raw: number; gz: number; sha256?: string };
  };
  grandTotalRaw: number;
  grandTotalGz: number;
}

export interface MediaRef {
  kind: 'image' | 'audio';
  path: string;
  alt?: string;
}

export interface DictionarySense {
  sourceId: string;
  sourceOrder: number;
  senseOrder: number;
  pos: string;
  senseText: string;
  usageNote?: string;
  grammarPattern?: string;
  exampleEn?: string;
  exampleJa?: string;
}

export interface DictionaryEntry {
  headword: string;
  normalizedHeadword: string;
  ipa: string;
  primaryPos: string;
  isIdiom: boolean;
  entryKind?: EntryKind;
  senses: DictionarySense[];
  dictId: string;
  dictName: string;
  matchedReason?: string;
  isReferenceOnly?: boolean;
  mediaRefs?: MediaRef[];
}

export interface RegisteredEntry {
  id: string;
  documentId: string;
  headword: string;
  normalizedHeadword: string;
  ipa: string;
  primaryPos: string;
  isIdiom: boolean;
  senses: DictionarySense[];
  dictId: string;
  dictName: string;
  registeredAt: number;
  registeredOrder: number;
}

export interface ExternalDictionaryMeta {
  id: string;
  name: string;
  format: 'txt' | 'tsv' | 'csv' | 'json' | 'stardict' | 'mdict' | 'epwing';
  entryCount: number;
  senseCount: number;
  idiomCount: number;
  sourceNote: string;
  importedAt: number;
  supportsHtmlStripped: boolean;
}

export interface ImportedFontMeta {
  id: string;
  name: string;
  familyName: string;
  fileName: string;
  format: 'ttf' | 'otf';
  byteSize: number;
  importedAt: number;
}

export interface ImportedFontRecord extends ImportedFontMeta {
  data: ArrayBuffer;
}

/**
 * 17 English Reader properties + 8 Japanese Translation properties + 15 Dictionary Panel properties + 4 View properties
 * Kept strictly independent so adjusting one never affects the others.
 */
export interface DisplaySettings {
  // --- English Panel (17 items) ---
  enFontId: string;
  enFontSizePx: number;
  enFontWeight: number;
  enLineHeight: number;
  enLetterSpacingEm: number;
  enWordSpacingEm: number;
  enParagraphSpacingPx: number;
  enMarginTopPx: number;
  enMarginBottomPx: number;
  enMarginLeftPx: number;
  enMarginRightPx: number;
  enBgColor: string;
  enTextColor: string;
  enTextAlign: TextAlignment;
  enShowScrollbar: boolean;
  enHighlightColor: string;
  enHighlightAlpha: number;

  // --- Interlinear Japanese Translation (8 items) ---
  jaFontId: string;
  jaFontSizePx: number;
  jaFontWeight: number;
  jaTextColor: string;
  jaLetterSpacingEm: number;
  jaLineHeight: number;
  enJaGapPx: number;
  jaNextEnGapPx: number;

  // --- Dictionary Panel (15 items) ---
  dictFontId: string;
  dictFontSizePx: number;
  dictFontWeight: number;
  dictLineHeight: number;
  dictLetterSpacingEm: number;
  dictWordSpacingEm: number;
  dictParagraphSpacingPx: number;
  dictMarginTopPx: number;
  dictMarginBottomPx: number;
  dictMarginLeftPx: number;
  dictMarginRightPx: number;
  dictBgColor: string;
  dictTextColor: string;
  dictTextAlign: TextAlignment;
  dictShowScrollbar: boolean;

  // --- View / Device (4 items) ---
  keepScreenOn: boolean;
  orientationPref: OrientationPref;
  fullscreenReader: boolean;
  showReadingProgress: boolean;
}

export type DisplaySettingKey = keyof DisplaySettings;

export interface DisplayOverrideRecord {
  id: string; // e.g. 'global', 'folder:<id>', 'document:<id>'
  scope: SettingsScope;
  targetId: string; // 'global' or folderId or documentId
  values: Partial<DisplaySettings>;
  updatedAt: number;
}

export interface ResolvedDisplayValue<K extends DisplaySettingKey = DisplaySettingKey> {
  value: DisplaySettings[K];
  originScope: SettingsScope | 'default';
  originTargetId: string;
  originLabel: string;
}

export type ResolvedDisplaySettings = {
  [K in DisplaySettingKey]: ResolvedDisplayValue<K>;
};

export interface AppPreferences {
  themeMode: ThemeMode;
  longPressMs: number;
  longPressMoveCancelPx: number;
  hapticFeedback: boolean;
  activeDictId: string; // 'bundled' or external dict id
  defaultSplitRatio: number;
  sortMode: SortMode;
  sortDirection: SortDirection;
}

export interface AiPhraseAlignment {
  sentenceId: string;
  startTokenId: string;
  endTokenId: string;
  startOffset: number;
  endOffset: number;
  en: string;
  ja: string;
}

export interface AiSentenceTranslation {
  id: string;
  startOffset: number;
  endOffset: number;
  en: string;
  ja: string;
  phrases: AiPhraseAlignment[];
  updatedAt: number;
}

export interface AiTranslationData {
  schemaVersion: number;
  contentHash: string;
  sentences: Record<string, AiSentenceTranslation>;
  updatedAt: number;
}

export interface AiTranslationPromptChunk {
  partIndex: number;
  totalParts: number;
  sentenceIds: string[];
  startId: string;
  endId: string;
  promptText: string;
}

export interface AiTranslationImportReport {
  ok: boolean;
  errors: string[];
  warnings: string[];
  importedSentenceCount: number;
  importedPhraseCount: number;
  totalSentenceCount: number;
  missingSentenceIds: string[];
  data: AiTranslationData | null;
}

export type RangeTranslationStatus =
  | 'exact'
  | 'combined'
  | 'not_found'
  | 'no_ai_translation';

export interface RangeTranslationResult {
  query: string;
  status: RangeTranslationStatus;
  startOffset: number;
  endOffset: number;
  translatedText?: string;
  matchedPhrases?: AiPhraseAlignment[];
  errorMessage?: string;
}

export interface TokenSpan {
  index: number;
  text: string;
  lower: string;
  start: number;
  end: number;
}

export interface HighlightRange {
  start: number;
  end: number;
}

export interface LookupResult {
  query: string;
  isManual: boolean;
  entries: DictionaryEntry[];
  highlightRange: HighlightRange | null;
  sentenceTokens: TokenSpan[];
  tappedToken: TokenSpan | null;
  elapsedMs: number;
  notFound: boolean;
  errorMessage?: string;
  requestId?: number;
  workerTimings?: {
    startMs: number;
    endMs: number;
  };
}

export interface BackupManifest {
  schemaVersion: number;
  appName: string;
  createdAt: number;
  counts: {
    folders: number;
    documents: number;
    readingPositions: number;
    displayOverrides: number;
    registeredEntries: number;
    externalDicts: number;
    externalDictResources?: number;
    importedFonts: number;
  };
  checksums: Record<string, string>;
}

export interface BackupValidationResult {
  valid: boolean;
  manifest: BackupManifest | null;
  errors: string[];
  warnings: string[];
}
