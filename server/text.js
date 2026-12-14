import crypto from 'node:crypto';

export function newId(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

export function countChars(text) {
  return Array.from(text || '').length;
}

/**
 * Locate the exact place where an assistant message stopped.
 *
 * `interruptedAt` is a JavaScript (UTF-16) string offset, useful for slicing.
 * `interruptedChars` is the human-facing number of characters (code points).
 * `interruptedSentence` is the partial sentence currently being written, or
 * an empty string when the cut happened exactly between sentences.
 */
export function analyzeInterruption(content) {
  const text = typeof content === 'string' ? content : '';
  let lastBoundaryEnd = 0;
  let boundaryCount = 0;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    const punctuation = '。！？!?…\n'.includes(ch);
    const dotAtEnd =
      ch === '.' && (i + 1 === text.length || /\s/.test(text[i + 1]));
    if (!punctuation && !dotAtEnd) {
      i += 1;
      continue;
    }

    let j = i + 1;
    // Consecutive punctuation ("？！") and closing quotes belong to one end.
    while (j < text.length && '。！？!?…\n'.includes(text[j])) j += 1;
    while (j < text.length && /["'”’）)\]]/.test(text[j])) j += 1;
    // Trailing whitespace belongs to the boundary, not to the next sentence.
    while (j < text.length && /\s/.test(text[j])) j += 1;

    boundaryCount += 1;
    lastBoundaryEnd = j;
    i = j;
  }

  const fragment = text.slice(lastBoundaryEnd).trim();
  const atSentenceBoundary = fragment.length === 0;

  return {
    interruptedAt: text.length,
    interruptedChars: countChars(text),
    interruptedSentence: fragment,
    interruptedSentenceStart: lastBoundaryEnd,
    interruptedSentenceIndex: atSentenceBoundary
      ? boundaryCount
      : boundaryCount + 1,
    interruptedAtSentenceBoundary: atSentenceBoundary,
  };
}

export function deriveTitle(text, maxChars = 20) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '新对话';
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  return `${chars.slice(0, maxChars).join('')}…`;
}

export function snippet(text, maxChars = 28) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  return `${chars.slice(0, maxChars).join('')}…`;
}
