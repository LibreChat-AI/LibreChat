import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { render, within, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TSkill, TSkillSuggestion } from 'librechat-data-provider';
import Suggestions from '../Suggestions';

const mockList = jest.fn();
const mockGet = jest.fn();
const mockApprove = jest.fn();
const mockToast = jest.fn();

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      listSkillSuggestions: (...args: unknown[]) => mockList(...args),
      getSkillSuggestion: (...args: unknown[]) => mockGet(...args),
      approveSkillSuggestion: (...args: unknown[]) => mockApprove(...args),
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
  useGetAgentsConfig: () => ({ agentsConfig: null }),
}));

const skill = {
  _id: 'abc',
  name: 'release-notes',
  description: 'Drafts release notes.',
  body: 'Intro\nUse the short form.\nOutro',
  version: 4,
  learning: 'automatic',
  source: 'inline',
} as TSkill;

const suggestion: TSkillSuggestion = {
  _id: 's1',
  skillId: 'abc',
  fromVersion: 4,
  held: 'tainted',
  conversationId: 'c1',
  createdAt: '2026-12-09T09:02:00.000Z',
};

function mount() {
  const client = new QueryClient({
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Suggestions skill={skill} hour12={false} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** Opens the section, then the one suggestion, which also reads its content. */
async function open() {
  await userEvent.click(await screen.findByRole('button', { name: /com_ui_skill_suggestions/ }));
  const [row] = await screen.findAllByRole('listitem');
  await userEvent.click(within(row).getAllByRole('button')[0]);
}

describe('Suggestions', () => {
  beforeEach(() => {
    mockList.mockReset();
    mockGet.mockReset();
    mockApprove.mockReset();
    mockToast.mockReset();
    mockList.mockResolvedValue({ suggestions: [suggestion] });
    mockGet.mockResolvedValue({
      ...suggestion,
      proposed: {
        name: 'release-notes',
        description: 'Drafts release notes.',
        body: 'Intro\nUse the long form.\nOutro',
      },
    });
  });

  it('shows nothing while no edit is waiting', async () => {
    mockList.mockResolvedValue({ suggestions: [] });
    mount();
    await waitFor(() => expect(mockList).toHaveBeenCalled());
    expect(screen.queryByText('com_ui_skill_suggestions')).not.toBeInTheDocument();
  });

  it('shows the changes against the skill and approves them', async () => {
    mockApprove.mockResolvedValue({ ...skill, version: 5 });
    mount();
    await open();

    const diff = await screen.findByTestId('diff-view');
    expect(diff).toHaveTextContent('Use the long form.');
    expect(diff).toHaveTextContent('Use the short form.');
    await userEvent.click(screen.getByRole('button', { name: /com_ui_skill_suggestion_approve/ }));

    await waitFor(() => expect(mockApprove).toHaveBeenCalledWith('abc', 's1'));
    expect(mockToast).toHaveBeenCalledWith({
      status: 'success',
      message: 'com_ui_skill_suggestion_approved',
    });
  });

  it("names a suggestion by its edit's title, and one without a title as a suggested edit", async () => {
    mockList.mockResolvedValue({
      suggestions: [
        { ...suggestion, _id: 's2', title: 'Emoji only on section titles' },
        suggestion,
      ],
    });
    mount();
    await userEvent.click(await screen.findByRole('button', { name: /com_ui_skill_suggestions/ }));

    const [titled, untitled] = await screen.findAllByRole('listitem');
    expect(titled).toHaveTextContent(/^Emoji only on section titles/);
    expect(titled.querySelector('time')).toHaveAttribute('dateTime', suggestion.createdAt);
    expect(untitled).toHaveTextContent(/^com_ui_skill_suggestion_untitled/);
    expect(untitled.querySelector('time')?.textContent).toMatch(/2026/);
  });

  it('says a stale suggestion was discarded and reloads the list', async () => {
    mockApprove.mockRejectedValue({
      response: { status: 409, data: { code: 'SKILL_SUGGESTION_STALE' } },
    });
    mount();
    await open();
    await userEvent.click(screen.getByRole('button', { name: /com_ui_skill_suggestion_approve/ }));

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        status: 'error',
        message: 'com_ui_skill_suggestion_stale',
      }),
    );
    await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
  });

  it('shows a retry instead of an empty queue when the list fails to load', async () => {
    mockList.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce({
      suggestions: [suggestion],
    });
    mount();
    expect(await screen.findByText('com_ui_skill_suggestions_error')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    await waitFor(() =>
      expect(screen.queryByText('com_ui_skill_suggestions_error')).not.toBeInTheDocument(),
    );
    expect(mockList).toHaveBeenCalledTimes(2);
  });
});
