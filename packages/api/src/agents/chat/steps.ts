import type { NextFunction, RequestHandler } from 'express';
import { isPreDenialTextSubmission } from '~/protection/private/submission';
import { protectDetachedDispatchTelemetry } from '~/protection/detached';
import { protectChatTelemetry } from '~/protection/telemetry';
import { agentStartupTelemetryMiddleware } from '../startup';
import { applyTurnMemoryPolicy } from './policy';
import { keyRunContext } from '../keyRuns';

type SignedInRequest = Parameters<typeof applyTurnMemoryPolicy>[0] &
  Parameters<typeof keyRunContext>[0];

/** A step that comes after sign-in. */
type SignedInStep = (
  req: SignedInRequest,
  res: Parameters<typeof keyRunContext>[1],
  next: NextFunction,
) => void;

/** The steps that both processes take for a chat turn. */
export interface TurnSteps {
  /** Decides what the turn may tell the model about the person, once its origin is known. */
  applyMemoryPolicy: SignedInStep;
  loadConfig: RequestHandler;
  /** Loads the configuration early for a turn with text, whose policy it holds. */
  loadTextConfig: RequestHandler;
  /** What follows the intake of a handed-over turn. The chat routes come after it. */
  handedOver: (RequestHandler | SignedInStep)[];
}

/** `readConfig` puts the caller's configuration on the request, or fails. */
export function createTurnSteps(readConfig: RequestHandler): TurnSteps {
  const applyMemoryPolicy: SignedInStep = (req, _res, next) => {
    applyTurnMemoryPolicy(req);
    next();
  };
  const loadConfig = protectChatTelemetry(readConfig);
  const loadStartupConfig = protectChatTelemetry(readConfig, agentStartupTelemetryMiddleware);
  const loadTextConfig: RequestHandler = (req, res, next) =>
    isPreDenialTextSubmission(req) ? loadStartupConfig(req, res, next) : next();
  return {
    applyMemoryPolicy,
    loadConfig,
    loadTextConfig,
    handedOver: [
      applyMemoryPolicy,
      keyRunContext,
      protectDetachedDispatchTelemetry,
      loadTextConfig,
      loadConfig,
    ],
  };
}
