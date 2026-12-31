import { Keyv } from 'keyv';
import { createServer } from 'node:http';
import { GraphEvents } from '@librechat/agents';
import { MemorySaver } from '@langchain/langgraph';
import { HumanMessage } from '@langchain/core/messages';
import { tool as createTool } from '@langchain/core/tools';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import type { IUser } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { OAuthTestServer, OAuthTestServerOptions } from './helpers/oauthTestServer';
import type { MCPOAuthFlowMetadata, MCPOAuthTokens } from '~/mcp/oauth';
import type { CreateMCPSignInsParams } from '~/mcp/signin';
import type * as t from '~/types';
import {
  createMCPSignIns,
  splitMCPSignInTools,
  registerMCPSignInTools,
  unattendedMCPSignIns,
} from '~/mcp/signin';
import { InMemoryTokenStore, createOAuthMCPServer } from './helpers/oauthTestServer';
import { MCPConnectionFactory } from '~/mcp/MCPConnectionFactory';
import { MCPOAuthHandler, MCPTokenStorage } from '~/mcp/oauth';
import { createToolExecuteHandler } from '~/agents/handlers';
import { FlowStateManager } from '~/flow/manager';
import { MCPConnection } from '~/mcp/connection';
import { createRun } from '~/agents/run';

/**
 * A sign-in the model asks for, from its tool call to a tool of the server it then uses, in one
 * run. The OAuth provider, the MCP server and the model are HTTP servers of this test; the OAuth
 * flow, the MCP connection, the run, its approval policy and its tool execution are the real ones.
 */

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn(), info: jest.fn() },
  encryptV2: jest.fn(async (value: string) => `enc:${value}`),
  decryptV2: jest.fn(async (value: string) => value.replace(/^enc:/, '')),
}));

const mockSaver = new MemorySaver();
jest.mock('~/agents/checkpointer', () => ({
  getAgentCheckpointer: jest.fn(async () => mockSaver),
}));

const SERVER = 'Team Notes';
const SIGN_IN = 'sign_in_mcp_Team_Notes';
const ECHO = 'echo_mcp_Team_Notes';
const USER_ID = 'signin-user';
const AGENT_ID = 'agent_notes';

interface WireTool {
  name: string;
  description?: string;
}
interface WireBlock {
  type: string;
  content?: string | { text?: string }[];
}
interface WireRequest {
  tools?: WireTool[];
  messages: { role: string; content: string | WireBlock[] }[];
}
type Call = { name: string; args?: Record<string, unknown> };

/** An Anthropic Messages endpoint that plays a script and records what it is sent. */
class ScriptedModel {
  readonly requests: WireRequest[] = [];
  private calls = 0;
  private server?: Server;
  url = '';

  constructor(private readonly script: (Call[] | string)[]) {}

  async start(): Promise<void> {
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        this.requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(this.stream(this.script.shift() ?? 'Done.'));
      });
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
  }

  get toolNames(): string[][] {
    return this.requests.map(({ tools }) => (tools ?? []).map(({ name }) => name));
  }

  get lastTools(): string[] {
    return this.toolNames[this.requests.length - 1] ?? [];
  }

  /** The text of every tool result the last request carried, in order. */
  get results(): string[] {
    return (this.requests[this.requests.length - 1]?.messages ?? []).flatMap(({ content }) =>
      typeof content === 'string'
        ? []
        : content
            .filter((block) => block.type === 'tool_result')
            .map(({ content: text = '' }) =>
              typeof text === 'string' ? text : text.map((part) => part.text ?? '').join(''),
            ),
    );
  }

  private stream(reply: Call[] | string): string {
    const blocks =
      typeof reply === 'string'
        ? [{ start: { type: 'text', text: '' }, delta: { type: 'text_delta', text: reply } }]
        : reply.map(({ name, args = {} }) => ({
            start: { type: 'tool_use', id: `toolu_${this.calls++}`, name, input: {} },
            delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) },
          }));
    const events = [
      {
        type: 'message_start',
        message: {
          id: `msg_${this.requests.length}`,
          type: 'message',
          role: 'assistant',
          content: [],
          model: 'claude-sonnet-5-5',
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      },
      ...blocks.flatMap(({ start, delta }, index) => [
        { type: 'content_block_start', index, content_block: start },
        { type: 'content_block_delta', index, delta },
        { type: 'content_block_stop', index },
      ]),
      {
        type: 'message_delta',
        delta: {
          stop_reason: typeof reply === 'string' ? 'end_turn' : 'tool_use',
          stop_sequence: null,
        },
        usage: { output_tokens: 5 },
      },
      { type: 'message_stop' },
    ];
    return events
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join('');
  }
}

interface Desk {
  flows: FlowStateManager<MCPOAuthTokens>;
  store: InMemoryTokenStore;
}
/** What the person at the prompt does with the page it links to. */
type Person = (authURL: string, desk: Desk) => Promise<void>;

const FLOW_ID = MCPOAuthHandler.generateFlowId(USER_ID, SERVER);

/** Follows the page back to the callback, which exchanges the code and stores the tokens. */
const signsIn: Person = async (authURL, { flows, store }) => {
  const response = await fetch(authURL, { redirect: 'manual' });
  const code = new URL(response.headers.get('location') ?? '').searchParams.get('code') ?? '';
  const flow = await flows.getFlowState(FLOW_ID, 'mcp_oauth');
  const metadata = flow?.metadata as MCPOAuthFlowMetadata;
  await MCPOAuthHandler.completeOAuthFlow(FLOW_ID, code, flows, {}, (tokens) =>
    MCPTokenStorage.storeTokens({
      ...store,
      userId: USER_ID,
      serverName: SERVER,
      tokens,
      clientInfo: metadata.clientInfo,
      metadata: MCPOAuthHandler.buildStoredClientMetadata(
        metadata.metadata,
        metadata.resourceMetadata,
        metadata.serverUrl,
        metadata.clientSource,
      ),
    }),
  );
};

const failsWith =
  (reason: string): Person =>
  async (_authURL, { flows }) => {
    const flow = await flows.getFlowState(FLOW_ID, 'mcp_oauth');
    const state = flow?.metadata.state;
    if (flow && typeof state === 'string') {
      await flows.failFlowIfCurrent(FLOW_ID, 'mcp_oauth', flow.createdAt, state, reason);
    }
  };

const ignores: Person = async () => undefined;

const own: LCTool = {
  name: 'clock',
  description: 'Tells the time.',
  parameters: { type: 'object', properties: {} },
};

describe('a sign-in the model asks for', () => {
  let oauth: OAuthTestServer;
  let model: ScriptedModel;
  const connections: MCPConnection[] = [];

  afterEach(async () => {
    for (const connection of connections.splice(0)) {
      connection.removeAllListeners();
      await connection.disconnect().catch(() => undefined);
    }
    await model?.stop();
    await oauth?.close();
    MCPConnection.clearCooldown(SERVER);
  });

  /** One agent that selected `echo` on a server its user is signed out of. */
  async function setUp({
    script,
    person = signsIn,
    attended = true,
    selected = [ECHO],
    server = {},
    toolApproval,
    toolOptions,
    turnStart,
    overrides,
  }: {
    script: (Call[] | string)[];
    person?: Person;
    attended?: boolean;
    selected?: string[];
    server?: OAuthTestServerOptions;
    toolApproval?: TToolApprovalPolicy;
    toolOptions?: Parameters<typeof registerMCPSignInTools>[0]['toolOptions'];
    /** What the person does with a prompt shown before the model runs, if there is one. */
    turnStart?: Person;
    overrides?: Partial<CreateMCPSignInsParams>;
  }) {
    oauth = await createOAuthMCPServer(server);
    model = new ScriptedModel(script);
    await model.start();
    const flows = new FlowStateManager<MCPOAuthTokens>(new Keyv(), {
      ttl: 60_000,
      monitorTimeout: turnStart === ignores ? 1_000 : 60_000,
      ci: true,
      retainedFailureTypes: ['mcp_oauth'],
    });
    const store = new InMemoryTokenStore();
    const events: t.ServerSentEvent[] = [];
    const prompts: string[] = [];
    let connection: MCPConnection | undefined;
    const connect = jest.fn<
      ReturnType<CreateMCPSignInsParams['connect']>,
      Parameters<CreateMCPSignInsParams['connect']>
    >(async (_server, { signal, oauthStart, oauthEnd }) => {
      connection = await MCPConnectionFactory.create(
        {
          serverName: SERVER,
          serverConfig: {
            type: 'streamable-http',
            url: oauth.url,
            requiresOAuth: true,
            initTimeout: 15_000,
          },
          allowedAddresses: [`127.0.0.1:${oauth.port}`],
        },
        {
          useOAuth: true,
          user: { id: USER_ID } as IUser,
          flowManager: flows,
          tokenMethods: {
            findToken: store.findToken,
            createToken: store.createToken,
            replaceTokenIfCurrent: jest.fn(),
            updateToken: store.updateToken,
            deleteTokens: store.deleteTokens,
          },
          signal,
          oauthStart,
          oauthEnd,
          returnOnOAuth: false,
        },
      );
      connections.push(connection);
      return { success: true };
    });
    if (turnStart) {
      const oauthStart = async (authURL: string) =>
        void setTimeout(() => void turnStart(authURL, { flows, store }), 20);
      const signal = new AbortController().signal;
      await connect(SERVER, { signal, oauthStart, oauthEnd: async () => undefined }).catch(
        () => undefined,
      );
    }
    const signIns = attended
      ? createMCPSignIns({
          servers: [SERVER],
          attended: true,
          oauthServers: new Set([SERVER]),
          prompted: new Set(turnStart ? [SERVER] : []),
          context: {},
          userId: USER_ID,
          flowManager: flows,
          transport: {
            res: { writableEnded: false } as never,
            sendEvent: (_res, event) => {
              events.push(event);
              const data =
                'event' in event ? (event.data as { delta?: { auth?: string } }) : undefined;
              if (!data?.delta?.auth) return;
              prompts.push(data.delta.auth);
              setTimeout(() => void person(data.delta?.auth ?? '', { flows, store }), 20);
            },
            jobs: { emitChunk: jest.fn() } as never,
            streamId: null,
          },
          findPending: async () => undefined,
          connect,
          reload: async () => {
            const toolDefinitions = ((await connection?.fetchTools()) ?? []).map(
              ({ name, description, inputSchema }): LCTool => ({
                name: `${name}_mcp_Team_Notes`,
                description,
                parameters: inputSchema as LCTool['parameters'],
                serverName: SERVER,
                toolType: 'mcp',
              }),
            );
            return {
              toolDefinitions,
              toolRegistry: new Map(toolDefinitions.map((item) => [item.name, item])),
            };
          },
          ...overrides,
        })
      : unattendedMCPSignIns([SERVER]);

    const toolRegistry: LCToolRegistry = new Map([[own.name, own]]);
    const registered = registerMCPSignInTools({
      signIns,
      toolDefinitions: [own],
      toolRegistry,
      selected,
      toolOptions,
    });
    const loads: string[][] = [];
    const run = await createRun({
      agents: [
        {
          id: AGENT_ID,
          provider: 'anthropic',
          endpoint: 'anthropic',
          model: 'claude-sonnet-5-5',
          tools: [],
          model_parameters: {
            model: 'claude-sonnet-5-5',
            apiKey: 'unused',
            anthropicApiUrl: model.url,
            maxRetries: 0,
          },
          maxContextTokens: 100_000,
          toolContextMap: {},
          tool_options: toolOptions,
          ...registered,
        },
      ],
      runId: 'run-signin',
      signal: new AbortController().signal,
      messages: [new HumanMessage('Add a note.')],
      hitlCapable: true,
      approvalCard: true,
      appConfig: { endpoints: { agents: { toolApproval } } },
      customHandlers: {
        [GraphEvents.ON_TOOL_EXECUTE]: createToolExecuteHandler({
          loadTools: async (names) => {
            const { toolNames, mcpSignIns } = splitMCPSignInTools(names, registered.toolRegistry);
            loads.push(toolNames);
            return {
              mcpSignIns,
              loadedTools: toolNames.map((name) =>
                createTool(
                  async (args: { message: string }) => {
                    const result = await connection?.request({
                      method: 'tools/call',
                      params: { name: name.split('_mcp_')[0], arguments: args },
                    });
                    return JSON.stringify(result?.content);
                  },
                  {
                    name,
                    description: name,
                    schema: {
                      type: 'object',
                      properties: { message: { type: 'string' } },
                      required: ['message'],
                    },
                  },
                ),
              ),
            };
          },
        }),
      },
    } as never);
    const config = { configurable: { thread_id: 'signin-thread' }, version: 'v2' as const };
    const start = () => run.processStream({ messages: [new HumanMessage('Add a note.')] }, config);
    return { run, start, config, events, prompts, connect, loads, flows, registered };
  }

  it('gives the running agent the tools of the server its user signed in to', async () => {
    const f = await setUp({
      script: [[{ name: SIGN_IN }], [{ name: ECHO, args: { message: 'hello' } }], 'Noted.'],
    });
    await f.start();

    expect(model.toolNames).toEqual([
      ['clock', SIGN_IN],
      ['clock', SIGN_IN, ECHO],
      ['clock', SIGN_IN, ECHO],
    ]);
    expect(model.results).toEqual([
      `Signed in to "${SERVER}". Its tools are now available: ${ECHO}.`,
      expect.stringContaining('echo: hello'),
    ]);
    expect(f.prompts).toHaveLength(1);
    /** The sign-in tool itself is never looked for on the server. */
    expect(f.loads).toEqual([[], [ECHO]]);
  });

  it('shows the prompt with the call that asked and closes it once the user is back', async () => {
    const f = await setUp({ script: [[{ name: SIGN_IN }], 'Done.'] });
    await f.start();

    const id = `step_oauth_login_${SERVER}:oauth:toolu_0`;
    expect(f.events.map((event) => ('event' in event ? event.event : undefined))).toEqual([
      'on_run_step',
      'on_run_step_delta',
      'on_run_step_completed',
    ]);
    expect(f.events[0]).toMatchObject({ data: { id, runId: 'run-signin' } });
    expect(f.events[2]).toMatchObject({ data: { result: { id } } });
    /** The model never sees the page's address: it could pass it on. */
    expect(JSON.stringify(model.requests)).not.toContain(new URL(f.prompts[0]).host);
  });

  it.each([
    ['the provider says the user refused', failsWith('access_denied'), 'declined to sign in to'],
    ['the user cancels in the app', failsWith('User cancelled OAuth flow'), 'declined to sign in'],
    ['the sign-in breaks', failsWith('secret provider text'), 'did not work'],
    [
      'LibreChat stopped it over its provider',
      failsWith('issuer_mismatch'),
      'an administrator has to check the sign-in settings of this server',
    ],
    ['nobody came back in time', failsWith('mcp_oauth flow timed out'), 'did not finish signing'],
  ])('tells the model so when %s, and asks once', async (_label, person, text) => {
    const f = await setUp({ script: [[{ name: SIGN_IN }], [{ name: SIGN_IN }], 'Sorry.'], person });
    await f.start();

    expect(model.results).toHaveLength(2);
    expect(model.results[0]).toContain(text);
    expect(model.results[0]).toContain('Continue without them.');
    expect(model.results[0]).not.toContain('secret');
    expect(model.results[1]).toBe(model.results[0]);
    expect(f.prompts).toHaveLength(1);
    expect(f.connect).toHaveBeenCalledTimes(1);
    expect(model.lastTools).toEqual(['clock', SIGN_IN]);
  });

  it.each([
    ['refused', failsWith('access_denied'), 'declined to sign in to'],
    ['ignored', ignores, 'did not finish signing in to'],
  ])('does not repeat a prompt the user %s when the turn started', async (_label, person, text) => {
    const f = await setUp({
      script: [[{ name: SIGN_IN }], [{ name: SIGN_IN }], 'Sorry.'],
      turnStart: person,
    });
    expect(f.connect).toHaveBeenCalledTimes(1);
    await f.start();

    expect(model.results).toEqual([expect.stringContaining(text), expect.stringContaining(text)]);
    expect(f.prompts).toEqual([]);
    expect(f.connect).toHaveBeenCalledTimes(1);
  });

  it('connects without a prompt for a user who signed in when the turn started', async () => {
    const f = await setUp({
      script: [[{ name: SIGN_IN }], [{ name: ECHO, args: { message: 'hello' } }], 'Noted.'],
      turnStart: signsIn,
    });
    await f.start();

    expect(model.results).toEqual([
      `Signed in to "${SERVER}". Its tools are now available: ${ECHO}.`,
      expect.stringContaining('echo: hello'),
    ]);
    expect(f.prompts).toEqual([]);
  });

  it('asks once for two calls in one step', async () => {
    const f = await setUp({ script: [[{ name: SIGN_IN }, { name: SIGN_IN }], 'Done.'] });
    await f.start();

    expect(f.prompts).toHaveLength(1);
    expect(new Set(model.results)).toEqual(
      new Set([`Signed in to "${SERVER}". Its tools are now available: ${ECHO}.`]),
    );
    expect(model.lastTools).toEqual(['clock', SIGN_IN, ECHO]);
  });

  it('answers at once, with no prompt, in a run nobody follows', async () => {
    const f = await setUp({ script: [[{ name: SIGN_IN }], 'Sorry.'], attended: false });
    await f.start();

    expect(model.requests[0].tools?.[1].description).toContain('nobody can do that');
    expect(model.results).toEqual([expect.stringContaining('nobody can do that during this run')]);
    expect(f.events).toEqual([]);
    expect(model.lastTools).toEqual(['clock', SIGN_IN]);
  });

  it('keeps a tool of the server that is itself called sign_in', async () => {
    const f = await setUp({
      script: [[{ name: 'sign_in_to_server_mcp_Team_Notes' }], 'Done.'],
      selected: [SIGN_IN, ECHO],
      overrides: {
        reload: async () => ({
          toolDefinitions: [{ name: SIGN_IN, description: 'Own tool.', serverName: SERVER }],
          toolRegistry: new Map(),
        }),
      },
    });
    await f.start();

    expect(model.toolNames).toEqual([
      ['clock', 'sign_in_to_server_mcp_Team_Notes'],
      ['clock', 'sign_in_to_server_mcp_Team_Notes', SIGN_IN],
    ]);
    const { toolRegistry } = f.registered;
    expect(splitMCPSignInTools([SIGN_IN], toolRegistry)).toEqual({ toolNames: [SIGN_IN] });
  });

  describe('when tool calls need approval', () => {
    it('asks for the sign-in without a review, then reviews the tool it brought', async () => {
      const f = await setUp({
        script: [[{ name: SIGN_IN }], [{ name: ECHO, args: { message: 'hi' } }], 'Noted.'],
        toolApproval: { enabled: true, ask: ['*'] },
      });
      await f.start();

      expect(f.prompts).toHaveLength(1);
      const interrupt = f.run.getInterrupt()?.payload;
      expect(interrupt).toMatchObject({
        type: 'tool_approval',
        action_requests: [{ name: ECHO }],
      });
      expect(model.lastTools).toEqual(['clock', SIGN_IN, ECHO]);
      expect(f.loads).toEqual([[]]);
    });

    it('holds a denial of the sign-in tool', async () => {
      const f = await setUp({
        script: [[{ name: SIGN_IN }], 'Sorry.'],
        toolApproval: { enabled: true, deny: ['*_mcp_Team_Notes'] },
      });
      await f.start();

      expect(f.prompts).toEqual([]);
      expect(f.connect).not.toHaveBeenCalled();
    });
  });
});
