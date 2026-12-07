import { Constants, Permissions, PermissionTypes } from 'librechat-data-provider';
import type { IRole, IUser } from '@librechat/data-schemas';
import { createEphemeralRunAccess, toEphemeralRequest, toEphemeralRun } from './ephemeral';
import { publishEphemeralMCPServers } from './toggles';

const USER_ID = '507f191e810c19729de860ea';

describe('toEphemeralRun', () => {
  it('freezes the parsed settings, spec and requested toggles of a model-only request', () => {
    const ephemeralAgent = { web_search: true, mcp: ['docs'] };
    /** A loader publishes the servers it resolved over the request's selection. */
    publishEphemeralMCPServers(ephemeralAgent, ['docs', 'spec-pinned']);

    const run = toEphemeralRun({
      ephemeralAgent,
      endpointOption: {
        endpoint: 'openAI',
        spec: 'fast',
        model_parameters: {
          model: 'gpt-5',
          temperature: 0.2,
          promptPrefix: 'Be terse.',
          conversationId: 'conversation-1',
          parentMessageId: 'parent-1',
          agent_id: 'agent_other',
          codeApprovalMode: 'fullAccess',
        },
      },
    });

    expect(run).toEqual({
      endpoint: 'openAI',
      spec: 'fast',
      settings: { model: 'gpt-5', temperature: 0.2, promptPrefix: 'Be terse.' },
      ephemeralAgent: { web_search: true, mcp: ['docs'] },
    });
    expect(toEphemeralRequest(run!)).toEqual({
      endpoint: 'openAI',
      body: {
        model: 'gpt-5',
        temperature: 0.2,
        promptPrefix: 'Be terse.',
        spec: 'fast',
        ephemeralAgent: { web_search: true, mcp: ['docs'] },
      },
    });
  });

  it.each(['agents', 'assistants', 'azureAssistants', ''])(
    'records nothing for the %s endpoint',
    (endpoint) => {
      expect(
        toEphemeralRun({ endpointOption: { endpoint, model_parameters: {} } }),
      ).toBeUndefined();
    },
  );
});

describe('createEphemeralRunAccess', () => {
  const run = (ephemeralAgent: Record<string, unknown>) => ({
    endpoint: 'openAI',
    settings: { model: 'gpt-5' },
    ephemeralAgent,
  });
  const access = ({
    webSearch = true,
    servers = ['docs'],
    user = { _id: USER_ID, id: USER_ID, role: 'USER' } as unknown as IUser | null,
  }: { webSearch?: boolean; servers?: string[]; user?: IUser | null } = {}) => {
    const getAccessibleMCPServers = jest.fn(async () =>
      Object.fromEntries(servers.map((name) => [name, {}])),
    );
    const check = createEphemeralRunAccess({
      getUserById: async () => user,
      getRoleByName: async () =>
        ({
          name: 'USER',
          permissions: { [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: webSearch } },
        }) as unknown as IRole,
      getAccessibleMCPServers,
    });
    return { check, getAccessibleMCPServers };
  };

  it('allows a run whose tools and servers the user still has', async () => {
    const { check, getAccessibleMCPServers } = access();

    await expect(check(USER_ID, run({ web_search: true, mcp: ['docs'] }))).resolves.toBe(true);
    expect(getAccessibleMCPServers).toHaveBeenCalledWith(USER_ID, 'USER');
  });

  it("refuses a run whose tool the user's role no longer grants", async () => {
    const { check } = access({ webSearch: false });

    await expect(check(USER_ID, run({ web_search: true }))).resolves.toBe(false);
  });

  it('refuses a run whose MCP server the user can no longer reach', async () => {
    const { check } = access({ servers: [] });

    await expect(check(USER_ID, run({ mcp: ['docs'] }))).resolves.toBe(false);
  });

  it('reads no servers for a run that cleared its selection', async () => {
    const { check, getAccessibleMCPServers } = access({ servers: [] });

    await expect(check(USER_ID, run({ mcp: [Constants.mcp_clear] }))).resolves.toBe(true);
    expect(getAccessibleMCPServers).not.toHaveBeenCalled();
  });

  it('refuses a user that no longer exists', async () => {
    const { check } = access({ user: null });

    await expect(check(USER_ID, run({}))).resolves.toBe(false);
  });
});
