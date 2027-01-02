import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { Provider as JotaiProvider, createStore } from 'jotai';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  ToolApproval,
  ApprovalProvider,
  ResumeSubmitContext,
  useApprovalContext,
} from '@librechat/chat/components';
import type { Agents, RunGrantView } from 'librechat-data-provider';
import FollowChoice from '../Follow';

const mockGrant = jest.fn();
const mockScheduleOffer = jest.fn();

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getAvailableTools: async () => [],
      getAgentEventSubscriptionWatches: async () => ({ watches: [] }),
      getAgentEventSubscriptionGrant: (...args: unknown[]) => mockGrant(...args),
      getScheduleMCPOffer: (...args: unknown[]) => mockScheduleOffer(...args),
    },
  };
});

const READ = 'issue_read_mcp_github';
const SUB = {
  item: 'acme/widget#42',
  agentId: 'agent_1',
  subscription: 'sub_1',
  days: 7,
  needs: { tools: [READ], why: 'Read PR' },
};
const grantView = (overrides: Partial<RunGrantView> = {}): RunGrantView => ({
  state: 'active',
  revision: 'rev-1',
  expiresAtMs: Date.now() + 48 * 3_600_000,
  targets: [],
  allowed: {},
  changed: {},
  asking: {},
  tools: {
    offered: ['execute_code', READ],
    allowed: ['execute_code', READ],
    kept: [READ],
    servers: ['github'],
    effects: { [READ]: 'reads' },
  },
  everything: false,
  approval: false,
  required: true,
  requireAfterMs: null,
  offer: { digest: 'd'.repeat(64), maxLifetimeHours: 168 },
  ...overrides,
});

function Probe() {
  const { getDecisions } = useApprovalContext();
  return <output data-testid="decisions">{JSON.stringify(getDecisions('act-1'))}</output>;
}

function renderCard(props: {
  subscribe?: Parameters<typeof ToolApproval>[0]['subscribe'];
  schedule?: Parameters<typeof ToolApproval>[0]['schedule'];
  submit?: (id: string, d: Agents.ToolApprovalResolution[]) => Promise<void>;
}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Harness() {
    const [store] = useState(() => createStore());
    return (
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <JotaiProvider store={store}>
            <ApprovalProvider>
              <ResumeSubmitContext.Provider
                value={{
                  submitToolApproval: props.submit ?? (async () => undefined),
                  submitAskAnswer: async () => undefined,
                }}
              >
                <ToolApproval
                  toolCallId="call-1"
                  args={{}}
                  agent="Lia"
                  subscribe={props.subscribe}
                  schedule={props.schedule}
                  approval={{
                    actionId: 'act-1',
                    allowed_decisions: ['approve', 'reject', 'respond'],
                    allow_always: true,
                  }}
                  renderFollowChoice={(choice) => <FollowChoice {...choice} />}
                />
                <Probe />
              </ResumeSubmitContext.Provider>
            </ApprovalProvider>
          </JotaiProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );
  }
  return render(<Harness />);
}

const decisions = () => JSON.parse(screen.getByTestId('decisions').textContent ?? '[]');
beforeEach(() => {
  mockGrant.mockReset();
  mockScheduleOffer.mockReset();
});

it('names the union of a shared grant, sends its revision, and keeps ticks to tools.kept', async () => {
  mockGrant.mockResolvedValue(grantView());
  renderCard({ subscribe: SUB });
  const keep = await screen.findByRole('button', { name: /Follow with the 2 tools it has/i });
  expect(screen.getByText(/Run code/i)).toBeInTheDocument();
  await userEvent.click(keep);
  expect(decisions()).toEqual([
    { tool_call_id: 'call-1', decision: 'approve', access: { keep: 'rev-1' } },
  ]);
  await userEvent.click(screen.getByRole('button', { name: /Choose tools/i }));
  expect(screen.getByRole('checkbox', { name: /issue_read/i })).toBeChecked();
  expect(screen.getByRole('checkbox', { name: /Run code/i })).not.toBeChecked();
});

it('disables Always allow while follow or schedule access loads or failed', async () => {
  let resolveGrant!: (v: RunGrantView) => void;
  let rejectGrant!: (e: Error) => void;
  mockGrant
    .mockImplementationOnce(() => new Promise((_r, rej) => (rejectGrant = rej)))
    .mockImplementationOnce(() => new Promise((res) => (resolveGrant = res)));
  const follow = renderCard({ subscribe: SUB });
  const always = screen.getByRole('button', { name: /Always allow/i });
  expect(always).toBeDisabled();
  rejectGrant(new Error('down'));
  await userEvent.click(await screen.findByRole('button', { name: /Retry/i }));
  expect(always).toBeDisabled();
  resolveGrant(grantView());
  await waitFor(() => expect(always).toBeEnabled());
  follow.unmount();

  let resolveOffer!: (v: RunGrantView) => void;
  mockScheduleOffer.mockImplementationOnce(() => new Promise((res) => (resolveOffer = res)));
  renderCard({
    schedule: { name: 'Check', prompt: 'Check', here: false, agentId: 'agent_1', minutes: 60 },
  });
  const schedAlways = screen.getByRole('button', { name: /Always allow/i });
  expect(schedAlways).toBeDisabled();
  resolveOffer(grantView({ state: 'missing', revision: null, expiresAtMs: null }));
  await waitFor(() => expect(schedAlways).toBeEnabled());
});

it('re-reads access after a failed submit and clears a stale keep decision', async () => {
  mockGrant
    .mockResolvedValueOnce(grantView({ revision: 'rev-1' }))
    .mockResolvedValueOnce(grantView({ revision: 'rev-2' }));
  renderCard({
    subscribe: SUB,
    submit: async () => {
      throw new Error('refused');
    },
  });
  await userEvent.click(
    await screen.findByRole('button', { name: /Follow with the 2 tools it has/i }),
  );
  await userEvent.click(screen.getByRole('button', { name: /Submit/i }));
  await waitFor(() => expect(decisions()).toEqual([]));
  await userEvent.click(
    await screen.findByRole('button', { name: /Follow with the 2 tools it has/i }),
  );
  expect(decisions()).toEqual([
    { tool_call_id: 'call-1', decision: 'approve', access: { keep: 'rev-2' } },
  ]);
});
