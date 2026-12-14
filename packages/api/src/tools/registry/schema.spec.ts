import * as agents from '@librechat/agents';
import { CODE_WORKSPACE_OPERATIONS } from 'librechat-data-provider';
import type { LCTool } from '@librechat/agents';
import { CHECK_BACKGROUND_TASK_NAME, registerBackgroundTaskTool } from '~/agents/background';
import { registerCodeExecutionTools, registerFileAuthoringTools } from '~/agents/tools';
import { AskUserQuestionToolDefinition } from '~/agents/hitl/askUserQuestionTool';
import { createToolSearchDefinition } from '~/tools/classification';
import { toolDefinitions, getToolDefinition } from './definitions';
import { PROVISIONING_TOOL_NAMES } from '../provisioning/tools';
import { getMemoryToolDefinitions } from '~/agents/memory';
import { MAX_TOOL_SCHEMA_STRING_LENGTH } from './schema';
import { geminiToolkit } from '~/tools/toolkits/gemini';
import { oaiToolkit } from '~/tools/toolkits/oai';
import { PLAN_TOOL_NAMES } from '../plans/store';

type NamedSchema = { name: string; schema: object | undefined };

/** Every numeric `maxLength` in a schema, with the path it sits at. */
function findMaxLengths(value: unknown, path: string, found: Array<[string, number]>): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => findMaxLengths(item, `${path}[${index}]`, found));
    return;
  }
  if (value == null || typeof value !== 'object') {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === 'maxLength' && typeof child === 'number') {
      found.push([path, child]);
    } else {
      findMaxLengths(child, `${path}.${key}`, found);
    }
  }
}

const fromDefinitions = (definitions: LCTool[]): NamedSchema[] =>
  definitions.map(({ name, parameters }) => ({ name, schema: parameters }));

/** SDK exports shaped like tool definitions: `{ name, schema | parameters }`. */
function sdkToolDefinitions(): NamedSchema[] {
  return Object.values(agents).flatMap((value) => {
    if (value == null || typeof value !== 'object' || !('name' in value)) {
      return [];
    }
    const { name } = value as { name: unknown };
    const schema =
      (value as { schema?: object }).schema ?? (value as { parameters?: object }).parameters;
    return typeof name === 'string' && schema != null ? [{ name, schema }] : [];
  });
}

function codeToolDefinitions(): NamedSchema[] {
  const workspaceOperations = new Set(CODE_WORKSPACE_OPERATIONS);
  return [false, true].flatMap((workspaceTools) => [
    ...fromDefinitions(
      registerCodeExecutionTools({
        toolRegistry: new Map(),
        toolDefinitions: [],
        includeBash: true,
        workspaceTools,
        workspaceOperations,
      }).toolDefinitions,
    ),
    ...fromDefinitions(
      registerFileAuthoringTools({
        toolRegistry: new Map(),
        toolDefinitions: [],
        workspaceTools,
        workspaceOperations,
      }).toolDefinitions,
    ),
  ]);
}

function builtInToolSchemas(): NamedSchema[] {
  const registered = Object.values(toolDefinitions).map(({ name, schema }) => ({ name, schema }));
  const agentTools = [
    'github_compare',
    'calculator',
    'web_search',
    'submit_persona_cards',
    'ask_user_question',
  ].map((name) => ({ name, schema: getToolDefinition(name)?.schema }));
  const planTools = PLAN_TOOL_NAMES.map((name) => ({
    name,
    schema: getToolDefinition(name)?.schema,
  }));
  const provisioningTools = PROVISIONING_TOOL_NAMES.map((name) => ({
    name,
    schema: getToolDefinition(name)?.schema,
  }));
  const toolkits = [
    oaiToolkit.image_gen_oai,
    oaiToolkit.image_edit_oai,
    geminiToolkit.gemini_image_gen,
  ].map(({ name, schema }) => ({ name, schema }));
  const background = [false, true].flatMap((subagentCompletionWakeups) =>
    fromDefinitions(
      registerBackgroundTaskTool({
        toolRegistry: new Map(),
        toolDefinitions: [],
        subagentCompletionWakeups,
      }).toolDefinitions,
    ),
  );
  return [
    ...registered,
    ...agentTools,
    ...planTools,
    ...provisioningTools,
    ...toolkits,
    ...background,
    ...fromDefinitions(getMemoryToolDefinitions(['preferences'])),
    ...fromDefinitions([createToolSearchDefinition(), createToolSearchDefinition('google')]),
    { name: AskUserQuestionToolDefinition.name, schema: AskUserQuestionToolDefinition.schema },
    ...codeToolDefinitions(),
    ...sdkToolDefinitions(),
  ];
}

describe('built-in tool schemas', () => {
  const schemas = builtInToolSchemas();

  it('covers the registry, toolkits, injected tools and SDK tools', () => {
    const names = new Set(schemas.map(({ name }) => name));
    for (const name of [
      'image_gen_oai',
      'image_edit_oai',
      'gemini_image_gen',
      CHECK_BACKGROUND_TASK_NAME,
      'bash_tool',
      'web_search',
      'tool_search',
    ]) {
      expect(names.has(name)).toBe(true);
    }
    expect(schemas.every(({ schema }) => schema != null)).toBe(true);
  });

  it(`declares no maxLength above ${MAX_TOOL_SCHEMA_STRING_LENGTH}`, () => {
    const found: Array<[string, number]> = [];
    for (const { name, schema } of schemas) {
      findMaxLengths(schema, name, found);
    }
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter(([, length]) => length > MAX_TOOL_SCHEMA_STRING_LENGTH)).toEqual([]);
  });
});
