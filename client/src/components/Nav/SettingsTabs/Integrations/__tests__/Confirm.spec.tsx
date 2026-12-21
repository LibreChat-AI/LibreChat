import { dataService } from 'librechat-data-provider';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Confirm from '../Confirm';

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventConnectionUsage: jest.fn(),
  },
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

describe('Confirm', () => {
  it('says the events stop even when what uses the connection cannot be counted', async () => {
    jest.mocked(dataService.getAgentEventConnectionUsage).mockRejectedValue(new Error('down'));
    const quiet = { log: () => {}, warn: () => {}, error: () => {} };
    render(
      <QueryClientProvider client={new QueryClient({ logger: quiet })}>
        <Confirm
          open
          connection="c1"
          title="Delete"
          action="Delete"
          pending={false}
          onOpenChange={() => {}}
          onConfirm={() => {}}
        />
      </QueryClientProvider>,
    );
    expect(screen.getByText('com_ui_integrations_events_stop')).toBeInTheDocument();
    expect(await screen.findByText('com_ui_events_connection_usage_error')).toBeInTheDocument();
  });
});
