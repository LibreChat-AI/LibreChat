import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { configSchema } from 'librechat-data-provider';
import type { TStartupConfig } from 'librechat-data-provider';
import { RecoilRoot } from 'recoil';
import '@testing-library/jest-dom';
import OfficialAgentIcon from '../OfficialAgentIcon';
import { startupConfigKey } from '~/data-provider/Endpoints/queries';

const queryClients: QueryClient[] = [];

jest.mock('~/hooks', () => ({
  useAgentOfficialStatus: jest.requireActual('~/hooks/Agents/useAgentOfficialStatus').default,
  useLocalize: () => (key: string) => (key === 'com_ui_official_agent' ? 'Official agent' : key),
}));

function setup({ enabled = true, description }: { enabled?: boolean; description?: string } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClients.push(queryClient);
  const startup: Pick<TStartupConfig, 'interface'> = configSchema.parse({
    version: '1.3.18',
    interface: {
      agentOfficialStatus: { enabled, description },
    },
  });
  queryClient.setQueryData(startupConfigKey(false), startup);

  function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <RecoilRoot>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </RecoilRoot>
    );
  }

  return { Wrapper };
}

describe('OfficialAgentIcon', () => {
  afterEach(() => {
    queryClients.forEach((queryClient) => queryClient.clear());
    queryClients.length = 0;
  });

  it('shows its localized tooltip when focused by keyboard', async () => {
    const user = userEvent.setup();
    const { Wrapper } = setup();
    render(<OfficialAgentIcon />, { wrapper: Wrapper });

    const icon = screen.getByRole('img', { name: 'Official agent' });
    expect(icon).toHaveClass('text-status-info');
    expect(icon.querySelector('svg')).toHaveClass('lucide-badge-check', 'size-full');
    await user.tab();

    expect(icon).toHaveFocus();
    expect(await screen.findByRole('tooltip', undefined, { timeout: 3000 })).toHaveTextContent(
      'Official agent',
    );
  });

  it('does not bubble activation keys into a containing selector option', async () => {
    const user = userEvent.setup();
    const onKeyDown = jest.fn();
    const { Wrapper } = setup();
    render(
      <div role="option" aria-selected={false} onKeyDown={onKeyDown}>
        <OfficialAgentIcon />
      </div>,
      { wrapper: Wrapper },
    );

    await user.tab();
    await user.keyboard('{Enter}');

    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it('renders nothing while official status is disabled', () => {
    const { Wrapper } = setup({ enabled: false });
    const { container } = render(<OfficialAgentIcon />, { wrapper: Wrapper });

    expect(container).toBeEmptyDOMElement();
  });

  it('keeps a short name and exposes the configured explanation as its description', async () => {
    const explanation = 'Reviewed by the AI governance board for security and data handling.';
    const user = userEvent.setup();
    const { Wrapper } = setup({ description: explanation });
    render(<OfficialAgentIcon />, { wrapper: Wrapper });

    const icon = screen.getByRole('img', { name: 'Official agent' });
    expect(icon).toHaveAccessibleDescription(explanation);
    await user.tab();

    expect(await screen.findByRole('tooltip', undefined, { timeout: 3000 })).toHaveTextContent(
      explanation,
    );
  });

  it('adds no tab stop when static inside another control', () => {
    const { Wrapper } = setup();
    render(<OfficialAgentIcon static />, { wrapper: Wrapper });

    const icon = screen.getByRole('img', { name: 'Official agent' });
    expect(icon).not.toHaveAttribute('tabindex');
    expect(icon).toHaveAttribute('title', 'Official agent');
  });
});
