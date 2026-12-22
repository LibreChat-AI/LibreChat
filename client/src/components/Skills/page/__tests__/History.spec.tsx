import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import type { TSkill, TSkillRevision, TSkillRevisionSummary } from 'librechat-data-provider';
import History from '../History';

const mockList = jest.fn();
const mockGet = jest.fn();
const mockRestore = jest.fn();
const mockDelete = jest.fn();
const mockToast = jest.fn();

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      listSkillRevisions: (...args: unknown[]) => mockList(...args),
      getSkillRevision: (...args: unknown[]) => mockGet(...args),
      restoreSkillRevision: (...args: unknown[]) => mockRestore(...args),
      deleteSkillRevision: (...args: unknown[]) => mockDelete(...args),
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
  author: 'u1',
  authorName: 'Dev',
  version: 4,
  learning: 'review',
  source: 'inline',
  fileCount: 0,
  createdAt: '2026-11-02T00:00:00.000Z',
  updatedAt: '2026-11-02T00:00:00.000Z',
} as TSkill;

const revision = (fields: Partial<TSkillRevisionSummary>): TSkillRevisionSummary => ({
  _id: 'r',
  skillId: 'abc',
  fromVersion: 1,
  toVersion: 2,
  actor: 'agent',
  mode: 'review',
  createdAt: '2026-12-09T09:02:00.000Z',
  ...fields,
});

const newest = revision({ _id: 'r2', fromVersion: 3, toVersion: 4, conversationId: 'c1' });
const older = revision({ _id: 'r1', fromVersion: 2, toVersion: 3, actor: 'restore' });

function mount(current: TSkill = skill) {
  const client = new QueryClient({
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <History skill={current} hour12={false} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** The section is folded until it is opened, which is also when its list is first asked for. */
async function open() {
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_skill_history' }));
  return screen.findAllByRole('listitem');
}

describe('History', () => {
  beforeEach(() => {
    mockList.mockReset();
    mockGet.mockReset().mockResolvedValue(null);
    mockRestore.mockReset();
    mockDelete.mockReset();
    mockToast.mockReset();
  });

  it('says nothing has been recorded yet, and asks nothing until it is opened', async () => {
    mockList.mockResolvedValue({ revisions: [] });
    mount();
    expect(mockList).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_skill_history' }));
    expect(await screen.findByText('com_ui_skill_history_empty')).toBeInTheDocument();
  });

  it('shows what a revision changed against the skill as it is now', async () => {
    mockList.mockResolvedValue({ revisions: [newest] });
    const full: TSkillRevision = {
      ...newest,
      preImage: {
        name: 'old-notes',
        description: 'Drafts release notes.',
        body: 'Intro\nUse the long form.\nOutro',
        alwaysApply: true,
      },
    };
    mockGet.mockResolvedValue(full);
    mount();
    const [row] = await open();
    await userEvent.click(within(row).getByRole('button', { name: /actor_agent/ }));
    const diff = await screen.findByTestId('diff-view');
    expect(diff).toHaveTextContent('Use the long form.');
    expect(diff).toHaveTextContent('Use the short form.');
    /* Restore also writes the name back, so a rename shows in the preview. */
    expect(diff).toHaveTextContent('name: old-notes');
    expect(diff).toHaveTextContent('always-apply: true');
  });

  it('undoes the newest edit only against the version that edit produced', async () => {
    mockList.mockResolvedValue({ revisions: [newest, older] });
    mockRestore.mockResolvedValue({ ...skill, version: 5 });
    mount();
    const [first] = await open();
    expect(screen.queryByRole('button', { name: /revision_(undo|restore|delete)/ })).toBeNull();
    await userEvent.click(within(first).getByRole('button', { name: /actor_agent/ }));
    await userEvent.click(
      within(first).getByRole('button', { name: 'com_ui_skill_revision_undo' }),
    );
    expect(mockRestore).toHaveBeenCalledWith({
      skillId: 'abc',
      revisionId: 'r2',
      expectedVersion: 4,
    });
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        status: 'success',
        message: 'com_ui_skill_revision_undone',
      }),
    );
  });

  it('offers no Undo once the skill has moved past the newest edit', async () => {
    mockList.mockResolvedValue({ revisions: [newest] });
    mount({ ...skill, version: 5 });
    const [row] = await open();
    await userEvent.click(within(row).getByRole('button', { name: /actor_agent/ }));
    expect(screen.getByRole('button', { name: /revision_restore_label/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_skill_revision_undo' })).toBeNull();
  });

  it('restores an older version at the current version and says when the skill changed', async () => {
    mockList.mockResolvedValue({ revisions: [newest, older] });
    mockRestore.mockRejectedValue({
      response: { status: 409, data: { error: 'skill_version_conflict' } },
    });
    mount();
    const [, second] = await open();
    await userEvent.click(within(second).getByRole('button', { name: /actor_restore/ }));
    await userEvent.click(
      within(second).getByRole('button', { name: /com_ui_skill_revision_restore_label/ }),
    );
    expect(mockRestore).toHaveBeenCalledWith({
      skillId: 'abc',
      revisionId: 'r1',
      expectedVersion: 4,
    });
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        status: 'error',
        message: 'com_ui_skill_revision_stale',
      }),
    );
  });

  it('deletes a revision only after confirming', async () => {
    mockList
      .mockResolvedValueOnce({ revisions: [newest, older] })
      .mockResolvedValue({ revisions: [newest] });
    mockDelete.mockResolvedValue(undefined);
    mount();
    const [, second] = await open();
    await userEvent.click(within(second).getByRole('button', { name: /actor_restore/ }));
    await userEvent.click(
      within(second).getByRole('button', { name: /com_ui_skill_revision_delete_label/ }),
    );
    expect(mockDelete).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_delete' }));
    expect(mockDelete).toHaveBeenCalledWith('abc', 'r1');
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1));
  });
});
