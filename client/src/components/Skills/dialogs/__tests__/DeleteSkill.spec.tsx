import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TDeleteSkillResponse } from 'librechat-data-provider';
import DeleteSkill from '../DeleteSkill';

const mockDelete = jest.fn();
const mockShowToast = jest.fn();

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: { ...actual.dataService, deleteSkill: (id: string) => mockDelete(id) },
  };
});
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

async function confirmDelete() {
  const client = new QueryClient({ logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } });
  render(
    <QueryClientProvider client={client}>
      <DeleteSkill open onOpenChange={jest.fn()} skillId="skill" skillName="writer" />
    </QueryClientProvider>,
  );
  await userEvent.setup().click(screen.getByRole('button', { name: 'com_ui_delete' }));
  await waitFor(() => expect(mockShowToast).toHaveBeenCalledTimes(1));
}

beforeEach(() => {
  mockDelete.mockReset();
  mockShowToast.mockReset();
});

const deleted = { status: 'success', message: 'com_ui_skill_deleted' };
const partial = { status: 'error', message: 'com_ui_skill_delete_partial' };

it.each<[string, Partial<TDeleteSkillResponse>, typeof deleted]>([
  ['cleanup finished', { cleanupComplete: true }, deleted],
  ['cleanup is turned off', { cleanupComplete: false, cleanupDeferred: true }, deleted],
  ['cleanup did not finish', { cleanupComplete: false }, partial],
])('shows the right message when %s', async (_name, result, toast) => {
  mockDelete.mockResolvedValueOnce({ id: 'skill', deleted: true, ...result });
  await confirmDelete();
  expect(mockDelete).toHaveBeenCalledWith('skill');
  expect(mockShowToast).toHaveBeenCalledWith(toast);
});

it('says the deletion failed when the request fails', async () => {
  mockDelete.mockRejectedValueOnce(new Error('offline'));
  await confirmDelete();
  expect(mockShowToast).toHaveBeenCalledWith({
    status: 'error',
    message: 'com_ui_skill_delete_error',
  });
});
