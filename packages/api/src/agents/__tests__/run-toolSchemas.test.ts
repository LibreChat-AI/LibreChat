import { openapiToFunction } from 'librechat-data-provider';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import type { LCTool, LCToolRegistry, SubagentTaskConfig } from '@librechat/agents';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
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

jest.mock('winston', () => ({
  createLogger: jest.fn(() => ({
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  })),
  format: Object.assign(
    jest.fn((fn) => () => ({ transform: fn })),
    {
      combine: jest.fn(),
      colorize: jest.fn(),
      simple: jest.fn(),
      label: jest.fn(),
      timestamp: jest.fn(),
      printf: jest.fn(),
      errors: jest.fn(),
      splat: jest.fn(),
      json: jest.fn(),
    },
  ),
  addColors: jest.fn(),
  transports: { Console: jest.fn(), DailyRotateFile: jest.fn(), File: jest.fn() },
}));

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

jest.mock('@librechat/agents', () => {
  const actual = jest.requireActual('@librechat/agents');
  return {
    ...actual,
    Run: {
      create: jest.fn().mockResolvedValue({
        processStream: jest.fn().mockResolvedValue(undefined),
      }),
    },
  };
});

jest.mock('~/agents/checkpointer', () => ({
  getAgentCheckpointer: jest.fn().mockResolvedValue({}),
}));

import { Run, InMemorySubagentTaskStore, createSchemaOnlyTools } from '@librechat/agents';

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

function makeAgent(toolDefinitions: LCTool[], toolRegistry: LCToolRegistry) {
  return {
    id: 'agent_1',
    provider: 'bedrock',
    endpoint: 'bedrock',
    model: 'openai.gpt-oss-120b-1:0',
    tools: [],
    model_parameters: { model: 'openai.gpt-oss-120b-1:0' },
    maxContextTokens: 100_000,
    toolContextMap: {},
    subagents: { enabled: true, allowSelf: true },
    toolDefinitions,
    toolRegistry,
  };
}

interface CapturedAgentInput {
  toolDefinitions?: LCTool[];
  toolRegistry?: LCToolRegistry;
  subagentConfigs?: Array<{
    agentInputs?: { toolDefinitions?: LCTool[]; toolRegistry?: LCToolRegistry };
  }>;
}

async function captureAgentInput(
  toolDefinitions: LCTool[],
  toolRegistry: LCToolRegistry,
): Promise<CapturedAgentInput> {
  const subagentTasks: SubagentTaskConfig = {
    store: new InMemorySubagentTaskStore(),
    scopeId: 'owner:thread',
  };
  await createRun({
    agents: [makeAgent(toolDefinitions, toolRegistry)] as never,
    signal: new AbortController().signal,
    streaming: true,
    streamUsage: true,
    subagentTasks,
  });
  const createMock = Run.create as jest.Mock;
  expect(createMock).toHaveBeenCalledTimes(1);
  const config = createMock.mock.calls[0][0] as { graphConfig: { agents: CapturedAgentInput[] } };
  return config.graphConfig.agents[0];
}

/** Everything the agent can bind: listed definitions, deferred registry entries, child graphs. */
function modelFacingDefinitions(input: CapturedAgentInput): LCTool[] {
  const children = (input.subagentConfigs ?? []).flatMap((config) => [
    ...(config.agentInputs?.toolDefinitions ?? []),
    ...(config.agentInputs?.toolRegistry?.values() ?? []),
  ]);
  return [...(input.toolDefinitions ?? []), ...(input.toolRegistry?.values() ?? []), ...children];
}

/** The provider-format tool payload the SDK binds from schema-only definitions. */
function providerPayload(definitions: LCTool[]) {
  return createSchemaOnlyTools(definitions).map((tool) => convertToOpenAITool(tool));
}

describe('createRun tool schema maxLength cap', () => {
  beforeEach(() => jest.clearAllMocks());

  it('clamps an MCP tool schema with a nested oversized maxLength', async () => {
    const mcp = await buildMCPDefinition(false);
    const sourceSnapshot = JSON.stringify(mcp.parameters);
    expect(collectMaxLengths(mcp.parameters)).toContain(OVERSIZED);

    const input = await captureAgentInput([mcp], new Map([[mcp.name, mcp]]));
    const sent = input.toolDefinitions?.find((definition) => definition.name === mcp.name);

    expect(collectMaxLengths(sent?.parameters)).toEqual([
      256,
      MAX_TOOL_SCHEMA_STRING_LENGTH,
      MAX_TOOL_SCHEMA_STRING_LENGTH,
      MAX_TOOL_SCHEMA_STRING_LENGTH,
    ]);
    expect(input.toolRegistry?.get(mcp.name)).toBe(sent);
    const [payload] = providerPayload(sent ? [sent] : []);
    expect(Math.max(...collectMaxLengths(payload))).toBe(MAX_TOOL_SCHEMA_STRING_LENGTH);
    expect(JSON.stringify(mcp.parameters)).toBe(sourceSnapshot);
  });

  it('clamps an OpenAPI action tool schema', async () => {
    const action = buildActionDefinition();
    const sourceSnapshot = JSON.stringify(action.parameters);
    expect(collectMaxLengths(action.parameters)).toContain(OVERSIZED);

    const input = await captureAgentInput([action], new Map([[action.name, action]]));
    const sent = input.toolDefinitions?.find((definition) => definition.name === action.name);

    expect(collectMaxLengths(sent?.parameters).sort((a, b) => a - b)).toEqual([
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
    const toolDefinitions = [...codeDefinitions, ...native, action, toolSearch];

    const input = await captureAgentInput(toolDefinitions, toolRegistry);
    const sent = modelFacingDefinitions(input);
    const sentNames = new Set(sent.map((definition) => definition.name));

    for (const name of [CHECK_BACKGROUND_TASK_NAME, deferredMCP.name, action.name, 'bash_tool']) {
      expect(sentNames.has(name)).toBe(true);
    }
    const lengths = collectMaxLengths(providerPayload(sent));
    expect(lengths.length).toBeGreaterThan(0);
    expect(lengths.filter((length) => length > MAX_TOOL_SCHEMA_STRING_LENGTH)).toEqual([]);
    expect(collectMaxLengths(deferredMCP.parameters)).toContain(OVERSIZED);
  });
});
