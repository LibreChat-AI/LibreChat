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
async function listMCPTools(): Promise<Tool[]> {
  const server = new Server(
    { name: MCP_SERVER, version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [mcpTool] }));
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
async function buildMCPDefinition(deferred: boolean): Promise<LCTool> {
  const catalog = formatMCPServerTools(MCP_SERVER, await listMCPTools());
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

function makeAgent(toolDefinitions: LCTool[], toolRegistry: LCToolRegistry) {
  return {
    id: 'agent_1',
    provider: Providers.BEDROCK,
    endpoint: Providers.BEDROCK,
    model: MODEL,
    tools: [],
    model_parameters: { model: MODEL },
    maxContextTokens: 100_000,
    toolContextMap: {},
    subagents: { enabled: true, allowSelf: true },
    toolDefinitions,
    toolRegistry,
  };
}

interface ConverseToolSpec {
  toolSpec: { name: string; inputSchema: { json: object } };
}

type AgentContext = NonNullable<ReturnType<StandardGraph['agentContexts']['get']>>;

/**
 * The Converse `toolConfig` a real Bedrock chat model builds from the tools the SDK graph binds
 * for one agent context. Building the request parameters makes no network call.
 */
function bedrockToolSpecs(graph: StandardGraph, context: AgentContext): ConverseToolSpec[] {
  /** The graph's own binding step (private in the SDK typings), as its model node calls it. */
  const tools = graph['getPreparedToolsForBinding'](context);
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

interface SentTools {
  parent: ConverseToolSpec[];
  children: ConverseToolSpec[][];
}

/**
 * Creates the real run, marks deferred tools as discovered (as a `tool_search` result would),
 * and returns what Bedrock receives for the parent and for each subagent child graph.
 */
async function sendToBedrock(
  toolDefinitions: LCTool[],
  toolRegistry: LCToolRegistry,
  discovered: string[] = [],
): Promise<SentTools> {
  const run = await createRun({
    agents: [makeAgent(toolDefinitions, toolRegistry)] as never,
    signal: new AbortController().signal,
    streaming: true,
    streamUsage: true,
    subagentTasks: { store: new InMemorySubagentTaskStore(), scopeId: 'owner:thread' },
  });
  const graph = run.Graph as StandardGraph;
  const context = graph.agentContexts.get('agent_1');
  if (context == null) {
    throw new Error('Agent context missing');
  }
  context.markToolsAsDiscovered(discovered);
  const children = resolveSubagentConfigEntries(context.subagentConfigs ?? [], context).flatMap(
    (entry, index) => {
      if (isGraphSubagentConfig(entry)) {
        return [];
      }
      const childInputs = buildChildInputs(entry, `child_${index}`, 1, true);
      const child = createGraph({ kind: 'standard', input: { agents: [childInputs] } });
      const childContext = child.agentContexts.get(childInputs.agentId);
      if (childContext == null) {
        return [];
      }
      childContext.markToolsAsDiscovered(discovered);
      return [bedrockToolSpecs(child, childContext)];
    },
  );
  return { parent: bedrockToolSpecs(graph, context), children };
}

function findSpec(specs: ConverseToolSpec[], name: string): ConverseToolSpec | undefined {
  return specs.find((spec) => spec.toolSpec.name === name);
}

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
