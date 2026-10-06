import type { ClientGameState, GameState } from '@shared/schema';

export function toClientGameState(state: GameState, viewerId?: string): ClientGameState;
export function toClientGameState(state: GameState | null | undefined, viewerId?: string): ClientGameState | null;
export function toClientGameState(state: GameState | null | undefined, viewerId?: string): ClientGameState | null {
  if (!state) return null;
  const { tileBag, ...visible } = state;
  return {
    ...visible,
    tileBagCount: tileBag.length,
    players: state.players.map(player => ({
      ...player,
      rack: player.id === viewerId ? [...player.rack] : [],
      rackCount: player.rack.filter(tile => tile !== null).length,
    })),
    moves: state.moves?.map(move => ({
      ...move,
      // Exchange history only needs the count, not tiles returned to the bag.
      meta: move.type === 'exchange'
        ? { exchangedCount: move.meta?.discarded?.length ?? move.meta?.exchangedCount ?? 0 }
        : move.type === 'skip'
          ? null
          : {
            placedTiles: Array.isArray(move.meta?.placedTiles)
              ? move.meta.placedTiles.filter((tile: any) => tile && typeof tile === 'object')
                .map(({ row, col, letter, blank }: any) => ({ row, col, letter, blank: !!blank }))
              : [],
          },
    })),
  };
}
