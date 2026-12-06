const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const esbuild = require('esbuild');
const postcss = require('postcss');
const tailwindcss = require('tailwindcss');
const loadConfig = require('tailwindcss/loadConfig');

module.exports = async ({ chromium }) => {
  const root = path.resolve(__dirname, '../..');
  const bundle = await esbuild.build({
    entryPoints: [path.join(root, 'client/src/main.tsx')], bundle: true, write: false,
    format: 'iife', platform: 'browser', jsx: 'automatic', tsconfig: path.join(root, 'tsconfig.json'),
    loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"production"' },
  });
  const css = await postcss([tailwindcss(loadConfig(path.join(root, 'tailwind.config.ts')))])
    .process(fs.readFileSync(path.join(root, 'client/src/index.css'), 'utf8'), { from: path.join(root, 'client/src/index.css') });
  const ownRack = ['К', 'О', 'Т', 'А', 'Е', '?', 'И'];
  const token = 'a'.repeat(64);
  let state = {
    board: Array.from({ length: 15 }, () => Array(15).fill(null)), tileBagCount: 90,
    players: [], revision: 1, currentPlayer: null, turn: 0, moves: [], previews: {}, paused: false, gameEnded: false,
  };
  let readyRequests = 0;
  let startRequests = 0;
  let placementPreviews = 0;
  let dictionaryRequests = 0;
  let validationRequests = 0;
  let shuffleRequests = 0;
  let failNextShuffle = false;
  let finishShuffle;
  let shuffleWait = new Promise(resolve => { finishShuffle = resolve; });
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.hostname !== 'scrabble.test') return route.abort();
      const headers = request.headers();
      const authenticated = headers['x-player-id'] === 'p1' && headers.authorization === `Bearer ${token}`;
      const payload = request.method() === 'POST' ? request.postDataJSON() : undefined;
      const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.pathname === '/test-app.js') return route.fulfill({ contentType: 'application/javascript', body: bundle.outputFiles[0].text });
      if (url.pathname === '/test-app.css') return route.fulfill({ contentType: 'text/css', body: css.css });
      if (url.pathname === '/api/game/join') {
        state.players = [
          { id: 'p1', name: 'Alice', rack: ownRack, rackCount: 7, score: 0, ready: false },
          { id: 'p2', name: 'Bob', rack: [], rackCount: 7, score: 0, ready: true },
        ];
        return json({ playerId: 'p1', sessionToken: token, gameState: state });
      }
      if (url.pathname === '/api/game') {
        const visible = structuredClone(state);
        if (!authenticated) visible.players.forEach(player => { player.rack = []; });
        return json(visible);
      }
      if (url.pathname === '/api/player/p1') return json(authenticated ? { id: 'p1', name: 'Alice', score: 0 } : { error: 'Unauthorized' }, authenticated ? 200 : 401);
      if (url.pathname.startsWith('/api/player-stats/')) return json({ wins: 0, losses: 0, draws: 0, games: 0, score: 0, cacheStatus: 'fresh', cachedAt: Date.now() });
      if (url.pathname === '/api/wordlist') {
        dictionaryRequests++;
        return route.fulfill({ contentType: 'text/plain', body: 'кот\nмир\n' });
      }
      if (url.pathname.startsWith('/api/validate-word/')) {
        validationRequests++;
        return json({ isValid: true });
      }
      if (url.pathname === '/api/game/shuffle-bag') {
        assert.ok(authenticated);
        assert.deepEqual(payload, { revision: state.revision, turn: state.turn });
        assert.equal(state.currentPlayer, 'p1');
        shuffleRequests++;
        if (shuffleWait) {
          await shuffleWait;
          shuffleWait = null;
        }
        state = { ...state, revision: state.revision + 1 };
        if (failNextShuffle) {
          failNextShuffle = false;
          return json({ error: 'State is stale. Refresh and retry.' }, 409);
        }
        return json({ success: true, gameState: state });
      }
      if (['/api/game/update', '/api/game/start', '/api/game/preview'].includes(url.pathname)) {
        if (!authenticated) return json({ error: 'Unauthorized' }, 401);
        if (url.pathname === '/api/game/update') {
          assert.deepEqual(payload.players[1].rack, []);
          assert.equal(payload.tileBag, undefined);
          state = { ...state, ...payload, revision: state.revision + 1 };
          readyRequests++;
        } else if (url.pathname === '/api/game/start') {
          assert.equal(payload.requesterId, 'p1');
          state = { ...state, currentPlayer: 'p1', turn: 1, turnStart: Date.now(), revision: state.revision + 1 };
          startRequests++;
        } else {
          assert.equal(payload.playerId, 'p1');
          state.previews.p1 = payload.placedTiles;
          if (payload.placedTiles.length) placementPreviews++;
        }
        return json({ success: true, gameState: state });
      }
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/sounds/')) return route.fulfill({ status: 404, body: '' });
      return route.fulfill({ contentType: 'text/html', body: '<html><head><link rel="stylesheet" href="/test-app.css"></head><body><div id="root"></div><script src="/test-app.js"></script></body></html>' });
    });
    const lobbyDictionary = page.waitForResponse('**/api/wordlist');
    await page.goto('http://scrabble.test/lobby');
    await (await lobbyDictionary).finished();
    assert.equal(dictionaryRequests, 1, 'dictionary download must begin in the lobby');
    assert.equal(startRequests, 0);
    await page.getByTestId('input-player-name').fill('Alice');
    await page.getByTestId('input-player-password').fill('password');
    await page.getByTestId('button-join').click();
    await page.getByTestId('button-ready').click();
    await page.waitForFunction(() => document.body.textContent.includes('Отменить готовность'));
    await page.getByRole('button', { name: 'Начать игру', exact: true }).click();
    await page.getByTestId('tile-rack').getByTestId('tile-к').waitFor();
    assert.equal(readyRequests, 1);
    assert.equal(startRequests, 1);
    assert.equal(await page.evaluate(() => localStorage.getItem('playerSessionToken')), token);
    await page.getByTestId('tile-rack').getByTestId('tile-к').click();
    await page.getByTestId('square-7-7').click();
    await page.getByTestId('square-7-7').getByTestId('tile-к').waitFor();
    await page.waitForTimeout(200);
    assert.ok(placementPreviews > 0, 'placements must still send authenticated previews');

    await page.getByTestId('input-check-word').fill('кот');
    await page.getByTestId('input-check-word').press('Enter');
    await page.getByTestId('check-result').waitFor();
    assert.match(await page.getByTestId('check-result').innerText(), /В словаре/);
    assert.equal(dictionaryRequests, 1, 'game must reuse the dictionary warmed in the lobby');
    assert.equal(validationRequests, 0, 'preloaded words should be checked locally');

    const shuffle = page.getByTestId('button-shuffle-bag');
    const turnStart = state.turnStart;
    await shuffle.click();
    await page.waitForFunction(() => document.querySelector('[data-testid="button-shuffle-bag"]').getAttribute('aria-busy') === 'true');
    assert.equal(await shuffle.isDisabled(), true);
    assert.equal(await page.getByTestId('button-submit').isDisabled(), true);
    finishShuffle();
    await page.waitForFunction(() => !document.querySelector('[data-testid="button-shuffle-bag"]').disabled);
    assert.equal(shuffleRequests, 1);
    assert.equal(state.turnStart, turnStart);
    assert.deepEqual(state.players[0].rack, ownRack);
    await page.getByTestId('square-7-7').getByTestId('tile-к').waitFor();
    assert.equal(await page.getByTestId('tile-rack').getByTestId('tile-к').count(), 0);
    assert.equal(state.previews.p1.length, 1);

    failNextShuffle = true;
    await shuffle.click();
    await page.getByText('Не удалось перемешать мешок', { exact: true }).first().waitFor();
    await page.waitForFunction(() => !document.querySelector('[data-testid="button-shuffle-bag"]').disabled);
    await shuffle.click();
    await page.waitForFunction(() => !document.querySelector('[data-testid="button-shuffle-bag"]').disabled);
    assert.equal(shuffleRequests, 3, 'a failed shuffle must release interaction locks');
    await page.getByTestId('square-7-7').getByTestId('tile-к').waitFor();

    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      await shuffle.scrollIntoViewIfNeeded();
      const buttonBox = await shuffle.boundingBox();
      const checkerBox = await page.getByTestId('input-check-word').boundingBox();
      assert.ok(buttonBox && checkerBox && buttonBox.y + buttonBox.height <= checkerBox.y, 'shuffle must appear above the checker');
      assert.ok(buttonBox.x >= 0 && buttonBox.x + buttonBox.width <= viewport.width, 'button must fit the viewport');
      assert.equal(await shuffle.evaluate(element => {
        const text = Array.from(element.childNodes).find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
        const range = document.createRange();
        range.selectNodeContents(text);
        const label = range.getBoundingClientRect();
        const button = element.getBoundingClientRect();
        return label.left >= button.left && label.right <= button.right && label.top >= button.top && label.bottom <= button.bottom;
      }), true, 'button label must stay within its bounds');
      const screenshot = path.join(os.tmpdir(), `scrabble-bag-shuffle-${viewport.width}.png`);
      await page.screenshot({ path: screenshot });
      console.log(`Screenshot: ${screenshot}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    for (const patch of [{ paused: true }, { paused: false, tileBagCount: 1 }, { tileBagCount: 0 }]) {
      state = { ...state, ...patch, revision: state.revision + 1 };
      await page.waitForTimeout(2200);
      assert.equal(await shuffle.isDisabled(), true);
    }
    state = { ...state, tileBagCount: 90 };

    state = { ...state, currentPlayer: 'p2', turn: 2, turnStart: Date.now(), revision: state.revision + 1,
      previews: { p2: [{ row: 7, col: 8, letter: 'Я', blank: false }] } };
    await page.getByTestId('square-7-8').getByTestId('tile-я').waitFor({ timeout: 10000 });
    assert.equal(await shuffle.isDisabled(), true, 'other players cannot shuffle the bag');
    await page.getByTestId('tile-rack').getByTestId('tile-к').waitFor();
    await page.reload();
    await page.getByTestId('tile-rack').getByTestId('tile-к').waitFor();
    await page.getByTestId('square-7-8').getByTestId('tile-я').waitFor();
    assert.equal(dictionaryRequests, 2, 'direct game reload also warms the dictionary');

    const crossingBoard = Array.from({ length: 15 }, () => Array(15).fill(null));
    crossingBoard[5][7] = { letter: 'В' };
    crossingBoard[6][7] = { letter: 'Э' };
    crossingBoard[7][8] = { letter: 'И' };
    crossingBoard[7][9] = { letter: 'Р' };
    state = { ...state, board: crossingBoard, currentPlayer: 'p1', turn: 3, previews: {}, revision: state.revision + 1,
      players: state.players.map(player => player.id === 'p1' ? { ...player, rack: ['М', 'О', 'Т', 'А', 'Е', '?', 'И'] } : player),
      moves: [
        { playerId: 'p2', playerName: 'Bob', type: 'exchange', words: [], score: 0, turn: 1, timestamp: Date.now() - 3000, meta: { exchangedCount: 4 } },
        { playerId: 'p1', playerName: 'Alice', type: 'exchange', words: [], score: 0, turn: 2, timestamp: Date.now() - 2000, meta: { exchangedCount: 3, discarded: ['А', 'А', '?'] } },
        { playerId: 'p2', playerName: 'Bob', type: 'play', words: [], score: 0, turn: 3, timestamp: Date.now() - 1000,
          meta: { placedTiles: [{ row: 5, col: 7, letter: 'В' }, { row: 6, col: 7, letter: 'Э' }] } },
      ] };
    await page.reload();
    await page.getByTestId('tile-rack').getByTestId('tile-м').click();
    await page.getByTestId('square-7-7').click();
    for (const row of [5, 6, 7]) {
      const square = page.getByTestId(`square-${row}-7`);
      await square.locator('[data-word-highlight="invalid"]').waitFor();
      assert.equal(await square.locator('[data-word-highlight]').evaluate(element => element.classList.contains('ring-red-500')), true);
      assert.equal(await square.locator('.ring-primary').count(), 0, 'last-move green must not cover a validation outline');
    }
    for (const col of [8, 9]) await page.getByTestId(`square-7-${col}`).locator('[data-word-highlight="valid"]').waitFor();
    assert.deepEqual(await page.getByTestId('exchange-letters').allTextContents(), ['Обмен фишек: А, А, ?', 'Обмен фишек']);
    await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-word-highlight="invalid"]'))
      .every(element => getComputedStyle(element).boxShadow.includes('rgb(239, 68, 68)')));
    await page.screenshot({ path: path.join(os.tmpdir(), 'scrabble-crossing-highlights.png') });
    await page.getByTestId('button-recall').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-word-highlight]').length === 0);
    assert.equal(await page.getByTestId('square-5-7').locator('.ring-primary').count(), 1, 'last-move highlight returns when validation is cleared');

    // Seven placements form eight maximum-length words to stress sidebar wrapping.
    const crowdedBoard = Array.from({ length: 15 }, () => Array.from({ length: 15 }, () => ({ letter: 'Щ' })));
    for (let col = 4; col <= 10; col++) crowdedBoard[7][col] = null;
    state = { ...state, board: crowdedBoard, previews: {}, moves: [], revision: state.revision + 1,
      players: state.players.map(player => player.id === 'p1' ? { ...player, rack: Array(7).fill('Щ') } : player) };
    await page.reload();
    const panel = page.getByTestId('game-right-panel');
    await panel.waitFor();
    const initialPanelWidth = (await panel.boundingBox()).width;
    const initialBoardWidth = (await page.getByTestId('game-board').boundingBox()).width;
    for (let col = 4; col <= 10; col++) {
      await page.getByTestId('tile-rack').getByTestId('tile-щ').first().click();
      await page.getByTestId(`square-7-${col}`).click();
    }
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="placed-word-preview"] .bg-red-100').length === 8);
    assert.equal((await panel.boundingBox()).width, initialPanelWidth, 'word previews must not widen the sidebar');
    assert.equal((await page.getByTestId('game-board').boundingBox()).width, initialBoardWidth, 'word previews must not squeeze the board');
    for (const viewport of [
      { width: 1440, height: 900 }, { width: 1024, height: 768 },
      { width: 390, height: 844 }, { width: 320, height: 740 },
    ]) {
      await page.setViewportSize(viewport);
      if (viewport.width === 320) await page.evaluate(() => { document.documentElement.style.fontSize = '24px'; });
      await page.getByTestId('placed-word-preview').scrollIntoViewIfNeeded();
      const geometry = await page.getByTestId('placed-word-preview').evaluate(preview => {
        const panel = preview.closest('aside');
        const bounds = panel.getBoundingClientRect();
        const chips = Array.from(preview.querySelectorAll('.bg-red-100'));
        const rects = chips.map(chip => chip.getBoundingClientRect());
        return {
          inside: rects.every(rect => rect.left >= bounds.left && rect.right <= bounds.right),
          textFits: chips.every(chip => chip.scrollWidth <= chip.clientWidth && chip.scrollHeight <= chip.clientHeight),
          noOverlap: rects.every((rect, i) => rects.every((other, j) => i === j || rect.right <= other.left || other.right <= rect.left || rect.bottom <= other.top || other.bottom <= rect.top)),
          right: bounds.right,
        };
      });
      assert.equal(geometry.inside, true, `preview chips must fit at ${viewport.width}px`);
      assert.equal(geometry.textFits, true, `preview text must wrap at ${viewport.width}px`);
      assert.equal(geometry.noOverlap, true, 'preview chips must not overlap');
      assert.ok(geometry.right <= viewport.width);
      const screenshot = path.join(os.tmpdir(), `scrabble-word-preview-${viewport.width}.png`);
      await page.screenshot({ path: screenshot });
      console.log(`Screenshot: ${screenshot}`);
    }
    assert.deepEqual(errors, []);
    console.log('PASS: authentication, rack privacy, previews, lobby dictionary preload and cache reuse, bag shuffle permissions, pending/error recovery, responsive layout and reload; no React errors');
    console.log('PASS: invalid crossing words override valid and last-move highlights, returned letters/count-only history render, eight long previews fit desktop/mobile and enlarged text');
  } finally {
    await browser.close();
  }
};
