import { createRef } from 'react';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  CodeWorkspaceSelection,
  RunGrantView,
  Subscription,
  TConversation,
} from 'librechat-data-provider';
import type { LocalizeFunction } from '~/common';
import { grantToolLabel } from '~/components/MCP/GrantTools';
import EventGrant from '../EventGrant';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    getAvailableTools: async () => [{ pluginKey: 'calculator', name: 'Calculator' }],
    updateAgentEventSubscription: jest.fn(),
    getAgentEventSubscriptionGrant: jest.fn(),
    confirmAgentEventSubscriptionGrant: jest.fn(),
  },
}));
let mockNoMachines = false;
jest.mock('~/components/Chat/Input/CodeWorkspaceMenu', () => () => null);
jest.mock('~/hooks/Agents/useCodeWorkspace', () => (draft: TConversation | null) => ({
  required: !mockNoMachines,
  visible: !mockNoMachines,
  mode: 'attached',
  selections: draft?.codeWorkspaces ?? [{ environmentId: 'byom', workspaceId: 'librechat' }],
  environments: mockNoMachines
    ? []
    : [
        {
          environment: {
            id: 'byom',
            configSchema: { workspaces: { allowAdditionalWorkspaces: true } },
          },
          state: 'ready',
          workspaces: [{ id: 'librechat' }, { id: 'agents', name: 'ClickHouse/Agents' }],
        },
      ],
}));

const service = jest.mocked(dataService);
const primary: CodeWorkspaceSelection = { environmentId: 'byom', workspaceId: 'librechat' };
const subscription: Subscription = {
  id: 'sub_1',
  user: 'owner',
  agentId: 'agent-1',
  connection: 'conn_1',
  events: ['github.pull_request.closed'],
  target: 'new',
  prompt: 'Sync upstream',
  actors: 'write',
  bots: false,
  enabled: true,
  watch: false,
  revision: 3,
};

const active: RunGrantView = {
  state: 'active',
  revision: 'grant-3',
  expiresAtMs: 1000,
  targets: [],
  allowed: {},
  changed: {},
  asking: {},
  tools: { offered: ['execute_code'], allowed: ['execute_code'] },
  everything: false,
  approval: false,
  required: false,
  requireAfterMs: null,
  offer: { digest: 'offer-3', maxLifetimeHours: 168 },
};

function show({
  current = subscription,
  canConfirm = true,
  workspaces = true,
  fromChat = false,
} = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
  });
  render(
    <QueryClientProvider client={client}>
      <EventGrant
        canConfirm={canConfirm}
        subscription={current}
        workspaces={workspaces}
        fromChat={fromChat}
        name="Sync upstream"
        onOpenChange={jest.fn()}
        triggerRef={createRef<HTMLButtonElement>()}
      />
    </QueryClientProvider>,
  );
}

const workspace = () => screen.getByRole('region', { name: 'com_ui_events_workspaces' });
const choose = () =>
  within(workspace()).getByRole('button', { name: 'com_ui_code_workspace_choose' });
const confirm = () => screen.getByRole('button', { name: 'com_ui_schedule_consent_confirm' });
const save = () =>
  within(workspace()).getByRole('button', { name: 'com_ui_events_workspaces_save' });

beforeEach(() => {
  jest.resetAllMocks();
  mockNoMachines = false;
  service.getAgentEventSubscriptionGrant.mockResolvedValue(active);
});

it('saves primary and additional workspaces before allowing a separate authorization for the fresh offer', async () => {
  const selected = [{ ...primary, additionalWorkspaceIds: ['agents'] }];
  service.updateAgentEventSubscription.mockResolvedValue({
    ...subscription,
    revision: 4,
    codeWorkspaces: selected,
  });
  const refreshed: RunGrantView = {
    ...active,
    state: 'changed',
    revision: 'grant-4',
    offer: { digest: 'offer-4', maxLifetimeHours: 168 },
  };
  let finish = (_view: RunGrantView) => {};
  service.getAgentEventSubscriptionGrant
    .mockResolvedValueOnce(active)
    .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    .mockResolvedValue(refreshed);
  service.confirmAgentEventSubscriptionGrant.mockResolvedValue(active);
  show();
  expect(workspace()).toHaveTextContent('com_ui_events_workspaces_none');
  await waitFor(() => expect(confirm()).toBeEnabled());
  await userEvent.click(choose());
  expect(confirm()).toBeDisabled();
  await userEvent.click(within(workspace()).getByRole('checkbox', { name: 'ClickHouse/Agents' }));
  await userEvent.click(save());
  expect(service.updateAgentEventSubscription).toHaveBeenCalledWith('sub_1', {
    codeWorkspaces: selected,
    expectedRevision: 3,
  });
  await waitFor(() => expect(workspace()).toHaveTextContent('librechat, agents'));
  expect(confirm()).toBeDisabled();
  expect(service.confirmAgentEventSubscriptionGrant).not.toHaveBeenCalled();
  finish(refreshed);
  await waitFor(() => expect(confirm()).toBeEnabled());
  await userEvent.click(confirm());
  expect(service.confirmAgentEventSubscriptionGrant).toHaveBeenCalledWith(
    'sub_1',
    expect.objectContaining({ expectedRevision: 'grant-4', offerDigest: 'offer-4' }),
  );
});

it('preserves the selection on a failed update and does not allow approval until the edit is cancelled', async () => {
  service.updateAgentEventSubscription.mockRejectedValueOnce({
    isAxiosError: true,
    response: { data: { code: 'subscription_conflict' } },
  });
  show();
  await waitFor(() => expect(confirm()).toBeEnabled());
  await userEvent.click(choose());
  const additional = within(workspace()).getByRole('checkbox', { name: 'ClickHouse/Agents' });
  await userEvent.click(additional);
  await userEvent.click(save());
  expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_events_error_conflict');
  expect(additional).toBeChecked();
  expect(confirm()).toBeDisabled();
  await userEvent.click(
    within(workspace()).getByRole('button', { name: 'com_ui_events_workspaces_cancel' }),
  );
  expect(choose()).toHaveFocus();
  expect(confirm()).toBeEnabled();
  expect(service.confirmAgentEventSubscriptionGrant).not.toHaveBeenCalled();
});

it('leaves the grant alone when applying the same saved workspace', async () => {
  show({ current: { ...subscription, codeWorkspaces: [primary] } });
  await userEvent.click(choose());
  await userEvent.click(save());
  expect(choose()).toHaveFocus();
  expect(service.updateAgentEventSubscription).not.toHaveBeenCalled();
});

it('shows saved workspaces without edit controls when authorization is read-only', () => {
  show({ current: { ...subscription, codeWorkspaces: [primary] }, canConfirm: false });
  expect(workspace()).toHaveTextContent('librechat');
  expect(within(workspace()).queryByRole('button')).not.toBeInTheDocument();
});

it('does not offer workspace changes on a server that lacks subscription workspace support', () => {
  show({ workspaces: false });
  expect(
    screen.queryByRole('region', { name: 'com_ui_events_workspaces' }),
  ).not.toBeInTheDocument();
});

it('says that access given to the whole agent takes in later tools until it is confirmed again', async () => {
  service.getAgentEventSubscriptionGrant.mockResolvedValue({ ...active, everything: true });
  show();
  expect(await screen.findByRole('checkbox', { name: /execute_code|code/i })).toBeChecked();
  expect(screen.getByText('com_ui_schedule_consent_everything_allowed')).toBeInTheDocument();
});

it('shows no section that has nothing in it: no workspaces, and no MCP server', async () => {
  mockNoMachines = true;
  service.getAgentEventSubscriptionGrant.mockResolvedValue({
    ...active,
    tools: { offered: ['web_search'], allowed: ['web_search'] },
  });
  show();
  await screen.findByRole('group', { name: 'com_ui_tools' });
  expect(
    screen.queryByRole('region', { name: 'com_ui_events_workspaces' }),
  ).not.toBeInTheDocument();
  for (const list of screen.getAllByRole('list')) {
    expect(within(list).queryAllByRole('listitem')).not.toHaveLength(0);
  }
});

it('starts a tool unticked that another of the agents took up since it was allowed', async () => {
  service.getAgentEventSubscriptionGrant.mockResolvedValue({
    ...active,
    tools: { offered: ['a_tool', 'b_tool'], allowed: ['a_tool', 'b_tool'], kept: ['b_tool'] },
  });
  show();
  expect(await screen.findByRole('checkbox', { name: 'a_tool' })).not.toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'b_tool' })).toBeChecked();
});

it('only shows the grant when there is nothing to choose from', async () => {
  service.getAgentEventSubscriptionGrant.mockResolvedValue({
    ...active,
    tools: { offered: [], allowed: ['web_search'] },
  });
  show();
  expect(await screen.findByText('com_ui_schedule_consent_other_allowed')).toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'com_ui_schedule_consent_confirm' }),
  ).not.toBeInTheDocument();
  expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument();
});

it('names a server that could not be listed when that leaves nothing to choose', async () => {
  service.getAgentEventSubscriptionGrant.mockResolvedValue({
    ...active,
    state: 'missing',
    tools: { offered: [], allowed: [], unread: ['sys__all__sys_mcp_orders'], servers: ['orders'] },
  });
  show();
  expect(await screen.findByText('com_ui_events_unread_server')).toBeInTheDocument();
  expect(screen.getByText('com_ui_events_grant_missing')).toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'com_ui_schedule_consent_confirm' }),
  ).not.toBeInTheDocument();
});

it('says that the skills could not be listed when the agent has nothing else', async () => {
  service.getAgentEventSubscriptionGrant.mockResolvedValue({
    ...active,
    state: 'missing',
    tools: { offered: [], allowed: [], unread: ['skills'] },
  });
  show();
  expect(await screen.findByText('com_ui_events_unread_several')).toBeInTheDocument();
  expect(screen.queryByText('com_ui_events_grant_unsupported')).not.toBeInTheDocument();
});

it('says which tools are not included when none of the others can be named', async () => {
  service.getAgentEventSubscriptionGrant.mockResolvedValue({
    ...active,
    state: 'missing',
    tools: { offered: [], allowed: [], unclear: ['read_mcp_old_mcp_orders'], servers: ['orders'] },
  });
  show();
  expect(await screen.findByText('com_ui_events_unclear')).toBeInTheDocument();
  expect(screen.queryByText('com_ui_events_grant_unsupported')).not.toBeInTheDocument();
});

it('uses the builder names and keeps the original keys for the grant', async () => {
  service.getAgentEventSubscriptionGrant.mockResolvedValue({
    ...active,
    state: 'missing',
    tools: { offered: ['subscribe', 'schedule', 'calculator'], allowed: [] },
  });
  show();
  for (const name of ['com_agents_subscribe', 'com_agents_schedule', 'Calculator']) {
    await userEvent.click(await screen.findByRole('checkbox', { name }));
  }
  await userEvent.click(confirm());
  await waitFor(() =>
    expect(service.confirmAgentEventSubscriptionGrant).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tools: expect.arrayContaining(['subscribe', 'schedule', 'calculator']),
      }),
    ),
  );
});

it('ticks nothing for access to everything that its owner revoked', async () => {
  service.getAgentEventSubscriptionGrant.mockResolvedValue({
    ...active,
    state: 'revoked',
    everything: true,
    tools: { offered: ['web_search'], allowed: [], kept: [] },
  });
  show();
  expect(await screen.findByRole('checkbox', { name: 'com_ui_web_search' })).not.toBeChecked();
});

it('ticks nothing for access that ended where it is opened from a chat', async () => {
  const tools = { offered: ['web_search'], allowed: ['web_search'], kept: ['web_search'] };
  service.getAgentEventSubscriptionGrant.mockResolvedValue({ ...active, state: 'expired', tools });
  show({ fromChat: true });
  expect(await screen.findByRole('checkbox', { name: 'com_ui_web_search' })).not.toBeChecked();
});

it('asks for no access where the agent has nothing to allow', async () => {
  service.getAgentEventSubscriptionGrant.mockResolvedValue({
    ...active,
    state: 'missing',
    required: true,
    tools: { offered: [], allowed: [] },
  });
  show();
  expect(await screen.findByText('com_ui_events_grant_unsupported')).toBeInTheDocument();
  expect(screen.queryByText('com_ui_events_grant_required')).not.toBeInTheDocument();
});

it('says when access ends early because a whole server is kept', async () => {
  mockNoMachines = true;
  const whole = 'sys__all__sys_mcp_orders';
  service.getAgentEventSubscriptionGrant.mockResolvedValue({
    ...active,
    expiresAtMs: Date.now() + 2 * 3_600_000,
    tools: {
      offered: ['web_search', whole],
      allowed: ['web_search', whole],
      unread: [whole],
      servers: ['orders'],
    },
  });
  show();
  expect(await screen.findByText('com_ui_events_unread')).toBeInTheDocument();
  const hours = await screen.findByRole('spinbutton');
  await userEvent.clear(hours);
  await userEvent.type(hours, '1');
  expect(screen.getAllByText('com_ui_schedule_consent_deadline')).toHaveLength(1);
  await userEvent.type(hours, '0');
  expect(screen.getAllByText('com_ui_schedule_consent_deadline')).toHaveLength(2);
  // Without the server the hours asked for hold.
  await userEvent.click(screen.getByRole('checkbox', { name: 'com_ui_events_server_later' }));
  expect(screen.getAllByText('com_ui_schedule_consent_deadline')).toHaveLength(1);
});

it('shows a tool as one of its server, also when it is named like a skill', async () => {
  service.getAgentEventSubscriptionGrant.mockResolvedValue({
    ...active,
    tools: { offered: ['skills:delete_mcp_orders'], allowed: [], servers: ['orders'] },
  });
  show();
  expect(
    await screen.findByRole('checkbox', { name: 'com_ui_schedule_consent_tool_on_server' }),
  ).toBeInTheDocument();
});

it('names the server a run takes a tool for, also when no agent uses that server', () => {
  const localize = (_key: string, values?: object) => Object.values(values ?? {}).join(' on ');
  const label = grantToolLabel(
    'charge_mcp_pay_mcp_orders',
    { servers: ['orders'], unusedServers: ['pay_mcp_orders'] },
    localize as LocalizeFunction,
  );
  expect(label).toBe('charge on pay_mcp_orders');
});

it('says how many tools an agent can be allowed when a confirmation names more', async () => {
  service.confirmAgentEventSubscriptionGrant.mockRejectedValue({
    isAxiosError: true,
    response: { data: { code: 'consent_limit' } },
  });
  show();
  await waitFor(() => expect(confirm()).toBeEnabled());
  await userEvent.click(confirm());
  expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_schedule_consent_limit');
});
