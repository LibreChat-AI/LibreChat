import React from 'react';
import axe from 'axe-core';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { RecoilRoot } from 'recoil';
import { configSchema, QueryKeys, request } from 'librechat-data-provider';
import type { TStartupConfig } from 'librechat-data-provider';
import '@testing-library/jest-dom';
import AgentOfficialStatus from '../AgentOfficialStatus';
import { startupConfigKey } from '~/data-provider/Endpoints/queries';

const mockShowToast = jest.fn();
const mockTranslations: Record<string, string> = {
  com_ui_official_status: 'Official status',
  com_ui_official_agent: 'Official agent',
  com_ui_mark_official: 'Mark official',
  com_ui_remove_official_status: 'Remove official status',
  com_ui_mark_official_agent: 'Mark this agent as official',
  com_ui_remove_official_status_agent: 'Remove official status',
  com_ui_mark_official_agent_confirm: 'Mark this agent as official?',
  com_ui_remove_official_status_agent_confirm: 'Are you sure you want to remove official status?',
  com_ui_agent_marked_official_success: 'Agent marked as official',
  com_ui_agent_official_status_removed: 'Official status removed',
  com_ui_agent_official_status_error: 'Could not update official status. Try again.',
  com_ui_cancel: 'Cancel',
};
const queryClients: QueryClient[] = [];

jest.mock('~/hooks', () => ({
  useAgentOfficialStatus: jest.requireActual('~/hooks/Agents/useAgentOfficialStatus').default,
  useLocalize: () => (key: string) => mockTranslations[key] ?? key,
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

function StatusHarness({ agentId }: { agentId: string }) {
  const { data } = useQuery<{ id: string; is_official: boolean }>(
    [QueryKeys.agent, agentId],
    async () => ({ id: agentId, is_official: false }),
    { enabled: false },
  );
  return <AgentOfficialStatus agentId={agentId} isOfficial={data?.is_official === true} />;
}

function setup({
  isOfficial = false,
  enabled = true,
  canManage = true,
}: {
  isOfficial?: boolean;
  enabled?: boolean;
  canManage?: boolean;
} = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClients.push(queryClient);
  const startup: Pick<TStartupConfig, 'appTitle' | 'interface' | 'canManageAgentOfficialStatus'> = {
    ...configSchema.parse({
      version: '1.3.18',
      interface: {
        agentOfficialStatus: {
          enabled,
          description: 'Reviewed and approved by admins or Central IT.',
        },
      },
    }),
    appTitle: 'Test',
    canManageAgentOfficialStatus: canManage,
  };
  queryClient.setQueryData(startupConfigKey(false), startup);
  queryClient.setQueryData([QueryKeys.agent, 'agent_1'], {
    id: 'agent_1',
    is_official: isOfficial,
  });

  function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <RecoilRoot>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </RecoilRoot>
    );
  }

  return { queryClient, Wrapper };
}

/** Scans with axe-core directly; `region` is a page-level rule a fragment cannot satisfy. */
async function axeViolations(container: Element): Promise<string[]> {
  const results = await axe.run(container, { rules: { region: { enabled: false } } });
  return results.violations.map((v) => `${v.id}: ${v.help}`);
}

describe('AgentOfficialStatus', () => {
  let put: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    put = jest.spyOn(request, 'put');
  });

  afterEach(() => {
    put.mockRestore();
    queryClients.forEach((queryClient) => queryClient.clear());
    queryClients.length = 0;
  });

  it('renders nothing when startup config disables official status', () => {
    const { Wrapper } = setup({ enabled: false });
    const { container } = render(<StatusHarness agentId="agent_1" />, { wrapper: Wrapper });

    expect(container).toBeEmptyDOMElement();
    expect(put).not.toHaveBeenCalled();
  });

  it('renders nothing for a user without manage:agents', () => {
    const { Wrapper } = setup({ canManage: false });
    const { container } = render(<StatusHarness agentId="agent_1" />, { wrapper: Wrapper });

    expect(container).toBeEmptyDOMElement();
    expect(put).not.toHaveBeenCalled();
  });

  it('confirms, sends the real request and updates the subscribed agent cache', async () => {
    const user = userEvent.setup();
    const { Wrapper } = setup();
    let resolveRequest!: (response: { id: string; is_official: boolean }) => void;
    put.mockReturnValue(
      new Promise((resolve) => {
        resolveRequest = resolve;
      }),
    );
    render(<StatusHarness agentId="agent_1" />, { wrapper: Wrapper });

    const checkbox = screen.getByRole('checkbox', { name: 'Mark this agent as official' });
    expect(checkbox).toHaveAccessibleDescription('Reviewed and approved by admins or Central IT.');
    expect(checkbox).not.toBeChecked();

    await user.click(checkbox);
    expect(await screen.findByRole('dialog')).toHaveTextContent('Mark this agent as official?');
    expect(put).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Mark official' }));
    await waitFor(() => expect(checkbox).toBeDisabled());
    resolveRequest({ id: 'agent_1', is_official: true });

    await waitFor(() => expect(checkbox).toBeChecked());
    expect(put).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/agents\/agent_1\/official-status$/),
      { is_official: true },
    );
    expect(mockShowToast).toHaveBeenLastCalledWith({
      message: 'Agent marked as official',
      status: 'success',
    });
  });

  it('leaves status unchanged and reports an HTTP failure', async () => {
    const user = userEvent.setup();
    const { Wrapper } = setup();
    put.mockRejectedValue(new Error('request failed'));
    render(<StatusHarness agentId="agent_1" />, { wrapper: Wrapper });

    await user.click(screen.getByRole('checkbox', { name: 'Mark this agent as official' }));
    await user.click(await screen.findByRole('button', { name: 'Mark official' }));

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenLastCalledWith({
        message: 'Could not update official status. Try again.',
        status: 'error',
      }),
    );
    expect(screen.getByRole('checkbox', { name: 'Mark this agent as official' })).not.toBeChecked();
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('cancelling leaves the agent untouched and returns focus to the checkbox', async () => {
    const user = userEvent.setup();
    const { Wrapper } = setup({ isOfficial: true });
    render(<StatusHarness agentId="agent_1" />, { wrapper: Wrapper });

    const checkbox = screen.getByRole('checkbox', { name: /Mark this agent as official/ });
    expect(checkbox).toBeChecked();
    await user.click(checkbox);
    expect(await screen.findByRole('dialog')).toHaveTextContent(
      'Are you sure you want to remove official status?',
    );

    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(put).not.toHaveBeenCalled();
    expect(checkbox).toBeChecked();
    await waitFor(() => expect(checkbox).toHaveFocus());
  });

  it('has no detectable accessibility violations, closed or confirming', async () => {
    const user = userEvent.setup();
    const { Wrapper } = setup({ isOfficial: true });
    const { container } = render(<StatusHarness agentId="agent_1" />, { wrapper: Wrapper });

    expect(await axeViolations(container)).toEqual([]);

    await user.click(screen.getByRole('checkbox', { name: /Mark this agent as official/ }));
    expect(await axeViolations(await screen.findByRole('dialog'))).toEqual([]);
  });
});
