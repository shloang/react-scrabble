import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('persistent sessions survive a storage restart and upgrade legacy credentials without losing passwords or stats', async (t) => {
  process.env.USE_FILE_STORAGE = 'false';
  const { FileStorage } = await import('../server/storage');
  const directory = await mkdtemp(path.join(tmpdir(), 'scrabble-session-test-'));
  const previousCredFile = process.env.GAME_CRED_FILE;
  const previousStatsFile = process.env.PLAYER_STATS_FILE;
  process.env.GAME_CRED_FILE = path.join(directory, 'credentials.json');
  process.env.PLAYER_STATS_FILE = path.join(directory, 'stats.json');
  t.after(async () => {
    if (previousCredFile === undefined) delete process.env.GAME_CRED_FILE;
    else process.env.GAME_CRED_FILE = previousCredFile;
    if (previousStatsFile === undefined) delete process.env.PLAYER_STATS_FILE;
    else process.env.PLAYER_STATS_FILE = previousStatsFile;
    assert.equal(path.dirname(directory), path.resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });
  const hash = createHash('sha256').update('original-password').digest('hex');
  await writeFile(process.env.GAME_CRED_FILE, JSON.stringify({ p1: hash, p2: hash }));
  const originalStats = { p1: { wins: 5, losses: 3, draws: 2, games: 10, updatedAt: 1 } };
  await writeFile(process.env.PLAYER_STATS_FILE, JSON.stringify(originalStats));
  const storage = new FileStorage(path.join(directory, 'state.json'));
  assert.equal(await storage.verifyPlayerPassword('p1', 'original-password'), true);
  const token = randomBytes(32).toString('hex');
  await storage.setPlayerSessionToken('p1', token);
  assert.equal(await storage.verifyPlayerSessionToken('p1', token), true);
  assert.equal(await storage.verifyPlayerSessionToken('p2', token), false);
  assert.equal(await storage.verifyPlayerSessionToken('p1', 'forged'), false);
  assert.equal((await readFile(process.env.GAME_CRED_FILE, 'utf8')).includes(token), false);

  const restarted = new FileStorage(path.join(directory, 'state.json'));
  assert.equal(await restarted.verifyPlayerSessionToken('p1', token), true);
  assert.equal(await restarted.verifyPlayerPassword('p1', 'original-password'), true);
  assert.equal(await restarted.verifyPlayerPassword('p2', 'original-password'), true);
  assert.deepEqual(await restarted.getPlayerStats(), originalStats);
  await restarted.setPlayerSessionToken('p1', null);
  const afterLogout = new FileStorage(path.join(directory, 'state.json'));
  assert.equal(await afterLogout.verifyPlayerSessionToken('p1', token), false);
  assert.equal(await afterLogout.verifyPlayerPassword('p1', 'original-password'), true);
  assert.deepEqual(await afterLogout.getPlayerStats(), originalStats);
});
