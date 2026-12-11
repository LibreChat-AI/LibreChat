import type { Agent, TAgentsEndpoint } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import { readAnthropicMessages } from './request';
import { messagesTransport } from './transport';

export { installMessagesTransport, messagesTransport, messagesError } from './transport';
export { unsupportedMessagesTools } from './limits';
export { readAnthropicMessages } from './request';

/** A worker-owned model can ignore the host's mandatory output-token ceiling. */
export function supportsMessagesModel(
  agent: Pick<Agent, 'sdk_runtime'>,
  endpoint?: Pick<TAgentsEndpoint, 'sdkRuntimes'>,
): boolean {
  const binding = agent.sdk_runtime;
  if (!binding) return true;
  const registry = endpoint?.sdkRuntimes;
  if (!registry || !Object.prototype.hasOwnProperty.call(registry, binding.id)) return false;
  const runtime = registry[binding.id];
  return 'remote' in runtime && runtime.remote.hostModel === true;
}

export const admitAnthropicMessages: RequestHandler = (req, res, next) => {
  if (req.headers['anthropic-version'] !== '2023-06-01' || req.headers['anthropic-beta'] != null) {
    res.status(400).json({
      error: 'This endpoint supports anthropic-version 2023-06-01 without beta extensions.',
    });
    return;
  }
  try {
    req.body = readAnthropicMessages(req.body, messagesTransport(res)?.controls);
    messagesTransport(res)?.configure(req.body);
  } catch (error) {
    res
      .status(400)
      .json({ error: error instanceof TypeError ? error.message : 'Invalid Messages request.' });
    return;
  }
  next();
};
