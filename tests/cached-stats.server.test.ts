import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import { createHash } from 'node:crypto';
import type { ClientGameState, GameState, Player, PlacedTile } from '@shared/schema';
import { TILE_DISTRIBUTION } from '@shared/schema';
import { toClientGameState } from '../server/clientGameState';

type RegisterRoutesFn = (app: Express) => Promise<Server>;
type StorageLike = {
  getGameState: () => Promise<GameState | undefined>;
  saveGameState: (gameState: GameState) => Promise<void>;
  setPlayerSessionToken: (playerId: string, token: string | null) => Promise<void>;
  setPlayerPassword?: (playerId: string, password: string) => Promise<void>;
  savePlayerStats?: (stats: Record<string, { wins: number; losses: number; draws?: number; games: number; updatedAt: number; lastGameKey?: string }>) => Promise<void>;
};

let baseUrl = '';
let server: Server;
let app: Express;
let registerRoutes: RegisterRoutesFn;
let storage: StorageLike;

const realDateNow = Date.now;

function setFakeNow(now: number) {
  Date.now = () => now;
}

function resetDateNow() {
  Date.now = realDateNow;
}

function makePlayer(id: string, name: string, score: number): Player {
  return {
    id,
    name,
    score,
    rack: [null, null, null, null, null, null, null],
    ready: false,
  };
}

function makeState(opts?: { revision?: number; started?: boolean; players?: Player[] }): GameState {
  const players = opts?.players || [
    makePlayer('p1', 'Alice', 12),
    makePlayer('p2', 'Bob', 7),
  ];

  return {
    board: Array(15).fill(null).map(() => Array(15).fill(null)),
    tileBag: [],
    players,
    currentPlayer: opts?.started ? players[0].id : null,
    turn: opts?.started ? 1 : 0,
    moves: [],
    paused: false,
    pausedBy: null,
    turnStart: null,
    pausedAt: null,
    gameEnded: false,
    winnerId: undefined,
    endReason: undefined,
    previews: {},
    revision: opts?.revision ?? 1,
  };
}

async function fixtureHeaders(playerId: string): Promise<Record<string, string>> {
  const token = createHash('sha256').update(`fixture-session:${playerId}`).digest('hex');
  await storage.setPlayerSessionToken(playerId, token);
  return { 'X-Player-Id': playerId, Authorization: `Bearer ${token}` };
}

async function getStats(path: string, viewerId?: string) {
  const resp = await fetch(`${baseUrl}${path}`, { headers: viewerId ? await fixtureHeaders(viewerId) : {} });
  const body = await resp.json();
  assertClientPayload(body, viewerId);
  return { status: resp.status, body };
}

function assertClientPayload(body: any, viewerId?: string) {
  const state = body?.gameState ?? (body?.board ? body : null);
  if (!state) return;
  assert.equal('tileBag' in state, false, 'API must never expose the ordered bag');
  assert.ok(Number.isInteger(state.tileBagCount) && state.tileBagCount >= 0);
  for (const player of state.players) {
    assert.ok(Number.isInteger(player.rackCount));
    if (player.id !== viewerId) assert.deepEqual(player.rack, [], 'Other racks must not appear in any response');
  }
  for (const move of state.moves ?? []) {
    assert.equal(move.meta?.rackIndices, undefined);
    assert.equal(move.meta?.tileBag, undefined);
    if (move.type === 'exchange') {
      assert.ok(Object.keys(move.meta).every(key => key === 'exchangedCount' || key === 'discarded'));
      if (move.meta.discarded) {
        assert.ok(move.meta.discarded.every((letter: string) => Object.hasOwn(TILE_DISTRIBUTION, letter)));
        assert.equal(move.meta.exchangedCount, move.meta.discarded.length);
      }
    }
  }
}

async function postJson(path: string, body: any, viewerId?: string) {
  const current = await storage.getGameState();
  const actor = viewerId ?? body?.requesterId ?? body?.playerId ?? body?.moves?.at(-1)?.playerId ?? current?.currentPlayer ?? current?.players[0]?.id;
  const resp = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(actor ? await fixtureHeaders(actor) : {}) },
    body: JSON.stringify(body),
  });
  const data = await resp.json();
  assertClientPayload(data, path === '/api/game/join' ? data.playerId : actor);
  return { status: resp.status, body: data };
}

async function getText(path: string) {
  const resp = await fetch(`${baseUrl}${path}`);
  const text = await resp.text();
  return { status: resp.status, text, contentType: resp.headers.get('content-type') || '' };
}

before(async () => {
  process.env.USE_FILE_STORAGE = 'false';

  const expressModule = await import('express');
  const routesModule = await import('../server/routes.ts');
  const storageModule = await import('../server/storage.ts');

  registerRoutes = routesModule.registerRoutes;
  storage = storageModule.storage as StorageLike;

  app = expressModule.default();
  app.use(expressModule.default.json());
  app.use(expressModule.default.urlencoded({ extended: false }));

  server = await registerRoutes(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  resetDateNow();
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
});

beforeEach(async () => {
  resetDateNow();
  await storage.saveGameState(makeState({ revision: 10 }));
  if (storage.savePlayerStats) await storage.savePlayerStats({});
});

test('returns fresh stats and reuses cached entry on immediate follow-up', async () => {
  setFakeNow(1_700_000_000_000);

  const first = await getStats('/api/player-stats/p1');
  assert.equal(first.status, 200);
  assert.equal(first.body.cacheStatus, 'fresh');
  assert.equal(first.body.isStale, false);
  assert.equal(first.body.isExpired, false);
  assert.equal(first.body.cachedAt, 1_700_000_000_000);

  setFakeNow(1_700_000_000_500);
  const second = await getStats('/api/player-stats/p1');

  assert.equal(second.status, 200);
  assert.equal(second.body.cacheStatus, 'fresh');
  assert.equal(second.body.cachedAt, first.body.cachedAt);
  assert.equal(second.body.ageMs, 500);
});

test('marks stats as stale once staleAt threshold is crossed without expiration', async () => {
  setFakeNow(1_700_000_100_000);
  const first = await getStats('/api/player-stats/p1');
  assert.equal(first.status, 200);

  const staleAt = Number(first.body.staleAt);
  const expiresAt = Number(first.body.expiresAt);
  assert.ok(Number.isFinite(staleAt));
  assert.ok(Number.isFinite(expiresAt));

  const nextNow = Math.min(expiresAt - 1, staleAt + 1);
  setFakeNow(nextNow);

  const second = await getStats('/api/player-stats/p1');
  assert.equal(second.status, 200);
  assert.equal(second.body.cacheStatus, 'stale');
  assert.equal(second.body.isStale, true);
  assert.equal(second.body.isExpired, false);
  assert.equal(second.body.cachedAt, first.body.cachedAt);
});

test('keeps lifetime stats when cache metadata expires', async () => {
  if (storage.savePlayerStats) {
    await storage.savePlayerStats({
      p1: { wins: 3, losses: 2, games: 5, updatedAt: 1_699_999_000_000 },
    });
  }

  setFakeNow(1_700_000_100_000);
  const first = await getStats('/api/player-stats/p1');
  assert.equal(first.status, 200);
  assert.equal(first.body.wins, 3);
  assert.equal(first.body.losses, 2);
  assert.equal(first.body.draws, 0);
  assert.equal(first.body.games, 5);

  setFakeNow(Number(first.body.expiresAt) + 1);
  const second = await getStats('/api/player-stats/p1');
  assert.equal(second.status, 200);
  assert.equal(second.body.cacheStatus, 'fresh');
  assert.equal(second.body.wins, 3);
  assert.equal(second.body.losses, 2);
  assert.equal(second.body.draws, 0);
  assert.equal(second.body.games, 5);
});

test('records ended game stats once and reuses them after reset', async () => {
  const endedState = makeState({
    revision: 19,
    started: true,
    players: [
      makePlayer('p1', 'Alice', 50),
      makePlayer('p2', 'Bob', 20),
    ],
  });
  endedState.gameEnded = true;
  endedState.winnerId = 'p1';
  endedState.endReason = 'test-ended';
  endedState.sessionCreatedAt = 1_700_001_000_000;
  endedState.moves = [{ playerId: 'p1', playerName: 'Alice', words: ['TEST'], score: 50, turn: 1, timestamp: 1_700_001_010_000, type: 'play' }];
  await storage.saveGameState(endedState);

  setFakeNow(1_700_001_020_000);
  const winnerStats = await getStats('/api/player-stats/p1');
  assert.equal(winnerStats.status, 200);
  assert.equal(winnerStats.body.wins, 1);
  assert.equal(winnerStats.body.losses, 0);
  assert.equal(winnerStats.body.games, 1);

  const reset = await postJson('/api/game/reset-session', { requesterId: 'p2', preservePlayers: true });
  assert.equal(reset.status, 200);

  const afterReset = await getStats('/api/player-stats/p1');
  assert.equal(afterReset.status, 200);
  assert.equal(afterReset.body.wins, 1);
  assert.equal(afterReset.body.losses, 0);
  assert.equal(afterReset.body.games, 1);

  const loserStats = await getStats('/api/player-stats/p2');
  assert.equal(loserStats.status, 200);
  assert.equal(loserStats.body.wins, 0);
  assert.equal(loserStats.body.losses, 1);
  assert.equal(loserStats.body.games, 1);
});

test('records tied leaders as draws while lower-scoring players receive a loss', async () => {
  if (storage.savePlayerStats) {
    await storage.savePlayerStats({
      p1: { wins: 3, losses: 2, games: 5, updatedAt: 1_700_001_000_000 },
    });
  }

  const endedState = makeState({
    revision: 20,
    started: true,
    players: [
      makePlayer('p1', 'Alice', 42),
      makePlayer('p2', 'Bob', 42),
      makePlayer('p3', 'Carol', 31),
    ],
  });
  endedState.gameEnded = true;
  endedState.winnerId = undefined;
  endedState.drawPlayerIds = ['p1', 'p2'];
  endedState.endReason = 'all_skipped_twice';
  endedState.sessionCreatedAt = 1_700_001_100_000;
  endedState.moves = [
    { playerId: 'p3', playerName: 'Carol', words: [], score: 0, turn: 9, timestamp: 1_700_001_110_000, type: 'skip' },
  ];
  await storage.saveGameState(endedState);

  setFakeNow(1_700_001_120_000);
  const alice = await getStats('/api/player-stats/p1');
  const bob = await getStats('/api/player-stats/p2');
  const carol = await getStats('/api/player-stats/p3');

  assert.deepEqual(
    { wins: alice.body.wins, losses: alice.body.losses, draws: alice.body.draws, games: alice.body.games },
    { wins: 3, losses: 2, draws: 1, games: 6 },
  );
  assert.deepEqual(
    { wins: bob.body.wins, losses: bob.body.losses, draws: bob.body.draws, games: bob.body.games },
    { wins: 0, losses: 0, draws: 1, games: 1 },
  );
  assert.deepEqual(
    { wins: carol.body.wins, losses: carol.body.losses, draws: carol.body.draws, games: carol.body.games },
    { wins: 0, losses: 1, draws: 0, games: 1 },
  );

  const aliceAgain = await getStats('/api/player-stats/p1');
  assert.equal(aliceAgain.body.games, 6);
});

test('reuses lifetime stats when the same player rejoins with a new id', async () => {
  if (storage.savePlayerStats) {
    await storage.savePlayerStats({
      oldAliceId: { wins: 2, losses: 1, games: 3, updatedAt: 1_700_001_000_000 },
    });
  }
  await storage.saveGameState(makeState({
    revision: 21,
    players: [
      makePlayer('oldAliceId', 'Alice', 0),
      makePlayer('p2', 'Bob', 0),
    ],
  }));

  const migrated = await getStats('/api/player-stats/oldAliceId');
  assert.equal(migrated.status, 200);
  assert.equal(migrated.body.wins, 2);
  assert.equal(migrated.body.losses, 1);
  assert.equal(migrated.body.games, 3);

  await storage.saveGameState(makeState({
    revision: 22,
    players: [
      makePlayer('newAliceId', 'Alice', 0),
      makePlayer('p2', 'Bob', 0),
    ],
  }));

  const rejoined = await getStats('/api/player-stats/newAliceId');
  assert.equal(rejoined.status, 200);
  assert.equal(rejoined.body.wins, 2);
  assert.equal(rejoined.body.losses, 1);
  assert.equal(rejoined.body.games, 3);
});

test('participant can remove stale players from a non-active lobby', async () => {
  await storage.saveGameState(makeState({
    revision: 23,
    players: [
      makePlayer('host', 'Host', 0),
      makePlayer('stale', 'Stale', 0),
      makePlayer('ready', 'Ready', 0),
    ],
  }));

  const removed = await postJson('/api/game/kick', { requesterId: 'ready', targetPlayerId: 'stale' });
  assert.equal(removed.status, 200);
  assert.deepEqual(
    removed.body.gameState.players.map((p: Player) => p.id),
    ['host', 'ready'],
  );
});

test('allows four lobby players and rejects a fifth', async () => {
  await storage.saveGameState(makeState({
    revision: 24,
    players: [
      makePlayer('p1', 'Alice', 0),
      makePlayer('p2', 'Bob', 0),
      makePlayer('p3', 'Carol', 0),
    ],
  }));

  const fourth = await postJson('/api/game/join', { playerName: 'Dana', password: 'secret' });
  assert.equal(fourth.status, 200);
  assert.equal(fourth.body.gameState.players.length, 4);
  assert.equal(fourth.body.gameState.players.at(-1)?.name, 'Dana');

  const fifth = await postJson('/api/game/join', { playerName: 'Eve', password: 'secret' });
  assert.equal(fifth.status, 400);
  assert.match(String(fifth.body.error || ''), /max 4 players/i);
});

test('outsiders and active games cannot remove lobby players', async () => {
  await storage.saveGameState(makeState({
    revision: 24,
    players: [
      makePlayer('host', 'Host', 0),
      makePlayer('guest', 'Guest', 0),
    ],
  }));

  const denied = await postJson('/api/game/kick', { requesterId: 'outsider', targetPlayerId: 'host' });
  assert.equal(denied.status, 403);

  await storage.saveGameState(makeState({
    revision: 25,
    started: true,
    players: [
      makePlayer('host', 'Host', 0),
      makePlayer('guest', 'Guest', 0),
    ],
  }));

  const active = await postJson('/api/game/kick', { requesterId: 'host', targetPlayerId: 'guest' });
  assert.equal(active.status, 409);
});

test('rebuilds cache when score or state revision drifts', async () => {
  setFakeNow(1_700_000_200_000);
  const first = await getStats('/api/player-stats/p1');
  assert.equal(first.status, 200);

  const updated = makeState({
    revision: 11,
    players: [
      makePlayer('p1', 'Alice', 99),
      makePlayer('p2', 'Bob', 7),
    ],
  });
  await storage.saveGameState(updated);

  setFakeNow(1_700_000_201_000);
  const second = await getStats('/api/player-stats/p1');

  assert.equal(second.status, 200);
  assert.equal(second.body.cacheStatus, 'fresh');
  assert.equal(second.body.score, 99);
  assert.equal(second.body.cachedAt, 1_700_000_201_000);
  assert.notEqual(second.body.cachedAt, first.body.cachedAt);
});

test('rebuilds cache when only state revision drifts while score stays the same', async () => {
  setFakeNow(1_700_000_210_000);
  const first = await getStats('/api/player-stats/p1');
  assert.equal(first.status, 200);
  assert.equal(first.body.score, 12);

  const updated = makeState({
    revision: 11,
    players: [
      makePlayer('p1', 'Alice', 12),
      makePlayer('p2', 'Bob', 7),
    ],
  });
  await storage.saveGameState(updated);

  setFakeNow(1_700_000_211_000);
  const second = await getStats('/api/player-stats/p1');

  assert.equal(second.status, 200);
  assert.equal(second.body.cacheStatus, 'fresh');
  assert.equal(second.body.score, 12);
  assert.equal(second.body.cachedAt, 1_700_000_211_000);
  assert.notEqual(second.body.cachedAt, first.body.cachedAt);
});

test('rebuilds cache when only score drifts while state revision stays the same', async () => {
  setFakeNow(1_700_000_220_000);
  const first = await getStats('/api/player-stats/p1');
  assert.equal(first.status, 200);
  assert.equal(first.body.score, 12);

  const updated = makeState({
    revision: 10,
    players: [
      makePlayer('p1', 'Alice', 42),
      makePlayer('p2', 'Bob', 7),
    ],
  });
  await storage.saveGameState(updated);

  setFakeNow(1_700_000_221_000);
  const second = await getStats('/api/player-stats/p1');

  assert.equal(second.status, 200);
  assert.equal(second.body.cacheStatus, 'fresh');
  assert.equal(second.body.score, 42);
  assert.equal(second.body.cachedAt, 1_700_000_221_000);
  assert.notEqual(second.body.cachedAt, first.body.cachedAt);
});

test('returns 404 when game state is unavailable', async () => {
  await storage.saveGameState(undefined as unknown as GameState);
  const out = await getStats('/api/player-stats/p1');

  assert.equal(out.status, 404);
  assert.equal(out.body.error, 'No game state');
});

test('returns 401 when anonymous stats read is attempted after game starts', async () => {
  await storage.saveGameState(makeState({ started: true, revision: 12 }));

  const out = await getStats('/api/player-stats/p1');

  assert.equal(out.status, 401);
  assert.match(String(out.body.error || ''), /requesterId required/i);
});

test('returns 403 when requester is not a participant', async () => {
  await storage.saveGameState(makeState({ started: true, revision: 13 }));

  const out = await getStats('/api/player-stats/p1?requesterId=outsider');

  assert.equal(out.status, 403);
  assert.match(String(out.body.error || ''), /not a participant/i);
});

test('returns 401 for invalid requester password', async () => {
  await storage.saveGameState(makeState({ started: true, revision: 14 }));
  if (storage.setPlayerPassword) {
    await storage.setPlayerPassword('p2', 'correct-password');
  }

  const out = await getStats('/api/player-stats/p1?requesterId=p2&requesterPassword=wrong-password');

  assert.equal(out.status, 401);
  assert.match(String(out.body.error || ''), /invalid requester credentials/i);
});

test('ended-game reset preserves player identities and returns them to a fresh lobby', async () => {
  const endedState = makeState({
    revision: 20,
    started: true,
    players: [
      {
        ...makePlayer('p1', 'Alice', 99),
        rack: ['А', null, null, null, null, null, null],
        ready: true,
        voiceEnabled: true,
        originalScore: 120,
        tilePenalty: 21,
      },
      {
        ...makePlayer('p2', 'Bob', 70),
        rack: ['Б', null, null, null, null, null, null],
        ready: true,
        voiceEnabled: true,
        originalScore: 80,
        tilePenalty: 10,
      },
    ],
  });
  endedState.gameEnded = true;
  endedState.winnerId = 'p1';
  endedState.endReason = 'test-ended';

  await storage.saveGameState(endedState);

  const reset = await postJson('/api/game/reset-session', { requesterId: 'p2', preservePlayers: true });

  assert.equal(reset.status, 200);
  assert.equal(reset.body.success, true);
  assert.equal(reset.body.gameState.gameEnded, false);
  assert.equal(reset.body.gameState.currentPlayer, null);
  assert.equal(reset.body.gameState.turn, 0);
  assert.deepEqual(reset.body.gameState.moves, []);
  assert.deepEqual(reset.body.gameState.players.map((p: Player) => p.id), ['p1', 'p2']);

  const alice = reset.body.gameState.players.find((p: Player) => p.id === 'p1');
  const bob = reset.body.gameState.players.find((p: Player) => p.id === 'p2');
  assert.equal(alice.name, 'Alice');
  assert.equal(bob.name, 'Bob');
  assert.equal(alice.score, 0);
  assert.equal(bob.score, 0);
  assert.equal(alice.ready, false);
  assert.equal(bob.ready, false);
  assert.equal(alice.voiceEnabled, false);
  assert.equal(bob.voiceEnabled, false);
  assert.equal(alice.originalScore, undefined);
  assert.equal(alice.tilePenalty, undefined);
  assert.equal(alice.rack.length, 0);
  assert.equal(alice.rackCount, 7);
  assert.equal(bob.rack.length, 7);

  const validate = await fetch(`${baseUrl}/api/player/p2`, { headers: await fixtureHeaders('p2') });
  assert.equal(validate.status, 200);
  const validatedPlayer = await validate.json();
  assert.equal(validatedPlayer.id, 'p2');
});

test('ended-game lobby return is idempotent for host after players are preserved', async () => {
  const endedState = makeState({
    revision: 21,
    started: true,
    players: [
      { ...makePlayer('p1', 'Alice', 44), ready: true, voiceEnabled: true },
      { ...makePlayer('p2', 'Bob', 33), ready: true, voiceEnabled: true },
    ],
  });
  endedState.gameEnded = true;
  endedState.winnerId = 'p1';
  endedState.endReason = 'test-ended';

  await storage.saveGameState(endedState);

  const firstReset = await postJson('/api/game/reset-session', { requesterId: 'p2', preservePlayers: true });
  assert.equal(firstReset.status, 200);
  assert.deepEqual(firstReset.body.gameState.players.map((p: Player) => p.id), ['p1', 'p2']);
  assert.equal(firstReset.body.gameState.gameEnded, false);

  const hostReturn = await postJson('/api/game/reset-session', { requesterId: 'p1', preservePlayers: true });
  assert.equal(hostReturn.status, 200);
  assert.deepEqual(hostReturn.body.gameState.players.map((p: Player) => p.id), ['p1', 'p2']);
  assert.equal(hostReturn.body.gameState.gameEnded, false);
  assert.equal(hostReturn.body.gameState.currentPlayer, null);

  const validateHost = await fetch(`${baseUrl}/api/player/p1`, { headers: await fixtureHeaders('p1') });
  const validateGuest = await fetch(`${baseUrl}/api/player/p2`, { headers: await fixtureHeaders('p2') });
  assert.equal(validateHost.status, 200);
  assert.equal(validateGuest.status, 200);
});

test('rejects removal or replacement of committed board tiles', async () => {
  const committedState = makeState({ started: true, revision: 30 });
  committedState.board[7][7] = { letter: 'A', blank: false };
  await storage.saveGameState(committedState);

  const removedState = structuredClone(committedState);
  removedState.board[7][7] = null;
  const removed = await postJson('/api/game/update', removedState);

  assert.equal(removed.status, 400);
  assert.match(String(removed.body.error || ''), /committed board tiles/i);

  const replacedState = structuredClone(committedState);
  replacedState.board[7][7] = { letter: 'B', blank: false };
  const replaced = await postJson('/api/game/update', replacedState);

  assert.equal(replaced.status, 400);
  assert.match(String(replaced.body.error || ''), /committed board tiles/i);

  const persisted = await storage.getGameState();
  assert.deepEqual(persisted?.board[7][7], { letter: 'A', blank: false });
});

test('rejects a timeout skip that carries unsubmitted board tiles', async () => {
  const activeState = makeState({ started: true, revision: 31 });
  await storage.saveGameState(activeState);

  const hybridSkip = structuredClone(activeState);
  hybridSkip.board[7][7] = { letter: 'A', blank: false };
  hybridSkip.currentPlayer = 'p2';
  hybridSkip.turn = 2;
  hybridSkip.moves = [{
    playerId: 'p1',
    playerName: 'Alice',
    words: [],
    score: 0,
    turn: 2,
    timestamp: Date.now(),
    type: 'skip',
    meta: null,
  }];

  const response = await postJson('/api/game/update', hybridSkip);

  assert.equal(response.status, 400);
  assert.match(String(response.body.error || ''), /cannot place board tiles/i);
  const persisted = await storage.getGameState();
  assert.equal(persisted?.board[7][7], null);
  assert.equal(persisted?.currentPlayer, 'p1');
  assert.equal(persisted?.moves.length, 0);
});

test('rejects a late skip from the player whose play already advanced the turn', async () => {
  const acceptedPlay = makeState({ started: true, revision: 32 });
  acceptedPlay.board[7][7] = { letter: 'A', blank: false };
  acceptedPlay.currentPlayer = 'p2';
  acceptedPlay.turn = 2;
  acceptedPlay.moves = [{
    playerId: 'p1',
    playerName: 'Alice',
    words: ['A'],
    score: 1,
    turn: 2,
    timestamp: Date.now() - 1,
    type: 'play',
    meta: { placedTiles: [{ row: 7, col: 7, letter: 'A' }] },
  }];
  await storage.saveGameState(acceptedPlay);

  const lateSkip = structuredClone(acceptedPlay);
  lateSkip.turn = 3;
  lateSkip.moves.push({
    playerId: 'p1',
    playerName: 'Alice',
    words: [],
    score: 0,
    turn: 3,
    timestamp: Date.now(),
    type: 'skip',
    meta: null,
  });

  const response = await postJson('/api/game/update', lateSkip);

  assert.equal(response.status, 409);
  assert.match(String(response.body.error || ''), /no longer owns/i);
  const persisted = await storage.getGameState();
  assert.equal(persisted?.moves.length, 1);
  assert.equal(persisted?.currentPlayer, 'p2');
  assert.deepEqual(persisted?.board[7][7], { letter: 'A', blank: false });
});

test('accepts a normal skip with an unchanged board and current move actor', async () => {
  const activeState = makeState({ started: true, revision: 33 });
  await storage.saveGameState(activeState);

  const validSkip = structuredClone(activeState);
  validSkip.currentPlayer = 'p2';
  validSkip.turn = 2;
  validSkip.moves = [{
    playerId: 'p1',
    playerName: 'Alice',
    words: [],
    score: 0,
    turn: 2,
    timestamp: Date.now(),
    type: 'skip',
    meta: null,
  }];

  const response = await postJson('/api/game/update', validSkip);

  assert.equal(response.status, 200);
  assert.equal(response.body.gameState.currentPlayer, 'p2');
  assert.equal(response.body.gameState.moves.at(-1)?.type, 'skip');
  assert.equal(response.body.gameState.board[7][7], null);
});

test('a non-host can start a ready lobby and the first player in shuffled order opens', async (t) => {
  t.mock.method(Math, 'random', () => 0.4);
  const state = makeState({ players: ['p1', 'p2', 'p3', 'p4'].map(id => ({ ...makePlayer(id, id, 0), ready: true })) });
  await storage.saveGameState(state);
  const started = await postJson('/api/game/start', { requesterId: 'p4' });
  assert.equal(started.status, 200);
  const gameState = started.body.gameState as ClientGameState;
  assert.equal(gameState.turn, 1);
  assert.equal(gameState.players.length, 4);
  assert.notDeepEqual(gameState.players.map(player => player.id), ['p1', 'p2', 'p3', 'p4']);
  assert.equal(gameState.currentPlayer, gameState.players[0].id);
  assert.ok(gameState.players.every(player => player.rackCount === 7));
  const again = await postJson('/api/game/start', { requesterId: 'p2' });
  assert.equal(again.status, 409);
});

test('start rejects an unready lobby and non-participants without changing the session', async () => {
  const state = makeState();
  state.players[1].ready = true;
  await storage.saveGameState(state);
  assert.equal((await postJson('/api/game/start', {})).status, 401);
  assert.equal((await postJson('/api/game/start', { requesterId: 'outsider' })).status, 403);
  const unready = await postJson('/api/game/start', { requesterId: 'p2' });
  assert.equal(unready.status, 400);
  assert.deepEqual(unready.body.notReadyPlayers, ['Alice']);
  assert.deepEqual(await storage.getGameState(), state);
});

function makeExchangeState(bagCount = 6) {
  const state = makeState({ started: true });
  const tiles = Object.entries(TILE_DISTRIBUTION).flatMap(([letter, count]) => Array<string>(count).fill(letter));
  for (const player of state.players) player.rack = tiles.splice(0, 7);
  state.tileBag = tiles.splice(0, bagCount);
  tiles.forEach((letter, index) => { state.board[Math.floor(index / 15)][index % 15] = { letter }; });
  return state;
}

function makeExchangeUpdate(state: GameState, indices: number[]) {
  const next = structuredClone(state);
  next.currentPlayer = next.players[1].id;
  next.turn += 1;
  next.moves = [{ playerId: state.currentPlayer!, playerName: 'Alice', type: 'exchange', words: [], score: 0,
    turn: next.turn, timestamp: Date.now(), meta: { rackIndices: indices } }];
  return next;
}

test('rejects seven-for-six exchanges, including old clients, without losing rack tiles', async () => {
  const state = makeExchangeState();
  await storage.saveGameState(state);
  const update = makeExchangeUpdate(state, [0, 1, 2, 3, 4, 5, 6]);
  update.players[0].rack[6] = null;
  const rejected = await postJson('/api/game/update', update);
  assert.equal(rejected.status, 400);
  assert.match(rejected.body.error, /only 6 remain/);
  assert.deepEqual(await storage.getGameState(), state);

  update.moves![0].meta = { discarded: state.players[0].rack };
  assert.equal((await postJson('/api/game/update', update)).status, 400);
  assert.deepEqual(await storage.getGameState(), state);
});

test('exchanges exactly six from a six-tile bag using saved rack and bag data', async () => {
  const state = makeExchangeState();
  state.previews = { p1: [{ row: 14, col: 14, letter: 'A' }], p2: [{ row: 14, col: 13, letter: 'B' }] };
  await storage.saveGameState(state);
  const update = makeExchangeUpdate(state, [0, 1, 2, 3, 4, 5]);
  update.players[0].rack = Array(7).fill('FAKE');
  update.players[1].rack = Array(7).fill('FAKE');
  update.tileBag = [];
  const response = await postJson('/api/game/update', update);
  assert.equal(response.status, 200);
  const saved = response.body.gameState as ClientGameState;
  assert.deepEqual(saved.players[0].rack, [...state.tileBag, state.players[0].rack[6]]);
  assert.deepEqual(saved.players[1].rack, []);
  assert.equal('tileBag' in saved, false);
  assert.equal(saved.tileBagCount, 6);
  assert.deepEqual(saved.moves?.at(-1)?.meta, { exchangedCount: 6, discarded: state.players[0].rack.slice(0, 6) });
  assert.deepEqual([...(await storage.getGameState())!.tileBag].sort(), state.players[0].rack.slice(0, 6).sort());
  assert.equal(saved.players[0].score, state.players[0].score);
  assert.deepEqual(saved.board, state.board);
  assert.equal(saved.turn, 2);
  assert.equal(saved.previews?.p1, undefined);
  assert.deepEqual(saved.previews?.p2, state.previews.p2);
  assert.equal((await postJson('/api/game/update', update)).status, 409);
});

test('exchange history publishes only server-verified returned tiles, including blanks and duplicates', async () => {
  const state = makeDrawState();
  state.players[0].rack = ['?', 'А', 'А', 'Б', 'В', 'Г', 'Д'];
  await storage.saveGameState(state);
  const update = makeExchangeUpdate(state, [2, 0, 1]);
  update.moves![0].meta!.discarded = ['FAKE'];
  update.moves![0].meta!.replacementTiles = ['FAKE'];
  const result = await postJson('/api/game/update', update, 'p1');
  assert.equal(result.status, 200);
  const expected = { exchangedCount: 3, discarded: ['?', 'А', 'А'] };
  assert.deepEqual(result.body.gameState.moves[0].meta, expected);
  assert.deepEqual((await storage.getGameState())!.moves![0].meta, expected);
  assert.deepEqual(result.body.gameState.players[0].rack, [...state.tileBag.slice(0, 3), 'Б', 'В', 'Г', 'Д']);
  for (const viewer of [undefined, 'p1', 'p2']) {
    const response = await getStats('/api/game', viewer);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.moves[0].meta, expected);
  }
});

test('exchange rejects duplicate slots, empty slots and an empty bag', async () => {
  const state = makeExchangeState();
  await storage.saveGameState(state);
  for (const indices of [[], [0, 0], [-1], [7], [1.5]]) {
    assert.equal((await postJson('/api/game/update', makeExchangeUpdate(state, indices))).status, 400);
    assert.deepEqual(await storage.getGameState(), state);
  }
  state.players[0].rack[0] = null;
  assert.equal((await postJson('/api/game/update', makeExchangeUpdate(state, [0]))).status, 400);
  const emptyBagState = makeExchangeState(0);
  await storage.saveGameState(emptyBagState);
  assert.equal((await postJson('/api/game/update', makeExchangeUpdate(emptyBagState, [1]))).status, 400);
});

function makeDrawState() {
  const state = makeState({ started: true, revision: 50 });
  state.players[0].rack = ['К', 'О', 'Т', 'А', 'А', '?', 'Е'];
  state.players[1].rack = ['Б', 'В', 'Г', 'Д', 'Е', 'Ж', 'З'];
  state.tileBag = ['Л', 'М', 'Н', 'П', 'Р', 'С', 'У'];
  state.sessionCreatedAt = Date.now();
  state.lastActivityAt = Date.now();
  return state;
}

function makePlayUpdate(state: GameState, tiles: (PlacedTile & { rackIndex?: number })[]) {
  const update = structuredClone(toClientGameState(state, state.currentPlayer!));
  for (const tile of tiles) update.board[tile.row][tile.col] = { letter: tile.letter, blank: !!tile.blank };
  update.turn += 1;
  update.currentPlayer = state.players[(state.players.findIndex(p => p.id === state.currentPlayer) + 1) % state.players.length].id;
  const player = state.players.find(p => p.id === state.currentPlayer)!;
  update.moves ??= [];
  update.moves.push({
    playerId: player.id, playerName: player.name, type: 'play', words: [], score: 999,
    turn: update.turn, timestamp: Date.now(), meta: { placedTiles: tiles },
  });
  return update;
}

const catPlacement = [
  { row: 7, col: 6, letter: 'К', rackIndex: 0 },
  { row: 7, col: 7, letter: 'О', rackIndex: 1 },
  { row: 7, col: 8, letter: 'Т', rackIndex: 2 },
];

test('play consumes saved rack tiles and refills on server without a client bag', async () => {
  const state = makeDrawState();
  state.previews = { p1: catPlacement, p2: [{ row: 8, col: 8, letter: 'Б' }] };
  await storage.saveGameState(state);
  const update = makePlayUpdate(state, catPlacement);
  assert.equal('tileBag' in update, false);
  const result = await postJson('/api/game/update', update);
  assert.equal(result.status, 200);
  const saved = (await storage.getGameState())!;
  assert.deepEqual(saved.players[0].rack, ['Л', 'М', 'Н', 'А', 'А', '?', 'Е']);
  assert.deepEqual(saved.tileBag, ['П', 'Р', 'С', 'У']);
  assert.deepEqual(saved.players[1].rack, state.players[1].rack);
  assert.equal(saved.players[0].score, state.players[0].score + saved.moves![0].score);
  assert.notEqual(saved.moves![0].score, 999);
  assert.equal(result.body.gameState.tileBagCount, 4);
  assert.deepEqual(result.body.gameState.players[0].rack, saved.players[0].rack);
  assert.equal(saved.previews?.p1, undefined);
  assert.deepEqual(saved.previews?.p2, state.previews.p2);

  const afterFirst = structuredClone(saved);
  assert.equal((await postJson('/api/game/update', update)).status, 409);
  assert.deepEqual(await storage.getGameState(), afterFirst, 'retries must not draw twice');
});

test('play ignores forged replacement racks, bag order, bag count and opponent scores', async () => {
  const state = makeDrawState();
  await storage.saveGameState(state);
  const update = makePlayUpdate(state, catPlacement);
  update.players.forEach(player => { player.rack = Array(7).fill('Я'); player.score = 9000; });
  update.tileBagCount = 999;
  const result = await postJson('/api/game/update', { ...update, tileBag: Array(100).fill('Я') });
  assert.equal(result.status, 200);
  const saved = (await storage.getGameState())!;
  assert.deepEqual(saved.players[0].rack, ['Л', 'М', 'Н', 'А', 'А', '?', 'Е']);
  assert.deepEqual(saved.tileBag, ['П', 'Р', 'С', 'У']);
  assert.deepEqual(saved.players[1].rack, state.players[1].rack);
  assert.equal(saved.players[1].score, state.players[1].score);
  assert.equal(result.body.gameState.tileBagCount, 4);
});

test('play verifies actual board additions even when placement metadata omits or lies about them', async () => {
  const state = makeDrawState();
  await storage.saveGameState(state);
  const update = makePlayUpdate(state, [{ row: 7, col: 7, letter: 'Я' }]);
  update.moves![0].meta = { placedTiles: [{ row: 7, col: 7, letter: 'А' }] };
  update.players[0].rack[0] = 'Я';
  assert.equal((await postJson('/api/game/update', update)).status, 400);
  assert.deepEqual(await storage.getGameState(), state);
  update.moves![0].meta = {};
  assert.equal((await postJson('/api/game/update', update)).status, 400);
  assert.deepEqual(await storage.getGameState(), state);
});

test('play preserves selected duplicate slots and consumes a physical blank', async () => {
  const state = makeDrawState();
  await storage.saveGameState(state);
  const update = makePlayUpdate(state, [
    { row: 7, col: 7, letter: 'Я', blank: true, rackIndex: 5 },
    { row: 7, col: 8, letter: 'А', rackIndex: 4 },
  ]);
  const result = await postJson('/api/game/update', update);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.gameState.players[0].rack, ['К', 'О', 'Т', 'А', 'Л', 'М', 'Е']);
  assert.equal(result.body.gameState.board[7][7].blank, true);
  assert.equal(result.body.gameState.moves[0].score, 2, 'blank contributes zero on the center word multiplier');
});

test('play rejects reused, mismatched and invalid rack indices without consuming the bag', async () => {
  const state = makeDrawState();
  await storage.saveGameState(state);
  for (const rackIndex of [0, -1, 7, 1.5, null, '3']) {
    const update = makePlayUpdate(state, [{ row: 7, col: 7, letter: 'А', rackIndex: rackIndex as number }]);
    assert.equal((await postJson('/api/game/update', update)).status, 400);
    assert.deepEqual(await storage.getGameState(), state);
  }
  const repeated = makePlayUpdate(state, [
    { row: 7, col: 7, letter: 'А', rackIndex: 3 },
    { row: 7, col: 8, letter: 'А', rackIndex: 3 },
  ]);
  assert.equal((await postJson('/api/game/update', repeated)).status, 400);
  assert.deepEqual(await storage.getGameState(), state);
});

test('partial and empty bags leave unfilled rack slots empty instead of recreating tiles', async () => {
  for (const bag of [['Л'], []]) {
    const state = makeDrawState();
    state.tileBag = bag;
    await storage.saveGameState(state);
    const result = await postJson('/api/game/update', makePlayUpdate(state, catPlacement));
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.gameState.players[0].rack, [bag[0] ?? null, null, null, 'А', 'А', '?', 'Е']);
    assert.equal(result.body.gameState.tileBagCount, 0);
    assert.deepEqual((await storage.getGameState())!.tileBag, []);
    assert.equal(result.body.gameState.gameEnded, false);
  }
});

test('playing the last rack tiles with an empty bag ends the game on the server', async () => {
  const state = makeDrawState();
  state.tileBag = [];
  state.players[0].rack = ['К', 'О', 'Т', null, null, null, null];
  await storage.saveGameState(state);
  const result = await postJson('/api/game/update', makePlayUpdate(state, catPlacement));
  assert.equal(result.status, 200);
  assert.equal(result.body.gameState.gameEnded, true);
  assert.equal(result.body.gameState.tileBagCount, 0);
  assert.deepEqual(result.body.gameState.players[0].rack, Array(7).fill(null));
  assert.ok(result.body.gameState.players[1].tilePenalty > 0);
});

test('previews, pause and skip preserve the saved bag and racks', async () => {
  const state = makeDrawState();
  await storage.saveGameState(state);
  for (let index = 0; index < 2; index++) {
    const preview = await postJson('/api/game/preview', { playerId: 'p1', placedTiles: catPlacement });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.gameState.tileBagCount, 7);
    assert.equal(preview.body.gameState.previews.p1.length, 3);
  }
  const pause = structuredClone(toClientGameState((await storage.getGameState())!));
  pause.paused = true;
  pause.players[0].rack.fill('Я');
  const paused = await postJson('/api/game/update', { ...pause, tileBag: [] });
  assert.equal(paused.status, 200);
  assert.deepEqual((await storage.getGameState())!.tileBag, state.tileBag);
  assert.deepEqual(paused.body.gameState.players[0].rack, state.players[0].rack);
  assert.equal((await postJson('/api/game/update', makePlayUpdate((await storage.getGameState())!, catPlacement))).status, 400);
  const resumed = await postJson('/api/game/update', { ...paused.body.gameState, paused: false });
  assert.equal(resumed.status, 200);
  const skip = resumed.body.gameState as ClientGameState;
  skip.turn += 1;
  skip.currentPlayer = 'p2';
  skip.players.forEach(player => player.rack.fill('Я'));
  skip.moves = [{ playerId: 'p1', playerName: 'Alice', words: [], score: 0, turn: skip.turn, timestamp: Date.now(), type: 'skip' }];
  const skipped = await postJson('/api/game/update', skip);
  assert.equal(skipped.status, 200);
  assert.deepEqual((await storage.getGameState())!.tileBag, state.tileBag);
  assert.deepEqual(skipped.body.gameState.players[0].rack, state.players[0].rack);
  assert.deepEqual(skipped.body.gameState.players[1].rack, []);
  assert.deepEqual((await storage.getGameState())!.players.map(player => player.rack), state.players.map(player => player.rack));
});

test('all lifecycle responses expose a bag count only, including no-op and empty-state branches', async () => {
  await storage.saveGameState(undefined as unknown as GameState);
  assert.equal((await getStats('/api/game')).body, null);
  assert.equal((await postJson('/api/game/leave', { playerId: 'nobody' })).body.gameState, null);
  const first = await postJson('/api/game/join', { playerName: 'First', password: 'secret' });
  assert.equal(first.status, 200);
  const firstId = first.body.playerId;
  const second = await postJson('/api/game/join', { playerName: 'Second', password: 'secret' });
  assert.equal(second.status, 200);
  const secondId = second.body.playerId;
  const rejoined = await postJson('/api/game/join', { playerName: 'First', password: 'secret' });
  assert.equal(rejoined.status, 200);
  const totalTiles = Object.values(TILE_DISTRIBUTION).reduce((sum, count) => sum + count, 0);
  assert.equal(rejoined.body.gameState.tileBagCount, totalTiles - 14);
  const lobby = rejoined.body.gameState as ClientGameState;
  lobby.players[0].ready = true;
  const readyFirst = await postJson('/api/game/update', lobby, firstId);
  assert.equal(readyFirst.status, 200);
  const readySecondState = readyFirst.body.gameState;
  readySecondState.players[1].ready = true;
  assert.equal((await postJson('/api/game/update', readySecondState, secondId)).status, 200);
  const started = await postJson('/api/game/start', { requesterId: secondId });
  assert.equal(started.status, 200);
  assert.equal(started.body.gameState.tileBagCount, totalTiles - 14);
  assert.equal((await getStats('/api/game')).body.tileBagCount, totalTiles - 14);

  const ended = (await storage.getGameState())!;
  ended.gameEnded = true;
  await storage.saveGameState(ended);
  const reset = await postJson('/api/game/reset-session', { requesterId: firstId, preservePlayers: true });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.gameState.tileBagCount, totalTiles - 14);
  assert.equal((await postJson('/api/game/reset-session', { requesterId: firstId, preservePlayers: true })).status, 200);
  const kicked = await postJson('/api/game/kick', { requesterId: firstId, targetPlayerId: secondId });
  assert.equal(kicked.status, 200);
  assert.equal(kicked.body.gameState.tileBagCount, totalTiles - 7);
  assert.equal((await postJson('/api/game/kick', { requesterId: firstId, targetPlayerId: secondId })).status, 200);
  assert.equal((await postJson('/api/game/leave', { playerId: 'nobody' })).status, 200);
  const left = await postJson('/api/game/leave', { playerId: firstId });
  assert.equal(left.status, 200);
  assert.equal(left.body.gameState.tileBagCount, totalTiles);
  const cleared = await postJson('/api/game/reset-session', { requesterId: firstId });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.gameState.tileBagCount, totalTiles);
  const initialized = await postJson('/api/game/init', {});
  assert.equal(initialized.status, 200);
  assert.equal(initialized.body.tileBagCount, totalTiles);
});

test('leaving an active game returns only that saved rack to the server bag', async () => {
  const state = makeDrawState();
  const expectedBag = [...state.tileBag, ...state.players[0].rack];
  await storage.saveGameState(state);
  const left = await postJson('/api/game/leave', { playerId: 'p1' });
  assert.equal(left.status, 200);
  assert.equal(left.body.gameState.tileBagCount, expectedBag.length);
  assert.deepEqual([...(await storage.getGameState())!.tileBag].sort(), expectedBag.sort());
});

async function sessionRequest(path: string, headers: Record<string, string> = {}, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json(), headers: response.headers };
}

async function signInFixture(playerId: string, name: string) {
  await storage.setPlayerPassword!(playerId, 'private-test-password');
  const joined = await sessionRequest('/api/game/join', {}, { playerName: name, password: 'private-test-password' });
  assert.equal(joined.status, 200);
  assert.match(joined.body.sessionToken, /^[a-f0-9]{64}$/);
  assertClientPayload(joined.body, playerId);
  return { 'X-Player-Id': playerId, Authorization: `Bearer ${joined.body.sessionToken}` };
}

test('verified sessions see only their rack, including after refresh; anonymous and spoofed IDs see none', async () => {
  const state = makeDrawState();
  await storage.saveGameState(state);
  const alice = await signInFixture('p1', 'Alice');
  const bob = await signInFixture('p2', 'Bob');
  for (const headers of [{}, { 'X-Player-Id': 'p1' }, { ...alice, 'X-Player-Id': 'p2' }, { ...alice, Authorization: `Bearer ${'0'.repeat(64)}` }]) {
    const response = await sessionRequest('/api/game?requesterId=p1', headers);
    assert.equal(response.status, 200);
    assertClientPayload(response.body);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  for (const headers of [alice, bob, alice]) {
    const response = await sessionRequest('/api/game', headers);
    assert.equal(response.status, 200);
    assertClientPayload(response.body, headers['X-Player-Id']);
    const ownPlayer = response.body.players.find((player: Player) => player.id === headers['X-Player-Id']);
    assert.deepEqual(ownPlayer.rack, state.players.find(player => player.id === ownPlayer.id)!.rack);
    assert.ok(response.body.players.every((player: any) => player.rackCount === 7));
  }
  const invalid = await sessionRequest('/api/game/join', {}, { playerName: 'Bob', password: 'wrong' });
  assert.equal(invalid.status, 403);
  assert.equal(invalid.body.gameState, undefined);
  assert.equal((await sessionRequest('/api/player/p1')).status, 401);
  assert.equal((await sessionRequest('/api/player/p1', bob)).status, 401);
  assert.equal((await sessionRequest('/api/player/p1', alice)).status, 200);
});

test('rack privacy leaves previews shared without allowing impersonation or rack probes', async () => {
  const state = makeDrawState();
  await storage.saveGameState(state);
  const alice = await signInFixture('p1', 'Alice');
  const bob = await signInFixture('p2', 'Bob');
  const preview = await sessionRequest('/api/game/preview', alice, { playerId: 'p1', placedTiles: catPlacement });
  assert.equal(preview.status, 200);
  assertClientPayload(preview.body, 'p1');
  for (const headers of [{}, bob]) {
    const response = await sessionRequest('/api/game', headers);
    assert.deepEqual(response.body.previews.p1, catPlacement.map(({ rackIndex, ...tile }) => ({ ...tile, blank: false })));
    assert.deepEqual(response.body.players[0].rack, []);
  }
  const beforeProbe = structuredClone(await storage.getGameState());
  assert.equal((await sessionRequest('/api/game/update', {}, makePlayUpdate(state, catPlacement))).status, 401);
  assert.equal((await sessionRequest('/api/game/update', bob, makePlayUpdate(state, catPlacement))).status, 409);
  assert.equal((await sessionRequest('/api/game/preview', bob, { playerId: 'p1', placedTiles: [] })).status, 403);
  assert.equal((await sessionRequest('/api/game/preview', bob, { playerId: 'p2', placedTiles: catPlacement })).status, 403);
  assert.equal((await sessionRequest('/api/game/leave', bob, { playerId: 'p1' })).status, 403);
  assert.equal((await sessionRequest('/api/game/reset-session', bob, { requesterId: 'p1' })).status, 403);
  assert.equal((await sessionRequest('/api/game/init', bob, {})).status, 403);
  assert.equal((await sessionRequest('/api/player/p1/avatar', bob, { avatarUrl: null })).status, 403);
  assert.deepEqual(await storage.getGameState(), beforeProbe);
  const played = await sessionRequest('/api/game/update', alice, makePlayUpdate(state, catPlacement));
  assert.equal(played.status, 200);
  assertClientPayload(played.body, 'p1');
  const bobView = await sessionRequest('/api/game', bob);
  assertClientPayload(bobView.body, 'p2');
  assert.equal(bobView.body.previews.p1, undefined);
  assert.equal(bobView.body.board[7][7].letter, 'О');
  assert.deepEqual(bobView.body.players[1].rack, state.players[1].rack);
});

test('private response snapshots preserve other racks and readiness flags', async () => {
  const state = makeDrawState();
  state.currentPlayer = null;
  state.turn = 0;
  await storage.saveGameState(state);
  const alice = await signInFixture('p1', 'Alice');
  const response = await sessionRequest('/api/game', alice);
  response.body.players.forEach((player: Player) => { player.ready = true; player.voiceEnabled = true; });
  const updated = await sessionRequest('/api/game/update', alice, response.body);
  assert.equal(updated.status, 200);
  const saved = (await storage.getGameState())!;
  assert.deepEqual(saved.players.map(player => player.rack), state.players.map(player => player.rack));
  assert.equal(saved.players[0].ready, true);
  assert.equal(saved.players[1].ready, false);
  assert.equal(saved.players[1].voiceEnabled, undefined);
  assertClientPayload(updated.body, 'p1');
});

test('sessions survive returning to lobby but are revoked on removal and rotated by re-login', async () => {
  const state = makeDrawState();
  state.gameEnded = true;
  await storage.saveGameState(state);
  const alice = await signInFixture('p1', 'Alice');
  const bob = await signInFixture('p2', 'Bob');
  const reset = await sessionRequest('/api/game/reset-session', alice, { requesterId: 'p1', preservePlayers: true });
  assert.equal(reset.status, 200);
  assertClientPayload(reset.body, 'p1');
  assert.equal((await sessionRequest('/api/player/p1', alice)).status, 200);
  assert.equal((await sessionRequest('/api/player/p2', bob)).status, 200);
  const rejoined = await sessionRequest('/api/game/join', {}, { playerName: 'Alice', password: 'private-test-password' });
  assert.equal(rejoined.status, 200);
  assert.notEqual(`Bearer ${rejoined.body.sessionToken}`, alice.Authorization);
  const newAlice = { ...alice, Authorization: `Bearer ${rejoined.body.sessionToken}` };
  assertClientPayload((await sessionRequest('/api/game', alice)).body);
  const kicked = await sessionRequest('/api/game/kick', newAlice, { requesterId: 'p1', targetPlayerId: 'p2' });
  assert.equal(kicked.status, 200);
  assertClientPayload((await sessionRequest('/api/game', bob)).body);
  assert.equal((await sessionRequest('/api/player/p2', bob)).status, 401);
  assert.equal((await sessionRequest('/api/game/leave', newAlice, { playerId: 'p1' })).status, 200);
  assert.equal((await sessionRequest('/api/player/p1', newAlice)).status, 401);
});

test('endgame wildcard penalty is server-computed and racks remain private after the game', async () => {
  const state = makeDrawState();
  state.tileBag = [];
  state.players[0].rack = ['К', 'О', 'Т', null, null, null, null];
  state.players[1].rack = ['?', '?', null, null, null, null, null];
  state.players[1].score = 50;
  await storage.saveGameState(state);
  const alice = await signInFixture('p1', 'Alice');
  const result = await sessionRequest('/api/game/update', alice, makePlayUpdate(state, catPlacement));
  assert.equal(result.status, 200);
  assert.equal(result.body.gameState.gameEnded, true);
  assert.equal(result.body.gameState.players[1].tilePenalty, 20);
  assert.equal(result.body.gameState.players[1].score, 30);
  assertClientPayload(result.body, 'p1');
  const stored = structuredClone(await storage.getGameState());
  await sessionRequest('/api/game', alice);
  assert.deepEqual(await storage.getGameState(), stored, 'polls must not reapply penalties');
});

test('current player can shuffle only the private bag, preserving racks, previews and turn timer', async () => {
  const state = makeDrawState();
  state.turnStart = Date.now() - 10_000;
  state.previews = { p1: catPlacement, p2: [{ row: 8, col: 7, letter: 'А' }] };
  state.board[7][6] = { letter: 'А', blank: false };
  await storage.saveGameState(state);
  const original = structuredClone(state);

  const shuffled = await postJson('/api/game/shuffle-bag', { revision: state.revision, turn: state.turn }, 'p1');
  assert.equal(shuffled.status, 200);
  const saved = (await storage.getGameState())!;
  assert.deepEqual([...saved.tileBag].sort(), [...original.tileBag].sort());
  assert.equal(saved.revision, original.revision! + 1);
  assert.deepEqual({ ...saved, tileBag: original.tileBag, revision: original.revision, lastActivityAt: original.lastActivityAt }, original);
  assert.deepEqual(shuffled.body.gameState.players[0].rack, original.players[0].rack);
  assert.deepEqual(shuffled.body.gameState.previews, original.previews);
  assertClientPayload(shuffled.body, 'p1');

  const snapshot = structuredClone(saved);
  const retry = await postJson('/api/game/shuffle-bag', { revision: original.revision, turn: original.turn }, 'p1');
  assert.equal(retry.status, 409);
  assert.deepEqual(await storage.getGameState(), snapshot, 'a retried request must not shuffle again');
});

test('bag shuffle requires the current player session and rejects impersonation', async () => {
  const state = makeDrawState();
  await storage.saveGameState(state);
  const original = structuredClone(state);
  const action = { revision: state.revision, turn: state.turn };
  assert.equal((await sessionRequest('/api/game/shuffle-bag', {}, action)).status, 401);
  assert.equal((await sessionRequest('/api/game/shuffle-bag', { 'X-Player-Id': 'p1' }, action)).status, 401);
  assert.equal((await postJson('/api/game/shuffle-bag', action, 'p2')).status, 403);
  assert.equal((await postJson('/api/game/shuffle-bag', action, 'outsider')).status, 403);
  assert.equal((await postJson('/api/game/shuffle-bag', { ...action, playerId: 'p1' }, 'p2')).status, 403);
  assert.deepEqual(await storage.getGameState(), original);
});

test('bag shuffle rejects missing or stale versions and inactive, paused or too-small bags', async () => {
  const variants: Array<{ patch?: Partial<GameState>; body?: unknown; status: number }> = [
    { body: {}, status: 400 },
    { body: { revision: '50', turn: 1 }, status: 400 },
    { body: { revision: 50, turn: 0 }, status: 409 },
    { body: { revision: 49, turn: 1 }, status: 409 },
    { patch: { currentPlayer: null, turn: 0 }, status: 409 },
    { patch: { gameEnded: true }, status: 409 },
    { patch: { paused: true, pausedAt: Date.now() }, status: 409 },
    { patch: { tileBag: [] }, status: 400 },
    { patch: { tileBag: ['А'] }, status: 400 },
  ];
  for (const variant of variants) {
    const state = { ...makeDrawState(), ...variant.patch };
    await storage.saveGameState(state);
    const original = structuredClone(state);
    const response = await postJson('/api/game/shuffle-bag', variant.body ?? { revision: state.revision, turn: state.turn }, 'p1');
    assert.equal(response.status, variant.status);
    assert.deepEqual(await storage.getGameState(), original);
  }
});

test('a move after a bag shuffle draws from the newly saved order', async () => {
  const state = makeDrawState();
  await storage.saveGameState(state);
  assert.equal((await postJson('/api/game/shuffle-bag', { revision: state.revision, turn: state.turn }, 'p1')).status, 200);
  const shuffled = structuredClone((await storage.getGameState())!);
  const played = await postJson('/api/game/update', makePlayUpdate(shuffled, catPlacement), 'p1');
  assert.equal(played.status, 200);
  const saved = (await storage.getGameState())!;
  assert.deepEqual(saved.players[0].rack.slice(0, 3), shuffled.tileBag.slice(0, 3));
  assert.deepEqual(saved.tileBag, shuffled.tileBag.slice(3));
});

test('serves local word list without CommonJS __dirname', async () => {
  const out = await getText('/api/wordlist');

  assert.equal(out.status, 200);
  assert.match(out.contentType, /text\/plain/);
  assert.ok(out.text.length > 1000);
});
