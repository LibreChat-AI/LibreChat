import { RecoilRoot } from 'recoil';
import copy from 'copy-to-clipboard';
import { ToastProvider } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { EModelEndpoint, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Agent, TConfig } from 'librechat-data-provider';
import { startupConfigKey } from '~/data-provider';
import Served from '../Served';

jest.mock('copy-to-clipboard', () => ({ __esModule: true, default: jest.fn(() => true) }));

const CARD = 'https://chat.example/base/api/agents/a2a/v1/agent_1/agent-card.json';

const open = (agent: Partial<Agent> | null, options: Partial<TConfig>) => {
  const client = new QueryClient();
  client.setQueryData([QueryKeys.endpoints], {
    [EModelEndpoint.agents]: { order: 0, ...options },
  });
  client.setQueryData(startupConfigKey(false), { serverDomain: 'https://chat.example/base/' });
  return render(
    <RecoilRoot>
      <QueryClientProvider client={client}>
        <ToastProvider>
          <Served agent={agent} />
        </ToastProvider>
      </QueryClientProvider>
    </RecoilRoot>,
  );
};

describe('Served', () => {
  it('shows the address of the card of an agent, and copies it', async () => {
    open({ id: 'agent_1' }, { a2aServing: true });
    expect(screen.getByText(CARD)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Copy A2A address' }));
    expect(copy).toHaveBeenCalledWith(CARD, expect.anything());
  });

  it.each([
    ['A2A is off', { id: 'agent_1' }, {}],
    ['there is no stored agent', null, { a2aServing: true }],
    [
      'the agent runs on another system',
      { id: 'agent_1', sdk_runtime: { id: 'travel', protocolVersion: 1 as const } },
      { a2aServing: true },
    ],
  ])('shows nothing when %s', (_name, agent, options) => {
    const { container } = open(agent, options);
    expect(container).not.toHaveTextContent('A2A');
  });
});
