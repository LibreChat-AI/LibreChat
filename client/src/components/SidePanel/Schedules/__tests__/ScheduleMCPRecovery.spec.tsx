import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import type { ScheduleMCPOutcome } from 'librechat-data-provider';
import type { MCPConnectionView } from '~/hooks/MCP/connection';
import ScheduleMCPRecovery from '../ScheduleMCPRecovery';

const mockConnect = jest.fn();
const mockConfigure = jest.fn();
let mockViews: Record<string, Pick<MCPConnectionView, 'state' | 'canUse'>> = {};
let mockConfiguring: string | null = null;

jest.mock('~/hooks/MCP/useMCPRefresh', () => ({ useMCPRefresh: jest.fn() }));
jest.mock('~/components/MCP/MCPConfigDialog', () => ({
  __esModule: true,
  default: ({ serverName }: { serverName: string }) => (
    <form aria-label={`dialog ${serverName}`}>
      <button type="submit" aria-label="save" />
    </form>
  ),
}));
jest.mock('~/hooks', () => ({
  useClockFormat: () => true,
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values == null ? key : `${key} ${Object.values(values)[0]}`,
  useMCPServerManager: () => ({
    availableMCPServersMap: { clickstack: { title: 'ClickStack' }, notion: { title: 'Notion' } },
    connectionViews: mockViews,
    initializeServer: mockConnect,
    isInitializing: () => false,
    getServerStatusIconProps: (server: string) => ({
      onConfigClick: () => mockConfigure(server),
    }),
    getConfigDialogProps: () =>
      mockConfiguring == null
        ? null
        : { serverName: mockConfiguring, isOpen: true, onOpenChange: jest.fn() },
  }),
}));

const down: ScheduleMCPOutcome = { server: 'clickstack', status: 'mcp_unavailable', skipped: true };

function show(outcomes: ScheduleMCPOutcome[]) {
  const onRunAgain = jest.fn();
  const onOpenAgent = jest.fn();
  render(
    <ScheduleMCPRecovery
      outcomes={outcomes}
      at="2026-12-25T14:03:25Z"
      fallbackAgentId="root-agent"
      agentNames={{ 'research-agent': 'Research Agent' }}
      onRunAgain={onRunAgain}
      onOpenAgent={onOpenAgent}
    />,
  );
  return { onRunAgain, onOpenAgent };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockViews = {};
  mockConfiguring = null;
});

it('reconnects a server that is still down in place', async () => {
  const { onOpenAgent } = show([down]);
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_schedule_mcp_offline ClickStack');
  await userEvent.click(
    screen.getByRole('button', { name: 'ClickStack: com_ui_schedule_mcp_try_again' }),
  );
  expect(mockConnect).toHaveBeenCalledWith('clickstack');
  expect(onOpenAgent).not.toHaveBeenCalled();
});

it('says so when trying again did not reach it', async () => {
  mockConnect.mockResolvedValueOnce({ success: false });
  show([down]);
  await userEvent.click(
    screen.getByRole('button', { name: 'ClickStack: com_ui_schedule_mcp_try_again' }),
  );
  expect(await screen.findByText(/com_ui_schedule_mcp_still_offline ClickStack/)).toBeVisible();
  expect(
    screen.getByRole('button', { name: 'ClickStack: com_ui_schedule_mcp_try_again' }),
  ).toBeEnabled();
});

it('says a server is back by itself, and offers to run again', async () => {
  mockViews = { clickstack: { state: 'connected', canUse: true } };
  const { onRunAgain } = show([down]);
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_schedule_mcp_back ClickStack');
  expect(screen.getAllByRole('button')).toHaveLength(1);
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_schedule_mcp_run_again' }));
  expect(onRunAgain).toHaveBeenCalledTimes(1);
});

it('offers to run again for a server that only connects during a run', async () => {
  mockViews = { clickstack: { state: 'on_demand', canUse: true } };
  const { onRunAgain } = show([down]);
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_schedule_mcp_offline ClickStack');
  expect(screen.getAllByRole('button')).toHaveLength(1);
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_schedule_mcp_run_again' }));
  expect(onRunAgain).toHaveBeenCalledTimes(1);
});

it('waits with running again until every missed server is back', () => {
  mockViews = { clickstack: { state: 'connected', canUse: true } };
  show([down, { server: 'notion', status: 'mcp_reauth_required', skipped: true }]);
  expect(screen.queryByRole('button', { name: 'com_ui_schedule_mcp_run_again' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Notion: com_ui_mcp_sign_in' })).toBeInTheDocument();
});

it('opens the settings of a server that is not set up', async () => {
  show([{ server: 'notion', status: 'mcp_configuration_missing', skipped: true }]);
  await userEvent.click(screen.getByRole('button', { name: 'Notion: com_ui_schedule_mcp_set_up' }));
  expect(mockConfigure).toHaveBeenCalledWith('notion');
});

it('keeps a save in that dialog from saving the schedule around it', async () => {
  mockConfiguring = 'notion';
  const onSubmit = jest.fn((event: React.FormEvent) => event.preventDefault());
  render(
    <form onSubmit={onSubmit}>
      <div>
        <ScheduleMCPRecovery outcomes={[down]} fallbackAgentId="a" onOpenAgent={jest.fn()} />
      </div>
    </form>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'save' }));
  expect(onSubmit).not.toHaveBeenCalled();
});

it('leads to the agent that holds a server which no longer exists', async () => {
  const { onOpenAgent } = show([
    { server: 'gone', agentId: 'research-agent', status: 'mcp_configuration_missing' },
  ]);
  expect(screen.getByRole('alert')).toHaveTextContent('Research Agent');
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_schedule_mcp_open_agent' }));
  expect(onOpenAgent).toHaveBeenCalledWith('research-agent');
});

it('offers no button for what only an administrator can fix', () => {
  show([
    { server: 'notion', status: 'mcp_configuration_missing', detail: 'unattended_auth_required' },
    { server: 'clickstack', status: 'mcp_permission_denied', skipped: true },
  ]);
  expect(screen.getByRole('alert')).toHaveTextContent('com_ui_schedule_mcp_background_sign_in');
  expect(screen.queryByRole('button')).toBeNull();
});

it('offers the run itself when it was skipped', () => {
  render(
    <ScheduleMCPRecovery
      outcomes={[down]}
      at="2026-12-25T14:03:25Z"
      passed={true}
      fallbackAgentId="root-agent"
      agentNames={{}}
      onRunAgain={jest.fn()}
      onOpenAgent={jest.fn()}
    />,
  );
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_schedule_mcp_offline_skipped');
});
