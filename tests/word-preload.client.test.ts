import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureWordListLoaded, isWordLoaded, isWordLocal } from '../client/src/lib/wordLocal';

test('dictionary warmup retries failures and shares one download and cache across callers', async (t) => {
  assert.equal(isWordLoaded(), false);
  assert.equal(isWordLocal('cat'), null);
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 503 }));
  await ensureWordListLoaded();
  assert.equal(isWordLoaded(), false);

  fetchMock.mock.mockImplementation(async () => { throw new Error('offline'); });
  await ensureWordListLoaded();
  assert.equal(isWordLocal('cat'), null);

  let complete!: (response: Response) => void;
  fetchMock.mock.mockImplementation(() => new Promise<Response>(resolve => { complete = resolve; }));
  const lobbyLoad = ensureWordListLoaded();
  const gameLoad = ensureWordListLoaded();
  const checkerLoad = ensureWordListLoaded();
  assert.equal(fetchMock.mock.callCount(), 3, 'simultaneous callers share the in-flight request');
  assert.equal(fetchMock.mock.calls[2].arguments[0], '/api/wordlist');
  complete(new Response(' CAT \r\ndog\n\ncat\n'));
  await lobbyLoad;
  await gameLoad;
  await checkerLoad;
  assert.equal(isWordLoaded(), true);
  assert.equal(isWordLocal('CAT'), true);
  assert.equal(isWordLocal('dog'), true);
  assert.equal(isWordLocal('missing'), false);
  await ensureWordListLoaded();
  assert.equal(fetchMock.mock.callCount(), 3, 'navigation must reuse the loaded dictionary');
});
