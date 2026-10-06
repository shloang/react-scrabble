import test from 'node:test';
import assert from 'node:assert/strict';
import { requestJson } from '../client/src/lib/apiClient';
import { joinGame } from '../client/src/lib/gameApi';
import { queryClient } from '../client/src/lib/queryClient';
import { handleInvalidSession } from '../client/src/lib/session';

test('client sends persisted identity and clears private cache when logging in or out', async (t) => {
  const values = new Map<string, string>([['playerId', 'previous-player'], ['playerSessionToken', 'previous-token']]);
  const localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const savedStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: localStorage });
  t.after(() => {
    queryClient.clear();
    if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (savedStorage) Object.defineProperty(globalThis, 'localStorage', savedStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const received: { url: string; headers: Headers }[] = [];
  const newState = { players: [{ id: 'new-player', rack: ['А'], rackCount: 1 }], tileBagCount: 10 };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    received.push({ url, headers: new Headers(init.headers) });
    return new Response(JSON.stringify(url.endsWith('/join')
      ? { playerId: 'new-player', sessionToken: 'new-token', gameState: newState }
      : { success: true }));
  });
  queryClient.setQueryData(['/api/game'], { players: [{ id: 'previous-player', rack: ['SECRET'] }] });
  await requestJson('/api/game', {}, 'failed');
  assert.equal(received[0].headers.get('Authorization'), 'Bearer previous-token');
  assert.equal(received[0].headers.get('X-Player-Id'), 'previous-player');
  await joinGame('New', 'password');
  assert.equal(values.get('playerId'), 'new-player');
  assert.equal(values.get('playerSessionToken'), 'new-token');
  assert.deepEqual(queryClient.getQueryData(['/api/game']), newState);
  await requestJson('/api/game/update', { method: 'POST', headers: { 'Content-Type': 'application/json' } }, 'failed');
  assert.equal(received.at(-1)!.headers.get('Authorization'), 'Bearer new-token');
  assert.equal(received.at(-1)!.headers.get('Content-Type'), 'application/json');
  await handleInvalidSession(queryClient);
  assert.equal(queryClient.getQueryData(['/api/game']), undefined);
  assert.equal(values.has('playerSessionToken'), false);
  await requestJson('/api/game', {}, 'failed');
  assert.equal(received.at(-1)!.headers.get('Authorization'), null);
  assert.equal(received.at(-1)!.headers.get('X-Player-Id'), null);
});
