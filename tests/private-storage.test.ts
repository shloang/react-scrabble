import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createServer, isFileServingAllowed, normalizePath } from 'vite';
import config from '../vite.config';

test('Vite denies private storage and server files while allowing frontend imports', async () => {
  // Middleware-only configuration check: no HTTP listener or dev server launch.
  const vite = await createServer({
    ...config,
    configFile: false,
    plugins: [],
    server: { ...config.server, middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    for (const file of [
      'data/game-state.json', 'data/game-state.json.tmp', 'data/credentials.json', 'data/player-stats.json',
      'server/storage.ts', 'server/tileDraw.ts', '.env',
    ]) {
      const url = `/@fs/${normalizePath(path.resolve(file))}`;
      assert.equal(isFileServingAllowed(url, vite), false, `${file} must not be readable in a browser`);
    }
    for (const file of ['client/src/pages/game.tsx', 'shared/schema.ts', 'attached_assets/russian-mnemonic-words.txt', 'node_modules/react/index.js']) {
      const url = `/@fs/${normalizePath(path.resolve(file))}`;
      assert.equal(isFileServingAllowed(url, vite), true, `${file} must remain available to the client`);
    }
  } finally {
    await vite.close();
  }
});
