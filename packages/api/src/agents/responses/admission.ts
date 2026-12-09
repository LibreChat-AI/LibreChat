import { ErrorTypes } from 'librechat-data-provider';
import type { RequestHandler, Response } from 'express';
import type { AssistantConfig } from '~/protection/assistant';
import type { ServerRequest } from '~/types/http';
import { requiresAssistantProtection } from '~/protection/assistant';
import { sendResponsesErrorResponse } from './service';

export function unsupportedResponsesOutput(
  config?: AssistantConfig,
): ErrorTypes.TOOL_OUTPUT_UNSUPPORTED | ErrorTypes.ASSISTANT_OUTPUT_UNSUPPORTED | undefined {
  if (!requiresAssistantProtection(config)) return;
  return config?.config?.outputProtection?.toolText != null
    ? ErrorTypes.TOOL_OUTPUT_UNSUPPORTED
    : ErrorTypes.ASSISTANT_OUTPUT_UNSUPPORTED;
}

export function rejectResponsesOutputProtection(res: Response, config?: AssistantConfig): boolean {
  const code = unsupportedResponsesOutput(config);
  if (!code) return false;
  sendResponsesErrorResponse(
    res,
    400,
    code === ErrorTypes.TOOL_OUTPUT_UNSUPPORTED
      ? 'Tool output protection is not supported on this endpoint.'
      : 'Assistant reply protection is not supported on this endpoint.',
    'invalid_request',
    code,
  );
  return true;
}

export const admitResponsesOutputProtection: RequestHandler = (req, res, next) => {
  if (!rejectResponsesOutputProtection(res, (req as ServerRequest).config)) next();
};
