import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { GraphEvents, StepTypes } from '@librechat/agents';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { ErrorCode, McpError, ElicitResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { ElicitRequestFormParams, ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { Agents } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { OAuthEventTransport } from './oauth/events';
import type { FlowStateManager } from '~/flow/manager';
import { canPublishOAuthPrompt, createOAuthEventEmitter } from './oauth/events';
import { getSafeErrorMetadata } from '~/utils/errors';

export const MCP_ELICITATION_FLOW = 'mcp_elicitation';

/** Node fires longer timers at once; this keeps the SDK's own request timer out of the way. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Shows a server's forms on one tool call and records the answers of the user who owns it. */
export interface MCPElicitor {
  userId: string;
  flowManager: FlowStateManager<unknown>;
  /** Shows `form` on the call's card, or retires it when `null`. */
  show: (form: Agents.MCPElicitation | null) => Promise<void>;
}

interface ToolCall {
  elicitor?: MCPElicitor;
  /** (Re)starts the call's timeout unless a form is pending. */
  arm: () => void;
  pause: () => void;
  /** Set while the call is showing a form; runs if the call ends first. */
  onEnd?: () => void;
}

const reserved = () => undefined;
const ignore = () => undefined;

/** Returns `undefined` when nobody can read a form, so the connection answers `cancel`. */
export function createMCPElicitor({
  userId,
  stepId,
  toolCall,
  flowManager,
  transport,
}: {
  userId?: string;
  stepId?: string;
  toolCall: { id?: string; name: string };
  flowManager: FlowStateManager<unknown>;
  transport: OAuthEventTransport;
}): MCPElicitor | undefined {
  if (!userId || !stepId || !canPublishOAuthPrompt(transport)) return undefined;
  const emit = createOAuthEventEmitter(transport);
  return {
    userId,
    flowManager,
    show: (elicitation) =>
      emit({
        event: GraphEvents.ON_RUN_STEP_DELTA,
        data: {
          id: stepId,
          delta: {
            type: StepTypes.TOOL_CALLS,
            tool_calls: [{ ...toolCall, args: '', type: 'tool_call_chunk' }],
            elicitation,
          },
        },
      }),
  };
}

/** Waits for the answer; cancelling is atomic, so an answer recorded first still wins. */
async function waitForAnswer(
  flowManager: FlowStateManager<unknown>,
  id: string,
  createdAt: number,
  signal: AbortSignal,
): Promise<ElicitResult> {
  const answer = flowManager.createFlow(id, MCP_ELICITATION_FLOW) as Promise<ElicitResult>;
  answer.catch(ignore);
  try {
    return await new Promise<ElicitResult>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      signal.addEventListener('abort', abort, { once: true });
      answer.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  } catch (error) {
    const cancelled = await flowManager.failFlowIfCurrent(
      id,
      MCP_ELICITATION_FLOW,
      createdAt,
      '',
      'Elicitation cancelled',
    );
    const flow =
      cancelled === 'stale' ? await flowManager.getFlowState(id, MCP_ELICITATION_FLOW) : null;
    if (flow?.status !== 'COMPLETED') throw error;
    return flow.result as ElicitResult;
  }
}

/** The `tools/call` requests in flight on one connection, and the forms their server asks for. */
export class MCPToolCalls {
  private readonly calls = new Set<ToolCall>();
  private pendingForms = 0;

  constructor(private readonly serverName: string) {}

  /**
   * Runs a `tools/call`. With an elicitor the call can show forms, and its timeout, which starts
   * over on progress when `resetTimeoutOnProgress` is set, pauses while any form is pending: a
   * form names no request, so any call may be the one waiting on it.
   */
  async run<T>(
    elicitor: MCPElicitor | undefined,
    options: RequestOptions,
    operation: (options: RequestOptions) => Promise<T>,
  ): Promise<T> {
    const expired = new AbortController();
    const timeout = options.timeout ?? DEFAULT_REQUEST_TIMEOUT_MSEC;
    let timer: NodeJS.Timeout | undefined;
    let ended = false;
    const call: ToolCall = {
      elicitor,
      pause: () => clearTimeout(timer),
      arm: () => {
        clearTimeout(timer);
        if (!elicitor || ended || this.pendingForms > 0) return;
        timer = setTimeout(
          () =>
            expired.abort(new McpError(ErrorCode.RequestTimeout, 'Request timed out', { timeout })),
          timeout,
        );
      },
    };
    this.calls.add(call);
    try {
      if (!elicitor) return await operation(options);
      call.arm();
      const { onprogress, signal } = options;
      return await operation({
        ...options,
        timeout: MAX_TIMER_MS,
        onprogress:
          onprogress &&
          ((progress) => {
            if (options.resetTimeoutOnProgress) call.arm();
            onprogress(progress);
          }),
        signal: signal ? AbortSignal.any([signal, expired.signal]) : expired.signal,
      });
    } finally {
      ended = true;
      clearTimeout(timer);
      this.calls.delete(call);
      call.onEnd?.();
    }
  }

  /** Pauses every call's timeout until the returned release runs. */
  private hold(): () => void {
    this.pendingForms++;
    this.calls.forEach((call) => call.pause());
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.pendingForms === 0) this.calls.forEach((call) => call.arm());
    };
  }

  /** Forms carry no request id, so only an idle call of the one user with calls in flight may show one. */
  private claim(userId?: string): ToolCall | undefined {
    const calls = [...this.calls];
    const owner = userId ?? calls[0]?.elicitor?.userId;
    if (!owner || calls.some((call) => call.elicitor?.userId !== owner)) return undefined;
    const call = calls.find((candidate) => !candidate.onEnd);
    if (call) call.onEnd = reserved;
    return call;
  }

  /** Shows the form on a call of its owner, moving it when that call ends, until it is answered. */
  async elicit(params: ElicitRequestFormParams, signal: AbortSignal): Promise<ElicitResult> {
    const first = this.claim();
    if (!first?.elicitor) {
      logger.warn(
        `[MCP][${this.serverName}] Cancelling an elicitation with no single user's tool call to show it`,
        { calls: this.calls.size },
      );
      return { action: 'cancel' };
    }
    const { userId, flowManager } = first.elicitor;
    const { message, requestedSchema } = params;
    const form = { id: randomUUID(), serverName: this.serverName, message, requestedSchema };
    const lost = new AbortController();
    const release = this.hold();
    let host: ToolCall | undefined;
    let shown = Promise.resolve();
    const publish = (call: ToolCall, value: Agents.MCPElicitation | null) =>
      (shown = shown.catch(ignore).then(() => call.elicitor!.show(value)));
    const leave = () => {
      if (!host) return;
      host.onEnd = undefined;
      publish(host, null).catch(ignore);
      host = undefined;
    };
    const show = (call: ToolCall | undefined) => {
      leave();
      if (!call) {
        lost.abort();
        return;
      }
      host = call;
      call.onEnd = () => show(this.claim(userId));
      publish(call, form).catch(() => lost.abort());
    };
    try {
      await flowManager.initFlow(form.id, MCP_ELICITATION_FLOW, { userId, requestedSchema });
      const flow = await flowManager.getFlowState(form.id, MCP_ELICITATION_FLOW);
      show(this.calls.has(first) ? first : this.claim(userId));
      return await waitForAnswer(
        flowManager,
        form.id,
        flow?.createdAt ?? 0,
        AbortSignal.any([signal, lost.signal]),
      );
    } catch (error) {
      logger.warn(
        `[MCP][User: ${userId}][${this.serverName}] Elicitation ended without an answer`,
        getSafeErrorMetadata(error),
      );
      return { action: 'cancel' };
    } finally {
      if (first.onEnd === reserved) first.onEnd = undefined;
      leave();
      release();
    }
  }
}

/** Records the owner's answer to a pending elicitation after checking it against the form. */
export function createMCPElicitationHandler({
  getFlowManager,
}: {
  getFlowManager: () => FlowStateManager<unknown>;
}): RequestHandler<{ id: string }> {
  return async (req, res) => {
    const userId = (req as { user?: { id?: string } }).user?.id;
    if (!userId) {
      res.status(401).json({ code: 'UNAUTHORIZED' });
      return;
    }
    const parsed = ElicitResultSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ code: 'INVALID_ELICITATION_RESPONSE' });
      return;
    }
    try {
      const { id } = req.params;
      const flowManager = getFlowManager();
      const flow = await flowManager.getFlowState(id, MCP_ELICITATION_FLOW);
      if (flow?.status !== 'PENDING' || flow.metadata.userId !== userId) {
        res.status(404).json({ code: 'ELICITATION_NOT_FOUND' });
        return;
      }
      const { action, content = {} } = parsed.data;
      let result: ElicitResult = { action };
      if (action === 'accept') {
        const schema = flow.metadata.requestedSchema as ElicitRequestFormParams['requestedSchema'];
        // A fresh validator per answer: Ajv caches every schema object it compiles, forever.
        const validate = new AjvJsonSchemaValidator().getValidator({
          ...schema,
          additionalProperties: false,
        });
        if (!validate(content).valid) {
          res.status(400).json({ code: 'INVALID_ELICITATION_CONTENT' });
          return;
        }
        result = { action, content };
      }
      const settled = await flowManager.completeFlowIfCurrent(
        id,
        MCP_ELICITATION_FLOW,
        flow.createdAt,
        '',
        result,
      );
      if (settled !== 'updated') {
        const [status, code] =
          settled === 'stale' ? [409, 'ELICITATION_SETTLED'] : [404, 'ELICITATION_NOT_FOUND'];
        res.status(status).json({ code });
        return;
      }
      res.json({ success: true });
    } catch (error) {
      logger.error('[MCP] Failed to record an elicitation answer', getSafeErrorMetadata(error));
      res.status(500).json({ code: 'ELICITATION_FAILED' });
    }
  };
}
