import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AgentSecret, AgentSecretsResponse, AgentSecretTool } from 'librechat-data-provider';
import { render, renderHook, screen, waitFor } from 'test/layout-test-utils';
import { useSecretLine } from '../line';
import Choices from '../Choices';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService } };
});

jest.mock('~/hooks/AuthContext', () => ({
  ...jest.requireActual('~/hooks/AuthContext'),
  useAuthContext: () => ({ user: { id: 'me' } }),
}));

const mockSetActivePanel = jest.fn();
jest.mock('~/Providers', () => ({
  ...jest.requireActual('~/Providers'),
  useAgentPanelContext: () => ({
    agentsConfig: { capabilities: ['secrets'] },
    setActivePanel: mockSetActivePanel,
  }),
}));

const field = (name: string, title: string) => ({ name, title, required: true, sensitive: true });
const crane: AgentSecretTool = {
  tool: 'mcp_crane',
  kind: 'mcp',
  name: 'Crane Booking',
  attached: true,
  combines: true,
  fields: [field('STATION', 'Station key'), field('ACCOUNT', 'Account token')],
};
const station = { tool: 'mcp_crane', field: 'STATION' };
const secret: AgentSecret = {
  name: 'REGISTRY_TOKEN',
  hosts: [],
  uses: { coding: false, fields: [station] },
  saved: true,
  setBy: { id: 'me' },
};
const spare: AgentSecret = { ...secret, name: 'SPARE_KEY', uses: { coding: false, fields: [] } };

const response = (tool: AgentSecretTool, secrets: AgentSecret[]): AgentSecretsResponse => ({
  secrets,
  tools: [tool],
  audience: { public: false, users: 1, groups: 0, roles: 0 },
  limits: { maxPerAgent: 20, maxNoteLength: 300 },
});

let list: jest.SpyInstance;
let update: jest.SpyInstance;

beforeEach(() => {
  list = jest.spyOn(dataService, 'getAgentSecrets');
  update = jest.spyOn(dataService, 'updateAgentSecret').mockResolvedValue(secret);
});
afterEach(() => jest.restoreAllMocks());

function show(tool: AgentSecretTool, secrets: AgentSecret[], onUse?: () => void) {
  list.mockResolvedValue(response(tool, secrets));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Choices agentId="agent_1" toolKey={tool.tool} onUse={onUse} />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}
const choice = (name: string) => screen.findByRole('combobox', { name: new RegExp(`^${name}`) });

describe('the secrets in the settings of a tool', () => {
  it('say who fills each field of a server', async () => {
    show(crane, [secret, spare]);
    expect(await choice('Station key')).toHaveTextContent('REGISTRY_TOKEN');
    expect(await choice('Account token')).toHaveTextContent("Each person's own");
    expect(screen.getByText('Everyone who runs this agent uses this secret here.')).toBeVisible();
    expect(screen.getByText('People add theirs before they use this server.')).toBeVisible();
  });

  it('are chosen for a field, and taken from it', async () => {
    const onUse = jest.fn();
    const user = show(crane, [secret, spare], onUse);
    await user.click(await choice('Account token'));
    await user.click(await screen.findByRole('option', { name: 'SPARE_KEY' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0][0]).toMatchObject({
      name: 'SPARE_KEY',
      uses: { fields: [{ tool: 'mcp_crane', field: 'ACCOUNT' }] },
    });
    expect(onUse).toHaveBeenCalled();
    await waitFor(async () => expect(await choice('Station key')).toBeEnabled());
    await user.click(await choice('Station key'));
    await user.click(await screen.findByRole('option', { name: "Each person's own" }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1][0]).toMatchObject({ name: 'REGISTRY_TOKEN', uses: { fields: [] } });
  });

  it('are all needed where the values of people cannot be used beside them', async () => {
    show({ ...crane, combines: false }, [secret]);
    expect(await choice('Account token')).toHaveTextContent('No secret');
    expect(screen.getByText(/^Choose a secret here too/)).toBeVisible();
  });

  it.each([
    ['another', crane],
    ['nothing', { ...crane, fields: [], blocked: 'no_key' as const }],
  ])('are taken from a field once the server asks for %s', async (_name, tool) => {
    const old = { tool: 'mcp_crane', field: 'OLD_KEY' };
    const user = show(tool, [{ ...secret, uses: { coding: false, fields: [old] } }]);
    await user.click(await screen.findByRole('button', { name: 'Switch off OLD_KEY' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0][0]).toMatchObject({ name: 'REGISTRY_TOKEN', uses: { fields: [] } });
  });

  it('are none for a server that signs people in', async () => {
    show({ ...crane, fields: [], blocked: 'signs_in' }, [secret]);
    expect(await screen.findByText(/^Each person signs in to this server/)).toBeVisible();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('are offered for a tool that the agent does not have yet', async () => {
    list.mockImplementation(async (_agentId: string, tool?: string) =>
      tool == null ? { ...response(crane, [secret]), tools: [] } : response(crane, [secret]),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Choices agentId="agent_1" toolKey="mcp_crane" />
      </QueryClientProvider>,
    );
    expect(await choice('Station key')).toBeInTheDocument();
    expect(list).toHaveBeenLastCalledWith('agent_1', 'mcp_crane');
  });
});

describe('the line of a tool in the list', () => {
  const line = (tool: AgentSecretTool, secrets: AgentSecret[]) =>
    renderHook(() => useSecretLine(response(tool, secrets))).result.current(tool.tool);
  const single = { ...crane, fields: [crane.fields[0]] };

  it('names the secret, or how many keys are set', () => {
    expect(line(single, [secret])).toEqual({ text: 'REGISTRY_TOKEN' });
    expect(line(crane, [secret])).toEqual({ alert: false, text: '1 of 2 keys set' });
    expect(line(crane, [spare])).toEqual({});
    expect(line({ ...crane, fields: [] }, [spare])).toBeUndefined();
  });

  it('says what keeps the tool from running', () => {
    expect(line({ ...crane, combines: false }, [secret])?.alert).toBe(true);
    expect(line(single, [{ ...secret, saved: false }])).toEqual({
      alert: true,
      text: 'REGISTRY_TOKEN needs a value',
    });
    const changed = {
      ...secret,
      uses: { coding: false, fields: [{ ...station, changed: true as const }] },
    };
    expect(line(single, [changed])).toEqual({ alert: true, text: 'The server changed' });
    const old = { ...secret, uses: { coding: false, fields: [{ ...station, field: 'OLD_KEY' }] } };
    expect(line(single, [old])).toEqual({ alert: true, text: 'Check its secrets' });
  });
});
