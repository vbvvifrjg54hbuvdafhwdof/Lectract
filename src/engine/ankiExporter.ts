import type { DictionarySense, RegisteredEntry } from '../types/models';

/**
 * Escapes HTML special characters per Anki TXT import requirements.
 */
export function escapeAnkiHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Removes literal tabs, CR, and LF from an Anki field so every card is strictly 1 line.
 */
export function sanitizeAnkiField(raw: string): string {
  return raw.replace(/[\t\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function formatPosTag(pos: string): string {
  const clean = sanitizeAnkiField(pos);
  if (!clean) return '';
  if (clean.startsWith('【') && clean.endsWith('】')) {
    return escapeAnkiHtml(clean);
  }
  return `【${escapeAnkiHtml(clean)}】`;
}

export function formatSenseForAnki(sense: DictionarySense): string {
  const parts: string[] = [];
  if (sense.pos) {
    parts.push(formatPosTag(sense.pos));
  }
  const text = sanitizeAnkiField(sense.senseText);
  if (text) {
    parts.push(escapeAnkiHtml(text));
  }
  if (sense.usageNote) {
    const note = sanitizeAnkiField(sense.usageNote);
    if (note) parts.push(`(${escapeAnkiHtml(note)})`);
  }
  if (sense.grammarPattern) {
    const gp = sanitizeAnkiField(sense.grammarPattern);
    if (gp) parts.push(`[${escapeAnkiHtml(gp)}]`);
  }
  return parts.join(' ');
}

/**
 * Generates strict UTF-8 Anki import TXT content:
 * - No header line
 * - 1 card per line: front\tback
 * - Multiple senses joined by <br>
 * - No literal newlines/tabs inside fields
 * - HTML escaped (&, <, >)
 * - Preserves registration order, deduplicates by normalizedHeadword
 */
export function buildAnkiTxt(entries: RegisteredEntry[]): {
  content: string;
  cardCount: number;
} {
  const sorted = [...entries].sort((a, b) => a.registeredOrder - b.registeredOrder);
  const seen = new Set<string>();
  const lines: string[] = [];

  for (const entry of sorted) {
    const key = entry.normalizedHeadword.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);

    const front = escapeAnkiHtml(sanitizeAnkiField(entry.headword));
    const senseLines: string[] = [];
    for (const s of entry.senses) {
      const formatted = formatSenseForAnki(s);
      if (formatted) senseLines.push(formatted);
    }
    const back = senseLines.join('<br>');
    if (!front || !back) continue;

    lines.push(`${front}\t${back}`);
  }

  return {
    content: lines.join('\n'),
    cardCount: lines.length,
  };
}

export function sanitizeExportFilename(title: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .trim()
    .replace(/\.+$/, '');
  return `${cleaned || 'vocabulary'}.txt`;
}

export function downloadTextFile(filename: string, content: string, mime = 'text/plain;charset=utf-8'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
