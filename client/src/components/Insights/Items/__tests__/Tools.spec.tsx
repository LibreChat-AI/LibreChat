import userEvent from '@testing-library/user-event';
import { UNKNOWN_TOOL, dataService } from 'librechat-data-provider';
import { render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ToolResults, ToolResultsPage } from 'librechat-data-provider';
import translation from '~/locales/en/translation.json';
import Tools from '../Tools';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, getToolResults: jest.fn() } };
});
jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: { id: 'admin', role: 'ADMIN', tenantId: 'one' } }),
  useLocalize: () => (key: keyof typeof translation, values?: Record<string, string>) =>
    Object.entries(values ?? {}).reduce(
      (text, [name, value]) => text.replace(`{{${name}}}`, value),
      translation[key],
    ),
}));
jest.mock('~/hooks/MCP', () => ({ useMCPServerNames: () => ['Tracker'] }));

const none = { failed: 0, timeout: 0, empty: 0, unstarted: 0, exit: 0 };
const tool = (name: string, uses: number, rest: Partial<ToolResults> = {}): ToolResults => ({
  name,
  uses,
  users: 3,
  ...none,
  ...rest,
});
const page = (items: ToolResults[], rest: Partial<ToolResultsPage> = {}): ToolResultsPage => ({
  items,
  page: 1,
  hasMore: false,
  partial: false,
  ...rest,
});

const load = jest.mocked(dataService.getToolResults);

function show(agentId?: string) {
  const client = new QueryClient({ logger: { log() {}, warn() {}, error() {} } });
  const view = render(
    <QueryClientProvider client={client}>
      <Tools
        period={{ days: 30, ...(agentId && { scope: 'agents', agentIds: agentId }) }}
        locale="en"
      />
    </QueryClientProvider>,
  );
  return { ...view, client };
}

/** The cells of a tool's row after its name. */
async function cells(name: RegExp) {
  const header = await screen.findByRole('rowheader', { name });
  return within(header.closest('tr')!)
    .getAllByRole('cell')
    .map((cell) => cell.textContent);
}

beforeEach(() => load.mockReset());

it('shows how each tool ended, with other exit codes outside the share', async () => {
  load.mockResolvedValue(
    page([
      tool('search_issues_mcp_Tracker', 1200, { failed: 30, timeout: 20, empty: 9, unstarted: 1 }),
      tool('bash_tool', 100, { exit: 40 }),
      tool('web_search', 7, { failed: 2 }),
      tool(UNKNOWN_TOOL, 25, { unstarted: 25 }),
    ]),
  );
  show();
  // The number without a usable result and its share, the five causes, calls and users.
  expect(await cells(/search_issues.*Tracker/)).toEqual([
    '605%',
    '30',
    '20',
    '9',
    '1',
    '0',
    '1,200',
    '3',
  ]);
  expect((await cells(/bash_tool/))[0]).toBe('00%');
  expect((await cells(/web_search/))[0]).toBe('2of 7');
  expect((await cells(/Unknown tool/))[0]).toBe('25100%');
  expect(screen.queryByText(translation.com_ui_item_partial)).not.toBeInTheDocument();
});

it('lists the causes under the name for a narrow card', async () => {
  load.mockResolvedValue(page([tool('web_search', 40, { failed: 2, timeout: 1 })]));
  show();
  const header = await screen.findByRole('rowheader', { name: /web_search/ });
  const causes = within(header).getAllByRole('listitem');
  expect(causes.map((cause) => cause.textContent)).toEqual(['Failed 2', 'Time limit 1']);
});

it('sorts by share from the first page', async () => {
  const user = userEvent.setup();
  load.mockResolvedValue(page([tool('web_search', 40)], { hasMore: true }));
  show();
  await screen.findByRole('rowheader', { name: /web_search/ });
  await user.click(screen.getByRole('button', { name: translation.com_ui_next }));
  expect(load).toHaveBeenLastCalledWith({ days: 30, order: 'count', page: 2 });
  await user.click(screen.getByRole('combobox', { name: translation.com_agents_sort_label }));
  await user.click(
    await screen.findByRole('option', { name: translation.com_ui_tool_results_by_share }),
  );
  expect(load).toHaveBeenLastCalledWith({ days: 30, order: 'share', page: 1 });
});

it('says when there are no calls and when only part of the period is covered', async () => {
  load.mockResolvedValue(page([], { partial: true }));
  show();
  expect(await screen.findByText(translation.com_ui_tool_results_none)).toBeInTheDocument();
  expect(screen.getByText(translation.com_ui_item_partial)).toBeInTheDocument();
});

it('offers a retry after a failure and hides itself without access', async () => {
  const user = userEvent.setup();
  load.mockRejectedValueOnce(new Error('offline'));
  load.mockResolvedValueOnce(page([tool('web_search', 40)]));
  const { unmount } = show();
  expect(await screen.findByText(translation.com_ui_tool_results_error)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: translation.com_ui_retry }));
  expect(await screen.findByRole('rowheader', { name: /web_search/ })).toBeInTheDocument();
  unmount();

  load.mockRejectedValueOnce({ response: { status: 403 } });
  const { container } = show();
  expect(screen.getByRole('region', { name: translation.com_ui_tool_results })).toBeVisible();
  await waitFor(() => expect(container).toBeEmptyDOMElement());
});

it('keeps loaded rows on refresh failure, retries a failed page, hints refresh on failed retry, and clears error on sort change', async () => {
  const user = userEvent.setup();
  load
    .mockResolvedValueOnce(page([tool('web_search', 40)], { hasMore: true }))
    .mockRejectedValueOnce(new Error('refresh failed'))
    .mockResolvedValueOnce(page([tool('web_search', 40)], { hasMore: true }))
    .mockRejectedValueOnce(new Error('page 2 failed'))
    .mockRejectedValueOnce(new Error('page 2 failed again'))
    .mockResolvedValueOnce(page([tool('bash_tool', 12)], { page: 2, hasMore: false }));
  const { client } = show();

  expect(await screen.findByRole('rowheader', { name: /web_search/ })).toBeInTheDocument();
  await client.refetchQueries();
  expect(await screen.findByRole('alert')).toHaveTextContent(translation.com_ui_tool_results_error);
  expect(screen.getByRole('rowheader', { name: /web_search/ })).toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: translation.com_ui_retry }));
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());

  await user.click(screen.getByRole('button', { name: translation.com_ui_next }));

  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent(translation.com_ui_tool_results_error);
  expect(alert).not.toHaveTextContent(translation.com_ui_retry_refresh_hint);

  const retry = await within(alert).findByRole(
    'button',
    { name: translation.com_ui_retry },
    { timeout: 2500 },
  );
  await user.click(retry);
  await waitFor(() =>
    expect(screen.getByRole('alert')).toHaveTextContent(translation.com_ui_retry_refresh_hint),
  );
  await waitFor(() => expect(retry).toHaveAttribute('aria-busy', 'false'), { timeout: 2500 });

  await user.click(retry);
  expect(await screen.findByRole('rowheader', { name: /bash_tool/ })).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();

  load.mockRejectedValueOnce(new Error('sort failed'));
  await user.click(screen.getByRole('combobox', { name: translation.com_agents_sort_label }));
  await user.click(
    await screen.findByRole('option', { name: translation.com_ui_tool_results_by_share }),
  );
  expect(await screen.findByRole('alert')).toBeInTheDocument();

  load.mockReturnValueOnce(new Promise(() => {}));
  await user.click(screen.getByRole('combobox', { name: translation.com_agents_sort_label }));
  await user.click(
    await screen.findByRole('option', { name: translation.com_ui_tool_results_by_count }),
  );
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
});

it('shows only the requested agent’s tools without a user count', async () => {
  load.mockImplementation(async ({ agentIds }) =>
    page([
      tool(agentIds === 'agent_b' ? 'search_tickets' : 'other', 7, { users: null, failed: 2 }),
    ]),
  );
  show('agent_b');
  expect(await screen.findByText('search_tickets')).toBeInTheDocument();
  expect(screen.queryByText(translation.com_ui_item_users)).not.toBeInTheDocument();
});
