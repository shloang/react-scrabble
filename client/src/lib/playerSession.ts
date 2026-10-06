export function playerSessionHeaders(): Record<string, string> {
  if (typeof window === 'undefined') return {};
  try {
    const playerId = window.localStorage.getItem('playerId');
    const token = window.localStorage.getItem('playerSessionToken');
    return playerId && token ? { 'X-Player-Id': playerId, Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}
