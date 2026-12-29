import type { TranslationModelOption } from '../types/models';

export const DEFAULT_TRANSLATION_MODEL_ID = 'Xenova/opus-mt-en-jap';

/**
 * Curated offline EN->JA ONNX models for Transformers.js.
 * Default balances accuracy, speed, download size, and memory safety on iPadOS Safari, Android, and PC.
 */
export const TRANSLATION_MODELS: TranslationModelOption[] = [
  {
    id: 'Xenova/opus-mt-en-jap',
    name: 'Opus-MT EN→JA (q8)',
    badge: '推奨・軽量',
    approxSizeLabel: '約95 MB',
    memoryNote: '低メモリ（iPadOS・Android・PC対応）',
    accuracyNote: 'MarianMT英日特化モデル。高速・省メモリで評論文や一般英文の読解補助に適しています。',
    dtype: 'q8',
  },
  {
    id: 'Xenova/nllb-200-distilled-600M',
    name: 'NLLB-200 Distilled 600M (q8)',
    badge: '高精度・PC向け',
    approxSizeLabel: '約1.1 GB',
    memoryNote: '高メモリ（PC・大容量RAM端末推奨）',
    accuracyNote: '600M多言語モデル。大学入試レベルの複雑な構文に強い一方、iPadOS等ではメモリ不足になる場合があります。',
    dtype: 'q8',
    srcLang: 'eng_Latn',
    tgtLang: 'jpn_Jpan',
  },
];

export function getTranslationModelOption(modelId?: string): TranslationModelOption {
  return (
    TRANSLATION_MODELS.find((m) => m.id === modelId) ?? TRANSLATION_MODELS[0]
  );
}

export function resolveSafeTranslationModelId(modelId?: string): string {
  return getTranslationModelOption(modelId).id;
}
