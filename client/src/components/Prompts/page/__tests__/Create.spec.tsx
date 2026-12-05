import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import PromptPage from '../Page';

const mockMutate = jest.fn();
let mockOnSuccess: ((response: { prompt: { groupId: string } }) => void) | undefined;
let mockOnError: ((error: unknown) => void) | undefined;
let mockHasAccess = true;

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useMediaQuery: () => true,
  useToastContext: () => ({ showToast: jest.fn() }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => mockHasAccess,
  useClockFormat: () => false,
  useCategories: () => ({ categories: [] }),
  usePromptContent: () => ({ text: '', isLoading: false, error: undefined, refetch: jest.fn() }),
}));
jest.mock('~/Providers', () => ({
  usePromptGroupsContext: () => ({ hasAccess: true }),
}));
jest.mock('~/hooks/Prompts/usePromptGroupPermissions', () => ({
  __esModule: true,
  default: () => ({ isLoading: false, isExternal: false, canView: false, canEdit: false }),
}));
jest.mock('~/hooks/Nav/useDrawerViewport', () => ({ __esModule: true, default: () => false }));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({ __esModule: true, default: () => null }));
jest.mock('~/data-provider', () => ({
  useGetPromptGroup: jest.fn(() => ({ data: undefined, isLoading: false, refetch: jest.fn() })),
  useGetPrompts: () => ({ data: [], isLoading: false }),
  useUpdatePromptGroup: () => ({ mutateAsync: jest.fn() }),
  useAddPromptToGroup: () => ({ mutateAsync: jest.fn() }),
  useMakePromptProduction: () => ({ mutateAsync: jest.fn() }),
  useCreatePrompt: (options: {
    onSuccess?: typeof mockOnSuccess;
    onError?: typeof mockOnError;
  }) => {
    mockOnSuccess = options.onSuccess;
    mockOnError = options.onError;
    return { mutate: mockMutate, isLoading: false };
  },
}));
jest.mock('../Settings', () => ({
  __esModule: true,
  default: () => <div data-testid="settings" />,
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

function mount(onOpen = jest.fn(), onLeave = jest.fn()) {
  const { getByTestId } = render(
    <MemoryRouter>
      <PromptPage promptId="new" onLeave={onLeave} onOpen={onOpen} />
    </MemoryRouter>,
  );
  return { onOpen, onLeave, getByTestId };
}

describe('PromptPage in create mode', () => {
  beforeEach(() => {
    mockMutate.mockReset();
    mockHasAccess = true;
  });

  it('opens on the empty form with the name focused and Create off', () => {
    mount();
    expect(screen.getByLabelText(/com_ui_name/)).toHaveFocus();
    expect(screen.getByLabelText(/com_ui_name/)).toHaveValue('');
    expect(screen.getAllByRole('button', { name: 'com_ui_create' })[0]).toBeDisabled();
    expect(screen.getByRole('button', { name: 'com_ui_back_to_prompts' })).toBeInTheDocument();
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    expect(screen.getByTestId('settings')).toBeInTheDocument();
  });

  it('creates the prompt with its group fields and opens it once it exists', async () => {
    const { onOpen } = mount();
    await userEvent.type(screen.getByLabelText(/com_ui_name/), ' Standup ');
    await userEvent.type(screen.getByLabelText(/com_ui_description/), 'Daily');
    await userEvent.type(screen.getByLabelText(/^com_ui_prompt_text\*?$/), 'Summarize');
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_create' })[0]);
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(mockMutate).toHaveBeenCalledWith({
      prompt: { type: 'text', prompt: 'Summarize' },
      group: { name: 'Standup', category: '', oneliner: 'Daily' },
    });
    mockOnSuccess?.({ prompt: { groupId: 'g9' } });
    expect(onOpen).toHaveBeenCalledWith('g9');
  });

  it('keeps the draft and offers a retry when the create fails', async () => {
    mount();
    await userEvent.type(screen.getByLabelText(/com_ui_name/), 'Standup');
    await userEvent.type(screen.getByLabelText(/^com_ui_prompt_text\*?$/), 'Summarize');
    await userEvent.click(screen.getAllByRole('button', { name: 'com_ui_create' })[0]);
    await waitFor(() => expect(mockMutate).toHaveBeenCalled());
    mockOnError?.(new Error('boom'));
    expect(await screen.findByText('com_agents_editor_save_failed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeInTheDocument();
    expect(screen.getByLabelText(/com_ui_name/)).toHaveValue('Standup');
  });

  it('does not reopen the page for a prompt that lands after it was left', async () => {
    const onOpen = jest.fn();
    const { unmount } = render(
      <MemoryRouter>
        <PromptPage promptId="new" onLeave={jest.fn()} onOpen={onOpen} />
      </MemoryRouter>,
    );
    unmount();
    mockOnSuccess?.({ prompt: { groupId: 'g9' } });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('leaves straight away while nothing has been typed', async () => {
    const { onLeave } = mount();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_back_to_prompts' }));
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  it('asks before dropping a draft', async () => {
    const { onLeave } = mount();
    await userEvent.type(screen.getByLabelText(/com_ui_name/), 'Standup');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_back_to_prompts' }));
    expect(onLeave).not.toHaveBeenCalled();
    expect(
      screen.getByRole('button', { name: 'com_agents_editor_leave_save' }),
    ).toBeInTheDocument();
  });
});
