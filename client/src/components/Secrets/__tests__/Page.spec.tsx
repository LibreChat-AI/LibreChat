import { AxiosError, AxiosHeaders } from 'axios';
import userEvent from '@testing-library/user-event';
import { AgentSecretError, dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AgentSecret, AgentSecretsResponse, AgentSecretTool } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import { render as renderInApp, screen, waitFor, within } from 'test/layout-test-utils';
import Page from '../Page';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService } };
});

jest.mock('~/hooks/AuthContext', () => ({
  ...jest.requireActual('~/hooks/AuthContext'),
  useAuthContext: () => ({ user: { id: 'me' } }),
}));

/** Each view starts with nothing loaded. */
const render = (ui: ReactElement) =>
  renderInApp(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

const secret: AgentSecret = {
  name: 'SHOP_TOKEN',
  hosts: ['api.example.com'],
  uses: { coding: true },
  saved: true,
  setAt: '2026-12-03T10:00:00.000Z',
  setBy: { id: 'me', name: 'Made-up Editor' },
};
const byOther: AgentSecret = { ...secret, setBy: { id: 'other', name: 'Mira Solberg' } };

let list: jest.SpyInstance;
let create: jest.SpyInstance;
let update: jest.SpyInstance;
let remove: jest.SpyInstance;

function show(secrets: AgentSecret[], rest: Partial<AgentSecretsResponse> = {}) {
  list.mockResolvedValue({
    secrets,
    tools: [],
    audience: { public: false, users: 12, groups: 2, roles: 0 },
    limits: { maxPerAgent: 3, maxNoteLength: 300 },
    ...rest,
  });
  render(<Page agentId="agent_1" />);
  return userEvent.setup();
}

const card = async (name = 'SHOP_TOKEN') => {
  const text = await screen.findByText(name);
  return within(text.closest('li')!);
};

beforeEach(() => {
  list = jest.spyOn(dataService, 'getAgentSecrets');
  create = jest.spyOn(dataService, 'createAgentSecret').mockResolvedValue(secret);
  update = jest.spyOn(dataService, 'updateAgentSecret').mockResolvedValue(secret);
  remove = jest.spyOn(dataService, 'deleteAgentSecret').mockResolvedValue(undefined);
});

afterEach(() => jest.restoreAllMocks());

describe('the secrets of an agent', () => {
  it('says that there are none', async () => {
    show([]);
    expect(await screen.findByText('No secrets yet')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Secrets' })).toHaveFocus();
  });

  it('offers another try where the list did not load', async () => {
    list.mockRejectedValue(
      new AxiosError('refused', undefined, undefined, undefined, {
        data: {},
        status: 404,
        statusText: '',
        headers: {},
        config: { headers: new AxiosHeaders() },
      }),
    );
    render(<Page agentId="agent_1" />);
    expect(await screen.findByText('The secrets could not be loaded')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add secret' })).toBeDisabled();
  });

  it('names who runs the agent, and its hosts', async () => {
    show([secret]);
    expect((await card()).getByText('Sent only to api.example.com')).toBeInTheDocument();
    expect(screen.getByText(/^12 people and 2 groups can run this agent/)).toBeInTheDocument();
  });

  it('adds a secret, with a host taken from a pasted address', async () => {
    const user = show([]);
    await screen.findByText('No secrets yet');
    await user.click(screen.getByRole('button', { name: 'Add secret' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.type(dialog.getByLabelText('Name'), 'shop token');
    await user.type(dialog.getByLabelText('Value'), 'made-up-value');
    await user.type(dialog.getByLabelText('Allowed hosts'), 'https://api.example.com/v1');
    await user.type(dialog.getByLabelText('Note (optional)'), 'Read access is enough');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(create).toHaveBeenCalledWith({
      agentId: 'agent_1',
      name: 'SHOP_TOKEN',
      value: 'made-up-value',
      hosts: ['api.example.com'],
      uses: { coding: true },
      note: 'Read access is enough',
    });
  });

  it('asks for a host while coding tools are on', async () => {
    const user = show([]);
    await screen.findByText('No secrets yet');
    await user.click(screen.getByRole('button', { name: 'Add secret' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.type(dialog.getByLabelText('Name'), 'SHOP_TOKEN');
    await user.type(dialog.getByLabelText('Value'), 'made-up-value');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    expect(dialog.getByText(/^Add a host, or turn off Run code/)).toBeInTheDocument();
    expect(dialog.getByLabelText('Allowed hosts')).toHaveFocus();
    expect(create).not.toHaveBeenCalled();

    await user.type(dialog.getByLabelText('Allowed hosts'), '*.example.com');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    expect(dialog.getByText(/^Enter a host name such as/)).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();

    await user.clear(dialog.getByLabelText('Allowed hosts'));
    await user.click(dialog.getByRole('switch', { name: 'Run code' }));
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0]).toMatchObject({ hosts: [], uses: { coding: false } });
  });

  it('shows what the server refused at its field', async () => {
    create.mockRejectedValue(new AgentSecretError('name_taken'));
    const user = show([]);
    await screen.findByText('No secrets yet');
    await user.click(screen.getByRole('button', { name: 'Add secret' }));
    const dialog = within(screen.getByRole('dialog'));
    await user.type(dialog.getByLabelText('Name'), 'SHOP_TOKEN');
    await user.type(dialog.getByLabelText('Value'), 'made-up-value');
    await user.type(dialog.getByLabelText('Allowed hosts'), 'api.example.com{Enter}');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    expect(
      await dialog.findByText('This agent already has a secret with this name.'),
    ).toBeInTheDocument();
    await waitFor(() => expect(dialog.getByLabelText('Name')).toHaveFocus());
    expect(dialog.getByLabelText('Value')).toHaveValue('made-up-value');
  });

  it('starts in the name of a new secret, and in no field of a saved one', async () => {
    const user = show([secret]);
    await screen.findByText('SHOP_TOKEN');
    await user.click(screen.getByRole('button', { name: 'Add secret' }));
    expect(within(screen.getByRole('dialog')).getByLabelText('Name')).toHaveFocus();
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Edit SHOP_TOKEN' }));
    expect(screen.getByRole('dialog')).toHaveFocus();
  });

  it('keeps the saved value while its hosts change', async () => {
    const user = show([secret]);
    await user.click((await card()).getByRole('button', { name: 'Edit SHOP_TOKEN' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.queryByLabelText('Value')).not.toBeInTheDocument();
    await user.type(dialog.getByLabelText('Allowed hosts'), 'backup.example.com{Enter}');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update).toHaveBeenCalledWith({
      agentId: 'agent_1',
      name: 'SHOP_TOKEN',
      hosts: ['api.example.com', 'backup.example.com'],
      uses: { coding: true },
    });
  });

  it("needs the value again to send somebody else's to another host", async () => {
    const user = show([byOther]);
    await user.click((await card()).getByRole('button', { name: 'Edit SHOP_TOKEN' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.queryByLabelText('Value')).not.toBeInTheDocument();
    await user.type(dialog.getByLabelText('Allowed hosts'), 'backup.example.com{Enter}');
    expect(
      dialog.getByText('Mira Solberg saved this value. To add a host, enter the value again.'),
    ).toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
    await user.type(dialog.getByLabelText('Value'), 'made-up-value');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0][0]).toMatchObject({ value: 'made-up-value' });
  });

  it('switches the coding tools off, and on again only with the value of somebody else', async () => {
    const user = show([byOther]);
    await user.click((await card()).getByRole('button', { name: 'Who may use SHOP_TOKEN' }));
    await user.click(screen.getByRole('switch', { name: 'Run code' }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0][0]).toMatchObject({ uses: { coding: false } });
  });

  it('opens the form where switching on takes the value', async () => {
    const user = show([{ ...byOther, uses: { coding: false } }]);
    await user.click((await card()).getByRole('button', { name: 'Who may use SHOP_TOKEN' }));
    await user.click(screen.getByRole('switch', { name: 'Run code' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText(/To let Run code use it, enter the value again/)).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
  });

  describe('for MCP servers and built-in tools', () => {
    const key = (name: string, title: string) => ({ name, title, required: true, sensitive: true });
    const shared = { attached: true, combines: true, kind: 'mcp' as const };
    const tools: AgentSecretTool[] = [
      { ...shared, tool: 'mcp_files', name: 'Harbor Files', fields: [key('KEY', 'Key')] },
      {
        ...shared,
        tool: 'mcp_crane',
        name: 'Crane Booking',
        fields: [key('STATION', 'Station key'), key('ACCOUNT', 'Account token')],
      },
      { ...shared, tool: 'mcp_calendar', name: 'Calendar', fields: [], blocked: 'signs_in' },
      {
        ...{ tool: 'flux', kind: 'builtin', name: 'Flux', attached: true, combines: false },
        fields: [key('FLUX_API_KEY', 'Flux key')],
      },
    ];
    const files = { tool: 'mcp_files', field: 'KEY' };
    const other: AgentSecret = {
      ...secret,
      name: 'FILES_KEY',
      uses: { coding: false, fields: [files] },
    };
    const open = async (secrets: AgentSecret[]) => {
      const user = show(secrets, { tools });
      await user.click((await card()).getByRole('button', { name: 'Who may use SHOP_TOKEN' }));
      return user;
    };

    it('lists each with a switch, and says why one has none', async () => {
      await open([secret, other]);
      const servers = within(screen.getByRole('region', { name: 'MCP servers' }));
      expect(servers.getByRole('switch', { name: 'Harbor Files' })).not.toBeChecked();
      expect(servers.getByText('Uses FILES_KEY now')).toBeInTheDocument();
      expect(
        servers.getByRole('switch', { name: 'Crane Booking: Station key' }),
      ).toBeInTheDocument();
      expect(servers.getByRole('switch', { name: 'Calendar' })).toBeDisabled();
      expect(servers.getByText(/^Each person signs in to this server/)).toBeInTheDocument();
      const builtin = within(screen.getByRole('region', { name: 'Built-in tools' }));
      expect(builtin.getByRole('switch', { name: 'Flux' })).toBeEnabled();
      expect((await card('FILES_KEY')).getByText('Harbor Files')).toBeInTheDocument();
    });

    it('keeps a tool with many fields short, and shows them all on request', async () => {
      const fields = ['ONE', 'TWO', 'THREE', 'FOUR', 'FIVE'].map((name) => key(name, name));
      const search = { ...tools[3], tool: 'search', name: 'Search', fields };
      const user = show(
        [{ ...secret, uses: { coding: true, fields: [{ tool: 'search', field: 'TWO' }] } }],
        { tools: [search] },
      );
      await user.click((await card()).getByRole('button', { name: 'Who may use SHOP_TOKEN' }));
      const builtin = within(screen.getByRole('region', { name: 'Built-in tools' }));
      expect(builtin.getAllByRole('switch')).toHaveLength(1);
      expect(builtin.getByRole('switch', { name: 'Search: TWO' })).toBeChecked();
      await user.click(builtin.getByRole('button', { name: 'Search: Show all 5' }));
      expect(builtin.getAllByRole('switch')).toHaveLength(5);
      await user.click(builtin.getByRole('button', { name: 'Search: Show less' }));
      expect(builtin.getAllByRole('switch')).toHaveLength(1);
    });

    it('switches one on beside the others, and off', async () => {
      const station = { tool: 'mcp_crane', field: 'STATION' };
      const user = await open([{ ...secret, uses: { coding: true, fields: [files] } }]);
      await user.click(screen.getByRole('switch', { name: 'Crane Booking: Station key' }));
      await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
      expect(update.mock.calls[0][0].uses).toEqual({ coding: true, fields: [files, station] });
      await waitFor(() =>
        expect(screen.getByRole('switch', { name: 'Harbor Files' })).toBeEnabled(),
      );
      await user.click(screen.getByRole('switch', { name: 'Harbor Files' }));
      await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
      expect(update.mock.calls[1][0].uses).toEqual({ coding: true, fields: [] });
    });

    it("takes the value again for somebody else's", async () => {
      const user = await open([byOther]);
      await user.click(screen.getByRole('switch', { name: 'Harbor Files' }));
      const dialog = within(await screen.findByRole('dialog'));
      expect(dialog.getByText(/To let Harbor Files use it, enter the value/)).toBeInTheDocument();
      await user.type(dialog.getByLabelText('Value'), 'made-up-value');
      await user.click(dialog.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
      expect(update.mock.calls[0][0]).toMatchObject({
        value: 'made-up-value',
        uses: { coding: true, fields: [files] },
      });
    });

    it('shows one as off once its server changed, and allows it again', async () => {
      const user = await open([
        { ...secret, uses: { coding: true, fields: [{ ...files, changed: true }] } },
      ]);
      expect(screen.getByRole('switch', { name: 'Harbor Files' })).not.toBeChecked();
      expect(screen.getByText('The server changed. Switch it on again.')).toBeInTheDocument();
      await user.click(screen.getByRole('switch', { name: 'Harbor Files' }));
      await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
      expect(update.mock.calls[0][0].uses.fields).toEqual([{ ...files, renew: true }]);
    });

    it('switches off what a server no longer asks for', async () => {
      const old = { tool: 'mcp_files', field: 'OLD_KEY' };
      const user = await open([{ ...secret, uses: { coding: true, fields: [files, old] } }]);
      expect(screen.getByRole('switch', { name: 'Harbor Files: Key' })).toBeChecked();
      const gone = screen.getByRole('switch', { name: 'Harbor Files: OLD_KEY' });
      expect(gone).toBeChecked();
      expect(gone).toHaveAccessibleDescription('No longer asked for here. Switch it off.');
      await user.click(gone);
      await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
      expect(update.mock.calls[0][0].uses).toEqual({ coding: true, fields: [files] });
    });
  });

  it('has no switch to use without a host', async () => {
    const user = show([{ ...secret, hosts: [], uses: { coding: false } }]);
    await user.click((await card()).getByRole('button', { name: 'Who may use SHOP_TOKEN' }));
    expect(screen.getByRole('switch', { name: 'Run code' })).toBeDisabled();
    expect(screen.getByText('Needs an allowed host')).toBeInTheDocument();
  });

  it('asks for a value that was lost with its account', async () => {
    const user = show([
      { ...secret, saved: false, lost: 'account_deleted', setBy: undefined, setAt: undefined },
    ]);
    const row = await card();
    expect(row.getByText(/account that saved this value was deleted/)).toBeInTheDocument();
    await user.click(row.getByRole('button', { name: 'Add a value for SHOP_TOKEN' }));
    expect(within(screen.getByRole('dialog')).getByLabelText('Value')).toBeInTheDocument();
  });

  it('removes a secret once that is confirmed', async () => {
    const user = show([secret]);
    await user.click((await card()).getByRole('button', { name: 'Remove SHOP_TOKEN' }));
    expect(remove).not.toHaveBeenCalled();
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await waitFor(() =>
      expect(remove).toHaveBeenCalledWith({ agentId: 'agent_1', name: 'SHOP_TOKEN' }),
    );
  });

  it('only removes them where the operator turned secrets off', async () => {
    list.mockResolvedValue({
      secrets: [
        { ...secret, name: 'LOST_KEY', saved: false },
        { ...secret, uses: { coding: true, fields: [{ tool: 'mcp_files', field: 'KEY' }] } },
      ],
      tools: [
        {
          ...{ tool: 'mcp_files', kind: 'mcp', name: 'Harbor Files', attached: true },
          ...{ combines: true, fields: [] },
        },
      ],
      audience: { public: false, users: 12, groups: 2, roles: 0 },
      limits: { maxPerAgent: 3, maxNoteLength: 300 },
    });
    const user = userEvent.setup();
    render(<Page agentId="agent_1" isOff />);
    const row = await card();
    expect(screen.getByText(/^Secrets are turned off here/)).toBeInTheDocument();
    expect(row.getByText('Harbor Files')).toBeInTheDocument();
    expect(row.queryByText('Run code')).toBeNull();
    expect(screen.getAllByRole('button')).toEqual([
      screen.getByRole('button', { name: 'Remove LOST_KEY' }),
      row.getByRole('button', { name: 'Remove SHOP_TOKEN' }),
    ]);
    expect(screen.queryByText(/Add it/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Remove SHOP_TOKEN' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await waitFor(() =>
      expect(remove).toHaveBeenCalledWith({ agentId: 'agent_1', name: 'SHOP_TOKEN' }),
    );
  });

  it('adds no more than an agent can have', async () => {
    show(['A_TOKEN', 'B_TOKEN', 'C_TOKEN'].map((name) => ({ ...secret, name })));
    expect(await screen.findByText(/has 3 secrets, the most/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add secret' })).toBeDisabled();
  });
});
