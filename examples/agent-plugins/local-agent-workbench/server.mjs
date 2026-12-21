import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { tools } from './core.mjs';

const APP_URI = 'ui://local-workbench/result.html';
const RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';
const UI_EXTENSION = 'io.modelcontextprotocol/ui';
const require = createRequire(import.meta.url);

/** Inline the installed, lockfile-pinned SDK, without an external script origin.
 * Match the same self-contained SDK format used by LibreChat's MCP App fixture.
 * Fail closed on an incompatible SDK bundle rather than serving broken markup.
 */
export function buildView() {
  const sdk = readFileSync(require.resolve('@modelcontextprotocol/ext-apps/app-with-deps'), 'utf8');
  const constructor = sdk.match(/\b([A-Za-z_$][\w$]*) as App\b/)?.[1];
  const stripped = sdk.replace(/export\{[^}]+\};?\s*$/, '');
  if (!constructor || stripped === sdk) throw new Error('Unsupported MCP Apps bundle');
  const template = readFileSync(new URL('./view.html', import.meta.url), 'utf8');
  const view = readFileSync(new URL('./view.mjs', import.meta.url), 'utf8').replace(
    'export function mountWorkbench',
    'function mountWorkbench',
  );
  const script = `${stripped}\n${view}\nawait mountWorkbench(${constructor});`.replace(
    /<\/script/gi,
    '<\\/script',
  );
  return template.replace('__WORKBENCH_SCRIPT__', () => script);
}

const safeErrors = new Set([
  'PAIR_NOT_DISTINCT',
  'DUPLICATE_CRITERION',
  'INVALID_EVIDENCE',
  'MISSING_EVIDENCE',
  'REVISION_MISMATCH',
  'INVALID_TRANSITION',
  'DUPLICATE_SOURCE',
  'INPUT_LIMIT',
]);

export function createWorkbenchServer() {
  const server = new McpServer({ name: 'local-agent-workbench', version: '0.1.0' });
  let html;
  let initialized = false;
  const meta = {
    ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] } },
  };
  // Declare resource handlers before connecting, but do not expose the App until it is usable.
  const resource = server.registerResource(
    'Local workbench result',
    APP_URI,
    { mimeType: RESOURCE_MIME_TYPE, _meta: meta },
    async () => ({
      contents: [{ uri: APP_URI, mimeType: RESOURCE_MIME_TYPE, text: html, _meta: meta }],
    }),
  );
  resource.disable();
  const registeredTools = tools.map(([name, description, schema, handler]) =>
    server.registerTool(
      name,
      {
        description,
        inputSchema: schema,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      },
      async (input) => {
        try {
          const result = handler(input);
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: result,
          };
        } catch (error) {
          const code =
            error instanceof Error && safeErrors.has(error.message)
              ? error.message
              : 'WORKBENCH_INVALID_INPUT';
          return { isError: true, content: [{ type: 'text', text: code }] };
        }
      },
    ),
  );

  // LibreChat advertises the UI extension only for App-enabled sessions. Keep ordinary
  // MCP discovery/calls independent of the optional browser bundle and SDK helpers.
  server.server.oninitialized = () => {
    if (initialized) return;
    initialized = true;
    const ui = server.server.getClientCapabilities()?.extensions?.[UI_EXTENSION];
    if (!Array.isArray(ui?.mimeTypes) || !ui.mimeTypes.includes(RESOURCE_MIME_TYPE)) return;
    try {
      html = buildView();
    } catch {
      // Do not leak paths or bundle contents, and never write diagnostics to MCP stdout.
      console.error('Local workbench App unavailable; continuing with text tools.');
      return;
    }
    resource.enable();
    for (const tool of registeredTools) {
      // Preserve both the current and legacy URI metadata emitted by registerAppTool.
      tool.update({
        _meta: {
          ui: { resourceUri: APP_URI, visibility: ['model', 'app'] },
          'ui/resourceUri': APP_URI,
        },
      });
    }
  };
  return server;
}

// This file is the configured executable; tests import the factory without starting a transport.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await createWorkbenchServer().connect(new StdioServerTransport());
}
