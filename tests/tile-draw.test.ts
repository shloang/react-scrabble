import test from 'node:test';
import assert from 'node:assert/strict';
import { drawAfterPlay, shuffleBag } from '../server/tileDraw';
import { toClientGameState } from '../server/clientGameState';
import type { GameState } from '@shared/schema';

test('legacy placements match rack letters once and reserve explicit duplicate slots first', () => {
  const rack = ['А', 'А', '?'];
  const bag = ['О', 'Е', 'И', 'У'];
  const drawn = drawAfterPlay(rack, bag, [
    { row: 7, col: 7, letter: 'А' },
    { row: 7, col: 8, letter: 'А', rackIndex: 0 },
    { row: 7, col: 9, letter: 'Я', blank: true },
  ]);
  assert.deepEqual(drawn.rack, ['О', 'Е', 'И']);
  assert.deepEqual(drawn.tileBag, ['У']);
  assert.deepEqual(rack, ['А', 'А', '?']);
  assert.deepEqual(bag, ['О', 'Е', 'И', 'У']);
});

test('a play cannot use a tile that would only arrive in its replacement draw', () => {
  const rack = ['А'];
  const bag = ['О'];
  assert.throws(() => drawAfterPlay(rack, bag, [
    { row: 7, col: 7, letter: 'А' }, { row: 7, col: 8, letter: 'О' },
  ]), /saved player rack/);
  assert.deepEqual(rack, ['А']);
  assert.deepEqual(bag, ['О']);
});

test('unassigned blanks and unknown letters cannot enter the board', () => {
  for (const letter of ['?', 'FAKE', 'toString']) {
    assert.throws(() => drawAfterPlay(['?'], ['А'], [{ row: 7, col: 7, letter, blank: true }]), /invalid letter/);
  }
});

test('server bag shuffle preserves all physical tiles, including duplicates and empty bags', () => {
  for (const bag of [[], ['А'], ['А', 'А', '?', 'Я', 'О']]) {
    const original = [...bag];
    shuffleBag(bag);
    assert.deepEqual([...bag].sort(), original.sort());
  }
});

test('client serialization exposes returned letters but strips bag, draws and private exchange metadata', () => {
  const state: GameState = {
    board: [[null]], tileBag: ['NEXT_SECRET_TILE'], players: [], currentPlayer: null, turn: 0,
    moves: [
      { playerId: 'p1', playerName: 'Alice', score: 0, words: [], turn: 1, timestamp: 1, type: 'exchange',
        meta: { discarded: ['А', '?'], rackIndices: [2, 3], tileBag: ['HIDDEN_COPY'], replacementTiles: ['NEW_SECRET_TILE'] } },
      { playerId: 'p1', playerName: 'Alice', score: 1, words: ['А'], turn: 2, timestamp: 2, type: 'play',
        meta: { placedTiles: [{ row: 7, col: 7, letter: 'А', rackIndex: 2 }], tileBag: ['HIDDEN_COPY'] } },
      { playerId: 'p1', playerName: 'Alice', score: 0, words: [], turn: 3, timestamp: 3, type: 'exchange',
        meta: { exchangedCount: 4 } },
    ],
  };
  const original = structuredClone(state);
  const client = toClientGameState(state);
  assert.equal('tileBag' in client, false);
  assert.equal(client.tileBagCount, 1);
  assert.deepEqual(client.moves?.[0].meta, { exchangedCount: 2, discarded: ['А', '?'] });
  assert.deepEqual(client.moves?.[1].meta, { placedTiles: [{ row: 7, col: 7, letter: 'А', blank: false }] });
  assert.deepEqual(client.moves?.[2].meta, { exchangedCount: 4 }, 'count-only history must still load');
  assert.doesNotMatch(JSON.stringify(client), /SECRET_TILE|HIDDEN_COPY|rackIndex|replacementTiles/);
  assert.deepEqual(state, original);
  assert.equal(toClientGameState(undefined), null);
});
