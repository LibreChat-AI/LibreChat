import { QueryKeys } from 'librechat-data-provider';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TSkill } from 'librechat-data-provider';
import { clickDropdown, flushDropdownEffects } from 'test/dropdown';
import { useGetSkillQuery } from '~/data-provider';
import Learning from '../Learning';

const mockUpdateSkill = jest.fn();
const mockToast = jest.fn();
let mockUser = 'u1';
let mockLearning = { enabled: true, maxMode: 'automatic' };

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      updateSkill: (...args: unknown[]) => mockUpdateSkill(...args),
    },
  };
});
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useAuthContext: () => ({ user: { id: mockUser } }),
  useGetAgentsConfig: () => ({ agentsConfig: { skills: { learning: mockLearning } } }),
}));

const skill = {
  _id: 'abc',
  name: 'release-notes',
  description: 'Drafts release notes.',
  body: '# Notes',
  author: 'u1',
  authorName: 'Dev',
  version: 3,
  source: 'inline',
  fileCount: 0,
  createdAt: '2026-11-02T00:00:00.000Z',
  updatedAt: '2026-11-02T00:00:00.000Z',
} as TSkill;

/** Reads the skill from the cache, as the page does, so the row follows what is saved. */
function Row() {
  const { data } = useGetSkillQuery('abc');
  return data ? <Learning skill={data} portal={true} /> : null;
}

function mount() {
  const client = new QueryClient({
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData([QueryKeys.skill, 'abc'], skill);
  render(
    <QueryClientProvider client={client}>
      <Row />
    </QueryClientProvider>,
  );
}

describe('Learning', () => {
  beforeEach(() => {
    mockUser = 'u1';
    mockLearning = { enabled: true, maxMode: 'automatic' };
    mockUpdateSkill.mockReset();
    mockToast.mockReset();
  });

  it.each([
    ['someone who did not write the skill', () => (mockUser = 'u2')],
    ['a deployment that has not turned learning on', () => (mockLearning.enabled = false)],
  ])('is not shown to %s', (_name, setup) => {
    setup();
    mount();
    expect(screen.queryByTestId('skill-learning')).not.toBeInTheDocument();
  });

  it('saves the chosen mode against the version the skill was loaded at', async () => {
    mockUpdateSkill.mockResolvedValue({ ...skill, learning: 'review', version: 4 });
    mount();
    const select = screen.getByTestId('skill-learning');
    expect(select).toHaveTextContent('com_ui_off');
    await clickDropdown(select);
    await clickDropdown(screen.getByRole('option', { name: 'com_ui_skill_learning_review' }));
    expect(mockUpdateSkill).toHaveBeenCalledWith({
      id: 'abc',
      expectedVersion: 3,
      payload: { learning: 'review' },
    });
    await waitFor(() => expect(select).toHaveTextContent('com_ui_skill_learning_review'));
    await flushDropdownEffects();
  });

  it('describes every mode in the info hovercard, not under the selector', async () => {
    mount();
    expect(screen.queryByText('com_ui_skill_learning_off_summary')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_skill_learning' }));
    expect(await screen.findAllByText('com_ui_skill_learning_off_summary')).not.toHaveLength(0);
    expect(screen.getAllByText('com_ui_skill_learning_auto_summary')).not.toHaveLength(0);
  });

  it('shows the previous mode again and says so when the save fails', async () => {
    mockUpdateSkill.mockRejectedValue({ response: { status: 500, data: {} } });
    mount();
    const select = screen.getByTestId('skill-learning');
    await clickDropdown(select);
    await clickDropdown(screen.getByRole('option', { name: 'com_ui_skill_learning_review' }));
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' })),
    );
    expect(select).toHaveTextContent('com_ui_off');
    await flushDropdownEffects();
  });

  it('lists Apply automatically but cannot be chosen when it is above the ceiling the admin set', async () => {
    mockLearning = { enabled: true, maxMode: 'review' };
    mount();
    await clickDropdown(screen.getByTestId('skill-learning'));
    const option = screen.getByRole('option', { name: /com_ui_skill_learning_limited/ });
    expect(option).toHaveAttribute('aria-disabled', 'true');
    await clickDropdown(option);
    expect(mockUpdateSkill).not.toHaveBeenCalled();
    await flushDropdownEffects();
  });
});
