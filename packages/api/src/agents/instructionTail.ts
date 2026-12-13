/**
 * Records the author's `additional_instructions` before anything runtime-scoped joins that
 * field, because the prompt cache identity follows the configured half and nothing
 * downstream can separate the two again.
 */
export function captureConfiguredAdditionalInstructions(agent: {
  additional_instructions?: string | null;
  configuredAdditionalInstructions?: string;
}): void {
  if ('configuredAdditionalInstructions' in agent) {
    return;
  }
  agent.configuredAdditionalInstructions = agent.additional_instructions || undefined;
}

/**
 * Records text in the prompt cache identity without sending it. For
 * instructions whose resolved form changes per request (today's date) but
 * whose template is configuration: the identity follows the template.
 */
export function recordConfiguredInstructions(
  agent: { additional_instructions?: string | null; configuredAdditionalInstructions?: string },
  text?: string | null,
): void {
  if (text == null || text === '') {
    return;
  }
  captureConfiguredAdditionalInstructions(agent);
  agent.configuredAdditionalInstructions = [agent.configuredAdditionalInstructions, text]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .join('\n\n');
}

/**
 * Appends to an agent's dynamic instruction tail, recording the contribution as part of the
 * prompt cache identity unless it is explicitly request-scoped.
 */
export function appendAgentInstructionTail(
  agent: {
    additional_instructions?: string | null;
    configuredAdditionalInstructions?: string;
  },
  text?: string | null,
  options: { stable?: boolean } = {},
): void {
  if (text == null || text === '') {
    return;
  }
  agent.additional_instructions = [agent.additional_instructions ?? '', text]
    .filter(Boolean)
    .join('\n\n');
  if (options.stable === false) {
    return;
  }
  agent.configuredAdditionalInstructions = [agent.configuredAdditionalInstructions, text]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .join('\n\n');
}
