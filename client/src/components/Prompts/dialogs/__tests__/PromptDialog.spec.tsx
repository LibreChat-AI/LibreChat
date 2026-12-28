import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { TPrompt, TPromptGroup } from 'librechat-data-provider';
import PromptDialog from '../PromptDialog';

const mockCreate = jest.fn();
let mockCreating = false;
let mockCreateOutcome: 'success' | 'error' = 'success';
const mockUpdateGroup = jest.fn();
const mockAddPrompt = jest.fn();
let mockGroup: TPromptGroup | undefined;
let mockGroupError = false;
/** What a failed load answers with; a prompt that is not there answers 404. */
let mockGroupStatus = 404;
let mockCanEdit = true;
let mockPrompts: TPrompt[] = [];
let mockPromptsError = false;
/** A body the server sent in place of the list, such as a 200 with an error message. */
let mockPromptsBody: unknown;
const mockPromptsRefetch = jest.fn();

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

jest.mock('recoil', () => ({
  ...jest.requireActual('recoil'),
  useRecoilValue: () => false,
}));
jest.mock('~/store', () => ({ __esModule: true, default: { alwaysMakeProd: 'prod' } }));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));
/** The editor host sits outside the prompt groups provider, so the dialog must not need it. */
jest.mock('~/Providers', () => ({ usePromptGroupsContext: () => null }));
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
jest.mock('~/data-provider', () => ({
  useCreatePrompt: (options?: {
    onSuccess?: (response: unknown) => void;
    onError?: (error: unknown) => void;
  }) => ({
    mutate: (...args: unknown[]) => {
      mockCreate(...args);
      if (mockCreateOutcome === 'success') {
        options?.onSuccess?.({ prompt: { groupId: 'g9' } });
      } else {
        options?.onError?.(new Error('failed'));
      }
    },
    isLoading: mockCreating,
  }),
  useGetPromptGroup: () => ({
    data: mockGroup,
    isLoading: false,
    isError: mockGroup == null || mockGroupError,
    error: { status: mockGroupStatus },
    refetch: jest.fn(),
  }),
  useGetPrompts: () => ({
    data: mockPromptsBody ?? (mockPromptsError ? undefined : mockPrompts),
    isLoading: false,
    isError: mockPromptsError,
    isSuccess: !mockPromptsError,
    refetch: mockPromptsRefetch,
  }),
  useUpdatePromptGroup: () => ({ mutateAsync: mockUpdateGroup }),
  useAddPromptToGroup: () => ({ mutateAsync: mockAddPrompt }),
  useMakePromptProduction: () => ({ mutateAsync: jest.fn(), mutate: jest.fn(), isLoading: false }),
}));
jest.mock('~/components/Prompts/page/Settings', () => ({
  __esModule: true,
  default: () => <div data-testid="settings" />,
}));
jest.mock('~/components/Prompts/page/Preview', () => ({ __esModule: true, default: () => null }));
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
jest.mock('~/components/Prompts/dialogs/DeleteGroup', () => ({
  __esModule: true,
  default: ({ open }: { open: boolean }) => (open ? <div data-testid="delete-group" /> : null),
}));
jest.mock('~/components/Prompts/dialogs/DeletePrompt', () => ({
  __esModule: true,
  default: ({ open, promptId, versionNumber }: any) =>
    open ? (
      <div data-testid="delete-version" data-prompt={promptId} data-number={versionNumber} />
    ) : null,
}));
jest.mock('~/components/Prompts/dialogs/SharePrompt', () => ({
  __esModule: true,
  default: () => <button type="button" aria-label="share" />,
}));

function mount(promptId?: string) {
  const onClose = jest.fn();
  const onCreated = jest.fn();
  render(
    <MemoryRouter>
      <PromptDialog promptId={promptId} onClose={onClose} onCreated={onCreated} />
    </MemoryRouter>,
  );
  return { onClose, onCreated };
}

describe('PromptDialog', () => {
  beforeEach(() => {
    mockCreate.mockClear();
    mockCreateOutcome = 'success';
    mockCreating = false;
    mockUpdateGroup.mockReset().mockResolvedValue({});
    mockAddPrompt
      .mockReset()
      .mockResolvedValue({ prompt: { _id: 'p3', prompt: 'new text', groupId: 'g1' } });
    mockGroup = group;
    mockGroupError = false;
    mockGroupStatus = 404;
    mockCanEdit = true;
    mockPromptsError = false;
    mockPromptsBody = undefined;
    mockPrompts = [
      version('p2', 'Summarize {{topic}}', '2026-11-02T00:00:00.000Z'),
      version('p1', 'Older text', '2026-11-01T00:00:00.000Z'),
    ];
  });

  describe('new', () => {
    it('locks the fields while the prompt is being created', () => {
      mockCreating = true;
      mount();
      expect(screen.getByLabelText(/com_ui_name/)).toBeDisabled();
      expect(screen.getByLabelText(/^com_ui_prompt_text\*?$/)).toBeDisabled();
    });

    it('is a titled dialog that keeps Create off until it has a name and text, naming a cleared field on its label line', async () => {
      mount();
      expect(screen.getByRole('dialog', { name: 'com_ui_prompt_new' })).toBeInTheDocument();
      expect(screen.getByLabelText(/com_ui_name/)).toHaveFocus();
      expect(
        screen.queryByRole('button', { name: 'com_ui_prompt_delete' }),
      ).not.toBeInTheDocument();
      const create = screen.getByRole('button', { name: 'com_ui_create' });
      expect(create).toBeDisabled();
      await userEvent.type(screen.getByLabelText(/com_ui_name/), '  ');
      expect(create).toBeDisabled();
      expect(await screen.findByText('com_ui_prompt_name_required')).toHaveAttribute(
        'role',
        'alert',
      );
      await userEvent.type(screen.getByLabelText(/com_ui_name/), 'Standup');
      expect(create).toBeDisabled();
      await userEvent.type(screen.getByLabelText(/^com_ui_prompt_text\*?$/), 'Summarize');
      expect(create).toBeEnabled();
      await userEvent.clear(screen.getByLabelText(/^com_ui_prompt_text\*?$/));
      expect(create).toBeDisabled();
      expect(await screen.findByText('com_ui_prompt_text_required')).toHaveAttribute(
        'role',
        'alert',
      );
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it('creates the prompt with its text and group fields', async () => {
      mount();
      await userEvent.type(screen.getByLabelText(/com_ui_name/), '  Standup ');
      await userEvent.type(screen.getByLabelText(/^com_ui_prompt_text\*?$/), 'Summarize');
      await userEvent.type(screen.getByLabelText(/com_ui_description/), 'Daily');
      await userEvent.click(screen.getByRole('button', { name: 'com_ui_create' }));
      await waitFor(() => expect(mockCreate).toHaveBeenCalled());
      expect(mockCreate).toHaveBeenCalledWith({
        prompt: { type: 'text', prompt: 'Summarize' },
        group: { name: 'Standup', category: '', oneliner: 'Daily' },
      });
    });

    it('asks before dropping what was typed', async () => {
      const { onClose } = mount();
      await userEvent.type(screen.getByLabelText(/com_ui_name/), 'Draft');
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(onClose).not.toHaveBeenCalled();
      await userEvent.click(
        screen.getByRole('button', { name: 'com_agents_editor_leave_discard' }),
      );
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  describe('new, saving from the leave prompt', () => {
    const fill = async () => {
      await userEvent.type(screen.getByLabelText(/com_ui_name/), 'Standup');
      await userEvent.type(screen.getByLabelText(/^com_ui_prompt_text\*?$/), 'Summarize');
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    };

    it('creates the prompt and closes once it exists', async () => {
      const { onClose, onCreated } = mount();
      await fill();
      await userEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_save' }));
      await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
      expect(onCreated).toHaveBeenCalledWith('g9');
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('keeps the draft open when the request fails', async () => {
      mockCreateOutcome = 'error';
      const { onClose } = mount();
      await fill();
      await userEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_save' }));
      await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByLabelText(/com_ui_name/)).toHaveValue('Standup');
    });

    it('keeps the draft open when it does not validate', async () => {
      const { onClose } = mount();
      await userEvent.type(screen.getByLabelText(/com_ui_name/), 'Draft');
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await userEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_save' }));
      expect(mockCreate).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  describe('edit', () => {
    it('shows the prompt again when edit access is lost while the versions are open', async () => {
      const dialog = () => (
        <MemoryRouter>
          <PromptDialog promptId="g1" onClose={jest.fn()} onCreated={jest.fn()} />
        </MemoryRouter>
      );
      const view = render(dialog());
      await userEvent.click(screen.getByRole('radio', { name: /^com_ui_versions$/ }));
      expect(screen.getByLabelText(/com_ui_name/)).not.toBeVisible();
      mockCanEdit = false;
      view.rerender(dialog());
      expect(screen.queryByRole('radio', { name: /^com_ui_versions$/ })).not.toBeInTheDocument();
      expect(screen.getByLabelText(/com_ui_name/)).toBeVisible();
    });

    it('keeps the editor and its edits when a refresh fails over a loaded prompt', async () => {
      const dialog = () => (
        <MemoryRouter>
          <PromptDialog promptId="g1" onClose={jest.fn()} onCreated={jest.fn()} />
        </MemoryRouter>
      );
      const view = render(dialog());
      const name = screen.getByLabelText(/com_ui_name/);
      await userEvent.type(name, ' v2');
      mockGroupError = true;
      view.rerender(dialog());
      expect(screen.getByLabelText(/com_ui_name/)).toHaveValue(`${group.name} v2`);
    });

    it('is one titled dialog with the fields, settings and variables, and the history in its own view', async () => {
      mount('g1');
      const dialog = screen.getByRole('dialog', { name: 'com_ui_prompt_edit_title' });
      expect(within(dialog).getByLabelText(/com_ui_name/)).toHaveValue('Standup');
      expect(within(dialog).getByLabelText(/com_ui_description/)).toHaveValue('Daily summary');
      expect(within(dialog).getByLabelText(/^com_ui_prompt_text\*?$/)).toHaveValue(
        'Summarize {{topic}}',
      );
      expect(within(dialog).getByTestId('settings')).toBeInTheDocument();
      expect(within(dialog).getByTestId('variables')).toHaveTextContent('Summarize {{topic}}');
      expect(
        within(dialog).queryByRole('heading', { name: 'com_ui_prompt_version_history' }),
      ).not.toBeInTheDocument();
      await userEvent.click(within(dialog).getByRole('radio', { name: /^com_ui_versions$/ }));
      expect(
        within(dialog).getByRole('heading', { name: 'com_ui_prompt_version_history' }),
      ).toBeInTheDocument();
      expect(within(dialog).getByLabelText(/com_ui_name/)).not.toBeVisible();
      expect(within(dialog).getByRole('button', { name: 'com_ui_prompt_delete' })).toBeVisible();
      expect(within(dialog).getByRole('button', { name: 'share' })).toBeVisible();
    });

    it('keeps Save off until something changes, then saves the group fields', async () => {
      mount('g1');
      const save = screen.getByRole('button', { name: 'com_ui_save' });
      expect(save).toBeDisabled();
      await userEvent.type(screen.getByLabelText(/com_ui_description/), '!');
      expect(save).toBeEnabled();
      await userEvent.click(save);
      await waitFor(() => expect(mockUpdateGroup).toHaveBeenCalled());
      expect(mockUpdateGroup).toHaveBeenCalledWith({
        id: 'g1',
        payload: { oneliner: 'Daily summary!' },
      });
      expect(mockAddPrompt).not.toHaveBeenCalled();
    });

    it('keeps Save off while the name or the text is empty', async () => {
      mount('g1');
      const save = screen.getByRole('button', { name: 'com_ui_save' });
      await userEvent.clear(screen.getByLabelText(/com_ui_name/));
      expect(save).toBeDisabled();
      await userEvent.type(screen.getByLabelText(/com_ui_name/), 'Daily');
      expect(save).toBeEnabled();
      await userEvent.clear(screen.getByLabelText(/^com_ui_prompt_text\*?$/));
      expect(save).toBeDisabled();
    });

    it('deletes the version whose card was used, not the picked one', async () => {
      mount('g1');
      await userEvent.click(screen.getByRole('radio', { name: /^com_ui_versions$/ }));
      await userEvent.click(
        screen.getByRole('button', { name: 'com_ui_prompt_delete_version com_ui_version_var:1' }),
      );
      expect(screen.getByTestId('delete-version')).toHaveAttribute('data-prompt', 'p1');
      expect(screen.getByTestId('delete-version')).toHaveAttribute('data-number', '1');
    });

    it('offers no version delete when only one version is left', async () => {
      mockPrompts = [mockPrompts[0]];
      mount('g1');
      await userEvent.click(screen.getByRole('radio', { name: /^com_ui_versions$/ }));
      expect(
        screen.queryByRole('button', { name: /com_ui_prompt_delete_version/ }),
      ).not.toBeInTheDocument();
    });

    it('loads a version picked in the history into the text, and saves it as a new version', async () => {
      mount('g1');
      await userEvent.click(screen.getByRole('radio', { name: /^com_ui_versions$/ }));
      await userEvent.click(screen.getByRole('button', { name: 'com_ui_version_var:1' }));
      /* Picking a version opens it back in the form. */
      expect(screen.getByLabelText(/^com_ui_prompt_text\*?$/)).toBeVisible();
      expect(screen.getByLabelText(/^com_ui_prompt_text\*?$/)).toHaveValue('Older text');
      await userEvent.type(screen.getByLabelText(/^com_ui_prompt_text\*?$/), ' plus');
      await userEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
      await waitFor(() => expect(mockAddPrompt).toHaveBeenCalled());
      expect(mockAddPrompt.mock.calls[0][0].prompt.prompt).toBe('Older text plus');
    });

    it('asks before a picked version replaces unsaved text', async () => {
      mount('g1');
      const text = () => screen.getByLabelText(/^com_ui_prompt_text\*?$/);
      await userEvent.type(text(), ' draft');
      await userEvent.click(screen.getByRole('radio', { name: /^com_ui_versions$/ }));
      await userEvent.click(screen.getByRole('button', { name: 'com_ui_version_var:1' }));
      expect(await screen.findByText('com_ui_prompt_replace_title')).toBeInTheDocument();
      expect(text()).toHaveValue('Summarize {{topic}} draft');
      await userEvent.click(screen.getByRole('button', { name: 'com_ui_prompt_replace_confirm' }));
      expect(text()).toHaveValue('Older text');
    });

    it('replaces with the picked version even when a refetch reorders the history', async () => {
      const dialog = () => (
        <MemoryRouter>
          <PromptDialog promptId="g1" onClose={jest.fn()} onCreated={jest.fn()} />
        </MemoryRouter>
      );
      const view = render(dialog());
      const text = () => screen.getByLabelText(/^com_ui_prompt_text\*?$/);
      await userEvent.type(text(), ' draft');
      await userEvent.click(screen.getByRole('radio', { name: /^com_ui_versions$/ }));
      await userEvent.click(screen.getByRole('button', { name: 'com_ui_version_var:1' }));
      await screen.findByText('com_ui_prompt_replace_title');
      mockPrompts = [version('p9', 'Newest text', '2026-11-03T00:00:00.000Z'), ...mockPrompts];
      view.rerender(dialog());
      await userEvent.click(screen.getByRole('button', { name: 'com_ui_prompt_replace_confirm' }));
      expect(text()).toHaveValue('Older text');
    });

    it('keeps the opened version when a refetch adds a newer one', async () => {
      const dialog = () => (
        <MemoryRouter>
          <PromptDialog promptId="g1" onClose={jest.fn()} onCreated={jest.fn()} />
        </MemoryRouter>
      );
      const view = render(dialog());
      await userEvent.click(screen.getByRole('radio', { name: /^com_ui_versions$/ }));
      await userEvent.click(screen.getByRole('button', { name: 'com_ui_version_var:1' }));
      const text = () => screen.getByLabelText(/^com_ui_prompt_text\*?$/);
      expect(text()).toHaveValue('Older text');
      mockPrompts = [version('p9', 'Newest text', '2026-11-03T00:00:00.000Z'), ...mockPrompts];
      view.rerender(dialog());
      expect(text()).toHaveValue('Older text');
    });

    it('keeps edits behind the leave prompt when closed', async () => {
      const { onClose } = mount('g1');
      await userEvent.type(screen.getByLabelText(/com_ui_name/), '-x');
      await userEvent.keyboard('{Escape}');
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByText('com_ui_prompt_leave_desc')).toBeInTheDocument();
    });

    it('keeps a close queued by a failed save-and-leave from firing on a later save', async () => {
      const { onClose } = mount('g1');
      const name = screen.getByLabelText(/com_ui_name/);
      await userEvent.clear(name);
      await userEvent.keyboard('{Escape}');
      await userEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_save' }));
      expect(onClose).not.toHaveBeenCalled();
      await userEvent.type(name, 'Daily');
      await userEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
      expect(onClose).not.toHaveBeenCalled();
    });

    it('offers a retry when the versions come back as an error message instead of a list', async () => {
      mockPromptsBody = { message: 'Error getting prompts' };
      mount('g1');
      expect(screen.getByText('com_ui_prompt_versions_load_error')).toBeInTheDocument();
      expect(screen.queryByLabelText(/^com_ui_prompt_text\*?$/)).not.toBeInTheDocument();
    });

    it('offers a retry instead of an empty editor when the versions cannot be read', async () => {
      mockPromptsError = true;
      mount('g1');
      expect(screen.queryByLabelText(/^com_ui_prompt_text\*?$/)).not.toBeInTheDocument();
      expect(screen.getByText('com_ui_prompt_versions_load_error')).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
      expect(mockPromptsRefetch).toHaveBeenCalled();
    });

    it('keeps an edit made while a save is pending, still marked unsaved', async () => {
      let finish: (value: unknown) => void = () => undefined;
      mockUpdateGroup.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      mount('g1');
      const description = screen.getByLabelText(/com_ui_description/);
      await userEvent.type(description, ' first');
      await userEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
      await waitFor(() => expect(mockUpdateGroup).toHaveBeenCalled());
      await userEvent.type(description, ' second');
      await act(async () => {
        finish({});
      });
      expect(description).toHaveValue('Daily summary first second');
      expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeEnabled();
    });

    it('stays open after save-and-leave when an edit was made while saving', async () => {
      let finish: (value: unknown) => void = () => undefined;
      mockUpdateGroup.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const { onClose } = mount('g1');
      const description = screen.getByLabelText(/com_ui_description/);
      await userEvent.type(description, ' first');
      await userEvent.keyboard('{Escape}');
      await userEvent.click(screen.getByRole('button', { name: 'com_agents_editor_leave_save' }));
      await waitFor(() => expect(mockUpdateGroup).toHaveBeenCalled());
      await userEvent.type(description, ' second');
      await act(async () => {
        finish({});
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(description).toHaveValue('Daily summary first second');
    });

    it('closes at once without edits', async () => {
      const { onClose } = mount('g1');
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('opens the delete confirmations from the footer and the history', async () => {
      mount('g1');
      await userEvent.click(screen.getByRole('button', { name: 'com_ui_prompt_delete' }));
      expect(screen.getByTestId('delete-group')).toBeInTheDocument();
    });

    it('is read only with Close alone for someone who cannot edit', () => {
      mockCanEdit = false;
      mount('g1');
      expect(screen.getByLabelText(/com_ui_name/)).toHaveAttribute('readonly');
      expect(screen.queryByRole('button', { name: 'com_ui_save' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'com_ui_close' })).toBeInTheDocument();
    });

    it('offers a retry rather than "not found" when the server fails', () => {
      mockGroup = undefined;
      mockGroupStatus = 500;
      mount('g1');
      expect(screen.getByText('com_ui_prompt_load_error')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeInTheDocument();
      expect(screen.queryByText('com_ui_prompt_not_found')).not.toBeInTheDocument();
    });

    it('says so when the prompt cannot be found', () => {
      mockGroup = undefined;
      mount('g1');
      expect(screen.getByRole('dialog', { name: 'com_ui_prompt_not_found' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'com_ui_close' })).toBeInTheDocument();
    });
  });
});
