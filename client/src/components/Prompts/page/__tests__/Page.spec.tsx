import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { TPrompt, TPromptGroup } from 'librechat-data-provider';
import { PromptsHostContext } from '../../host';
import en from '~/locales/en/translation.json';
import PromptPage from '../Page';

const mockUpdateGroup = jest.fn();
const mockAddPrompt = jest.fn();
const mockMakeProduction = jest.fn();
let mockGroup: TPromptGroup | undefined;
let mockGroupStatus = 404;
let mockCanEdit = true;
let mockAlwaysMakeProd = false;
const mockShowToast = jest.fn();
let mockPrompts: TPrompt[] = [];
/** Redraws whoever reads the versions, as the query cache does when its list changes. */
const mockReaders = new Set<() => void>();

const group = {
  _id: 'g1',
  name: 'Standup',
  author: 'u1',
  authorName: 'Dev',
  source: 'native',
  category: 'general',
  oneliner: 'Daily summary',
  command: 'standup',
  productionId: 'p2',
  productionPrompt: { prompt: 'Summarize {{topic}}' },
} as TPromptGroup;

const version = (id: string, prompt: string, createdAt: string) =>
  ({ _id: id, groupId: 'g1', prompt, type: 'text', createdAt }) as TPrompt;

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useMediaQuery: () => true,
  useToastContext: () => ({ showToast: mockShowToast }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useHasAccess: () => true,
  useClockFormat: () => false,
  useCategories: () => ({ categories: [{ label: 'General', value: 'general' }] }),
  usePromptContent: () => ({
    text: group.productionPrompt?.prompt ?? '',
    isLoading: false,
    error: undefined,
    refetch: jest.fn(),
  }),
}));
jest.mock('~/hooks/Prompts/usePromptGroupPermissions', () => ({
  __esModule: true,
  default: () => ({
    isLoading: false,
    isExternal: false,
    canView: true,
    canEdit: mockCanEdit,
    canDelete: mockCanEdit,
  }),
}));
jest.mock('~/hooks/Nav/useDrawerViewport', () => ({ __esModule: true, default: () => false }));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({ __esModule: true, default: () => null }));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: undefined }),
  useGetPromptGroup: () => ({
    data: mockGroup,
    isLoading: false,
    isError: mockGroup == null,
    error: { status: mockGroupStatus },
    refetch: jest.fn(),
  }),
  useGetPrompts: () => {
    const { useEffect, useReducer } = jest.requireActual('react');
    const [, redraw] = useReducer((count: number) => count + 1, 0);
    useEffect(() => {
      mockReaders.add(redraw);
      return () => void mockReaders.delete(redraw);
    }, []);
    return { data: mockPrompts, isLoading: false };
  },
  useUpdatePromptGroup: () => ({ mutateAsync: mockUpdateGroup }),
  useAddPromptToGroup: () => ({ mutateAsync: mockAddPrompt }),
  useMakePromptProduction: (options?: unknown) => ({
    mutateAsync: mockMakeProduction,
    mutate: mockMakeProduction,
    isLoading: false,
    options,
  }),
  useDeletePrompt: (options?: { onSuccess?: () => void }) => ({
    mutate: ({ _id }: { _id: string }) => {
      mockPrompts = mockPrompts.filter((prompt) => prompt._id !== _id);
      mockReaders.forEach((redraw) => redraw());
      options?.onSuccess?.();
    },
    isLoading: false,
  }),
  useDeletePromptGroup: () => ({ mutate: jest.fn(), isLoading: false }),
}));
jest.mock('../Settings', () => ({
  __esModule: true,
  default: ({ action }: { action?: React.ReactNode }) => <div data-testid="settings">{action}</div>,
}));
jest.mock('~/components/Marketplace/Publish', () => ({
  usePublishEntry: () => ({ item: null, dialog: null }),
}));
jest.mock('~/components/Prompts/dialogs/SharePrompt', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('../Preview', () => ({ __esModule: true, default: () => null }));
jest.mock('~/components/Prompts/editor/VariablesDropdown', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('~/components/Prompts/display/PromptVariables', () => ({
  __esModule: true,
  default: ({ promptText }: { promptText: string }) => (
    <div data-testid="variables">{promptText}</div>
  ),
}));

function mount(onLeave = jest.fn()) {
  render(
    <MemoryRouter>
      <PromptsHostContext.Provider
        /* Read on each render, as a preference changed while the page is open would be. */
        value={{
          get alwaysMakeProd() {
            return mockAlwaysMakeProd;
          },
        }}
      >
        <PromptPage promptId="g1" onLeave={onLeave} onOpen={jest.fn()} />
      </PromptsHostContext.Provider>
    </MemoryRouter>,
  );
  return onLeave;
}

describe('PromptPage', () => {
  beforeEach(() => {
    mockUpdateGroup.mockReset().mockResolvedValue({});
    mockAddPrompt
      .mockReset()
      .mockResolvedValue({ prompt: { _id: 'p3', prompt: 'new text', groupId: 'g1' } });
    mockMakeProduction.mockReset().mockResolvedValue({});
    mockShowToast.mockClear();
    mockGroup = group;
    mockGroupStatus = 404;
    mockCanEdit = true;
    mockAlwaysMakeProd = false;
    mockPrompts = [
      version('p2', 'Summarize {{topic}}', '2026-11-02T00:00:00.000Z'),
      version('p1', 'Older text', '2026-11-01T00:00:00.000Z'),
    ];
  });

  it('is one editable form with Save off until something changes', () => {
    mount();
    expect(screen.getByLabelText(/com_ui_name/)).toHaveValue('Standup');
    expect(screen.getByLabelText(/com_ui_description/)).toHaveValue('Daily summary');
    expect(screen.getByLabelText(/^com_ui_prompt_text\*?$/)).toHaveValue('Summarize {{topic}}');
    expect(screen.getAllByRole('button', { name: 'com_ui_save' })[0]).toBeDisabled();
    expect(screen.getByTestId('variables')).toHaveTextContent('Summarize {{topic}}');
    expect(screen.getByTestId('settings')).toBeInTheDocument();
  });

  it('keeps the local timestamp and refreshes the age even beside a malformed date', () => {
    const date = new Date('2026-11-02T18:24:37Z');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(date.getTime());
    mockPrompts = [
      version('p2', 'New text', date.toISOString()),
      version('p1', 'Older text', 'invalid'),
    ];
    mount();
    const title = date.toLocaleString(undefined, { hour12: false });
    expect(screen.getByTitle(title)).toHaveTextContent('now');
    expect(screen.getByTitle('Invalid Date')).toHaveTextContent('now');

    clock.mockReturnValue(date.getTime() + 120_000);
    act(() => mockReaders.forEach((redraw) => redraw()));
    expect(screen.getByTitle(title)).toHaveTextContent('2 minutes ago');
  });

  it('puts the version history in its own pane and toggles inert/history state', async () => {
    localStorage.removeItem('promptHistoryOpen');
    mount();
    const pane = screen.getByRole('complementary', { name: 'com_ui_prompt_version_history' });
    expect(within(pane).getAllByRole('button', { name: /^com_ui_version_var/ })).toHaveLength(2);
    expect(within(pane).getByText('com_ui_live')).toBeInTheDocument();
    expect(pane).not.toHaveAttribute('inert');

    const root = pane.closest('[data-prompt-page]');
    expect(root).toHaveAttribute('data-history', 'beside');
    expect(root).toHaveAttribute('data-history-state', 'open');

    const hideButton = screen.getByRole('button', {
      name: 'com_ui_prompt_version_history_hide',
    });
    expect(hideButton).toHaveAttribute('aria-expanded', 'true');

    await userEvent.click(hideButton);
    expect(root).toHaveAttribute('data-history-state', 'closed');
    expect(pane).toHaveAttribute('inert');

    const showButton = screen.getByRole('button', {
      name: 'com_ui_prompt_version_history_show',
    });
    expect(showButton).toHaveAttribute('aria-expanded', 'false');

    await userEvent.click(showButton);
    expect(root).toHaveAttribute('data-history-state', 'open');
    expect(pane).not.toHaveAttribute('inert');
  });

  it('saves a changed text as a new version and only the group fields that changed', async () => {
    mount();
    await userEvent.clear(screen.getByLabelText(/com_ui_name/));
    await userEvent.type(screen.getByLabelText(/com_ui_name/), 'Daily');
    const text = screen.getByLabelText(/^com_ui_prompt_text\*?$/);
    await userEvent.clear(text);
    await userEvent.type(text, 'new text');
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await waitFor(() => expect(mockAddPrompt).toHaveBeenCalled());
    expect(mockUpdateGroup).toHaveBeenCalledWith({ id: 'g1', payload: { name: 'Daily' } });
    expect(mockAddPrompt).toHaveBeenCalledWith({
      prompt: { type: 'text', groupId: 'g1', prompt: 'new text' },
      groupId: 'g1',
    });
    expect(mockMakeProduction).not.toHaveBeenCalled();
  });

  it('leaves on Save and leave when the edits normalise to nothing to save', async () => {
    const onLeave = mount();
    await userEvent.type(screen.getByLabelText(/com_ui_name/), ' ');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_back_to_prompts' }));
    await userEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_save' }));
    await waitFor(() => expect(onLeave).toHaveBeenCalledTimes(1));
    expect(mockUpdateGroup).not.toHaveBeenCalled();
    expect(mockAddPrompt).not.toHaveBeenCalled();
  });

  it('deploys the new version when the setting asks for it', async () => {
    mockAlwaysMakeProd = true;
    mount();
    const text = screen.getByLabelText(/^com_ui_prompt_text\*?$/);
    await userEvent.clear(text);
    await userEvent.type(text, 'new text');
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await waitFor(() =>
      expect(mockMakeProduction).toHaveBeenCalledWith({
        id: 'p3',
        groupId: 'g1',
        productionPrompt: { prompt: 'new text' },
      }),
    );
    expect(mockUpdateGroup).not.toHaveBeenCalled();
  });

  it('retries only the failed deployment, without a second revision', async () => {
    mockAlwaysMakeProd = true;
    mockAddPrompt.mockImplementation(async () => {
      const created = {
        _id: 'p3',
        groupId: 'g1',
        prompt: 'new text',
        type: 'text',
        createdAt: '2026-11-03T00:00:00.000Z',
      } as TPrompt;
      mockPrompts = [created, ...mockPrompts];
      return { prompt: created };
    });
    mockMakeProduction.mockRejectedValueOnce(new Error('deploy failed'));
    mount();
    const text = screen.getByLabelText(/^com_ui_prompt_text\*?$/);
    await userEvent.clear(text);
    await userEvent.type(text, 'new text');
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await waitFor(() => expect(mockMakeProduction).toHaveBeenCalledTimes(1));
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_retry' }));
    await waitFor(() => expect(mockMakeProduction).toHaveBeenCalledTimes(2));
    expect(mockAddPrompt).toHaveBeenCalledTimes(1);
    expect(mockMakeProduction).toHaveBeenLastCalledWith({
      id: 'p3',
      groupId: 'g1',
      productionPrompt: { prompt: 'new text' },
    });
  });

  /** Saves a new text as revision p3, whose automatic deployment then has its first result. */
  async function saveNewText(deployment: Promise<unknown>) {
    mockAlwaysMakeProd = true;
    mockAddPrompt.mockImplementationOnce(async () => {
      const created = version('p3', 'new text', '2026-11-03T00:00:00.000Z');
      mockPrompts = [created, ...mockPrompts];
      return { prompt: created };
    });
    mockMakeProduction.mockReturnValueOnce(deployment);
    mount();
    const text = screen.getByLabelText(/^com_ui_prompt_text\*?$/);
    await userEvent.clear(text);
    await userEvent.type(text, 'new text');
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await waitFor(() => expect(mockMakeProduction).toHaveBeenCalled());
    mockMakeProduction.mockClear();
  }

  async function failDeployment() {
    const failure = Promise.reject(new Error('deploy failed'));
    /* Handled here so it is not reported before the save reaches it. */
    failure.catch(() => undefined);
    await saveNewText(failure);
    await screen.findByRole('button', { name: 'com_ui_retry' });
  }

  const press = async (name: string, role = 'button') =>
    userEvent.click(await screen.findByRole(role, { name }));

  it.each([
    ['dismissing the failure', () => press(en.com_ui_dismiss)],
    ['opening another version', () => press('com_ui_version_var:1')],
    ['deploying another version', () => press('com_ui_deploy com_ui_version_var:1')],
    [
      'deleting that version',
      async () => {
        await press('com_ui_more_options');
        await press('com_ui_prompt_delete_version', 'menuitem');
        await press('com_ui_delete');
      },
    ],
  ])('drops the failed deployment after %s', async (_move, leave) => {
    await failDeployment();
    await leave();
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();

    await userEvent.type(screen.getByLabelText(/com_ui_name/), ' notes');
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: 'com_ui_save' })[0]).toBeDisabled(),
    );
    expect(mockUpdateGroup).toHaveBeenCalledWith({ id: 'g1', payload: { name: 'Standup notes' } });
    expect(mockMakeProduction).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'p3' }));
    expect(mockAddPrompt).toHaveBeenCalledTimes(1);
  });

  it('leaves a version deployed by hand during the save as the last word', async () => {
    let fail: (error: Error) => void = () => undefined;
    await saveNewText(new Promise((_resolve, reject) => (fail = reject)));
    await press('com_ui_deploy com_ui_version_var:1');
    mockMakeProduction.mockClear();
    await act(async () => fail(new Error('deploy failed')));

    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
    expect(mockMakeProduction).not.toHaveBeenCalled();
  });

  it('does not deploy a failed revision while another version, picked mid-save, is open', async () => {
    let fail: (error: Error) => void = () => undefined;
    await saveNewText(new Promise((_resolve, reject) => (fail = reject)));
    await press('com_ui_version_var:1');
    await act(async () => fail(new Error('deploy failed')));

    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/com_ui_name/), ' notes');
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await waitFor(() => expect(mockUpdateGroup).toHaveBeenCalled());
    expect(mockMakeProduction).not.toHaveBeenCalled();
  });

  it('leaves a version picked mid-save unedited once the save lands', async () => {
    let deploy: (response: unknown) => void = () => undefined;
    await saveNewText(new Promise((resolve) => (deploy = resolve)));
    await press('com_ui_version_var:1');
    const picked = screen.getByLabelText<HTMLTextAreaElement>(/^com_ui_prompt_text\*?$/).value;
    await act(async () => deploy({}));

    expect(screen.getByLabelText(/^com_ui_prompt_text\*?$/)).toHaveValue(picked);
    expect(screen.getAllByRole('button', { name: 'com_ui_save' })[0]).toBeDisabled();
  });

  it('leaves a version deployed by hand while the new revision is still being saved', async () => {
    mockAlwaysMakeProd = true;
    let create: (response: unknown) => void = () => undefined;
    mockAddPrompt.mockReturnValueOnce(new Promise((resolve) => (create = resolve)));
    mount();
    await userEvent.type(screen.getByLabelText(/^com_ui_prompt_text\*?$/), ' again');
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await press('com_ui_deploy com_ui_version_var:1');
    mockMakeProduction.mockClear();
    await act(async () => create({ prompt: version('p3', 'new text', '2026-11-03') }));

    expect(mockMakeProduction).not.toHaveBeenCalled();
  });

  it('does not deploy a failed revision once a newer one is saved without auto-deploy', async () => {
    await failDeployment();
    mockAlwaysMakeProd = false;
    mockAddPrompt.mockResolvedValue({ prompt: { _id: 'p4', prompt: 'newer', groupId: 'g1' } });
    await userEvent.type(screen.getByLabelText(/^com_ui_prompt_text\*?$/), ' again');
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    await waitFor(() => expect(mockAddPrompt).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument(),
    );
    expect(mockMakeProduction).not.toHaveBeenCalled();
  });

  it('offers only Delete prompt when one version is left', () => {
    mockPrompts = [version('p2', 'Summarize {{topic}}', '2026-11-02T00:00:00.000Z')];
    mount();
    expect(screen.getByRole('button', { name: 'com_ui_prompt_delete' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_more_options' })).not.toBeInTheDocument();
  });

  it.each([
    { picked: 2, live: true },
    { picked: 1, live: false },
  ])('says which version the menu deletes (version $picked)', async ({ picked, live }) => {
    mount();
    const pane = screen.getByRole('complementary', { name: 'com_ui_prompt_version_history' });
    await userEvent.click(
      within(pane).getByRole('button', { name: `com_ui_version_var:${picked}` }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_more_options' }));
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_prompt_delete_version' }),
    );
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(`com_ui_delete_confirm_prompt_version_var:${picked},Standup`);
    expect(within(dialog).queryByText('com_ui_delete_prompt_version_live') != null).toBe(live);
  });

  it('loads an older version into the editor when it is picked', async () => {
    mount();
    const pane = screen.getByRole('complementary', { name: 'com_ui_prompt_version_history' });
    await userEvent.click(within(pane).getByRole('button', { name: 'com_ui_version_var:1' }));
    expect(screen.getByLabelText(/^com_ui_prompt_text\*?$/)).toHaveValue('Older text');
  });

  it('deploys a version from its card in the history', async () => {
    mount();
    const pane = screen.getByRole('complementary', { name: 'com_ui_prompt_version_history' });
    await userEvent.click(
      within(pane).getByRole('button', { name: 'com_ui_deploy com_ui_version_var:1' }),
    );
    expect(mockMakeProduction).toHaveBeenCalledWith({
      id: 'p1',
      groupId: 'g1',
      productionPrompt: { prompt: 'Older text' },
    });
  });

  it('puts the required-field message on the label line and saves nothing', async () => {
    mount();
    const name = screen.getByLabelText(/com_ui_name/);
    await userEvent.clear(name);
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_save' })[0]);
    const labelLine = name.parentElement?.firstElementChild as HTMLElement;
    expect(await within(labelLine).findByRole('alert')).toHaveTextContent(
      'com_ui_prompt_name_required',
    );
    expect(name).toHaveAttribute('aria-invalid', 'true');
    expect(mockUpdateGroup).not.toHaveBeenCalled();
    expect(mockAddPrompt).not.toHaveBeenCalled();
  });

  it('is the same page, read only and without Save or history, for someone who cannot edit', () => {
    mockCanEdit = false;
    mount();
    expect(screen.getByLabelText(/com_ui_name/)).toHaveAttribute('readonly');
    expect(screen.getByLabelText(/^com_ui_prompt_text\*?$/)).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: 'com_ui_save' })).not.toBeInTheDocument();
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('com_agents_editor_view_only');
  });

  it('offers a retry rather than "not found" when the server fails', () => {
    mockGroup = undefined;
    mockGroupStatus = 500;
    mount();
    expect(screen.getByText('com_ui_prompt_load_error')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeInTheDocument();
    expect(screen.queryByText('com_ui_unavailable_description')).not.toBeInTheDocument();
  });

  it('shows a card with a way back when the prompt cannot be loaded', async () => {
    mockGroup = undefined;
    const onLeave = mount();
    expect(screen.getByText('com_ui_unavailable_description')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_back_to_prompts' }));
    expect(onLeave).toHaveBeenCalled();
  });
});
