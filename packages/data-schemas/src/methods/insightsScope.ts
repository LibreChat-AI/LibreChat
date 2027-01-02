/** An explicit null means no attribution, including imports that retain their last
 * agent_id. Aggregation equality distinguishes null from a missing field. */
export function chatAgent(prefix = ''): Record<string, unknown> {
  const initial = '$' + prefix + 'initial_agent_id';
  return {
    $cond: [{ $eq: [initial, null] }, null, { $ifNull: [initial, '$' + prefix + 'agent_id'] }],
  };
}

/** The same rule for indexed reads. DocumentDB cannot use an expression in
 * a match, and filtering after the sort loses the single-result index lookup. */
export function agentChats(ids: string[]): Record<string, unknown> {
  return {
    $or: [
      { initial_agent_id: { $in: ids } },
      { initial_agent_id: { $exists: false }, agent_id: { $in: ids } },
    ],
  };
}
