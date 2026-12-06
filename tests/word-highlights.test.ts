import test from 'node:test';
import assert from 'node:assert/strict';
import { getWordHighlights, type WordStatus } from '../client/src/lib/wordHighlights';
import { extractWordsFromBoard } from '../client/src/lib/gameLogic';
import { isWordValid } from '../server/wordDictionary';
import type { BoardCell } from '@shared/schema';

test('invalid VEM takes precedence where it crosses valid MIR, regardless of word order', () => {
  const board: BoardCell[][] = Array.from({ length: 15 }, () => Array(15).fill(null));
  const vem = '\u0412\u042d\u041c';
  const mir = '\u041c\u0418\u0420';
  for (let i = 0; i < 3; i++) {
    board[5 + i][7] = { letter: vem[i] };
    board[7][7 + i] = { letter: mir[i] };
  }
  assert.equal(isWordValid(vem), false);
  assert.equal(isWordValid(mir), true);
  const words: WordStatus[] = extractWordsFromBoard(board, [{ row: 7, col: 7, letter: mir[0] }])
    .map(word => ({ ...word, status: isWordValid(word.word) ? 'valid' : 'invalid' }));
  assert.deepEqual(words.map(word => word.word), [mir, vem]);
  for (const order of [words, [...words].reverse()]) {
    const highlights = getWordHighlights(order);
    for (const row of [5, 6, 7]) assert.equal(highlights.get(`${row}-7`), 'invalid');
    for (const col of [8, 9]) assert.equal(highlights.get(`7-${col}`), 'valid');
    assert.equal(highlights.get('0-0'), undefined);
  }
});

test('pending crossings stay yellow until every crossing is valid; invalid always wins', () => {
  const word = (status: WordStatus['status']): WordStatus => ({ word: 'test', positions: [{ row: 1, col: 2 }], status });
  for (const statuses of [
    [word('valid'), word('checking')], [word('checking'), word('valid')],
  ]) assert.equal(getWordHighlights(statuses).get('1-2'), 'checking');
  for (const statuses of [
    [word('invalid'), word('checking'), word('valid')], [word('valid'), word('checking'), word('invalid')],
  ]) assert.equal(getWordHighlights(statuses).get('1-2'), 'invalid');
  assert.equal(getWordHighlights([word('valid'), word('valid')]).get('1-2'), 'valid');
  assert.equal(getWordHighlights().size, 0);
  assert.equal(getWordHighlights([]).size, 0);
});
