import {
  Tools,
  Constants,
  Permissions,
  EModelEndpoint,
  PermissionTypes,
  parseCompactConvo,
} from 'librechat-data-provider';
import type { IRole, IUser } from '@librechat/data-schemas';
import type { TModelSpec } from 'librechat-data-provider';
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
      tools: [Tools.web_search],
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

  /** Turns already queued are replayed as chat requests, and the chat route refuses an `origin`. */
  it.each([
    [EModelEndpoint.openAI, EModelEndpoint.openAI],
    [EModelEndpoint.azureOpenAI, EModelEndpoint.azureOpenAI],
    [EModelEndpoint.google, EModelEndpoint.google],
    [EModelEndpoint.anthropic, EModelEndpoint.anthropic],
    [EModelEndpoint.bedrock, EModelEndpoint.bedrock],
    ['my-endpoint', EModelEndpoint.custom],
  ])('never replays an origin a %s request named', (endpoint, schema) => {
    const conversation = { model: 'model-1', origin: { kind: 'schedule' } };
    const parameters = parseCompactConvo({ endpoint: schema, conversation });
    const run = toEphemeralRun({
      endpointOption: { endpoint, endpointType: schema, model_parameters: { ...parameters } },
    });

    expect(run?.settings).toHaveProperty('model', 'model-1');
    expect(toEphemeralRequest(run!).body).not.toHaveProperty('origin');
  });

  it("records the tools a model spec turns on by default, as the run's loader does", () => {
    const modelSpecs = {
      list: [
        {
          name: 'researcher',
          label: 'Researcher',
          preset: { endpoint: 'openAI', model: 'gpt-5' },
          webSearch: true,
          executeCode: true,
        } as TModelSpec,
      ],
    };

    const run = toEphemeralRun(
      {
        ephemeralAgent: { execute_code: false },
        endpointOption: { endpoint: 'openAI', spec: 'researcher', model_parameters: {} },
      },
      modelSpecs,
    );

    /** The spec's default stands where the request is silent; its toggle decides the rest. */
    expect(run?.tools).toEqual([Tools.web_search]);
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
  const run = (ephemeralAgent: Record<string, unknown>, tools: string[] = []) => ({
    endpoint: 'openAI',
    settings: { model: 'gpt-5' },
    ephemeralAgent,
    tools,
  });
  const access = ({
    webSearch = true,
    servers = ['docs'],
    user = { _id: USER_ID, id: USER_ID, role: 'USER' } as unknown as IUser | null,
    roleError,
    bound = true,
  }: {
    webSearch?: boolean;
    servers?: string[];
    user?: IUser | null;
    roleError?: Error;
    bound?: boolean;
  } = {}) => {
    const getAccessibleMCPServers = jest.fn(async () =>
      Object.fromEntries(servers.map((name) => [name, {}])),
    );
    const handle = createEphemeralRunAccess({
      getUserById: async () => user,
      getRoleByName: async () => {
        if (roleError != null) {
          throw roleError;
        }
        return {
          name: 'USER',
          permissions: { [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: webSearch } },
        } as unknown as IRole;
      },
    });
    if (bound) {
      handle.bind(getAccessibleMCPServers);
    }
    return { check: handle.authorize, getAccessibleMCPServers };
  };

  it('allows a run whose tools and servers the user still has', async () => {
    const { check, getAccessibleMCPServers } = access();

    await expect(
      check(USER_ID, run({ web_search: true, mcp: ['docs'] }, [Tools.web_search])),
    ).resolves.toBe('allowed');
    expect(getAccessibleMCPServers).toHaveBeenCalledWith(USER_ID, 'USER');
  });

  it("refuses a run whose tool the user's role no longer grants", async () => {
    const { check } = access({ webSearch: false });

    await expect(check(USER_ID, run({ web_search: true }, [Tools.web_search]))).resolves.toBe(
      'denied',
    );
  });

  it('checks a tool a model spec turned on, though no toggle requested it', async () => {
    const { check } = access({ webSearch: false });

    await expect(check(USER_ID, run({}, [Tools.web_search]))).resolves.toBe('denied');
  });

  it('throws when the role cannot be read, so admission retries instead of failing', async () => {
    const { check } = access({ roleError: new Error('role store unavailable') });

    await expect(check(USER_ID, run({}, [Tools.web_search]))).rejects.toThrow(
      'role store unavailable',
    );
  });

  it('refuses a run whose MCP server the user can no longer reach', async () => {
    const { check } = access({ servers: [] });

    await expect(check(USER_ID, run({ mcp: ['docs'] }))).resolves.toBe('unreachable');
  });

  it('throws for a run with servers until the MCP lookup is bound', async () => {
    const { check } = access({ bound: false });

    await expect(check(USER_ID, run({ mcp: ['docs'] }))).rejects.toThrow();
    await expect(check(USER_ID, run({}))).resolves.toBe('allowed');
  });

  it('reads no servers for a run that cleared its selection', async () => {
    const { check, getAccessibleMCPServers } = access({ servers: [] });

    await expect(check(USER_ID, run({ mcp: [Constants.mcp_clear] }))).resolves.toBe('allowed');
    expect(getAccessibleMCPServers).not.toHaveBeenCalled();
  });

  it('refuses a user that no longer exists', async () => {
    const { check } = access({ user: null });

    await expect(check(USER_ID, run({}))).resolves.toBe('denied');
  });
});
