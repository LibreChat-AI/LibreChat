import { openapiToFunction } from 'librechat-data-provider';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  createGraph,
  Providers,
  initializeModel,
  buildChildInputs,
  isGraphSubagentConfig,
  InMemorySubagentTaskStore,
  resolveSubagentConfigEntries,
} from '@librechat/agents';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { StandardGraph } from '@librechat/agents';
import type { OpenAPIV3 } from 'openapi-types';
import {
  buildToolRegistryFromAgentOptions,
  createToolSearchDefinition,
} from '~/tools/classification';
import { MAX_TOOL_SCHEMA_STRING_LENGTH } from '~/tools/registry/schema';
import { CHECK_BACKGROUND_TASK_NAME } from '~/agents/background';
import { getToolDefinition } from '~/tools/registry/definitions';
import { registerCodeExecutionTools } from '~/agents/tools';
import { formatMCPServerTools } from '~/mcp/tools';
import { createRun } from '~/agents/run';

const OVERSIZED = 50_000;
const MCP_TOOL = 'create_issue';
const MCP_SERVER = 'github';

/** A GitHub-style MCP tool whose input schema nests an oversized `maxLength`. */
const mcpTool: Tool = {
  name: MCP_TOOL,
  description: 'Create an issue',
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', maxLength: 256 },
      body: { type: 'string', maxLength: OVERSIZED },
      labels: { type: 'array', items: { type: 'string', maxLength: OVERSIZED } },
      fields: {
        type: 'object',
        additionalProperties: { anyOf: [{ type: 'string', maxLength: OVERSIZED }] },
      },
    },
    required: ['title'],
  },
};

const actionSpec: OpenAPIV3.Document = {
  openapi: '3.0.0',
  info: { title: 'Notes', version: '1.0.0' },
  servers: [{ url: 'https://notes.example.com' }],
  paths: {
    '/notes': {
      post: {
        operationId: 'createNote',
        summary: 'Create a note',
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  text: { type: 'string', maxLength: OVERSIZED },
                  meta: {
                    type: 'object',
                    properties: { tag: { type: 'string', maxLength: 40 } },
                  },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'ok' } },
      },
    },
  },
};

/** Lists the MCP tool through a real SDK client/server pair. */
async function listMCPTools(tool: Tool): Promise<Tool[]> {
  const server = new Server(
    { name: MCP_SERVER, version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [tool] }));
  const client = new Client({ name: 'librechat-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const { tools } = await client.listTools();
    return tools;
  } finally {
    await client.close();
    await server.close();
  }
}

/** The MCP tool as LibreChat's catalog and registry build it, deferred like a GitHub server. */
async function buildMCPDefinition(deferred: boolean, tool: Tool = mcpTool): Promise<LCTool> {
  const catalog = formatMCPServerTools(MCP_SERVER, await listMCPTools(tool));
  const [[name, entry]] = Object.entries(catalog);
  const registry = buildToolRegistryFromAgentOptions(
    [
      {
        name,
        description: entry.function.description,
        parameters: entry.function.parameters,
        serverName: MCP_SERVER,
      },
    ],
    { [name]: { defer_loading: deferred } },
  );
  const definition = registry.get(name);
  if (definition == null) {
    throw new Error('MCP definition missing');
  }
  return definition;
}

function buildActionDefinition(): LCTool {
  const [signature] = openapiToFunction(actionSpec, true).functionSignatures;
  return {
    name: `${signature.name}_action_notes`,
    description: signature.description,
    parameters: signature.parameters as LCTool['parameters'],
    toolType: 'action',
  };
}

/** Every numeric `maxLength` anywhere in a value. */
function collectMaxLengths(value: unknown, found: number[] = []): number[] {
  if (Array.isArray(value)) {
    value.forEach((item) => collectMaxLengths(item, found));
    return found;
  }
  if (value == null || typeof value !== 'object') {
    return found;
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === 'maxLength' && typeof child === 'number') {
      found.push(child);
    } else {
      collectMaxLengths(child, found);
    }
  }
  return found;
}

const MODEL = 'openai.gpt-oss-120b-1:0';

interface AgentTarget {
  id?: string;
  provider?: string;
  model?: string;
}

function makeAgent(
  toolDefinitions: LCTool[],
  toolRegistry: LCToolRegistry,
  { id = 'agent_1', provider = Providers.BEDROCK, model = MODEL }: AgentTarget = {},
): RunAgentFixture {
  return {
    id,
    provider,
    endpoint: provider,
    model,
    tools: [],
    model_parameters: { model },
    maxContextTokens: 100_000,
    toolContextMap: {},
    subagents: { enabled: true, allowSelf: true },
    toolDefinitions,
    toolRegistry,
  };
}

interface RunAgentFixture {
  id: string;
  provider: string;
  endpoint: string;
  model: string;
  tools: [];
  model_parameters: { model: string };
  maxContextTokens: number;
  toolContextMap: Record<string, string>;
  subagents: { enabled: boolean; allowSelf: boolean; agent_ids?: string[] };
  subagentAgentConfigs?: RunAgentFixture[];
  toolDefinitions: LCTool[];
  toolRegistry: LCToolRegistry;
}

interface ConverseToolSpec {
  toolSpec: { name: string; description: string; inputSchema: { json: object } };
}

type AgentContext = NonNullable<ReturnType<StandardGraph['agentContexts']['get']>>;
type BoundTools = ReturnType<StandardGraph['getPreparedToolsForBinding']>;

/** The graph's own binding step (private in the SDK typings), as its model node calls it. */
function boundTools(graph: StandardGraph, context: AgentContext): BoundTools {
  return graph['getPreparedToolsForBinding'](context);
}

/** The JSON schema each bound tool carries into its provider's request, by tool name. */
function boundSchemas(tools: BoundTools | undefined): Map<string, object> {
  const schemas = new Map<string, object>();
  for (const tool of tools ?? []) {
    if ('name' in tool && 'schema' in tool) {
      schemas.set(String(tool.name), tool.schema as object);
    }
  }
  return schemas;
}

/**
 * The Converse `toolConfig` a real Bedrock chat model builds from the bound tools. Building the
 * request parameters makes no network call.
 */
function bedrockToolSpecs(tools: BoundTools): ConverseToolSpec[] {
  const model = initializeModel({
    provider: Providers.BEDROCK,
    clientOptions: {
      model: MODEL,
      region: 'us-east-1',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    },
    tools,
  }) as unknown as {
    config: object;
    bound: { invocationParams(options: object): { toolConfig?: { tools: ConverseToolSpec[] } } };
  };
  return model.bound.invocationParams(model.config).toolConfig?.tools ?? [];
}

interface BoundRun {
  parent: BoundTools;
  /** Bound tools of each single-agent subagent child graph, by subagent type. */
  children: Map<string, BoundTools>;
}

/**
 * Creates the real run, marks deferred tools as discovered (as a `tool_search` result would),
 * and returns what the parent and each subagent child graph bind for their models.
 */
async function bindRun(agent: RunAgentFixture, discovered: string[] = []): Promise<BoundRun> {
  const run = await createRun({
    agents: [agent] as never,
    signal: new AbortController().signal,
    streaming: true,
    streamUsage: true,
    subagentTasks: { store: new InMemorySubagentTaskStore(), scopeId: 'owner:thread' },
  });
  const graph = run.Graph as StandardGraph;
  const context = graph.agentContexts.get(agent.id);
  if (context == null) {
    throw new Error('Agent context missing');
  }
  context.markToolsAsDiscovered(discovered);
  const children = new Map<string, BoundTools>();
  resolveSubagentConfigEntries(context.subagentConfigs ?? [], context).forEach((entry, index) => {
    if (isGraphSubagentConfig(entry)) {
      return;
    }
    const childInputs = buildChildInputs(entry, `child_${index}`, 1, true);
    const child = createGraph({ kind: 'standard', input: { agents: [childInputs] } });
    const childContext = child.agentContexts.get(childInputs.agentId);
    if (childContext == null) {
      return;
    }
    childContext.markToolsAsDiscovered(discovered);
    children.set(entry.type, boundTools(child, childContext));
  });
  return { parent: boundTools(graph, context), children };
}

async function sendToBedrock(
  toolDefinitions: LCTool[],
  toolRegistry: LCToolRegistry,
  discovered: string[] = [],
): Promise<{ parent: ConverseToolSpec[]; children: ConverseToolSpec[][] }> {
  const bound = await bindRun(makeAgent(toolDefinitions, toolRegistry), discovered);
  return {
    parent: bedrockToolSpecs(bound.parent),
    children: [...bound.children.values()].map(bedrockToolSpecs),
  };
}

function findSpec(specs: ConverseToolSpec[], name: string): ConverseToolSpec | undefined {
  return specs.find((spec) => spec.toolSpec.name === name);
}

it('lists deferred tools in the provider request without binding their schemas', async () => {
  const mcp = await buildMCPDefinition(true);
  const search = createToolSearchDefinition('bedrock');
  const definitions = [mcp, search];
  const registry = new Map(definitions.map((tool) => [tool.name, tool]));
  const sent = await sendToBedrock(definitions, registry);

  for (const specs of [sent.parent, ...sent.children]) {
    expect(findSpec(specs, search.name)?.toolSpec.description).toContain('github: create_issue(…)');
    expect(findSpec(specs, mcp.name)).toBeUndefined();
  }
});

describe('createRun tool schema maxLength cap', () => {
  it('clamps an MCP tool schema with a nested oversized maxLength', async () => {
    const mcp = await buildMCPDefinition(false);
    const sourceSnapshot = JSON.stringify(mcp.parameters);
    expect(collectMaxLengths(mcp.parameters)).toContain(OVERSIZED);

    const sent = await sendToBedrock([mcp], new Map([[mcp.name, mcp]]));
    const spec = findSpec(sent.parent, mcp.name);

    expect(collectMaxLengths(spec?.toolSpec.inputSchema.json)).toEqual([
      256,
      MAX_TOOL_SCHEMA_STRING_LENGTH,
      MAX_TOOL_SCHEMA_STRING_LENGTH,
      MAX_TOOL_SCHEMA_STRING_LENGTH,
    ]);
    expect(JSON.stringify(mcp.parameters)).toBe(sourceSnapshot);
  });

  it('clamps an OpenAPI action tool schema', async () => {
    const action = buildActionDefinition();
    const sourceSnapshot = JSON.stringify(action.parameters);
    expect(collectMaxLengths(action.parameters)).toContain(OVERSIZED);

    const sent = await sendToBedrock([action], new Map([[action.name, action]]));
    const spec = findSpec(sent.parent, action.name);

    expect(collectMaxLengths(spec?.toolSpec.inputSchema.json).sort((a, b) => a - b)).toEqual([
      40,
      MAX_TOOL_SCHEMA_STRING_LENGTH,
    ]);
    expect(JSON.stringify(action.parameters)).toBe(sourceSnapshot);
  });

  it('keeps every schema of a full agent tool set, injected tools included, within the cap', async () => {
    const toolRegistry: LCToolRegistry = new Map();
    const { toolDefinitions: codeDefinitions } = registerCodeExecutionTools({
      toolRegistry,
      toolDefinitions: [],
      includeBash: true,
    });
    const native = ['web_search', 'ask_user_question', 'image_gen_oai'].map((name) => {
      const definition = getToolDefinition(name);
      if (definition == null) {
        throw new Error(`Missing native tool ${name}`);
      }
      return {
        name: definition.name,
        description: definition.description,
        parameters: definition.schema as LCTool['parameters'],
      };
    });
    const deferredMCP = await buildMCPDefinition(true);
    const action = buildActionDefinition();
    const toolSearch = createToolSearchDefinition('bedrock');
    for (const definition of [...native, deferredMCP, action, toolSearch]) {
      toolRegistry.set(definition.name, definition);
    }
    const toolDefinitions = [...codeDefinitions, ...native, deferredMCP, action, toolSearch];

    const sent = await sendToBedrock(toolDefinitions, toolRegistry, [deferredMCP.name]);
    const parentNames = new Set(sent.parent.map((spec) => spec.toolSpec.name));

    for (const name of [
      CHECK_BACKGROUND_TASK_NAME,
      deferredMCP.name,
      action.name,
      'bash_tool',
      'subagent',
      toolSearch.name,
    ]) {
      expect(parentNames.has(name)).toBe(true);
    }
    expect(sent.children.length).toBeGreaterThan(0);
    for (const specs of [sent.parent, ...sent.children]) {
      const lengths = collectMaxLengths(specs);
      expect(lengths.length).toBeGreaterThan(0);
      expect(lengths.filter((length) => length > MAX_TOOL_SCHEMA_STRING_LENGTH)).toEqual([]);
    }
    expect(sent.children.some((specs) => findSpec(specs, deferredMCP.name) != null)).toBe(true);
    expect(collectMaxLengths(deferredMCP.parameters)).toContain(OVERSIZED);
  });
});

describe('createRun tool schema cap scope', () => {
  const TITLE_BOUND = 256;
  const capped = [
    MAX_TOOL_SCHEMA_STRING_LENGTH,
    MAX_TOOL_SCHEMA_STRING_LENGTH,
    MAX_TOOL_SCHEMA_STRING_LENGTH,
  ];
  const original = [OVERSIZED, OVERSIZED, OVERSIZED];

  const oversizedBounds = (tools: BoundTools | undefined): number[] =>
    collectMaxLengths(
      [...boundSchemas(tools)].find(([name]) => name.startsWith(MCP_TOOL))?.[1],
    ).filter((length) => length !== TITLE_BOUND);

  /** The MCP tool's oversized bounds as one agent binds them. */
  async function boundMCPLengths(target: AgentTarget): Promise<number[]> {
    const mcp = await buildMCPDefinition(false);
    const bound = await bindRun(makeAgent([mcp], new Map([[mcp.name, mcp]]), target));
    return oversizedBounds(bound.parent);
  }

  it.each([
    ['an OpenAI model', 'openai.gpt-oss-120b-1:0'],
    ['a DeepSeek model', 'deepseek.v3.2-v1:0'],
    ['a Mistral model with a region prefix', 'us.mistral.mistral-large-3-v1:0'],
    ['an unknown model id', 'acme.future-model-v1:0'],
    [
      'an application inference profile ARN',
      'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123',
    ],
  ])('clamps Bedrock with %s', async (_label, model) => {
    expect(await boundMCPLengths({ provider: Providers.BEDROCK, model })).toEqual(capped);
  });

  it.each([
    ['an Anthropic model', 'anthropic.claude-haiku-4-5-20251001-v1:0'],
    ['a us. Anthropic profile', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0'],
    ['a global. Anthropic profile', 'global.anthropic.claude-opus-4-5-20251101-v1:0'],
    ['Amazon Nova', 'amazon.nova-2-lite-v1:0'],
    ['an eu. Amazon profile', 'eu.amazon.nova-pro-v1:0'],
  ])('passes Bedrock with %s through unclamped', async (_label, model) => {
    expect(await boundMCPLengths({ provider: Providers.BEDROCK, model })).toEqual(original);
  });

  it.each([
    ['Anthropic', Providers.ANTHROPIC, 'claude-sonnet-4-5'],
    ['OpenAI', Providers.OPENAI, 'gpt-5.4'],
    ['Google', Providers.GOOGLE, 'gemini-2.5-pro'],
  ])('passes %s direct through unclamped', async (_label, provider, model) => {
    expect(await boundMCPLengths({ provider, model })).toEqual(original);
  });

  async function boundChildLengths(
    parentTarget: AgentTarget,
    childTarget: AgentTarget,
  ): Promise<{ parent: number[]; child: number[] }> {
    const mcp = await buildMCPDefinition(false);
    const child = makeAgent([mcp], new Map([[mcp.name, mcp]]), {
      id: 'agent_child',
      ...childTarget,
    });
    const parent: RunAgentFixture = {
      ...makeAgent([mcp], new Map([[mcp.name, mcp]]), parentTarget),
      subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_child'] },
      subagentAgentConfigs: [child],
    };
    const bound = await bindRun(parent);
    return {
      parent: oversizedBounds(bound.parent),
      child: oversizedBounds(bound.children.get('agent_child')),
    };
  }

  const bedrockAnthropic = {
    provider: Providers.BEDROCK,
    model: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
  };
  const bedrockOpenAI = { provider: Providers.BEDROCK, model: 'openai.gpt-oss-120b-1:0' };

  it('clamps a Bedrock OpenAI subagent under a Bedrock Anthropic parent', async () => {
    expect(await boundChildLengths(bedrockAnthropic, bedrockOpenAI)).toEqual({
      parent: original,
      child: capped,
    });
  });

  it('leaves a Bedrock Anthropic subagent under a Bedrock OpenAI parent unclamped', async () => {
    expect(await boundChildLengths(bedrockOpenAI, bedrockAnthropic)).toEqual({
      parent: capped,
      child: original,
    });
  });
});

describe('createRun root combinators', () => {
  /** One of two argument shapes, as an OpenAPI-derived MCP server declares it. */
  const transcribe: Tool = {
    name: 'create_transcription',
    description: 'Transcribe audio',
    inputSchema: {
      type: 'object',
      properties: { language: { type: 'string' } },
      oneOf: [{ $ref: '#/$defs/Upload' }, { $ref: '#/$defs/Remote' }],
      $defs: {
        Upload: {
          type: 'object',
          properties: {
            source: { const: 'file' },
            file: { type: 'string' },
            model: { type: 'string' },
          },
          required: ['source', 'file', 'model'],
        },
        Remote: {
          type: 'object',
          properties: {
            source: { const: 'url' },
            url: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            model: { type: 'string' },
          },
          required: ['source', 'url', 'model'],
        },
      },
    },
  };
  const flat = {
    type: 'object',
    properties: {
      language: { type: 'string' },
      source: { anyOf: [{ enum: ['file'] }, { enum: ['url'] }] },
      file: { type: 'string' },
      model: { type: 'string' },
      url: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    },
    required: ['source', 'model'],
  };

  it.each([
    ['Anthropic', Providers.ANTHROPIC, 'claude-sonnet-4-5'],
    ['OpenAI', Providers.OPENAI, 'gpt-5.4'],
    ['Bedrock', Providers.BEDROCK, MODEL],
  ])('binds a plain root object for %s, deferred or not', async (_label, provider, model) => {
    for (const deferred of [false, true]) {
      const mcp = await buildMCPDefinition(deferred, transcribe);
      const source = JSON.stringify(mcp.parameters);
      const bound = await bindRun(
        makeAgent([mcp], new Map([[mcp.name, mcp]]), { provider, model }),
        [mcp.name],
      );

      expect(bound.children.size).toBeGreaterThan(0);
      for (const tools of [bound.parent, ...bound.children.values()]) {
        expect(boundSchemas(tools).get(mcp.name)).toEqual(flat);
      }
      expect(JSON.stringify(mcp.parameters)).toBe(source);
    }
  });
});
