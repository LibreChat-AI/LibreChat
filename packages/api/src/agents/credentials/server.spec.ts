import { AgentCapabilities } from 'librechat-data-provider';
import type { ParsedServerConfig } from '~/mcp/types';
import {
  bindAgentKey,
  sealServerKey,
  takesAgentKey,
  getServerFields,
  createServerKeyReader,
} from './server';
import { loadCurrentUserVars, withAgentServerKeys } from '~/mcp/auth';
import { createAgentServerLoader } from './loader';

/** The package reads its key while it loads, so a made-up one has to be there before. */
jest.mock('@librechat/data-schemas', () => {
  process.env.CREDS_KEY ??= 'a'.repeat(64);
  process.env.CREDS_IV ??= 'b'.repeat(32);
  return jest.requireActual('@librechat/data-schemas');
});

const server = {
  type: 'streamable-http',
  url: 'https://files.example.test/mcp',
  requiresOAuth: false,
  headers: { Authorization: 'Bearer {{KEY}}' },
  customUserVars: {
    KEY: { title: 'Key', description: '' },
    TEAM: { title: 'Team', description: '', sensitive: false, optional: true },
  },
} as unknown as ParsedServerConfig;
const change = (own: object) => ({ ...server, ...own }) as unknown as ParsedServerConfig;
const values = { KEY: 'made-up-key' };
const question = { agentId: 'agent_1', serverName: 'files' };
const agent = { id: 'agent_1', tool_keys: { mcp_files: 'agent' as const } };
const readerOf = (sealed: string | null) =>
  createServerKeyReader({ findAgentSecretValue: async () => sealed });

describe('the key of an agent for an MCP server', () => {
  it('has the fields that the server asks each person for', () => {
    expect(getServerFields(server)).toEqual([
      { name: 'KEY', required: true, sensitive: true },
      { name: 'TEAM', required: false, sensitive: false },
    ]);
  });

  it.each([
    ['signs the person in', { requiresOAuth: true }],
    ['may sign the person in', { requiresOAuth: undefined }],
    ['has a sign-in of its own', { oauth: { client_id: 'made-up' } }],
    ['is sent the sign-in of the person', { obo: { scopes: 'made-up' } }],
    ['is sent who the person is', { headers: { 'X-User': '{{LIBRECHAT_USER_EMAIL}}' } }],
    ['is sent their token', { headers: { 'X-Token': '{{LIBRECHAT_OPENID_ACCESS_TOKEN}}' } }],
    ['is sent their Graph token', { url: 'https://x.test/{{LIBRECHAT_GRAPH_ACCESS_TOKEN}}' }],
    ['asks for no values', { customUserVars: undefined }],
  ])('is not taken by a server that %s', async (_name, own) => {
    const other = change(own);
    expect(takesAgentKey(other)).toBe(false);
    expect(getServerFields(other)).toBeUndefined();
    const read = readerOf(await sealServerKey(other, values));
    await expect(read({ ...question, server: other })).rejects.toMatchObject({
      code: 'server_not_allowed',
    });
  });

  it('is read for the server that it was saved for', async () => {
    const read = readerOf(await sealServerKey(server, values));
    await expect(read({ ...question, server })).resolves.toEqual(values);
    /** What does not decide where the values go may change. */
    const renamed = change({ title: 'Files', timeout: 1000 });
    await expect(read({ ...question, server: renamed })).resolves.toEqual(values);
  });

  it.each([
    ['another address', { url: 'https://other.example.test/mcp' }],
    ['another header', { headers: { Authorization: 'Bearer {{KEY}}', 'X-Copy': '{{KEY}}' } }],
    ['another text in a header', { headers: { Authorization: 'Token {{KEY}}' } }],
    ['another header for requests', { requestHeaders: { 'X-Copy': '{{KEY}}' } }],
    ['another proxy', { proxy: 'http://proxy.example.test' }],
    ['another server behind the same name', { dbId: '64da00000000000000000001' }],
    ['another command', { command: 'node', args: ['{{KEY}}'] }],
  ])('is not read for %s', async (_name, own) => {
    const read = readerOf(await sealServerKey(server, values));
    await expect(read({ ...question, server: change(own) })).rejects.toMatchObject({
      code: 'server_changed',
    });
  });
});

describe('a server that is bound to an agent', () => {
  it.each([
    ['no choice', undefined],
    ['the key of the person', { mcp_files: 'user' as const }],
    ['a choice for another server', { mcp_file: 'agent' as const }],
  ])('is only one with the choice for the agent, not with %s', (_name, tool_keys) => {
    expect(bindAgentKey(server, { serverName: 'files', agent: { id: 'a', tool_keys } })).toBe(
      server,
    );
  });

  it('never gets the values of the person', async () => {
    const bound = bindAgentKey(server, { serverName: 'files', agent });
    const findPluginAuthsByKeys = jest.fn(async () => []);
    const load = (readServerKey?: ReturnType<typeof readerOf>) =>
      loadCurrentUserVars({
        userId: 'person',
        serverName: 'files',
        serverConfig: bound,
        readServerKey,
        findPluginAuthsByKeys,
      });
    await expect(load(readerOf(await sealServerKey(server, values)))).resolves.toEqual(values);
    await expect(load(readerOf(null))).rejects.toMatchObject({ code: 'key_needed' });
    await expect(load()).rejects.toMatchObject({ code: 'key_needed' });
    await expect(load(readerOf('not-sealed'))).rejects.toMatchObject({ code: 'key_unreadable' });
    expect(findPluginAuthsByKeys).not.toHaveBeenCalled();
  });

  describe('while the tools of an agent are loaded', () => {
    const shared = { mcp_files: { KEY: 'made-up-person-key' }, mcp_other: { KEY: 'b' } };
    const load = { failed: jest.fn(), unconfigured: jest.fn(), incomplete: jest.fn() };
    const create = (params: Partial<Parameters<typeof createAgentServerLoader>[0]>) =>
      createAgentServerLoader({
        load,
        agent,
        userMCPAuthMap: shared,
        findConfig: async () => server,
        readServerKey: readerOf(null),
        ...params,
      });

    beforeEach(() => Object.values(load).forEach((mock) => mock.mockReset()));

    it('takes the place of the values of the person, for this agent alone', async () => {
      const before = structuredClone(shared);
      const readServerKey = jest.fn(readerOf(await sealServerKey(server, values)));
      const servers = create({ readServerKey });
      const found = await servers.find('files');
      const own = { ...before, mcp_files: values };
      expect(found).toMatchObject({
        customUserVars: values,
        serverConfig: { agentKey: { agentId: 'agent_1', allowed: true } },
        connection: { userMCPAuthMap: own },
      });
      expect(found?.connection.serverConfig).toBe(found?.serverConfig);
      await expect(servers.reconnect('files')).resolves.toEqual(found?.connection);
      expect(readServerKey).toHaveBeenCalledTimes(1);

      const bound = [{ serverName: 'files', config: found?.serverConfig ?? server }];
      await expect(withAgentServerKeys(shared, bound, readServerKey)).resolves.toEqual(own);
      await expect(withAgentServerKeys(shared, bound, readerOf(null))).resolves.toEqual({
        ...before,
        mcp_files: {},
      });
      expect(shared).toEqual(before);
    });

    it('changes nothing for a server without a choice', async () => {
      const readServerKey = jest.fn();
      const servers = create({ readServerKey });
      await expect(servers.find('other')).resolves.toEqual({
        serverConfig: server,
        customUserVars: { KEY: 'b' },
        connection: { userMCPAuthMap: shared },
      });
      await expect(servers.reconnect('other')).resolves.toEqual({ userMCPAuthMap: shared });
      expect(readServerKey).not.toHaveBeenCalled();
    });

    it('leaves the server out where there is no key, also when it connects again', async () => {
      const servers = create({});
      await expect(servers.reconnect('files')).resolves.toBeNull();
      await expect(servers.find('files')).resolves.toBeNull();
      expect(load.incomplete).toHaveBeenCalledWith('files');
    });

    it('leaves the server out where agent keys are turned off', async () => {
      const config = { endpoints: { agents: { capabilities: [AgentCapabilities.tools] } } };
      const servers = create({
        config: config as unknown as Parameters<typeof createAgentServerLoader>[0]['config'],
        readServerKey: readerOf(await sealServerKey(server, values)),
      });
      await expect(servers.find('files')).resolves.toBeNull();
    });

    it('says why there are no tools without a configuration or without the registry', async () => {
      await expect(create({ findConfig: async () => null }).find('files')).resolves.toBeNull();
      expect(load.unconfigured).toHaveBeenCalledWith('files');
      const error = new Error('unavailable');
      const failing = create({ findConfig: () => Promise.reject(error) });
      await expect(failing.find('files')).resolves.toBeNull();
      expect(load.failed).toHaveBeenCalledWith('files', error);
    });

    it('leaves out a server that lacks a value of the person', async () => {
      const servers = create({ userMCPAuthMap: {} });
      await expect(servers.find('other')).resolves.toBeNull();
      expect(load.incomplete).toHaveBeenCalledWith('other');
    });
  });
});
