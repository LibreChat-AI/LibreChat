import { Constants, Time } from 'librechat-data-provider';
import { GraphEvents, StepTypes } from '@librechat/agents';
import type { ServerResponse } from 'node:http';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { OAuthStartHandler } from '../types';
import type * as t from '~/types';
import { buildOAuthToolCallName, splitMCPToolKey } from '~/mcp/utils';
import { OAuthPromptUnattendedError } from './unattended';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createOAuthCallback } from './publication';

interface Diagnostics {
  warn: (message: string, metadata: ReturnType<typeof getSafeErrorMetadata>) => void;
}

function warnSafely(logger: Diagnostics | undefined, message: string, error: unknown): void {
  try {
    logger?.warn(message, getSafeErrorMetadata(error));
  } catch {
    // Diagnostics cannot become a tool or publication outcome.
  }
}

/** Where a sign-in prompt would be published, and whether a person is there to read it. */
export interface OAuthPromptReader {
  res?: object | null;
  streamId?: string | null;
  /**
   * Supplied by the execution boundary when nobody can follow a prompt: a remote agent API run
   * whose response answers an API client and that has no generation stream for its owner to
   * follow in LibreChat, or a run an event started, whose stream nobody is watching.
   */
  unattended?: boolean;
}

/** Whether anyone can read a sign-in prompt sent this way. */
export function canPublishOAuthPrompt({ res, streamId, unattended }: OAuthPromptReader): boolean {
  if (unattended) return false;
  return Boolean(streamId) || res != null;
}

/**
 * Whether a turn should publish sign-in prompts for the servers that need one and wait on them.
 * With no reader the wait cannot end in a sign-in, so those servers are left out of the turn.
 */
export function shouldAwaitOAuthSignIn({
  res,
  streamId,
  unattended,
  pending,
  logger,
}: OAuthPromptReader & {
  pending: number;
  logger?: { warn: (message: string) => void };
}): boolean {
  if (pending === 0) return false;
  if (canPublishOAuthPrompt({ res, streamId, unattended })) return true;
  if (unattended) {
    logger?.warn(
      `[MCP OAuth] Sign-in required for ${pending} server(s) on a request with no prompt reader; their tools are left out`,
    );
  }
  return false;
}

class OAuthPromptPublicationError extends Error {
  readonly code = 'oauth_prompt_publication_unavailable';
  constructor() {
    super('MCP sign-in prompt is unavailable. Please try again.');
    this.name = 'OAuthPromptPublicationError';
  }
}

export type OAuthPromptOptions = {
  expiresAt?: number;
};

export type OAuthToolCall = {
  id?: string;
  name: string;
  type: 'tool_call' | 'tool_call_chunk';
  args?: string;
  output?: string;
};

interface OAuthPromptStep {
  stepId: string;
  toolCall: OAuthToolCall;
}

/** Reauthentication owns a separate replayable step, never the model tool's result. */
export function createMCPReauthenticationPrompt({
  serverName,
  toolCallId,
  stepId,
  runId,
  createStart,
  createEnd,
  logger,
}: {
  serverName: string;
  logger?: Diagnostics;
  toolCallId?: string;
  stepId?: string;
  runId: string;
  createStart: (step: OAuthPromptStep) => OAuthStartHandler;
  createEnd: (step: OAuthPromptStep) => () => Promise<void>;
}): {
  start: OAuthStartHandler;
  end: () => Promise<void>;
  run: <Result>(operation: () => Promise<Result>) => Promise<Result>;
} {
  const callId = `oauth:${toolCallId ?? stepId ?? runId}`;
  const step = {
    stepId: `${buildMCPAuthStepId(serverName)}:${callId}`,
    toolCall: buildMCPAuthToolCall({ id: callId, serverName }),
  };
  const emitStart = createStart(step);
  const emitEnd = createEnd(step);
  let pending = false;
  const start: OAuthStartHandler = async (...args) => {
    pending = true;
    await emitStart(...args);
  };
  let retiring: Promise<void> | undefined;
  const end = async () => {
    if (!pending) return;
    if (retiring) return retiring;
    retiring = (async () => {
      try {
        await emitEnd();
        pending = false;
      } catch (error) {
        // Keep the prompt retryable without replacing an already-performed tool's outcome.
        warnSafely(logger, '[MCP OAuth] Prompt retirement unavailable', error);
      }
    })();
    try {
      await retiring;
    } finally {
      retiring = undefined;
    }
  };
  return {
    start,
    end,
    async run<Result>(operation: () => Promise<Result>): Promise<Result> {
      try {
        return await operation();
      } finally {
        // Timeout and caller cancellation retire only this prompt, not a shared OAuth flow.
        await end();
      }
    },
  };
}

export function getOAuthPromptExpiresAt(
  options?: OAuthPromptOptions,
  now: number = Date.now(),
): number {
  return typeof options?.expiresAt === 'number' && Number.isFinite(options.expiresAt)
    ? options.expiresAt
    : now + Time.TWO_MINUTES;
}

export function getMCPServerNamesFromTools(
  tools?: unknown[] | null,
  knownServerNames?: readonly string[],
): Set<string> {
  const serverNames = new Set<string>();

  for (const tool of tools ?? []) {
    if (typeof tool !== 'string') {
      continue;
    }

    const [, serverName] = splitMCPToolKey(tool, knownServerNames);
    if (!serverName) {
      continue;
    }

    serverNames.add(serverName);
  }

  return serverNames;
}

export function buildMCPAuthStepId(serverName: string): string {
  return `step_oauth_login_${serverName}`;
}

export function buildMCPAuthToolCall({
  id,
  args,
  output,
  serverName,
  type = 'tool_call_chunk',
}: {
  id?: string;
  args?: string;
  output?: string;
  serverName: string;
  type?: OAuthToolCall['type'];
}): OAuthToolCall {
  return {
    ...(id != null ? { id } : {}),
    name: buildOAuthToolCallName(serverName),
    ...(args != null ? { args } : {}),
    ...(output != null ? { output } : {}),
    type,
  };
}

export function buildMCPAuthRunStepEvent({
  runId = Constants.USE_PRELIM_RESPONSE_MESSAGE_ID,
  stepId,
  toolCall,
  index = 0,
}: {
  runId?: string | null;
  stepId: string;
  toolCall: OAuthToolCall;
  index?: number;
}): t.ServerSentEvent {
  return {
    event: GraphEvents.ON_RUN_STEP,
    data: {
      runId,
      id: stepId,
      type: StepTypes.TOOL_CALLS,
      index,
      stepDetails: {
        type: StepTypes.TOOL_CALLS,
        tool_calls: [toolCall],
      },
    },
  };
}

export function buildMCPAuthRunStepDeltaEvent({
  authURL,
  stepId,
  toolCall,
  options,
}: {
  authURL: string;
  stepId: string;
  toolCall: OAuthToolCall;
  options?: OAuthPromptOptions;
}): t.ServerSentEvent {
  return {
    event: GraphEvents.ON_RUN_STEP_DELTA,
    data: {
      id: stepId,
      delta: {
        type: StepTypes.TOOL_CALLS,
        tool_calls: [{ ...toolCall, args: '' }],
        auth: authURL,
        expires_at: getOAuthPromptExpiresAt(options),
      },
    },
  };
}

export function buildMCPAuthRunStepEndDeltaEvent({
  stepId,
  toolCall,
}: {
  stepId: string;
  toolCall: OAuthToolCall;
}): t.ServerSentEvent {
  return {
    event: GraphEvents.ON_RUN_STEP_DELTA,
    data: {
      id: stepId,
      delta: {
        type: StepTypes.TOOL_CALLS,
        tool_calls: [{ ...toolCall }],
      },
    },
  };
}

export function buildMCPAuthRunStepCompletedEvent({
  stepId,
  toolCall,
  index = 0,
}: {
  stepId: string;
  toolCall: OAuthToolCall;
  index?: number;
}): t.ServerSentEvent {
  return {
    event: GraphEvents.ON_RUN_STEP_COMPLETED,
    data: {
      result: {
        id: stepId,
        index,
        tool_call: toolCall,
      },
    },
  };
}

export interface OAuthEventTransport {
  logger?: Diagnostics;
  res: ServerResponse;
  sendEvent: (res: ServerResponse, event: t.ServerSentEvent) => void;
  jobs: Pick<GenerationJobManagerClass, 'emitChunk'>;
  streamId?: string | null;
  jobCreatedAt?: number;
  /** See {@link OAuthPromptReader.unattended}. */
  unattended?: boolean;
}

/** The tool call a sign-in prompt is shown with, for one that is asked for during the run. */
export interface OAuthPromptCall {
  toolCallId: string;
  stepId?: string;
  runId?: string;
}

/**
 * One initialization owner per server, shared by reconnect and pending-flow discovery. Given
 * `call`, the prompts belong to that tool call instead of the start of the turn.
 */
export function createMCPInitializationOAuthPrompts(
  transport: OAuthEventTransport & { userId: string; call?: OAuthPromptCall },
): {
  forServer: (
    serverName: string,
    index?: number,
  ) => ReturnType<typeof createMCPReauthenticationPrompt>;
} {
  const { call } = transport;
  const runId = call?.runId ?? String(Constants.USE_PRELIM_RESPONSE_MESSAGE_ID);
  const prompts = new Map<string, ReturnType<typeof createMCPReauthenticationPrompt>>();
  return {
    forServer(serverName, index = 0) {
      const existing = prompts.get(serverName);
      if (existing) return existing;
      let publishedURL: string | undefined;
      const prompt = createMCPReauthenticationPrompt({
        serverName,
        logger: transport.logger,
        toolCallId: call?.toolCallId ?? `${transport.userId}:${serverName}:${Date.now()}`,
        stepId: call?.stepId,
        runId,
        createStart: (step) => {
          const delta = createMCPAuthDeltaEmitter({ ...transport, ...step });
          const publish = createOAuthCallback({
            runStepEmitter: createMCPAuthStepEmitter({ ...transport, ...step, runId, index }),
            runStepDeltaEmitter: async (authURL, options) => {
              await delta(authURL, options);
              // Record publication before acknowledgement can reenter completion.
              publishedURL = authURL;
            },
          });
          return async (authURL, options) => {
            if (publishedURL === authURL) {
              options?.onPublished?.();
              return;
            }
            await publish(authURL, options);
          };
        },
        createEnd: (step) => {
          const retire = createMCPAuthEndEmitter({ ...transport, ...step, index });
          return async () => {
            await retire();
            publishedURL = undefined;
          };
        },
      });
      prompts.set(serverName, prompt);
      return prompt;
    },
  };
}

/** Publishes events on the tool call's stream, or on the response when there is none. */
export function createOAuthEventEmitter(transport: OAuthEventTransport) {
  return async (event: t.ServerSentEvent): Promise<void> => {
    if (transport.unattended) throw new OAuthPromptUnattendedError();
    try {
      if (!transport.streamId) {
        transport.sendEvent(transport.res, event);
        return;
      }
      if (transport.jobCreatedAt == null) throw new OAuthPromptPublicationError();
      await transport.jobs.emitChunk(transport.streamId, event, {
        expectedCreatedAt: transport.jobCreatedAt,
        durable: true,
      });
    } catch (error) {
      warnSafely(transport.logger, '[MCP] Prompt publication unavailable', error);
      throw new OAuthPromptPublicationError();
    }
  };
}

export function createMCPAuthStepEmitter(
  input: OAuthEventTransport & Parameters<typeof buildMCPAuthRunStepEvent>[0],
): () => Promise<void> {
  const emit = createOAuthEventEmitter(input);
  return () => emit(buildMCPAuthRunStepEvent(input));
}

export function createMCPAuthDeltaEmitter(
  input: OAuthEventTransport &
    Pick<Parameters<typeof buildMCPAuthRunStepDeltaEvent>[0], 'stepId' | 'toolCall'>,
): OAuthStartHandler {
  const emit = createOAuthEventEmitter(input);
  return (authURL, options) => emit(buildMCPAuthRunStepDeltaEvent({ ...input, authURL, options }));
}

export function createMCPAuthEndEmitter(
  input: OAuthEventTransport & Parameters<typeof buildMCPAuthRunStepCompletedEvent>[0],
): () => Promise<void> {
  const emit = createOAuthEventEmitter(input);
  return () =>
    emit(
      buildMCPAuthRunStepCompletedEvent({
        ...input,
        toolCall: { ...input.toolCall, output: 'OAuth authentication ended', type: 'tool_call' },
      }),
    );
}
