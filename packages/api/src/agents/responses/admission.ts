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

/** The checks of the app before a run that is asked for with a body of the Responses API. */
export interface RunAdmissionSteps {
  limiters: RequestHandler[];
  protectOutput: RequestHandler;
  attachSignIn: RequestHandler;
  moderate: RequestHandler;
  restoreSchemas: RequestHandler;
  concurrency: { admit: RequestHandler; run: (handler: RequestHandler) => RequestHandler };
  admitBalance: RequestHandler;
  continueTools: RequestHandler;
}

/**
 * Puts a run behind those checks, in the one order they work in, whatever protocol its caller
 * speaks. `access` checks the agent, for a route that has not done so before.
 */
export const createRunAdmission =
  (steps: RunAdmissionSteps) =>
  (handler: RequestHandler, access: RequestHandler[] = []): RequestHandler[] => [
    ...steps.limiters,
    steps.protectOutput,
    ...access,
    steps.attachSignIn,
    steps.moderate,
    steps.restoreSchemas,
    steps.concurrency.admit,
    steps.admitBalance,
    steps.continueTools,
    steps.concurrency.run(handler),
  ];
