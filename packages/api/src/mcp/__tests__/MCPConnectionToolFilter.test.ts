import type { MCPOptions } from 'librechat-data-provider';
import { serveTools } from './helpers/serveTools';
import { MCPConnection } from '~/mcp/connection';
import { mcpConfig } from '~/mcp/mcpConfig';

jest.mock('@librechat/data-schemas', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('~/auth', () => ({
  createSSRFSafeUndiciConnect: jest.fn(() => undefined),
  isOAuthUrlAllowed: jest.fn(() => false),
  isSSRFTarget: jest.fn(() => false),
  resolveHostnameSSRF: jest.fn(async () => false),
}));

jest.mock('~/mcp/mcpConfig', () => ({
  mcpConfig: {
    TOOLS_LIST_MAX_PAGES: 50,
    TOOLS_LIST_MAX_TOOLS: 1000,
    TOOLS_LIST_MAX_BYTES: 5 * 1024 * 1024,
    TOOLS_LIST_TIMEOUT_MS: 30000,
    CONNECTION_CHECK_TTL: 0,
  },
}));

const SERVER_TOOLS = [
  { name: 'searchJira', description: '', inputSchema: { type: 'object' } },
  { name: 'createJiraIssue', description: '', inputSchema: { type: 'object' } },
  { name: 'lookupJiraAccountId', description: '', inputSchema: { type: 'object' } },
  { name: 'searchConfluence', description: '', inputSchema: { type: 'object' } },
];

function createConnection(toolFilter?: MCPOptions['toolFilter']): MCPConnection {
  const serverConfig = {
    type: 'streamable-http',
    url: 'http://127.0.0.1:9/',
    toolFilter,
  } as MCPOptions;
  const conn = new MCPConnection({
    serverName: 'atlassian',
    serverConfig,
    useSSRFProtection: false,
  });
  serveTools(conn, jest.fn().mockResolvedValue({ tools: SERVER_TOOLS }));
  return conn;
}

describe('MCPConnection.fetchTools toolFilter', () => {
  const toolNames = (tools: Array<{ name: string }>) => tools.map((t) => t.name).sort();

  beforeEach(() => {
    mcpConfig.TOOLS_LIST_MAX_PAGES = 50;
    mcpConfig.TOOLS_LIST_MAX_TOOLS = 1000;
    mcpConfig.TOOLS_LIST_MAX_BYTES = 5 * 1024 * 1024;
  });

  it('returns all tools when no filter is configured', async () => {
    const conn = createConnection();
    const tools = await conn.fetchTools();
    expect(toolNames(tools)).toEqual([
      'createJiraIssue',
      'lookupJiraAccountId',
      'searchConfluence',
      'searchJira',
    ]);
  });

  it('keeps only tools matching the include allowlist', async () => {
    const conn = createConnection({ include: [{ regex: '.*Jira.*' }] });
    const tools = await conn.fetchTools();
    expect(toolNames(tools)).toEqual(['createJiraIssue', 'lookupJiraAccountId', 'searchJira']);
  });

  it('applies exclude after include', async () => {
    const conn = createConnection({
      include: [{ regex: '.*Jira.*' }],
      exclude: ['lookupJiraAccountId'],
    });
    const tools = await conn.fetchTools();
    expect(toolNames(tools)).toEqual(['createJiraIssue', 'searchJira']);
  });

  it('filters across paginated tools/list without letting excluded tools exhaust TOOLS_LIST_MAX_TOOLS', async () => {
    mcpConfig.TOOLS_LIST_MAX_TOOLS = 2;
    const conn = createConnection({ include: ['searchConfluence', 'searchJira'] });
    const listTools = jest
      .fn()
      .mockResolvedValueOnce({
        tools: [
          { name: 'createJiraIssue', description: '', inputSchema: { type: 'object' } },
          { name: 'lookupJiraAccountId', description: '', inputSchema: { type: 'object' } },
          { name: 'searchJira', description: '', inputSchema: { type: 'object' } },
        ],
        nextCursor: 'page-2',
      })
      .mockResolvedValueOnce({
        tools: [{ name: 'searchConfluence', description: '', inputSchema: { type: 'object' } }],
      });

    serveTools(conn, listTools);

    const snapshot = await conn.fetchOrderedToolsSnapshot();

    expect(snapshot.complete).toBe(true);
    expect(toolNames(snapshot.tools)).toEqual(['searchConfluence', 'searchJira']);
    expect(listTools).toHaveBeenCalledTimes(2);
  });
});
