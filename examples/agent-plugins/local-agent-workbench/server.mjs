import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { tools } from './core.mjs';

const APP_URI = 'ui://local-workbench/result.html';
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
  const html = buildView();
  const meta = {
    ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] } },
  };
  registerAppResource(server, 'Local workbench result', APP_URI, { _meta: meta }, async () => ({
    contents: [{ uri: APP_URI, mimeType: RESOURCE_MIME_TYPE, text: html, _meta: meta }],
  }));
  for (const [name, description, schema, handler] of tools) {
    registerAppTool(
      server,
      name,
      {
        description,
        inputSchema: schema,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        _meta: { ui: { resourceUri: APP_URI, visibility: ['model', 'app'] } },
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
    );
  }
  return server;
}

// This file is the configured executable; tests import the factory without starting a transport.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await createWorkbenchServer().connect(new StdioServerTransport());
}
