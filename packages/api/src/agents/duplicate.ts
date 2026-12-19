/**
 * Removes centrally managed official status from an agent copy. Duplicating an official agent
 * must not transfer its approval to the new agent.
 */
export function omitOfficialStatusFromDuplicate<T extends object>(
  agent: T,
): Omit<T, 'is_official'> {
  const { is_official: _isOfficial, ...duplicate } = agent as T & { is_official?: unknown };
  return duplicate;
}
