import { randomInt } from 'node:crypto';
import { TILE_VALUES, type PlacedTile } from '@shared/schema';

export function shuffleBag(bag: string[]): void {
  for (let i = bag.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [bag[i], bag[j]] = [bag[j], bag[i]];
  }
}

export function drawAfterPlay(rack: (string | null)[], bag: string[], tiles: (PlacedTile & { rackIndex?: number })[]) {
  const nextRack = [...rack];
  const nextBag = [...bag];
  // Consume the entire play first so freshly drawn tiles cannot be used in it.
  // Reserve explicit slots before matching unindexed legacy placements.
  const orderedTiles = [...tiles].sort((a, b) => Number(b.rackIndex !== undefined) - Number(a.rackIndex !== undefined));
  for (const tile of orderedTiles) {
    if (tile.letter === '?' || !Object.hasOwn(TILE_VALUES, tile.letter)) {
      throw new Error('Placed tile has an invalid letter.');
    }
    const physicalLetter = tile.blank ? '?' : tile.letter;
    const index = tile.rackIndex === undefined ? nextRack.indexOf(physicalLetter) : tile.rackIndex;
    if (!Number.isInteger(index) || index < 0 || index >= nextRack.length || nextRack[index] !== physicalLetter) {
      throw new Error('Played tiles must come from the saved player rack.');
    }
    nextRack[index] = null;
  }
  for (let index = 0; index < nextRack.length && nextBag.length > 0; index++) {
    if (nextRack[index] === null) nextRack[index] = nextBag.shift()!;
  }
  return { rack: nextRack, tileBag: nextBag };
}
