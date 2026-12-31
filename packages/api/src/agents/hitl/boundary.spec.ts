import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

/**
 * Every place that makes a tool run, with what applies the rules for tools before it: the approval
 * policy, the hooks beside it and those of plugins. A new place fails here until it is listed, so
 * whoever adds one has to say which check covers it.
 *
 * - `run`: only tools of a run get there, and the run asks the rules before each call.
 * - `check`: no run is there; what asks instead is in `CHECKS`.
 * - `host`: LibreChat's own step, which neither a model nor a third party words.
 * - `other`: passes a call on to a listed place.
 */
type Cover = 'run' | 'check' | 'host' | 'other';

const ROOT = resolve(__dirname, '../../../../..');
const SOURCES = ['packages/api/src', 'packages/channel-gateway/src', 'api/server', 'api/app'];

const PLACES: { what: string; call: RegExp; files: Record<string, [number, Cover]> }[] = [
  {
    what: 'runs a loaded tool',
    call: /\b(?:tool|target|legacyAskTool)\.invoke(?:\(| as \()/g,
    files: {
      'packages/api/src/agents/handlers.ts': [2, 'run'],
      'packages/api/src/agents/ptc.ts': [1, 'run'],
      'packages/api/src/agents/hitl/askUserQuestionTool.ts': [1, 'run'],
      'api/server/controllers/tools.js': [1, 'check'],
    },
  },
  {
    what: 'sends a call to an MCP server',
    call: /\bmethod: 'tools\/call'/g,
    files: { 'packages/api/src/mcp/MCPManager.ts': [3, 'other'] },
  },
  {
    what: 'has the MCP manager send one',
    call: /\b(?:manager|mcpManager)\.(?:callTool|appToolCall|withServer)\(|\bcallAppTool\(manager/g,
    files: {
      'packages/api/src/mcp/agent.ts': [1, 'run'],
      'packages/api/src/mcp/apps.ts': [1, 'other'],
      'packages/api/src/mcp/apps/controller.ts': [1, 'check'],
      'packages/api/src/exhibit/live/servers.ts': [1, 'check'],
    },
  },
  {
    what: 'works on a connected computer',
    call: /(?<!function )\bexecuteWorkspaceTool\(/g,
    files: {
      'packages/api/src/code/attachments.ts': [3, 'host'],
      'packages/api/src/code/instructions.ts': [1, 'host'],
      'packages/api/src/code/command.ts': [1, 'run'],
      'packages/api/src/code/fetch.ts': [1, 'run'],
      'packages/api/src/code/worktree-tools.ts': [1, 'run'],
      'api/server/services/Files/Code/process.js': [6, 'run'],
    },
  },
  {
    what: 'makes a tool of an action',
    call: /(?<!function )\bcreateActionTool\(/g,
    files: { 'api/server/services/ToolService.js': [2, 'run'] },
  },
  {
    what: 'builds a run, which asks the rules',
    call: /\bRun\.create\(|\bcreateRemoteSdkRun\(/g,
    files: {
      'packages/api/src/agents/run.ts': [1, 'run'],
      'packages/api/src/agents/sdk.ts': [1, 'run'],
      'packages/api/src/agents/memory.ts': [1, 'run'],
      'packages/api/src/agents/a2a/run.ts': [1, 'run'],
    },
  },
];

/** Where a place outside of a run asks the rules, and how. */
const CHECKS: Record<string, [string, RegExp]> = {
  'api/server/controllers/tools.js': [
    'api/server/routes/agents/tools.js',
    /strictConfigMiddleware,\s+filterToolArguments,\s+checkDirectCall,\s+callTool,/,
  ],
  'packages/api/src/mcp/apps/controller.ts': [
    'packages/api/src/mcp/apps/controller.ts',
    /\.checkTool\(/,
  ],
  'packages/api/src/exhibit/live/servers.ts': [
    'packages/api/src/exhibit/live/service.ts',
    /\bapproveTool\(/,
  ],
};

const SKIPPED = /\.(?:spec|test|helper)\.|[\\/](?:__tests__|__mocks__|node_modules|dist)[\\/]/;
const sources = new Map(
  SOURCES.flatMap((folder) =>
    readdirSync(join(ROOT, folder), { recursive: true, encoding: 'utf8' })
      .map((name) => join(ROOT, folder, name))
      .filter((file) => /\.[jt]s$/.test(file) && !SKIPPED.test(file))
      .map((file) => [
        relative(ROOT, file).split(sep).join('/'),
        readFileSync(file, 'utf8').replace(/^\s*(?:\*|\/\/|\/\*).*$/gm, ''),
      ]),
  ),
);

const count = (call: RegExp): Record<string, number> => {
  const found: Record<string, number> = {};
  for (const [file, source] of sources) {
    const { length } = source.match(call) ?? [];
    if (length) found[file] = length;
  }
  return found;
};

describe('the places that make a tool run', () => {
  it.each(PLACES)('are listed where one $what', ({ call, files }) => {
    const listed = Object.entries(files).map(([file, [times]]) => [file, times]);
    expect(count(call)).toEqual(Object.fromEntries(listed));
  });

  it('ask the rules themselves where no run does it for them', () => {
    const checked = PLACES.flatMap(({ files }) =>
      Object.entries(files).flatMap(([file, [, cover]]) => (cover === 'check' ? [file] : [])),
    );
    expect(checked.sort()).toEqual(Object.keys(CHECKS).sort());
    const silent = Object.values(CHECKS).filter(
      ([file, asks]) => !asks.test(sources.get(file) ?? ''),
    );
    expect(silent).toEqual([]);
  });
});
