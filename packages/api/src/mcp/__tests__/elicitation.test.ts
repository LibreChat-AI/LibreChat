import { z } from 'zod';
import { Keyv } from 'keyv';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { ElicitRequestFormParams } from '@modelcontextprotocol/sdk/types.js';
import type { Agents } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { ServerResponse } from 'node:http';
import type { MCPElicitor } from '~/mcp/elicitation';
import type * as t from '~/types';
import {
  createMCPElicitor,
  MCP_ELICITATION_FLOW,
  createMCPElicitationHandler,
} from '~/mcp/elicitation';
import { FlowStateManager } from '~/flow/manager';
import { MCPConnection } from '~/mcp/connection';

jest.mock('@librechat/data-schemas', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('~/auth', () => ({
  createSSRFSafeUndiciConnect: jest.fn(() => undefined),
  isOAuthUrlAllowed: jest.fn(() => false),
  isSSRFTarget: jest.fn(() => false),
  resolveHostnameSSRF: jest.fn(async () => false),
}));

jest.setTimeout(15_000);

const confirmation: ElicitRequestFormParams = {
  message: 'Remove the label "Inbox" from 1 thread?',
  requestedSchema: {
    type: 'object',
    properties: {
      choice: { type: 'string', title: 'Choice', enum: ['ALLOW_ONCE', 'DENY_ONCE'] },
      note: { type: 'string', maxLength: 10 },
    },
    required: ['choice'],
  },
};

type Delta = { data: { id: string; delta: Agents.ToolCallDelta } };

const TIMEOUT = 300;

describe('MCP form elicitation', () => {
  let server: McpServer;
  let connection: MCPConnection;
  let flows: FlowStateManager<unknown>;
  let events: Delta[];
  let gate: Promise<void>;
  let open: () => void;
  let serverAborts: unknown[];

  beforeEach(async () => {
    server = new McpServer({ name: 'gmail', version: '1.0.0' });
    gate = new Promise<void>((resolve) => (open = resolve));
    serverAborts = [];
    server.registerTool(
      'unlabel_thread',
      { inputSchema: { wait: z.boolean().optional() } },
      async ({ wait }, extra) => {
        const result = await server.server.elicitInput(confirmation);
        if (wait) {
          await new Promise<void>((resolve) =>
            extra.signal.addEventListener('abort', () => resolve(), { once: true }),
          );
          serverAborts.push(extra.signal.reason);
        }
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      },
    );
    server.registerTool('wait', {}, async () => {
      await gate;
      return { content: [{ type: 'text', text: '"done"' }] };
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    connection = new MCPConnection({
      serverName: 'gmail',
      serverConfig: { type: 'streamable-http', url: 'http://localhost/mcp', timeout: TIMEOUT },
      useSSRFProtection: false,
      elicitation: true,
    });
    await connection.client.connect(clientTransport);
    flows = new FlowStateManager(new Keyv(), { ttl: 60_000, ci: true });
    events = [];
  });

  afterEach(async () => {
    await connection.client.close();
    await server.close();
  });

  function elicitor(userId = 'user-1', manager = flows, step = 'step-1'): MCPElicitor {
    const created = createMCPElicitor({
      userId,
      stepId: step,
      toolCall: { id: `call-${step}`, name: 'unlabel_thread_mcp_gmail' },
      flowManager: manager,
      transport: {
        res: {} as ServerResponse,
        sendEvent: jest.fn(),
        streamId: 'stream-1',
        jobCreatedAt: 1,
        jobs: {
          emitChunk: jest.fn(async (_streamId: string, event: t.ServerSentEvent) => {
            events.push(event as unknown as Delta);
          }),
        },
      },
    });
    if (!created) throw new Error('expected an elicitor');
    return created;
  }

  const last = () => events[events.length - 1]?.data.delta;

  async function callTool(
    target?: MCPElicitor,
    signal?: AbortSignal,
    name = 'unlabel_thread',
    args: Record<string, unknown> = {},
  ): Promise<unknown> {
    const result = await connection.runToolCall(
      target,
      { timeout: connection.timeout, resetTimeoutOnProgress: true, signal },
      (options) => connection.client.callTool({ name, arguments: args }, undefined, options),
    );
    const [content] = (result as { content: Array<{ text: string }> }).content;
    return JSON.parse(content.text);
  }

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function pending(step = 'step-1'): Promise<Agents.MCPElicitation> {
    for (let i = 0; i < 100; i++) {
      const found = events.find((event) => event.data.id === step && event.data.delta.elicitation)
        ?.data.delta.elicitation;
      if (found) return found;
      await sleep(10);
    }
    throw new Error('no elicitation was published');
  }

  async function respond(id: string, body: unknown, userId = 'user-1') {
    const res = { statusCode: 200, body: undefined as unknown } as {
      statusCode: number;
      body: unknown;
      status: (code: number) => typeof res;
      json: (body: unknown) => typeof res;
    };
    res.status = (code) => Object.assign(res, { statusCode: code });
    res.json = (payload) => Object.assign(res, { body: payload });
    const handler = createMCPElicitationHandler({ getFlowManager: () => flows });
    await handler(
      { params: { id }, body, user: { id: userId } } as unknown as Request<{ id: string }>,
      res as unknown as Response,
      jest.fn(),
    );
    return res;
  }

  it('publishes the form on the tool call and returns the accepted content', async () => {
    const result = callTool(elicitor());
    const form = await pending();
    expect(form).toEqual({
      id: expect.any(String),
      serverName: 'gmail',
      message: confirmation.message,
      requestedSchema: confirmation.requestedSchema,
    });
    expect(events[0].data).toMatchObject({
      id: 'step-1',
      delta: { tool_calls: [{ id: 'call-step-1', name: 'unlabel_thread_mcp_gmail', args: '' }] },
    });

    const res = await respond(form.id, { action: 'accept', content: { choice: 'ALLOW_ONCE' } });
    expect(res.statusCode).toBe(200);
    await expect(result).resolves.toEqual({ action: 'accept', content: { choice: 'ALLOW_ONCE' } });
    expect(last()?.elicitation).toBeNull();
  });

  it('rejects content that does not match the requested schema and keeps the form open', async () => {
    const result = callTool(elicitor());
    const form = await pending();

    for (const content of [
      { choice: 'MAYBE' },
      { note: 'hi' },
      { choice: 'ALLOW_ONCE', note: 'far too long' },
      { choice: 'ALLOW_ONCE', extra: true },
    ]) {
      const res = await respond(form.id, { action: 'accept', content });
      expect(res.statusCode).toBe(400);
      expect(res.body).toEqual({ code: 'INVALID_ELICITATION_CONTENT' });
    }
    expect((await flows.getFlowState(form.id, MCP_ELICITATION_FLOW))?.status).toBe('PENDING');

    expect((await respond(form.id, { action: 'decline' })).statusCode).toBe(200);
    await expect(result).resolves.toEqual({ action: 'decline' });
  });

  it('hides the form from other users', async () => {
    const result = callTool(elicitor());
    const form = await pending();
    const res = await respond(
      form.id,
      { action: 'accept', content: { choice: 'ALLOW_ONCE' } },
      'x',
    );
    expect(res.statusCode).toBe(404);
    await respond(form.id, { action: 'decline' });
    await expect(result).resolves.toEqual({ action: 'decline' });
  });

  it('cancels the elicitation and retires the form when the tool call is aborted', async () => {
    const controller = new AbortController();
    const result = callTool(elicitor(), controller.signal);
    const form = await pending();
    controller.abort();
    await expect(result).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await flows.getFlowState(form.id, MCP_ELICITATION_FLOW))?.status).not.toBe('PENDING');
    expect(last()?.elicitation).toBeNull();
    expect((await respond(form.id, { action: 'decline' })).statusCode).toBe(404);
  });

  it('cancels an unanswered form when its flow times out, not at the call timeout', async () => {
    const short = new FlowStateManager(new Keyv(), { ttl: 60_000, monitorTimeout: 10, ci: true });
    const result = callTool(elicitor('user-1', short));
    await pending();
    await expect(result).resolves.toEqual({ action: 'cancel' });
    expect(last()?.elicitation).toBeNull();
  });

  it('pauses the call timeout while the form is pending and resumes it after the answer', async () => {
    const result = callTool(elicitor(), undefined, 'unlabel_thread', { wait: true });
    const failure = result.catch((error: unknown) => error);
    const form = await pending();
    await sleep(TIMEOUT * 2);
    const res = await respond(form.id, { action: 'accept', content: { choice: 'ALLOW_ONCE' } });
    expect(res.statusCode).toBe(200);

    const error = await failure;
    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).code).toBe(ErrorCode.RequestTimeout);
    await sleep(50);
    expect(serverAborts).toHaveLength(1);
  });

  it('times out a call without a form at the connection timeout', async () => {
    const started = Date.now();
    await expect(callTool(elicitor(), undefined, 'wait')).rejects.toMatchObject({
      code: ErrorCode.RequestTimeout,
    });
    expect(Date.now() - started).toBeLessThan(TIMEOUT * 5);
    open();
  });

  it('records only the first answer', async () => {
    const result = callTool(elicitor());
    const form = await pending();
    const answers = await Promise.all([
      respond(form.id, { action: 'decline' }),
      respond(form.id, { action: 'decline' }),
    ]);
    expect(answers.map((res) => res.statusCode).sort()).toEqual([200, 409]);
    await expect(result).resolves.toEqual({ action: 'decline' });
  });

  it('moves the form to another call of the same user when the call showing it ends', async () => {
    const fast = callTool(elicitor('user-1', flows, 'step-fast'), undefined, 'wait');
    const result = callTool(elicitor('user-1', flows, 'step-slow'));
    const form = await pending('step-fast');

    open();
    await expect(fast).resolves.toBe('done');
    expect(await pending('step-slow')).toEqual(form);
    expect(events.map(({ data }) => [data.id, data.delta.elicitation?.id ?? null])).toEqual([
      ['step-fast', form.id],
      ['step-fast', null],
      ['step-slow', form.id],
    ]);

    await respond(form.id, { action: 'accept', content: { choice: 'ALLOW_ONCE' } });
    await expect(result).resolves.toEqual({ action: 'accept', content: { choice: 'ALLOW_ONCE' } });
    expect(last()?.elicitation).toBeNull();
  });

  it('cancels while a call that cannot show forms is in flight', async () => {
    const unattended = callTool(undefined, undefined, 'wait');
    await expect(callTool(elicitor())).resolves.toEqual({ action: 'cancel' });
    expect(events).toHaveLength(0);
    open();
    await expect(unattended).resolves.toBe('done');
  });

  it('cancels when no tool call can show the form', async () => {
    await expect(callTool()).resolves.toEqual({ action: 'cancel' });
  });

  it('cancels when concurrent calls from different users make the owner ambiguous', async () => {
    let release!: () => void;
    const other = connection.runToolCall(
      elicitor('user-2'),
      {},
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    await expect(callTool(elicitor('user-1'))).resolves.toEqual({ action: 'cancel' });
    release();
    await other;
    expect(events).toHaveLength(0);
  });

  it('leaves tool calls untouched while elicitation is off', async () => {
    const off = new MCPConnection({
      serverName: 'gmail',
      serverConfig: { type: 'streamable-http', url: 'http://localhost/mcp' },
      useSSRFProtection: false,
    });
    const options = { timeout: TIMEOUT };
    const operation = jest.fn(async () => 'done');
    await expect(off.runToolCall(elicitor(), options, operation)).resolves.toBe('done');
    expect(operation).toHaveBeenCalledWith(options);
  });

  it('cancels without publishing when nobody can read the form', () => {
    expect(
      createMCPElicitor({
        userId: 'user-1',
        stepId: 'step-1',
        toolCall: { id: 'call-1', name: 'unlabel_thread_mcp_gmail' },
        flowManager: flows,
        transport: {
          res: {} as ServerResponse,
          sendEvent: jest.fn(),
          jobs: { emitChunk: jest.fn() },
          unattended: true,
        },
      }),
    ).toBeUndefined();
  });
});
