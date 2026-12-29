import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  BookMarked,
  Download,
  Languages,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { DictionaryResultsView } from '../components/DictionaryResultsView';
import { RangeTranslationCard } from '../components/RangeTranslationCard';
import { TranslationManagerModal } from '../components/TranslationManagerModal';
import {
  lookupDocAtOffset,
  lookupDocRange,
  lookupManualQuery,
  registerDocumentInWorker,
  speakEnglishOffline,
  unregisterDocumentInWorker,
} from '../engine/dictionaryStore';
import {
  buildPhraseSupplementPrompt,
  lookupRangePhraseTranslation,
  parseAndMergePhraseSupplement,
} from '../engine/aiTranslation';
import { hexToRgba, resolveFontFamily } from '../engine/displaySettings';
import { segmentEnglishDocument } from '../engine/sentenceSegmenter';
import { findTokenAtOffset, splitIntoParagraphBlocks } from '../engine/tokenizer';
import {
  hasAnyTranslation,
  splitTranslationLines,
} from '../engine/translation';
import type {
  AiTranslationData,
  AppPreferences,
  DictionaryEntry,
  DictionarySourceMeta,
  DisplaySettings,
  DocumentItem,
  ExternalDictionaryMeta,
  HighlightRange,
  ImportedFontMeta,
  LookupResult,
  RangeTranslationResult,
} from '../types/models';

interface ReaderScreenProps {
  document: DocumentItem;
  displaySettings: DisplaySettings;
  prefs: AppPreferences;
  importedFonts: ImportedFontMeta[];
  externalDicts: ExternalDictionaryMeta[];
  sourcesMeta?: DictionarySourceMeta[];
  registeredHeadwords: Set<string>;
  initialCharOffset: number;
  initialSplitRatio: number;
  onSavePosition: (charOffset: number, splitRatio: number) => void;
  onBack: () => void;
  onOpenDisplaySettings: () => void;
  onOpenVocabulary: () => void;
  onExportAnki: () => void;
  onRegisterEntry: (entry: DictionaryEntry, autoRegistered: boolean, targetDocId?: string) => Promise<void>;
  onRegisterEntriesBatch: (entries: DictionaryEntry[], targetDocId: string) => Promise<void>;
  onUnregisterEntry: (normalizedHeadword: string) => Promise<void>;
  onToggleTranslation: () => Promise<void>;
  onSaveAiTranslation: (data: AiTranslationData | undefined, clearLegacy?: boolean) => Promise<void>;
  onSaveTranslation: (translationText: string | undefined) => Promise<void>;
  onDeleteAllTranslations: () => Promise<void>;
  onNotify: (msg: string) => void;
}

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function renderTextWithHighlight(
  text: string,
  baseStart: number,
  highlightRange: HighlightRange | null,
  highlightBg: string
): React.ReactNode {
  if (
    !highlightRange ||
    highlightRange.end <= baseStart ||
    highlightRange.start >= baseStart + text.length
  ) {
    return <span data-seg-start={baseStart}>{text}</span>;
  }
  const relStart = Math.max(0, highlightRange.start - baseStart);
  const relEnd = Math.min(text.length, highlightRange.end - baseStart);
  const before = text.slice(0, relStart);
  const mid = text.slice(relStart, relEnd);
  const after = text.slice(relEnd);
  return (
    <>
      {before && <span data-seg-start={baseStart}>{before}</span>}
      <span
        data-seg-start={baseStart + relStart}
        data-testid="reader-highlight"
        style={{
          backgroundColor: highlightBg,
          borderRadius: '2px',
        }}
      >
        {mid}
      </span>
      {after && <span data-seg-start={baseStart + relEnd}>{after}</span>}
    </>
  );
}

/**
 * Resolves a viewport (clientX, clientY) point to a logical char offset inside `document.content`
 * using browser caret APIs + parent paragraph `data-start`. Works identically under any font,
 * size, lineHeight, letterSpacing, wordSpacing, or justify alignment.
 */
function resolveCharOffsetFromPoint(clientX: number, clientY: number): number | null {
  let node: Node | null = null;
  let localOffset = 0;

  const docAny = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };

  if (typeof docAny.caretRangeFromPoint === 'function') {
    const range = docAny.caretRangeFromPoint(clientX, clientY);
    if (range) {
      node = range.startContainer;
      localOffset = range.startOffset;
    }
  } else if (typeof docAny.caretPositionFromPoint === 'function') {
    const pos = docAny.caretPositionFromPoint(clientX, clientY);
    if (pos) {
      node = pos.offsetNode;
      localOffset = pos.offset;
    }
  }

  if (!node) return null;

  // Walk up to find the span holding data-start (strictly ignoring translation lines)
  let el: HTMLElement | null =
    node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement);
  if (el?.closest('[data-translation-block="true"]')) return null;
  while (el && el.dataset.segStart === undefined) {
    el = el.parentElement;
  }
  if (!el) return null;
  const segStart = Number(el.dataset.segStart);
  if (!Number.isFinite(segStart)) return null;

  if (node.nodeType !== Node.TEXT_NODE) return null;
  const textLen = node.textContent?.length ?? 0;
  if (textLen === 0) return null;

  // Verify the pointer coordinate actually lies inside the resolved character/word glyph box
  // (with a small touch tolerance) so long-pressing blank margins/whitespace never triggers lookup.
  const TOUCH_TOL_PX = 3;
  const hitTestChar = (idx: number): boolean => {
    if (idx < 0 || idx >= textLen) return false;
    try {
      const charRange = document.createRange();
      charRange.setStart(node!, idx);
      charRange.setEnd(node!, idx + 1);
      const rects = charRange.getClientRects();
      for (let i = 0; i < rects.length; i++) {
        const r = rects[i];
        if (r.width === 0 && r.height === 0) continue;
        if (
          clientX >= r.left - TOUCH_TOL_PX &&
          clientX <= r.right + TOUCH_TOL_PX &&
          clientY >= r.top - TOUCH_TOL_PX &&
          clientY <= r.bottom + TOUCH_TOL_PX
        ) {
          return true;
        }
      }
    } catch {
      return false;
    }
    return false;
  };

  if (hitTestChar(localOffset)) {
    return segStart + localOffset;
  }
  if (localOffset > 0 && hitTestChar(localOffset - 1)) {
    return segStart + localOffset - 1;
  }
  return null;
}

function resolveWordBoundsAtPoint(
  fullText: string,
  clientX: number,
  clientY: number
): HighlightRange | null {
  const offset = resolveCharOffsetFromPoint(clientX, clientY);
  if (offset === null) return null;
  const { token } = findTokenAtOffset(fullText, offset);
  if (!token) return null;
  return { start: token.start, end: token.end };
}

/**
 * Finds the exact DOM Range rect for a logical character offset within `scroller`,
 * returning the desired `scrollTop` that places that exact character line at the viewport top.
 */
function findScrollTopForCharOffset(
  scroller: HTMLElement,
  targetOffset: number,
  topPaddingPx: number
): number | null {
  const blocks = scroller.querySelectorAll<HTMLElement>('[data-p-start]');
  let targetBlock: HTMLElement | null = null;
  for (const el of blocks) {
    const start = Number(el.dataset.pStart);
    const end = Number(el.dataset.pEnd);
    if (targetOffset >= start && targetOffset <= end + 1) {
      targetBlock = el;
      break;
    }
    if (start > targetOffset) {
      targetBlock = el;
      break;
    }
    targetBlock = el;
  }
  if (!targetBlock) return null;

  const scrollerRect = scroller.getBoundingClientRect();
  const spans = targetBlock.querySelectorAll<HTMLElement>('[data-seg-start]');
  for (const span of spans) {
    const segStart = Number(span.dataset.segStart);
    const textNode = span.firstChild;
    if (!textNode || textNode.nodeType !== Node.TEXT_NODE) continue;
    const textLen = textNode.textContent?.length ?? 0;
    const segEnd = segStart + textLen;
    if (targetOffset >= segStart && targetOffset <= segEnd) {
      const localOff = Math.max(0, Math.min(textLen, targetOffset - segStart));
      try {
        const range = document.createRange();
        const endOff = Math.min(textLen, localOff + (localOff < textLen ? 1 : 0));
        range.setStart(textNode, localOff);
        range.setEnd(textNode, endOff);
        const rects = range.getClientRects();
        const rect = rects[0] ?? range.getBoundingClientRect();
        if (rect && (rect.height > 0 || rect.top !== 0)) {
          return Math.max(0, scroller.scrollTop + (rect.top - scrollerRect.top) - topPaddingPx);
        }
      } catch {
        // Fallback below
      }
    }
  }

  // Fallback for blank lines or empty paragraphs
  const blockRect = targetBlock.getBoundingClientRect();
  return Math.max(0, scroller.scrollTop + (blockRect.top - scrollerRect.top) - topPaddingPx);
}

/**
 * Reads the exact logical character offset currently sitting at the top edge of `scroller`
 * using browser caret APIs (fallback to Range.getClientRects() line scan).
 */
function measureTopCharOffset(scroller: HTMLElement, topPaddingPx: number): number {
  const rect = scroller.getBoundingClientRect();
  const sampleX = rect.left + Math.min(48, Math.max(12, rect.width * 0.15));
  const sampleY = rect.top + Math.max(4, topPaddingPx);

  const fromPoint = resolveCharOffsetFromPoint(sampleX, sampleY);
  if (fromPoint !== null) return Math.max(0, fromPoint);

  // Fallback: inspect paragraphs near viewport top with Range rects
  const blocks = scroller.querySelectorAll<HTMLElement>('[data-p-start]');
  for (const el of blocks) {
    const br = el.getBoundingClientRect();
    if (br.bottom < sampleY) continue;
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
          if (rr.bottom < sampleY) {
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
  return 0;
}

export const ReaderScreen: React.FC<ReaderScreenProps> = ({
  document: doc,
  displaySettings: ds,
  prefs,
  importedFonts,
  externalDicts,
  sourcesMeta,
  registeredHeadwords,
  initialCharOffset,
  initialSplitRatio,
  onSavePosition,
  onBack,
  onOpenDisplaySettings,
  onOpenVocabulary,
  onExportAnki,
  onRegisterEntry,
  onRegisterEntriesBatch,
  onUnregisterEntry,
  onToggleTranslation,
  onSaveAiTranslation,
  onSaveTranslation,
  onDeleteAllTranslations,
  onNotify,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const readerScrollRef = useRef<HTMLDivElement>(null);
  const dictScrollRef = useRef<HTMLDivElement>(null);

  const [splitRatio, setSplitRatio] = useState<number>(
    Math.max(0.2, Math.min(0.82, initialSplitRatio || prefs.defaultSplitRatio || 0.56))
  );
  const [menuVisible, setMenuVisible] = useState(false);
  const [lookupResult, setLookupResult] = useState<LookupResult | null>(null);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [rangeTranslation, setRangeTranslation] = useState<RangeTranslationResult | null>(null);
  const [highlightRange, setHighlightRange] = useState<HighlightRange | null>(null);
  const [isRangeSelecting, setIsRangeSelecting] = useState(false);
  const [translationModalOpen, setTranslationModalOpen] = useState(false);
  const [translationModalTab, setTranslationModalTab] = useState<'ai' | 'review' | 'legacy'>('ai');
  const [manualQuery, setManualQuery] = useState('');
  const [progressPct, setProgressPct] = useState(0);

  // Track exact logical character offset at top of viewport
  const currentCharOffsetRef = useRef<number>(initialCharOffset);
  const splitRatioRef = useRef<number>(splitRatio);
  const isRestoringScrollRef = useRef<boolean>(false);
  const lastProgrammaticTopRef = useRef<number | null>(null);
  const [positionRestored, setPositionRestored] = useState<boolean>(false);
  const hasMountedReanchorRef = useRef<boolean>(false);
  const positionSaveTimerRef = useRef<number | null>(null);
  const lookupSeqRef = useRef<number>(0);
  const activeDocIdRef = useRef<string>(doc.id);
  useEffect(() => {
    activeDocIdRef.current = doc.id;
  }, [doc.id]);

  // Long-press + optional drag range selection pointer tracking
  const pressStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    timerId: number | null;
    triggered: boolean;
    moved: boolean;
    anchorBounds: HighlightRange | null;
    rangeBounds: HighlightRange | null;
    isMultiWordDrag: boolean;
    seq: number;
  } | null>(null);
  const togglePressRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    timerId: number | null;
    triggered: boolean;
    moved: boolean;
  } | null>(null);
  const draggingDividerRef = useRef(false);

  useEffect(() => {
    splitRatioRef.current = splitRatio;
  }, [splitRatio]);

  // Wake Lock API for keepScreenOn
  useEffect(() => {
    let lock: WakeLockSentinel | null = null;
    let active = true;
    const req = async () => {
      if (ds.keepScreenOn && 'wakeLock' in navigator) {
        try {
          lock = await navigator.wakeLock.request('screen');
          if (!active) await lock.release();
        } catch {
          // Silently ignore if denied by browser/battery mode
        }
      }
    };
    void req();
    return () => {
      active = false;
      if (lock) void lock.release().catch(() => undefined);
    };
  }, [ds.keepScreenOn]);

  // Fullscreen toggle synced with displaySettings.fullscreenReader
  useEffect(() => {
    if (ds.fullscreenReader && !document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => undefined);
    } else if (!ds.fullscreenReader && document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => undefined);
    }
  }, [ds.fullscreenReader]);

  const paragraphs = useMemo(() => splitIntoParagraphBlocks(doc.content), [doc.content]);
  const sentences = useMemo(() => segmentEnglishDocument(doc.content), [doc.content]);
  const validAiData = useMemo(
    () =>
      doc.aiTranslation && doc.aiTranslation.contentHash === doc.contentHash
        ? doc.aiTranslation
        : undefined,
    [doc.aiTranslation, doc.contentHash]
  );
  const hasAiTranslation = useMemo(
    () =>
      Boolean(
        validAiData &&
          Object.values(validAiData.sentences).some((s) => Boolean(s.ja && s.ja.trim()))
      ),
    [validAiData]
  );
  const jaLines = useMemo(
    () => splitTranslationLines(doc.translationText),
    [doc.translationText]
  );
  const hasTranslation = hasAnyTranslation(doc);
  const showTranslation = Boolean(doc.showTranslation);

  const enFont = useMemo(
    () => resolveFontFamily(ds.enFontId, importedFonts),
    [ds.enFontId, importedFonts]
  );
  const jaFont = useMemo(
    () => resolveFontFamily(ds.jaFontId, importedFonts),
    [ds.jaFontId, importedFonts]
  );
  const dictFont = useMemo(
    () => resolveFontFamily(ds.dictFontId, importedFonts),
    [ds.dictFontId, importedFonts]
  );

  // Scroll restoration using DOM Range.getClientRects() for exact line accuracy
  const scrollToLogicalOffset = useCallback(
    (targetOffset: number, markRestored = false) => {
      const scroller = readerScrollRef.current;
      if (!scroller) return;
      isRestoringScrollRef.current = true;
      if (targetOffset <= 0 || doc.content.length === 0) {
        scroller.scrollTop = 0;
        lastProgrammaticTopRef.current = scroller.scrollTop;
        setProgressPct(0);
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            isRestoringScrollRef.current = false;
            lastProgrammaticTopRef.current = null;
            if (markRestored) setPositionRestored(true);
          });
        });
        return;
      }

      const desiredTop = findScrollTopForCharOffset(
        scroller,
        targetOffset,
        Math.min(12, ds.enMarginTopPx)
      );
      if (desiredTop !== null) {
        scroller.scrollTop = desiredTop;
        lastProgrammaticTopRef.current = scroller.scrollTop;
      }

      const pct =
        doc.content.length > 0
          ? Math.min(100, Math.round((targetOffset / doc.content.length) * 100))
          : 0;
      setProgressPct(pct);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          isRestoringScrollRef.current = false;
          lastProgrammaticTopRef.current = null;
          if (markRestored) setPositionRestored(true);
        });
      });
    },
    [doc.content.length, ds.enMarginTopPx]
  );

  // Restore reading position ONCE per opened document after fonts finish loading
  const lastInitializedDocIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (lastInitializedDocIdRef.current === doc.id) return;
    lastInitializedDocIdRef.current = doc.id;
    let cancelled = false;
    setPositionRestored(false);
    currentCharOffsetRef.current = initialCharOffset;
    const run = async () => {
      if (typeof document !== 'undefined' && document.fonts?.ready) {
        await document.fonts.ready.catch(() => undefined);
      }
      if (cancelled) return;
      requestAnimationFrame(() => {
        if (!cancelled) scrollToLogicalOffset(initialCharOffset, true);
      });
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [doc.id, initialCharOffset, scrollToLogicalOffset]);

  // Re-anchor scroll position when typography, margins, split ratio, or viewport resize changes
  useEffect(() => {
    if (!hasMountedReanchorRef.current) {
      hasMountedReanchorRef.current = true;
      return;
    }
    const raf = requestAnimationFrame(() => {
      scrollToLogicalOffset(currentCharOffsetRef.current);
    });
    return () => cancelAnimationFrame(raf);
  }, [
    ds.enFontId,
    ds.enFontSizePx,
    ds.enFontWeight,
    ds.enLineHeight,
    ds.enLetterSpacingEm,
    ds.enWordSpacingEm,
    ds.enParagraphSpacingPx,
    ds.enMarginLeftPx,
    ds.enMarginRightPx,
    ds.enTextAlign,
    showTranslation,
    doc.translationText,
    doc.aiTranslation,
    ds.jaFontId,
    ds.jaFontSizePx,
    ds.jaFontWeight,
    ds.jaLetterSpacingEm,
    ds.jaLineHeight,
    ds.enJaGapPx,
    ds.jaNextEnGapPx,
    splitRatio,
    scrollToLogicalOffset,
  ]);

  const positionRestoredRef = useRef<boolean>(false);
  useEffect(() => {
    positionRestoredRef.current = positionRestored;
  }, [positionRestored]);

  useEffect(() => {
    const scroller = readerScrollRef.current;
    if (!scroller) return;

    let rafId: number | null = null;
    let lastWidth = scroller.clientWidth;
    let lastHeight = scroller.clientHeight;

    const scheduleReanchor = () => {
      if (!positionRestoredRef.current) return;
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        scrollToLogicalOffset(currentCharOffsetRef.current);
      });
    };

    const handleResize = () => {
      lastWidth = scroller.clientWidth;
      lastHeight = scroller.clientHeight;
      scheduleReanchor();
    };

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        const w = scroller.clientWidth;
        const h = scroller.clientHeight;
        if (Math.abs(w - lastWidth) <= 1 && Math.abs(h - lastHeight) <= 1) return;
        lastWidth = w;
        lastHeight = h;
        scheduleReanchor();
      });
      observer.observe(scroller);
    }

    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', handleResize);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('orientationchange', handleResize);
    };
  }, [scrollToLogicalOffset]);

  // Persist reading position on unmount
  useEffect(() => {
    return () => {
      if (positionSaveTimerRef.current) window.clearTimeout(positionSaveTimerRef.current);
      onSavePosition(currentCharOffsetRef.current, splitRatioRef.current);
    };
  }, [onSavePosition]);

  const schedulePositionSave = useCallback(
    (charOffset: number, ratio: number) => {
      if (positionSaveTimerRef.current) window.clearTimeout(positionSaveTimerRef.current);
      positionSaveTimerRef.current = window.setTimeout(() => {
        onSavePosition(charOffset, ratio);
      }, 250);
    },
    [onSavePosition]
  );

  const handleReaderScroll = () => {
    const scroller = readerScrollRef.current;
    if (!scroller) return;
    if (isRestoringScrollRef.current) {
      if (
        lastProgrammaticTopRef.current !== null &&
        Math.abs(scroller.scrollTop - lastProgrammaticTopRef.current) <= 2
      ) {
        return;
      }
      // User scrolled away from the programmatic restore position — keep and persist it
      isRestoringScrollRef.current = false;
      lastProgrammaticTopRef.current = null;
    }

    const topOffset = measureTopCharOffset(scroller, Math.min(12, ds.enMarginTopPx));
    currentCharOffsetRef.current = topOffset;
    const maxScroll = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
    const pct =
      scroller.scrollHeight <= scroller.clientHeight
        ? 100
        : Math.min(100, Math.max(0, Math.round((scroller.scrollTop / maxScroll) * 100)));
    setProgressPct(pct);
    schedulePositionSave(topOffset, splitRatioRef.current);
  };

  // Register open document text with the dedicated Worker once (or when doc.content changes)
  // so long-press sends only { docId, docVersion, charOffset } without re-copying long texts.
  const docVersionRef = useRef<number>(1);
  useEffect(() => {
    const version = ++docVersionRef.current;
    const id = doc.id;
    void registerDocumentInWorker(id, version, doc.content).catch(() => undefined);
    return () => {
      unregisterDocumentInWorker(id);
    };
  }, [doc.id, doc.content]);

  // Trigger dictionary lookup at char offset (long press)
  // Auto-registers ALL returned lemma candidates AND ALL detected idioms in ONE transaction!
  const emitPerf = useCallback(
    (
      phase: 'longPressFired' | 'reactRenderDone',
      requestId: number,
      query?: string
    ) => {
      if (typeof window === 'undefined') return;
      const log = (
        window as unknown as {
          __lextractPerfLog?: Array<{
            phase: string;
            requestId: number;
            ts: number;
            query?: string;
          }>;
        }
      ).__lextractPerfLog;
      if (Array.isArray(log)) {
        log.push({ phase, requestId, ts: performance.now(), query });
        if (log.length > 1000) log.splice(0, log.length - 1000);
      }
    },
    []
  );

  // Record React DOM commit + paint completion whenever a new lookupResult renders
  useEffect(() => {
    const reqId = lookupResult?.requestId;
    if (!reqId) return;
    const query = lookupResult.query;
    const raf = requestAnimationFrame(() => {
      emitPerf('reactRenderDone', reqId, query);
    });
    return () => cancelAnimationFrame(raf);
  }, [lookupResult, emitPerf]);

  const executeLongPressLookup = useCallback(
    async (charOffset: number, preallocatedSeq?: number) => {
      const seq = preallocatedSeq ?? ++lookupSeqRef.current;
      const docIdAtStart = activeDocIdRef.current;
      const docVerAtStart = docVersionRef.current;
      setLookupLoading(true);
      setRangeTranslation(null);
      try {
        const res = await lookupDocAtOffset({
          docId: docIdAtStart,
          docVersion: docVerAtStart,
          fullTextFallback: doc.content,
          charOffset,
          activeDictId: prefs.activeDictId,
          externalDicts,
          requestId: seq,
        });

        // Ignore stale lookup responses if a newer search started or document changed
        if (seq !== lookupSeqRef.current || docIdAtStart !== activeDocIdRef.current) {
          return;
        }

        if (dictScrollRef.current) dictScrollRef.current.scrollTop = 0;
        setHighlightRange(res.highlightRange);
        setLookupResult(res);

        if (!res.notFound && !res.errorMessage && res.entries.length > 0) {
          if (prefs.hapticFeedback && typeof navigator.vibrate === 'function') {
            navigator.vibrate(18);
          }
          // Register ALL lexical hit entries (lemmas + ALL detected idioms) atomically; never auto-register reference-only hits
          const autoEntries = res.entries.filter((e) => !e.isReferenceOnly);
          if (autoEntries.length > 0) {
            await onRegisterEntriesBatch(autoEntries, docIdAtStart);
          }
        }
      } catch (err) {
        if (seq === lookupSeqRef.current) {
          onNotify(err instanceof Error ? err.message : '辞書検索中にエラーが発生しました。');
        }
      } finally {
        if (seq === lookupSeqRef.current) {
          setLookupLoading(false);
        }
      }
    },
    [
      doc.content,
      prefs.activeDictId,
      prefs.hapticFeedback,
      externalDicts,
      onRegisterEntriesBatch,
      onNotify,
    ]
  );

  // Two-stage range-selection lookup (triggered when dragging across 2+ words after long-press):
  //   Stage 1: Dictionary lookup (always priority; registers ONLY matched idiom entries).
  //   Stage 2: If NO dictionary entry matches, look up offline imported AI phrase alignments
  //            (exact -> contiguous DP combined -> not_found with copyable supplement prompt).
  //            Never auto-registered, never treated as a dictionary sense, never exported to Anki.
  const executeRangeLookup = useCallback(
    async (startOffset: number, endOffset: number, preallocatedSeq?: number) => {
      const seq = preallocatedSeq ?? ++lookupSeqRef.current;
      const docIdAtStart = activeDocIdRef.current;
      const docVerAtStart = docVersionRef.current;
      setLookupLoading(true);
      setRangeTranslation(null);
      try {
        const res = await lookupDocRange({
          docId: docIdAtStart,
          docVersion: docVerAtStart,
          startOffset,
          endOffset,
          fullTextFallback: doc.content,
          activeDictId: prefs.activeDictId,
          externalDicts,
          requestId: seq,
        });

        if (seq !== lookupSeqRef.current || docIdAtStart !== activeDocIdRef.current) {
          return;
        }

        if (dictScrollRef.current) dictScrollRef.current.scrollTop = 0;
        setHighlightRange(res.highlightRange ?? { start: startOffset, end: endOffset });
        setLookupResult(res);

        if (!res.notFound && !res.errorMessage && res.entries.length > 0) {
          // Stage 1 matched dictionary entries — keep ALL senses and existing auto-registration.
          if (prefs.hapticFeedback && typeof navigator.vibrate === 'function') {
            navigator.vibrate(18);
          }
          const autoEntries = res.entries.filter((e) => !e.isReferenceOnly);
          if (autoEntries.length > 0) {
            await onRegisterEntriesBatch(autoEntries, docIdAtStart);
          }
        } else if (!res.errorMessage && res.entries.length === 0) {
          // Stage 2: Dictionary miss on multi-word range -> offline AI phrase lookup.
          // Works even when interlinear Japanese translation display is OFF.
          const tr = lookupRangePhraseTranslation({
            doc,
            sentences,
            startOffset,
            endOffset,
          });
          setRangeTranslation(tr);
        }
      } catch (err) {
        if (seq === lookupSeqRef.current) {
          onNotify(err instanceof Error ? err.message : '熟語検索中にエラーが発生しました。');
        }
      } finally {
        if (seq === lookupSeqRef.current) {
          setLookupLoading(false);
        }
      }
    },
    [
      doc,
      sentences,
      prefs.activeDictId,
      prefs.hapticFeedback,
      externalDicts,
      onRegisterEntriesBatch,
      onNotify,
    ]
  );

  const handleCopySupplementPrompt = useCallback(async (): Promise<boolean> => {
    if (!rangeTranslation) return false;
    const built = buildPhraseSupplementPrompt({
      docTitle: doc.title,
      contentHash: doc.contentHash,
      sentences,
      startOffset: rangeTranslation.startOffset,
      endOffset: rangeTranslation.endOffset,
    });
    if (!built) {
      onNotify('対象範囲の文情報を取得できませんでした。');
      return false;
    }
    const ok = await copyTextSafe(built.promptText);
    if (ok) {
      onNotify('追加翻訳プロンプトをコピーしました。AIに貼り付けてJSONを取得してください。');
    } else {
      onNotify('クリップボードへのコピーに失敗しました。');
    }
    return ok;
  }, [rangeTranslation, doc.title, doc.contentHash, sentences, onNotify]);

  const handleSaveSupplementJson = useCallback(
    async (rawJson: string): Promise<{ ok: boolean; message: string }> => {
      const parsed = parseAndMergePhraseSupplement({
        rawText: rawJson,
        doc,
      });
      if (!parsed.ok || !parsed.data) {
        return { ok: false, message: parsed.error ?? '語句和訳JSONの検証に失敗しました。' };
      }
      await onSaveAiTranslation(parsed.data, false);
      if (rangeTranslation) {
        const refreshed = lookupRangePhraseTranslation({
          doc: {
            content: doc.content,
            contentHash: doc.contentHash,
            aiTranslation: parsed.data,
          },
          sentences,
          startOffset: rangeTranslation.startOffset,
          endOffset: rangeTranslation.endOffset,
        });
        setRangeTranslation(refreshed);
      }
      onNotify(`語句のAI和訳を${parsed.addedPhrases.length}件登録しました。`);
      return { ok: true, message: '' };
    },
    [doc, sentences, rangeTranslation, onSaveAiTranslation, onNotify]
  );

  // Prevent native touch scrolling while actively dragging a word range after long-press
  useEffect(() => {
    const scroller = readerScrollRef.current;
    if (!scroller) return;
    const onTouchMove = (ev: TouchEvent) => {
      if (pressStateRef.current?.triggered) {
        ev.preventDefault();
      }
    };
    scroller.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => {
      scroller.removeEventListener('touchmove', onTouchMove);
    };
  }, []);

  // Cleanup translation toggle long-press timer on unmount
  useEffect(() => {
    return () => {
      if (togglePressRef.current?.timerId !== null && togglePressRef.current?.timerId !== undefined) {
        window.clearTimeout(togglePressRef.current.timerId);
      }
    };
  }, []);

  // Manual search (bypasses context idioms, clears highlight, auto-registers ALL hits)
  const executeManualSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const q = manualQuery.trim();
    if (!q) return;
    const seq = ++lookupSeqRef.current;
    const docIdAtStart = activeDocIdRef.current;
    setLookupLoading(true);
    setRangeTranslation(null);
    setHighlightRange(null); // Manual search always clears English highlight
    try {
      const res = await lookupManualQuery({
        query: q,
        activeDictId: prefs.activeDictId,
        externalDicts,
        requestId: seq,
      });
      if (seq !== lookupSeqRef.current || docIdAtStart !== activeDocIdRef.current) {
        return;
      }
      if (dictScrollRef.current) dictScrollRef.current.scrollTop = 0;
      setLookupResult(res);

      // Auto-register ALL lexical manual search hits (exclude reference-only abbreviation/cross_ref entries)
      if (!res.notFound && !res.errorMessage && res.entries.length > 0) {
        const autoEntries = res.entries.filter((e) => !e.isReferenceOnly);
        if (autoEntries.length > 0) {
          await onRegisterEntriesBatch(autoEntries, docIdAtStart);
        }
      }
    } catch (err) {
      if (seq === lookupSeqRef.current) {
        onNotify(err instanceof Error ? err.message : '検索に失敗しました。');
      }
    } finally {
      if (seq === lookupSeqRef.current) {
        setLookupLoading(false);
      }
    }
  };

  // Pointer handlers distinguishing short tap (menu toggle), long-press (lookup), and scroll
  const clearPressTimer = () => {
    const ps = pressStateRef.current;
    if (ps?.timerId !== null && ps?.timerId !== undefined) {
      window.clearTimeout(ps.timerId);
      ps.timerId = null;
    }
  };

  const handleReaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    clearPressTimer();
    const startX = e.clientX;
    const startY = e.clientY;
    const targetEl = e.target instanceof HTMLElement ? e.target : null;
    const startedOnTranslation = Boolean(targetEl?.closest('[data-translation-block="true"]'));
    const delayMs = Math.max(50, prefs.longPressMs);

    const timerId = startedOnTranslation
      ? null
      : window.setTimeout(() => {
          const ps = pressStateRef.current;
          if (!ps || ps.moved || ps.triggered) return;
          ps.timerId = null;

          const bounds = resolveWordBoundsAtPoint(doc.content, startX, startY);
          if (!bounds) {
            ps.triggered = true;
            return;
          }

          const seq = ++lookupSeqRef.current;
          ps.triggered = true;
          ps.anchorBounds = bounds;
          ps.rangeBounds = bounds;
          ps.isMultiWordDrag = false;
          ps.seq = seq;
          setIsRangeSelecting(true);
          setHighlightRange(bounds);
          emitPerf('longPressFired', seq);

          if (prefs.hapticFeedback && typeof navigator.vibrate === 'function') {
            navigator.vibrate(14);
          }

          try {
            readerScrollRef.current?.setPointerCapture(ps.pointerId);
          } catch {
            // Pointer capture may not be supported for synthetic touch events
          }
        }, delayMs);

    pressStateRef.current = {
      pointerId: e.pointerId,
      startX,
      startY,
      timerId,
      triggered: false,
      moved: false,
      anchorBounds: null,
      rangeBounds: null,
      isMultiWordDrag: false,
      seq: 0,
    };
  };

  const handleReaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const ps = pressStateRef.current;
    if (!ps || ps.pointerId !== e.pointerId) return;

    if (!ps.triggered) {
      const dx = e.clientX - ps.startX;
      const dy = e.clientY - ps.startY;
      if (Math.hypot(dx, dy) > prefs.longPressMoveCancelPx) {
        ps.moved = true;
        clearPressTimer();
      }
      return;
    }

    // Active range selection after long-press: block scroll & snap selection to word bounds
    if (ps.anchorBounds) {
      e.preventDefault();
      const hoverBounds = resolveWordBoundsAtPoint(doc.content, e.clientX, e.clientY);
      if (hoverBounds) {
        const nextStart = Math.min(ps.anchorBounds.start, hoverBounds.start);
        const nextEnd = Math.max(ps.anchorBounds.end, hoverBounds.end);
        const prev = ps.rangeBounds;
        if (!prev || prev.start !== nextStart || prev.end !== nextEnd) {
          const nextRange = { start: nextStart, end: nextEnd };
          ps.rangeBounds = nextRange;
          ps.isMultiWordDrag =
            nextStart < ps.anchorBounds.start || nextEnd > ps.anchorBounds.end;
          setHighlightRange(nextRange);
        }
      }
    }
  };

  const releasePointerCaptureSafe = (pointerId: number) => {
    try {
      const scroller = readerScrollRef.current;
      if (scroller && scroller.hasPointerCapture(pointerId)) {
        scroller.releasePointerCapture(pointerId);
      }
    } catch {
      // Ignore synthetic pointer capture release errors
    }
  };

  const handleReaderPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const ps = pressStateRef.current;
    if (!ps || ps.pointerId !== e.pointerId) return;
    clearPressTimer();
    releasePointerCaptureSafe(e.pointerId);
    setIsRangeSelecting(false);
    pressStateRef.current = null;

    if (ps.triggered && ps.anchorBounds) {
      if (ps.isMultiWordDrag && ps.rangeBounds) {
        void executeRangeLookup(ps.rangeBounds.start, ps.rangeBounds.end, ps.seq);
      } else {
        void executeLongPressLookup(ps.anchorBounds.start, ps.seq);
      }
      return;
    }

    if (!ps.moved && !ps.triggered) {
      // Short tap toggles overlay control menu WITHOUT shifting text
      setMenuVisible((v) => !v);
    }
  };

  const handleReaderPointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    const ps = pressStateRef.current;
    if (!ps || ps.pointerId !== e.pointerId) return;
    clearPressTimer();
    releasePointerCaptureSafe(e.pointerId);
    setIsRangeSelecting(false);
    pressStateRef.current = null;
  };

  // Long-press-only handlers for Japanese translation visibility toggle button
  const clearTogglePressTimer = () => {
    const tp = togglePressRef.current;
    if (tp?.timerId !== null && tp?.timerId !== undefined) {
      window.clearTimeout(tp.timerId);
      tp.timerId = null;
    }
  };

  const handleToggleTranslationPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.stopPropagation();
    clearTogglePressTimer();
    const startX = e.clientX;
    const startY = e.clientY;
    const delayMs = Math.max(50, prefs.longPressMs);

    const timerId = window.setTimeout(() => {
      const tp = togglePressRef.current;
      if (!tp || tp.moved || tp.triggered) return;
      tp.triggered = true;
      tp.timerId = null;
      if (prefs.hapticFeedback && typeof navigator.vibrate === 'function') {
        navigator.vibrate(18);
      }
      void onToggleTranslation();
    }, delayMs);

    togglePressRef.current = {
      pointerId: e.pointerId,
      startX,
      startY,
      timerId,
      triggered: false,
      moved: false,
    };
  };

  const handleToggleTranslationPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const tp = togglePressRef.current;
    if (!tp || tp.pointerId !== e.pointerId) return;
    if (Math.hypot(e.clientX - tp.startX, e.clientY - tp.startY) > prefs.longPressMoveCancelPx) {
      tp.moved = true;
      clearTogglePressTimer();
    }
  };

  const handleToggleTranslationPointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const tp = togglePressRef.current;
    if (!tp || tp.pointerId !== e.pointerId) return;
    e.stopPropagation();
    clearTogglePressTimer();
    if (!tp.moved && !tp.triggered) {
      onNotify('和訳の表示切替は長押しで行います。');
    }
    togglePressRef.current = null;
  };

  const handleToggleTranslationPointerCancel = (e: React.PointerEvent<HTMLButtonElement>) => {
    const tp = togglePressRef.current;
    if (!tp || tp.pointerId !== e.pointerId) return;
    clearTogglePressTimer();
    togglePressRef.current = null;
  };

  // Resizable divider drag handlers
  const handleDividerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    draggingDividerRef.current = true;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const handleDividerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingDividerRef.current || !containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    const rawRatio = (e.clientY - rect.top) / Math.max(1, rect.height);
    const clamped = Math.max(0.2, Math.min(0.82, rawRatio));
    setSplitRatio(clamped);
    schedulePositionSave(currentCharOffsetRef.current, clamped);
  };

  const handleDividerPointerUp = () => {
    draggingDividerRef.current = false;
    onSavePosition(currentCharOffsetRef.current, splitRatioRef.current);
  };

  const highlightBg = useMemo(
    () => hexToRgba(ds.enHighlightColor, ds.enHighlightAlpha),
    [ds.enHighlightColor, ds.enHighlightAlpha]
  );

  const handleSpeak = (text: string) => {
    void speakEnglishOffline(text).then((res) => {
      if (!res.ok && res.reason) {
        onNotify(res.reason);
      }
    });
  };

  const handleToggleRegister = async (entry: DictionaryEntry) => {
    if (registeredHeadwords.has(entry.normalizedHeadword)) {
      await onUnregisterEntry(entry.normalizedHeadword);
    } else {
      await onRegisterEntry(entry, false, activeDocIdRef.current);
    }
  };

  return (
    <div
      ref={containerRef}
      className="relative flex h-full w-full flex-col overflow-hidden"
      style={{ backgroundColor: ds.dictBgColor }}
    >
      {/* Overlay Control Bar (does NOT push text down or change line breaks) */}
      {menuVisible && (
        <header
          data-testid="reader-menu"
          className="absolute inset-x-0 top-0 z-40 border-b border-[#D8D8D2]/90 bg-white/95 text-[#14171D] shadow-sm backdrop-blur-sm dark:border-[#2E3442]/90 dark:bg-[#14171E]/95 dark:text-[#E8EAF0]"
        >
          <div className="flex h-13 items-center justify-between gap-2 px-3">
            <div className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  onSavePosition(currentCharOffsetRef.current, splitRatioRef.current);
                  onBack();
                }}
                className="rounded p-2 hover:bg-[#EFEFEA] dark:hover:bg-[#232833]"
                title="ライブラリへ戻る"
              >
                <ArrowLeft className="h-4 w-4" />
              </button>
              <span className="truncate text-sm font-medium">{doc.title}</span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                data-testid="reader-ai-translate-btn"
                onClick={() => {
                  setTranslationModalTab('ai');
                  setTranslationModalOpen(true);
                }}
                className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded px-2.5 py-1.5 text-xs font-medium text-[#1F2A44] hover:bg-[#EFEFEA] dark:text-[#A8BEF8] dark:hover:bg-[#232833]"
                title="AI翻訳（プロンプト出力・JSON取込）"
              >
                <Languages className="h-3.5 w-3.5" />
                AI翻訳
              </button>
              <button
                type="button"
                onClick={onOpenDisplaySettings}
                className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded px-2.5 py-1.5 text-xs hover:bg-[#EFEFEA] dark:hover:bg-[#232833]"
                title="表示設定"
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                表示設定
              </button>
              <button
                type="button"
                onClick={onOpenVocabulary}
                className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded px-2.5 py-1.5 text-xs hover:bg-[#EFEFEA] dark:hover:bg-[#232833]"
                title="単語帳"
              >
                <BookMarked className="h-3.5 w-3.5" />
                単語帳
                <span className="tabular-nums opacity-70">({registeredHeadwords.size})</span>
              </button>
              <button
                type="button"
                onClick={onExportAnki}
                className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded px-2.5 py-1.5 text-xs hover:bg-[#EFEFEA] dark:hover:bg-[#232833]"
                title="Anki TXT出力"
              >
                <Download className="h-3.5 w-3.5" />
                TXT出力
              </button>
            </div>
          </div>
        </header>
      )}

      {/* TOP PANE: English Vertical-Scroll Reader */}
      <section
        className="relative flex w-full flex-col overflow-hidden"
        style={{
          height: `${(splitRatio * 100).toFixed(2)}%`,
          backgroundColor: ds.enBgColor,
          color: ds.enTextColor,
        }}
      >
        <div
          ref={readerScrollRef}
          data-testid="reader-scroll"
          data-position-restored={positionRestored ? 'true' : 'false'}
          onScroll={handleReaderScroll}
          onPointerDown={handleReaderPointerDown}
          onPointerMove={handleReaderPointerMove}
          onPointerUp={handleReaderPointerUp}
          onPointerCancel={handleReaderPointerCancel}
          onContextMenu={(e) => e.preventDefault()}
          className={`reader-touch-area h-full w-full overflow-y-auto overflow-x-hidden overscroll-contain ${
            ds.enShowScrollbar ? '' : 'no-scrollbar'
          }`}
          style={{
            paddingTop: `${ds.enMarginTopPx}px`,
            paddingBottom: `${ds.enMarginBottomPx}px`,
            paddingLeft: `${ds.enMarginLeftPx}px`,
            paddingRight: `${ds.enMarginRightPx}px`,
            fontFamily: enFont.cssFamily,
            fontSize: `${ds.enFontSizePx}px`,
            fontWeight: ds.enFontWeight,
            lineHeight: ds.enLineHeight,
            letterSpacing: `${ds.enLetterSpacingEm}em`,
            wordSpacing: `${ds.enWordSpacingEm}em`,
            textAlign: ds.enTextAlign,
            touchAction: isRangeSelecting ? 'none' : undefined,
          }}
        >
          {paragraphs.map((p) => {
            if (p.isBlank) {
              return (
                <div
                  key={p.index}
                  data-p-start={p.start}
                  data-p-end={p.end}
                  style={{
                    minHeight: `${Math.max(ds.enFontSizePx * ds.enLineHeight * 0.7, ds.enParagraphSpacingPx)}px`,
                  }}
                />
              );
            }

            // Per-sentence AI translation layout when enabled and AI data is available
            if (showTranslation && hasAiTranslation && validAiData) {
              const endingSentences = sentences.filter(
                (s) => s.endOffset > p.start && s.endOffset <= p.end
              );
              if (endingSentences.length > 0) {
                const chunks: Array<{
                  start: number;
                  end: number;
                  text: string;
                  ja: string;
                }> = [];
                let cursor = p.start;
                for (const s of endingSentences) {
                  const cutEnd = Math.min(p.end, s.endOffset);
                  if (cutEnd > cursor) {
                    chunks.push({
                      start: cursor,
                      end: cutEnd,
                      text: doc.content.slice(cursor, cutEnd),
                      ja: validAiData.sentences[s.id]?.ja?.trim() ?? '',
                    });
                    cursor = cutEnd;
                  }
                }
                if (cursor < p.end) {
                  chunks.push({
                    start: cursor,
                    end: p.end,
                    text: doc.content.slice(cursor, p.end),
                    ja: '',
                  });
                }

                return (
                  <React.Fragment key={p.index}>
                    {chunks.map((chunk, cIdx) => {
                      const isLast = cIdx === chunks.length - 1;
                      const chunkHasJa = chunk.ja.length > 0;
                      const chunkEnMarginBottom = chunkHasJa
                        ? `${ds.enJaGapPx}px`
                        : isLast
                        ? `${ds.enParagraphSpacingPx}px`
                        : '0px';
                      return (
                        <React.Fragment key={`${p.index}-${chunk.start}`}>
                          <p
                            data-p-start={chunk.start}
                            data-p-end={chunk.end}
                            className="whitespace-pre-wrap break-words"
                            style={{
                              marginTop: 0,
                              marginBottom: chunkEnMarginBottom,
                            }}
                          >
                            {renderTextWithHighlight(
                              chunk.text,
                              chunk.start,
                              highlightRange,
                              highlightBg
                            )}
                          </p>
                          {chunkHasJa && (
                            <div
                              data-translation-block="true"
                              data-testid="reader-translation-line"
                              className="select-none whitespace-pre-wrap break-words"
                              style={{
                                marginTop: 0,
                                marginBottom: `${ds.jaNextEnGapPx}px`,
                                fontFamily: jaFont.cssFamily,
                                fontSize: `${ds.jaFontSizePx}px`,
                                fontWeight: ds.jaFontWeight,
                                color: ds.jaTextColor,
                                letterSpacing: `${ds.jaLetterSpacingEm}em`,
                                lineHeight: ds.jaLineHeight,
                              }}
                            >
                              {chunk.ja}
                            </div>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </React.Fragment>
                );
              }
            }

            // Default paragraph rendering (translation OFF, cross-line sentence start, or legacy line-aligned TXT)
            const jaLine =
              showTranslation && !hasAiTranslation ? (jaLines[p.index] ?? '') : '';
            const hasJa = showTranslation && !hasAiTranslation && jaLine.trim().length > 0;
            const enMarginBottom = hasJa ? `${ds.enJaGapPx}px` : `${ds.enParagraphSpacingPx}px`;

            const jaBlock = hasJa ? (
              <div
                data-translation-block="true"
                data-testid="reader-translation-line"
                className="select-none whitespace-pre-wrap break-words"
                style={{
                  marginTop: 0,
                  marginBottom: `${ds.jaNextEnGapPx}px`,
                  fontFamily: jaFont.cssFamily,
                  fontSize: `${ds.jaFontSizePx}px`,
                  fontWeight: ds.jaFontWeight,
                  color: ds.jaTextColor,
                  letterSpacing: `${ds.jaLetterSpacingEm}em`,
                  lineHeight: ds.jaLineHeight,
                }}
              >
                {jaLine}
              </div>
            ) : null;

            return (
              <React.Fragment key={p.index}>
                <p
                  data-p-start={p.start}
                  data-p-end={p.end}
                  className="whitespace-pre-wrap break-words"
                  style={{
                    marginTop: 0,
                    marginBottom: enMarginBottom,
                  }}
                >
                  {renderTextWithHighlight(p.text, p.start, highlightRange, highlightBg)}
                </p>
                {jaBlock}
              </React.Fragment>
            );
          })}
        </div>

        {/* Quiet reading progress indicator inside bottom-right of reader pane */}
        {ds.showReadingProgress && (
          <div
            className="pointer-events-none absolute bottom-1.5 right-3 text-[11px] tabular-nums opacity-50"
            style={{ color: ds.enTextColor }}
          >
            {progressPct}%
          </div>
        )}
      </section>

      {/* DRAGGABLE SPLIT DIVIDER */}
      <div
        role="separator"
        data-testid="reader-divider"
        aria-orientation="horizontal"
        aria-label="英文と辞書の高さ比率を調整"
        onPointerDown={handleDividerPointerDown}
        onPointerMove={handleDividerPointerMove}
        onPointerUp={handleDividerPointerUp}
        onPointerCancel={handleDividerPointerUp}
        className="relative flex h-3 w-full shrink-0 cursor-row-resize touch-none items-center justify-center border-y border-[#D4D4CE] bg-[#ECECE6] dark:border-[#2A303D] dark:bg-[#191D26]"
      >
        <div className="h-[3px] w-10 rounded-full bg-[#A1A5AE] dark:bg-[#4F5666]" />
      </div>

      {/* BOTTOM PANE: Permanent Non-Modal Dictionary Panel */}
      <section
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
        style={{
          backgroundColor: ds.dictBgColor,
          color: ds.dictTextColor,
        }}
      >
        {/* Minimal manual search bar at top of dictionary pane */}
        <form
          onSubmit={(e) => void executeManualSearch(e)}
          className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5"
          style={{ borderColor: `${ds.dictTextColor}1A` }}
        >
          <Search className="h-3.5 w-3.5 shrink-0 opacity-50" />
          <input
            type="search"
            data-testid="dict-manual-search-input"
            value={manualQuery}
            onChange={(e) => setManualQuery(e.target.value)}
            placeholder="辞書を手動検索"
            className="min-w-0 flex-1 bg-transparent py-0.5 text-xs focus:outline-none"
            style={{ color: ds.dictTextColor }}
          />
          {manualQuery && (
            <button
              type="button"
              onClick={() => setManualQuery('')}
              className="opacity-50 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="submit"
            className="whitespace-nowrap shrink-0 rounded border px-2 py-0.5 text-[11px] opacity-80 hover:opacity-100"
            style={{ borderColor: `${ds.dictTextColor}33` }}
          >
            検索
          </button>
        </form>

        {/* Scrollable dictionary result body (blank before first search) */}
        <div
          ref={dictScrollRef}
          data-testid="dict-scroll"
          data-lookup-id={lookupResult?.requestId ?? 0}
          data-lookup-loading={lookupLoading ? 'true' : 'false'}
          className={`flex-1 overflow-y-auto overflow-x-hidden overscroll-contain ${
            ds.dictShowScrollbar ? '' : 'no-scrollbar'
          }`}
          style={{
            paddingTop: `${ds.dictMarginTopPx}px`,
            paddingBottom: `${ds.dictMarginBottomPx}px`,
            paddingLeft: `${ds.dictMarginLeftPx}px`,
            paddingRight: `${ds.dictMarginRightPx}px`,
            fontFamily: dictFont.cssFamily,
            fontSize: `${ds.dictFontSizePx}px`,
            fontWeight: ds.dictFontWeight,
            lineHeight: ds.dictLineHeight,
            letterSpacing: `${ds.dictLetterSpacingEm}em`,
            wordSpacing: `${ds.dictWordSpacingEm}em`,
            textAlign: ds.dictTextAlign,
          }}
        >
          {lookupLoading ? (
            <div className="py-4 text-xs opacity-60">検索中...</div>
          ) : lookupResult === null ? (
            // Intentionally blank before first search per specification
            <div className="h-full" aria-label="辞書結果欄（未検索）" />
          ) : rangeTranslation && !lookupResult.errorMessage && lookupResult.entries.length === 0 ? (
            <RangeTranslationCard
              result={rangeTranslation}
              textColor={ds.dictTextColor}
              onCopySupplementPrompt={handleCopySupplementPrompt}
              onSaveSupplementJson={handleSaveSupplementJson}
              onOpenAiTranslateModal={() => {
                setTranslationModalTab('ai');
                setTranslationModalOpen(true);
              }}
            />
          ) : (
            <DictionaryResultsView
              entries={lookupResult.entries}
              registeredHeadwords={registeredHeadwords}
              sourcesMeta={sourcesMeta}
              onToggleRegister={(entry) => void handleToggleRegister(entry)}
              onSpeak={handleSpeak}
              notFound={lookupResult.notFound}
              errorMessage={lookupResult.errorMessage}
              query={lookupResult.query}
              paragraphSpacingPx={ds.dictParagraphSpacingPx}
              textColor={ds.dictTextColor}
            />
          )}
        </div>
      </section>

      {/* Overlay Bottom Operation Bar (does NOT shift text or change pane heights) */}
      {menuVisible && (
        <div
          data-testid="reader-bottom-bar"
          className="absolute inset-x-0 bottom-0 z-40 border-t border-[#D8D8D2]/90 bg-white/95 text-[#14171D] shadow-sm backdrop-blur-sm dark:border-[#2E3442]/90 dark:bg-[#14171E]/95 dark:text-[#E8EAF0]"
        >
          <div className="flex h-12 items-center justify-between gap-2 px-3">
            <button
              type="button"
              data-testid="translation-toggle-btn"
              data-translation-visible={showTranslation ? 'true' : 'false'}
              aria-pressed={showTranslation}
              onPointerDown={handleToggleTranslationPointerDown}
              onPointerMove={handleToggleTranslationPointerMove}
              onPointerUp={handleToggleTranslationPointerUp}
              onPointerCancel={handleToggleTranslationPointerCancel}
              onContextMenu={(e) => e.preventDefault()}
              title="長押しで和訳の表示/非表示を切替"
              className={`inline-flex touch-none select-none items-center gap-1.5 whitespace-nowrap shrink-0 rounded border px-3 py-1.5 text-xs font-medium transition-colors ${
                showTranslation
                  ? 'border-[#1F2A44] bg-[#1F2A44] text-white dark:border-[#5A7BE0] dark:bg-[#3A518C]'
                  : 'border-[#D2D4D9] bg-white text-[#32363F] hover:bg-[#EFEFEA] dark:border-[#323846] dark:bg-[#161921] dark:text-[#CFD4DE] dark:hover:bg-[#232731]'
              }`}
            >
              <Languages className="h-3.5 w-3.5" />
              {showTranslation ? '和訳: ON' : '和訳: OFF'}
              <span className="text-[10px] opacity-75">（長押し）</span>
            </button>

            <button
              type="button"
              data-testid="translation-manage-btn"
              onClick={() => {
                setTranslationModalTab(hasAiTranslation || !hasTranslation ? 'ai' : 'legacy');
                setTranslationModalOpen(true);
              }}
              className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded border border-[#D2D4D9] bg-white px-3 py-1.5 text-xs text-[#32363F] hover:bg-[#EFEFEA] dark:border-[#323846] dark:bg-[#161921] dark:text-[#CFD4DE] dark:hover:bg-[#232731]"
            >
              和訳管理
              {hasTranslation && (
                <span className="tabular-nums opacity-70">（登録済）</span>
              )}
            </button>
          </div>
        </div>
      )}

      {translationModalOpen && (
        <TranslationManagerModal
          doc={doc}
          initialTab={translationModalTab}
          onSaveAiTranslation={onSaveAiTranslation}
          onSaveLegacyTranslation={onSaveTranslation}
          onDeleteAllTranslations={onDeleteAllTranslations}
          onClose={() => setTranslationModalOpen(false)}
          onNotify={onNotify}
        />
      )}
    </div>
  );
};
