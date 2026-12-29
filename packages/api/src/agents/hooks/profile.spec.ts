import { Constants as AgentConstants } from '@librechat/agents';
import type { LCTool } from '@librechat/agents';
import type { ProfiledAgent } from './profile';
import { createMCPToolApprovalMetadata } from '~/agents/hitl/metadata';
import { injectRunInBackgroundParam } from '~/agents/background';
import { registerCodeExecutionTools } from '~/agents/tools';
import { injectIntentParam } from '~/agents/intent';
import { bindServerToolName } from '~/mcp/alias';
import { createToolProfiler } from './profile';

const builtIn = (name: string): LCTool => ({ name, toolType: 'builtin' });
const files = ['read_file', 'create_file', 'edit_file'].map(builtIn);
const search: LCTool = {
  name: 'search_mcp_docs',
  toolType: 'mcp',
  serverName: 'docs',
  parameters: {
    type: 'object',
    properties: { query: { type: 'string' }, site: { type: 'string' } },
    required: ['query'],
  },
};

/** What a hook is told of one call by an agent with these tools. */
function profile(
  agent: ProfiledAgent,
  toolName: string,
  toolInput: Record<string, unknown>,
  output?: unknown,
) {
  const profiler = createToolProfiler(new Map([['agent', agent]]));
  const call = { executingAgentId: 'agent', toolName, toolInput };
  return output === undefined ? profiler.pending(call) : profiler.completed(call, output);
}

describe('the profile of a call to an MCP tool', () => {
  const call = (definition: LCTool, input: Record<string, unknown>, more?: ProfiledAgent) =>
    profile({ toolDefinitions: [definition], ...more }, definition.name, input);

  it('has the name and the arguments that the server gets', () => {
    expect(call(search, { query: 'hooks' })).toEqual({
      name: 'mcp',
      input: { name: 'search', arguments: { query: 'hooks' } },
    });
    expect(call(search, {})).toEqual({ name: 'mcp', input: { name: 'search', arguments: {} } });
  });

  it('has the name of the server where the key was shortened', () => {
    const short = bindServerToolName({ ...search }, 'docs_search');
    expect(call(short, {})).toMatchObject({ input: { name: 'docs_search' } });
  });

  it('leaves out what LibreChat added to the call, and nothing of the tool itself', () => {
    const added = injectIntentParam(injectRunInBackgroundParam(search));
    const input = { intent: 'Look it up', run_in_background: false, query: 'hooks' };
    expect(call(added, input, { backgroundToolNames: [search.name] })).toMatchObject({
      input: { arguments: { query: 'hooks' } },
    });
    const own: LCTool = {
      ...search,
      parameters: {
        type: 'object',
        properties: { intent: { type: 'string' }, run_in_background: { type: 'boolean' } },
      },
    };
    expect(call(own, input)).toMatchObject({ input: { arguments: input } });
  });

  it('leaves out empty arguments where the server does not get them', () => {
    const input = { query: '', site: '' };
    expect(call(search, input)).toMatchObject({ input: { arguments: input } });
    const metadata = createMCPToolApprovalMetadata();
    const definition = { ...search };
    metadata.capture({
      serverName: 'docs',
      config: { type: 'streamable-http', url: 'https://docs.test', omitEmptyOptionalArgs: true },
    });
    metadata.attach([definition]);
    expect(call(definition, input)).toEqual({
      name: 'mcp',
      input: { name: 'search', arguments: { query: '' } },
    });
  });
});

describe('the profile of a built-in tool', () => {
  const sandbox: ProfiledAgent = {
    codeEnvAvailable: true,
    toolRegistry: new Map(
      [...files, ...['bash_tool', 'run_tools_with_bash', 'web_search'].map(builtIn)].map((tool) => [
        tool.name,
        tool,
      ]),
    ),
  };

  it.each([
    ['bash_tool', { command: 'ls' }, 'ls'],
    ['bash_tool', { command: 'echo "$1"', args: ["it's"] }, `bash -c 'echo "$1"' -- 'it'"'"'s'`],
    ['run_tools_with_bash', { code: 'search "x"' }, 'search "x"'],
  ])('%s has the whole command: %j', (name, input, command) => {
    expect(profile(sandbox, name, input)).toEqual({ name: 'shell', input: { command } });
  });

  it.each([
    ['/mnt/data/a.csv', '/mnt/data/a.csv'],
    ['/etc/hosts', '/etc/hosts'],
    ['a.csv', '/mnt/data/a.csv'],
    ['out/a.csv', '/mnt/data/out/a.csv'],
  ])('a file tool has the absolute path of %s', (path, absolute) => {
    expect(profile(sandbox, 'read_file', { path })).toEqual({
      name: 'file.read',
      input: { path: absolute },
    });
    expect(profile(sandbox, 'create_file', { path, content: '' })).toEqual({
      name: 'file.modify',
      input: { operations: [{ kind: 'write', path: absolute }] },
    });
    expect(profile(sandbox, 'edit_file', { path })).toEqual({
      name: 'file.modify',
      input: { operations: [{ kind: 'edit', path: absolute }] },
    });
  });

  it('web_search has the query, unless it asks for more than text', () => {
    expect(profile(sandbox, 'web_search', { query: 'hooks', images: false, news: true })).toEqual({
      name: 'web.search',
      input: { queries: ['hooks'] },
    });
    expect(profile(sandbox, 'web_search', { query: 'cats', images: true })).toBeUndefined();
    expect(profile(sandbox, 'web_search', { query: 'cats', videos: true })).toBeUndefined();
  });

  it('is known by what LibreChat registers for the sandbox', () => {
    const toolRegistry = new Map<string, LCTool>();
    const { toolDefinitions } = registerCodeExecutionTools({
      toolRegistry,
      toolDefinitions: [],
      includeBash: true,
    });
    const agent = { codeEnvAvailable: true, toolDefinitions, toolRegistry };
    expect(profile(agent, AgentConstants.BASH_TOOL, { command: 'ls' })).toBeDefined();
    expect(profile(agent, 'read_file', { path: 'a' })).toBeDefined();
  });
});

describe('no profile', () => {
  const code = { codeEnvAvailable: true };
  const command = { command: 'ls' };

  it.each<[string, ProfiledAgent, string, Record<string, unknown>]>([
    ['a tool of a caller', { toolDefinitions: [{ name: 'bash_tool' }] }, 'bash_tool', command],
    [
      'a tool of an action',
      { toolDefinitions: [{ name: 'bash_tool', toolType: 'action' }] },
      'bash_tool',
      command,
    ],
    [
      'a name with two meanings',
      {
        toolDefinitions: [builtIn('bash_tool')],
        toolRegistry: new Map([['bash_tool', { name: 'bash_tool', toolType: 'mcp' }]]),
      },
      'bash_tool',
      command,
    ],
    [
      'a fixed action of a connected computer',
      { toolDefinitions: [builtIn('bash_tool')] },
      'bash_tool',
      { environmentAction: 'test' },
    ],
    [
      'a file of a connected computer',
      { ...code, toolDefinitions: files, codeExecutionContext: { environmentType: 'attached' } },
      'edit_file',
      { path: 'workspace/a.ts' },
    ],
    ['a file without a sandbox', { toolDefinitions: files }, 'read_file', { path: 'a' }],
    [
      'a file of a skill',
      { ...code, toolDefinitions: files },
      'create_file',
      { path: 'skills/pdf/SKILL.md' },
    ],
    [
      'what may be a file of a skill',
      { ...code, toolDefinitions: files, accessibleSkillIds: ['id'] },
      'read_file',
      { path: 'pdf/notes.md' },
    ],
    ['a folder', { ...code, toolDefinitions: files }, 'read_file', { path: '/mnt/data/out/' }],
    ['a tool the agent does not have', {}, 'bash_tool', command],
    ['a call that makes no sense', { toolDefinitions: files, ...code }, 'read_file', { path: 1 }],
  ])('is given for %s', (_case, agent, name, input) => {
    expect(profile(agent, name, input)).toBeUndefined();
  });

  it('is given for a call of an unknown agent', () => {
    const profiler = createToolProfiler(new Map());
    const call = { executingAgentId: 'other', toolName: 'bash_tool', toolInput: command };
    expect(profiler.pending(call)).toBeUndefined();
    expect(profiler.pending({ ...call, executingAgentId: undefined })).toBeUndefined();
  });
});

describe('the profile of a finished call', () => {
  const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,aGk=' } };
  const agent: ProfiledAgent = {
    codeEnvAvailable: true,
    toolDefinitions: [search, ...files, builtIn('bash_tool'), builtIn('web_search')],
    backgroundToolNames: [search.name],
  };

  it('has the content that the agent gets', () => {
    expect(profile(agent, search.name, { query: 'x' }, 'Found')).toEqual({
      name: 'mcp',
      input: { name: 'search', arguments: { query: 'x' } },
      result: { content: [{ type: 'text', text: 'Found' }] },
    });
    const output = [{ type: 'text', text: 'See' }, image];
    expect(profile(agent, search.name, {}, output)).toMatchObject({
      result: {
        content: [
          { type: 'text', text: 'See' },
          { type: 'image', mimeType: 'image/png', data: 'aGk=' },
        ],
      },
    });
    expect(profile(agent, 'read_file', { path: 'a.png' }, output)).toMatchObject({
      result: {
        content: [
          { type: 'text', text: 'See' },
          { type: 'binary', media_type: 'image/png', data: 'aGk=' },
        ],
      },
    });
    expect(profile(agent, 'edit_file', { path: 'a' }, 'Edited')).toMatchObject({ result: {} });
  });

  it.each<[string, string, Record<string, unknown>, unknown]>([
    ['a command, whose exit code no hook gets', 'bash_tool', { command: 'ls' }, 'a'],
    ['a search, whose sources no hook gets', 'web_search', { query: 'x' }, 'a'],
    ['work that goes on in the background', search.name, { run_in_background: true }, 'Started'],
    ['content of another kind', search.name, {}, [{ type: 'audio' }]],
    [
      'an image that is only linked',
      'read_file',
      { path: 'a.png' },
      [{ type: 'image_url', image_url: { url: 'https://x.test/a.png' } }],
    ],
  ])('is left out for %s', (_case, name, input, output) => {
    expect(profile(agent, name, input, output)).toBeUndefined();
  });
});
