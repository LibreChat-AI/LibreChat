import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ToolFix, ToolFixes } from 'librechat-data-provider';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import translation from '~/locales/en/translation.json';
import Fixes from '../Fixes';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, getToolFixes: jest.fn() } };
});
const mockAccess = jest.fn(() => true);
jest.mock('librechat-data-provider/react-query', () => ({
  useGetAllEffectivePermissionsQuery: () => ({ data: { 'db-1': 15, 'db-2': 1 } }),
}));
jest.mock('~/hooks', () => ({
  useHasAccess: () => mockAccess(),
  useAuthContext: () => ({ user: { id: 'admin', role: 'ADMIN', tenantId: 'one' } }),
  useLocalize: () => (key: string, values?: Record<string, string | number>) => {
    const texts: Record<string, string> = translation;
    const plural = `${key}_${values?.count === 1 ? 'one' : 'other'}`;
    return Object.entries(values ?? {}).reduce(
      (text, [name, value]) => text.replace(`{{${name}}}`, String(value)),
      texts[key] ?? texts[plural],
    );
  },
}));
const mockSections = jest.fn(() => ['agents', 'mcp-builder']);
jest.mock('~/hooks/Nav/useUnifiedSidebarLinks', () => ({
  __esModule: true,
  default: () => mockSections().map((id) => ({ id })),
}));
jest.mock('~/data-provider', () => ({
  useMCPServersQuery: () => ({
    data: {
      warehouse: { dbId: 'db-1', title: 'Data warehouse' },
      shared: { dbId: 'db-2' },
      Tracker: {},
      'My Server': { dbId: 'db-1' },
    },
  }),
}));

const load = jest.mocked(dataService.getToolFixes);
const fix = (rest: Partial<ToolFix>): ToolFix => ({
  reason: 'timeout',
  count: 31,
  calls: 1070,
  tools: 1,
  agents: 2,
  every: false,
  ...rest,
});
const report = (items: ToolFix[], rest: Partial<ToolFixes> = {}): ToolFixes => ({
  items,
  checked: true,
  partial: false,
  ...rest,
});

function show({ workspace = true, from = '2026-12-02T00:00:00.000Z', agentId = '' } = {}) {
  const client = new QueryClient({ logger: { log() {}, warn() {}, error() {} } });
  const range = { from, to: '2026-12-08T12:00:00.000Z', bucket: 'day' as const };
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <WorkspaceContext.Provider value={workspace}>
          <Fixes
            agentId={agentId || undefined}
            range={range}
            period={from.startsWith('2026') ? '7d' : 'custom'}
            locale="en"
          />
        </WorkspaceContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const lines = async () =>
  (await screen.findAllByRole('listitem')).map((line) => ({
    title: within(line).getByRole('heading').textContent,
    text: line.querySelector('p')?.textContent,
    link: within(line).queryByRole('link')?.getAttribute('href') ?? null,
  }));

beforeEach(() => {
  load.mockReset();
  mockSections.mockReturnValue(['agents', 'mcp-builder']);
  mockAccess.mockReturnValue(true);
});

it('names what to look at, why, and where it opens', async () => {
  const agent = { id: 'agent_b', name: 'Release notes' };
  load.mockResolvedValue(
    report([
      fix({ reason: 'auth', server: 'Tracker', tools: 2, every: true, since: '2026-12-04' }),
      fix({ server: 'warehouse', tool: 'export_report' }),
      fix({ reason: 'unknown_tool', agent, agents: 1 }),
      fix({ reason: 'input', server: 'Tracker', tool: 'search', agent, agents: 1 }),
      fix({ reason: 'busy', tool: 'execute_code', agents: 1 }),
    ]),
  );
  show();
  expect(await lines()).toEqual([
    {
      title: 'Check the sign-in for Tracker',
      text: 'The sign-in was missing or refused · 2 tools · Every agent that uses it · First on Dec 4',
      link: '/workspace/mcp-builder',
    },
    {
      title: 'Check the time limit of Data warehouse',
      text: 'Calls took longer than the limit · export_report · 2 agents',
      link: '/workspace/mcp-builder?server=warehouse',
    },
    {
      title: 'Check the tools and instructions of Release notes',
      text: 'It called tools that it does not have',
      link: '/workspace/agents?agent=agent_b',
    },
    {
      title: 'Check how Release notes uses search',
      text: 'The input was not accepted · Tracker',
      link: '/workspace/agents?agent=agent_b',
    },
    {
      title: expect.stringMatching(/^Check what is in use when .+ runs$/),
      text: 'Something that was needed was in use · 1 agent',
      link: null,
    },
  ]);
  expect(screen.getAllByText('of 1,070 calls')).toHaveLength(5);
  expect(screen.queryByText(translation.com_ui_fixes_check)).not.toBeInTheDocument();
});

it('marks an estimate of the check as one', async () => {
  load.mockResolvedValue(
    report([fix({ reason: 'off_topic', server: 'Tracker', tool: 'search', count: 14, calls: 90 })]),
  );
  show();
  expect(await lines()).toMatchObject([{ title: 'Check what search is used for' }]);
  expect(screen.getByText(translation.com_ui_fixes_check)).toBeInTheDocument();
  expect(screen.getByText('about 14')).toBeInTheDocument();
  expect(screen.getByText('of 90 checked')).toBeInTheDocument();
});

it('opens the page of a server for those who can edit it, else the list', async () => {
  load.mockResolvedValue(
    report([
      fix({ server: 'warehouse', tool: 'read' }),
      fix({ server: 'shared', tool: 'read' }),
      fix({ server: 'Tracker', tool: 'read' }),
    ]),
  );
  const links = async () => (await lines()).map(({ link }) => link);
  const list = '/workspace/mcp-builder';
  const first = show();
  expect(await links()).toEqual([list + '?server=warehouse', list, list]);
  expect(screen.getByRole('link', { name: 'Open server: Data warehouse' })).toBeInTheDocument();
  first.unmount();
  mockAccess.mockReturnValue(false);
  show();
  expect(await links()).toEqual([list, list, list]);
});

it('offers no button to a page that would not open', async () => {
  const items = [
    fix({ server: 'Old', tool: 'read' }),
    fix({ reason: 'rate', server: 'Tracker', tool: 'search' }),
    fix({ reason: 'unknown_tool', agent: { id: 'agent_b', name: 'Release notes' } }),
  ];
  load.mockResolvedValue(report(items));
  const links = async () => (await lines()).map(({ link }) => link != null);
  const first = show();
  // The first server was removed.
  expect(await links()).toEqual([false, true, true]);
  first.unmount();
  mockSections.mockReturnValue([]);
  const second = show();
  expect(await links()).toEqual([false, false, false]);
  second.unmount();
  mockSections.mockReturnValue(['agents', 'mcp-builder']);
  show({ workspace: false });
  expect(await links()).toEqual([false, false, false]);
});

it('leaves out the total when all calls missed, and says when a period is too short', async () => {
  load.mockResolvedValueOnce(report([fix({ server: 'Tracker', tool: 'read', calls: 31 })]));
  const first = show();
  expect(await screen.findByText('31')).toBeInTheDocument();
  expect(screen.queryByText('of 31 calls')).not.toBeInTheDocument();
  first.unmount();
  load.mockResolvedValueOnce(report([], { minDays: 2 }));
  show();
  expect(await screen.findByText(/at least 2 days/)).toBeInTheDocument();
  expect(screen.queryByText(translation.com_ui_fixes_none)).not.toBeInTheDocument();
});

it('says when nothing stands out, and when the check is off', async () => {
  const user = userEvent.setup();
  load.mockResolvedValue(report([], { checked: false, partial: true }));
  show();
  expect(await screen.findByText(translation.com_ui_fixes_none)).toBeInTheDocument();
  expect(screen.getByText(translation.com_ui_item_partial)).toBeInTheDocument();
  await user.hover(screen.getByRole('button', { name: translation.com_ui_fixes_about }));
  expect(await screen.findByText(translation.com_ui_fixes_check_off)).toBeInTheDocument();
});

it('offers a retry after a failure, and hides itself without access or data that old', async () => {
  const user = userEvent.setup();
  load.mockRejectedValueOnce(new Error('offline'));
  load.mockResolvedValueOnce(report([]));
  const first = show();
  expect(await screen.findByText(translation.com_ui_fixes_error)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: translation.com_ui_retry }));
  expect(await screen.findByText(translation.com_ui_fixes_none)).toBeInTheDocument();
  first.unmount();

  load.mockRejectedValueOnce({ response: { status: 404 } });
  const second = show();
  await waitFor(() => expect(second.container).toBeEmptyDOMElement());
  second.unmount();

  load.mockClear();
  expect(show({ from: '2001-01-01T00:00:00.000Z' }).container).toBeEmptyDOMElement();
  expect(load).not.toHaveBeenCalled();
});

it('omits the agent count and requires editor access for both selected agent links', async () => {
  const agent = { id: 'agent_b', name: 'Release notes' };
  const items = [
    fix({ reason: 'busy', tool: 'execute_code', agents: 1 }),
    fix({ reason: 'unknown_tool', agent, agents: 1 }),
  ];
  for (const canOpenAgent of [undefined, false, true]) {
    load.mockResolvedValue(report(items, { canOpenAgent }));
    const view = show({ agentId: agent.id });
    const result = await lines();
    expect(result[0].text).toBe('Something that was needed was in use');
    const link = canOpenAgent ? '/workspace/agents?agent=agent_b' : null;
    expect(result.map((line) => line.link)).toEqual([link, link]);
    view.unmount();
  }
});

it('restores a selected server name and link only from the viewer’s server list', async () => {
  load.mockResolvedValue(
    report([
      fix({ server: 'My_Server', tool: 'read' }),
      fix({ server: 'Other_Server', tool: 'read' }),
    ]),
  );
  show({ agentId: 'agent_b' });
  expect(await lines()).toMatchObject([
    {
      title: 'Check the time limit of My Server',
      link: '/workspace/mcp-builder?server=My%20Server',
    },
    { link: null },
  ]);
  expect(screen.queryByText(/Other[ _]Server/)).not.toBeInTheDocument();
});
