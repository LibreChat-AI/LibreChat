/**
 * The OpenAI `v1/chat/completions` format of the agents API: how a request is read and checked,
 * and how a run's events and errors are written. `agents/remote/chat.ts` runs the agent.
 *
 * Request format:
 * ```json
 * {
 *   "model": "agent_id_here",
 *   "messages": [
 *     {"role": "user", "content": "Hello!"}
 *   ],
 *   "stream": true
 * }
 * ```
 *
 * The "model" parameter should be the agent ID you want to invoke.
 * Use the /v1/models endpoint to list available agents.
 */

export * from './types';
export * from './handlers';
export {
  withChatCompletionOutputAdmission,
  admitChatCompletionOutputProtection,
  listAgentModels,
  convertMessages,
  mergeLeadingSystemMessages,
  validateRequest,
  isChatCompletionValidationFailure,
  createErrorResponse,
  sendErrorResponse,
  buildNonStreamingResponse,
  type ChatCompletionValidationResult,
  type ChatCompletionValidationSuccess,
  type ChatCompletionValidationFailure,
} from './service';

export { createServerToolResults } from './results';

export {
  ChatStorageError,
  createStoredChatReader,
  saveStoredChatCompletion,
  createChatContinuationCheck,
} from './stored';

export {
  createChatCompletionOutput,
  resolveChatConversationId,
  handleChatStorageError,
} from './output';
