import React from 'react';
import axios from 'axios';
import { Provider } from 'jotai';
import { RecoilRoot } from 'recoil';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { request, setTokenHeader } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within, cleanup } from '@testing-library/react';
import type { TInsightsResponse, ToolFix } from 'librechat-data-provider';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import { AuthContextProvider } from '~/hooks/AuthContext';
import translation from '~/locales/en/translation.json';
import Insights from '../Insights';
import i18n from '~/locales/i18n';

jest.unmock('react-i18next');

const adapter = axios.defaults.adapter;
const agents = [
  { id: 'agent_a', name: 'Support Triage' },
  { id: 'agent_b', name: 'Sales Coach' },
];
const quiet = {
  totalUsers: 0,
  totalConversations: 0,
  totalMessages: 0,
  totalTokens: 0,
  totalCost: null,
  newUsers: null,
};
const dashboard: TInsightsResponse = {
  scope: 'agents',
  agents,
  range: { from: '2026-03-02T00:00:00.000Z', to: '2026-03-08T12:00:00.000Z', bucket: 'day' },
  summary: quiet,
  previous: quiet,
  timeline: [],
  previousTimeline: [],
  models: [],
  endpoints: [],
  topAgents: [],
  topUsers: [],
  churnedUsers: [],
  heatmap: Array.from({ length: 7 }, () => Array<number>(24).fill(0)),
  quality: { responses: 0, errors: 0, positive: 0, negative: 0 },
};

afterEach(() => {
  cleanup();
  axios.defaults.adapter = adapter;
  request.clearAuthSessionIdentity();
  setTokenHeader(undefined);
});

function show({
  role = 'USER',
  initialAgent,
  usageStats = false,
  canOpenAgent,
  fixes = [],
  report = () => dashboard,
}: {
  role?: string;
  initialAgent?: string;
  usageStats?: boolean;
  canOpenAgent?: boolean;
  fixes?: ToolFix[];
  report?: (id: string | null) => TInsightsResponse | Promise<TInsightsResponse>;
} = {}) {
  const account = {
    id: 'viewer',
    name: 'Viewer',
    email: 'viewer@example.com',
    role,
    provider: 'local',
  };
  const requests: URL[] = [];
  axios.defaults.adapter = async (config) => {
    const url = new URL(config.url ?? '', window.location.origin);
    requests.push(url);
    const ok = (data: object) => ({ data, status: 200, statusText: 'OK', headers: {}, config });
    const id = url.searchParams.get('agentIds');
    switch (url.pathname) {
      case '/api/auth/refresh':
        return ok({ token: 'test', user: account });
      case '/api/user':
        return ok(account);
      case '/api/config':
        return ok({ interface: { usageStats, sidebarPresentation: 'workspace' } });
      case '/api/roles/ADMIN':
      case '/api/roles/USER':
        return ok({
          name: url.pathname.split('/').pop(),
          permissions: {
            AGENTS: { USE: true, CREATE: true },
            MCP_SERVERS: { USE: true, CREATE: true },
          },
        });
      case '/api/endpoints':
        return ok({ agents: {} });
      case '/api/mcp/tools':
        return ok({});
      case '/api/mcp/servers':
        return ok({ 'My Server': { dbId: 'db-1' } });
      case '/api/permissions/mcpServer/effective/all':
        return ok({ 'db-1': 15 });
      case '/api/insights/access':
        return ok({ access: true, scopes: role === 'ADMIN' ? ['all', 'agents'] : ['agents'] });
      case '/api/insights':
        return ok({ ...(await report(id)), scope: url.searchParams.get('scope') });
      case '/api/insights/conversations':
        return ok({ pages: 0, conversations: [] });
      case '/api/insights/usage/sections':
        return ok([{ kind: 'agent', uses: 7, limited: true }]);
      case '/api/insights/usage/fixes':
        return ok({ items: fixes, checked: true, partial: false, canOpenAgent });
      case '/api/insights/usage/tools':
        return ok({
          items: [
            {
              name: id === 'agent_b' ? 'search_tickets' : 'find_orders',
              uses: 7,
              users: null,
              failed: 2,
              timeout: 0,
              empty: 0,
              unstarted: 0,
              exit: 0,
            },
          ],
          page: 1,
          hasMore: false,
          partial: false,
        });
      default:
        throw new Error('Unexpected request: ' + config.url);
    }
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, cacheTime: 0 } } });
  const path = '/workspace/insights' + (initialAgent ? '?agentIds=' + initialAgent : '');
  render(
    <QueryClientProvider client={client}>
      <RecoilRoot>
        <Provider>
          <MemoryRouter initialEntries={[path]}>
            <ToastProvider>
              <AuthContextProvider>
                <WorkspaceContext.Provider value={true}>
                  <I18nextProvider i18n={i18n}>
                    <Insights />
                  </I18nextProvider>
                </WorkspaceContext.Provider>
              </AuthContextProvider>
            </ToastProvider>
          </MemoryRouter>
        </Provider>
      </RecoilRoot>
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  const check = (id?: string, path = '', period = '7d') => {
    expect(requests.some((url) => url.pathname === '/api/insights/access')).toBe(true);
    const params = requests.findLast(
      (url) => url.pathname === '/api/insights' + path,
    )?.searchParams;
    expect(params?.get('scope')).toBe('agents');
    expect(params?.getAll('agentIds')).toEqual(id ? [id] : []);
    expect(params?.get(path.startsWith('/usage/') ? 'days' : 'range')).toBe(
      path.startsWith('/usage/') ? period.slice(0, -1) : period,
    );
  };
  const select = async (agent: (typeof agents)[number]) => {
    await user.click(await screen.findByRole('combobox', { name: 'Scope' }));
    await user.click(await screen.findByRole('option', { name: agent.name }));
    await waitFor(() => check(agent.id));
  };
  return { check, select, user, requests };
}

it.each([
  ['ADMIN', translation.com_insights_usage_admin_off],
  ['USER', translation.com_insights_usage_off],
])('explains unavailable recording to %s for the selected agent', async (role, message) => {
  const { select, requests } = show({ role });
  await select(agents[1]);
  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(screen.queryByText(translation.com_insights_empty_period)).not.toBeInTheDocument();
  expect(requests.some((url) => url.pathname.includes('/usage/'))).toBe(false);
});

it('shows tokens and spend by default when all readable agents worked as helpers', async () => {
  const { check } = show({
    report: () => ({ ...dashboard, summary: { ...quiet, totalTokens: 123, totalCost: 0.5 } }),
  });
  expect(await screen.findByRole('region', { name: 'Tokens' })).toHaveTextContent('123');
  expect(screen.getByRole('region', { name: 'Spend' })).toHaveTextContent('0.50');
  check();
});

const fix = (fields: Partial<ToolFix>): ToolFix => ({
  reason: 'timeout',
  count: 31,
  calls: 1070,
  tools: 1,
  agents: 1,
  every: false,
  ...fields,
});

it.each([undefined, false, true])(
  'uses the selected editor grant %s for both agent links',
  async (canOpenAgent) => {
    const { check, select } = show({
      usageStats: true,
      canOpenAgent,
      fixes: [
        fix({ reason: 'busy', tool: 'execute_code' }),
        fix({ reason: 'unknown_tool', agent: agents[1] }),
      ],
    });
    await select(agents[1]);
    expect(await screen.findByText('Something that was needed was in use')).toBeInTheDocument();
    check('agent_b', '/usage/fixes');
    const links = () =>
      screen
        .queryAllByRole('link', { name: /^Open agent:/ })
        .map((link) => link.getAttribute('href'));
    const to = '/workspace/agents?agent=agent_b';
    await waitFor(() => expect(links()).toEqual(canOpenAgent ? [to, to] : []));
  },
);

it('restores a selected server name and link only from the viewer’s server list', async () => {
  const { check, select } = show({
    usageStats: true,
    fixes: [
      fix({ server: 'My_Server', tool: 'read' }),
      fix({ server: 'Other_Server', tool: 'read' }),
    ],
  });
  await select(agents[1]);
  expect(await screen.findByText('Check the time limit of My Server')).toBeInTheDocument();
  check('agent_b', '/usage/fixes');
  const list = within(screen.getByRole('region', { name: 'What to fix' }));
  await waitFor(() =>
    expect(list.getByRole('link')).toHaveAttribute(
      'href',
      '/workspace/mcp-builder?server=My%20Server',
    ),
  );
  expect(list.queryByText(/Other[ _]Server/)).not.toBeInTheDocument();
});

it('requests the new agent and clears earlier totals and tools during the switch', async () => {
  const pending = Promise.withResolvers<TInsightsResponse>();
  const { check, select, user } = show({
    usageStats: true,
    initialAgent: 'agent_a',
    report: (id) => {
      if (!id) return dashboard;
      if (id === 'agent_b') return pending.promise;
      return { ...dashboard, summary: { ...quiet, totalTokens: 321, totalCost: 0.75 } };
    },
  });
  expect(await screen.findByText('find_orders')).toBeInTheDocument();
  check('agent_a');
  expect(screen.getByRole('region', { name: 'Tokens' })).toHaveTextContent('321');
  for (const path of ['/usage/sections', '/usage/tools', '/usage/fixes']) check('agent_a', path);
  await select(agents[1]);
  expect(screen.queryByText('find_orders')).not.toBeInTheDocument();
  expect(screen.queryAllByText('321')).toHaveLength(0);
  pending.resolve({ ...dashboard, summary: { ...quiet, totalTokens: 456, totalCost: 0.25 } });
  expect(await screen.findByText('search_tickets')).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Tokens' })).toHaveTextContent('456');
  for (const path of ['/usage/sections', '/usage/tools', '/usage/fixes']) check('agent_b', path);
  expect(screen.queryByText('find_orders')).not.toBeInTheDocument();
  expect(screen.queryByText(translation.com_ui_item_users)).not.toBeInTheDocument();
  await user.click(screen.getByRole('radio', { name: /^(Last 30 days|30d)$/ }));
  await waitFor(() => check('agent_b', '/usage/tools', '30d'));
  for (const path of ['', '/usage/sections', '/usage/fixes']) check('agent_b', path, '30d');
  expect(await screen.findByText('search_tickets')).toBeInTheDocument();
});

it('keeps the last comparison bucket when a local period spans fewer dates', async () => {
  const point = (date: string, messages: number) => ({
    date,
    conversations: 1,
    users: 1,
    messages,
    totalTokens: messages * 10,
  });
  const { user, check } = show({
    report: () => ({
      ...dashboard,
      summary: { ...quiet, totalMessages: 1, totalTokens: 10 },
      previous: { ...quiet, totalMessages: 3, totalTokens: 30 },
      timeline: [point('2026-03-08', 1)],
      previousTimeline: [point('2026-03-06', 0), point('2026-03-07', 3)],
    }),
  });
  await user.click(await screen.findByRole('radio', { name: 'Tokens' }));
  check();
  const chart = screen.getByRole('table', { name: 'Tokens, this period against the one before' });
  expect(within(chart).getByRole('cell', { name: '30' })).toBeInTheDocument();
});
