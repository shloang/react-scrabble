import type { GameState } from '@shared/schema';

type SessionState = Pick<GameState, 'currentPlayer' | 'turn' | 'gameEnded' | 'players'>;

export function hasGameInProgress(state?: SessionState | null): boolean {
  return !!state?.currentPlayer && (state.turn || 0) > 0 && !state.gameEnded;
}

export function shouldRouteGameToLobby(state: SessionState | null | undefined, playerId: string | null): boolean {
  if (!state || !playerId || state.gameEnded || hasGameInProgress(state)) return false;
  return Array.isArray(state.players) && state.players.some(player => player.id === playerId);
}
