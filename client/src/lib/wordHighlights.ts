export type WordStatus = {
  word: string;
  positions: { row: number; col: number }[];
  status: 'valid' | 'invalid' | 'checking';
};

const priority = { valid: 0, checking: 1, invalid: 2 };

export function getWordHighlights(words: WordStatus[] = []) {
  const highlights = new Map<string, WordStatus['status']>();
  for (const word of words) {
    for (const { row, col } of word.positions) {
      const key = `${row}-${col}`;
      const previous = highlights.get(key);
      // A valid crossing word must never hide an invalid or unchecked word.
      if (!previous || priority[word.status] > priority[previous]) {
        highlights.set(key, word.status);
      }
    }
  }
  return highlights;
}
