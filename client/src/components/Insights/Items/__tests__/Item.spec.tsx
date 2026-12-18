import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Item from '../Item';

let mockUser = 'owner';
const mockUsage = jest.fn();
jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: { id: mockUser } }),
  useLocalize: () => (key: string) => key,
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { interface: { usageStats: true } } }),
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: { getItemUsage: () => mockUsage() },
}));

it('withholds small cohorts and drops the previous totals when a different viewer has no access', async () => {
  const client = new QueryClient();
  const view = () => (
    <QueryClientProvider client={client}>
      <Item kind="prompt" itemId="example" />
    </QueryClientProvider>
  );
  mockUsage.mockResolvedValueOnce({ uses: 246, users: 3, limited: true });
  const { rerender } = render(view());
  expect(await screen.findByText('com_ui_item_limited')).toBeVisible();
  expect(screen.getByText('246')).toBeVisible();
  expect(screen.queryByText('com_ui_item_last')).toBeNull();
  expect(screen.queryByText('com_ui_item_daily')).toBeNull();
  mockUser = 'reader';
  mockUsage.mockRejectedValueOnce({ response: { status: 404 } });
  rerender(view());
  expect(screen.queryByText('246')).toBeNull();
  await waitFor(() => expect(screen.queryByText('com_ui_usage')).toBeNull());
});
