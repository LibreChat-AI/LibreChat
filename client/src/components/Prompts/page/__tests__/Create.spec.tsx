import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import PromptPage from '../Page';

const mockCreate = jest.fn();

/** The HTTP boundary is the only thing replaced: the mutation, the form and its controls run
 *  as in the app. Anything else the page reads answers with an empty list. */
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: new Proxy(actual.dataService, {
      get: (target, key) => {
        if (key === 'createPrompt') {
          return (...args: unknown[]) => mockCreate(...args);
        }
        return () => Promise.resolve([]);
      },
    }),
  };
});
jest.mock('~/hooks/Roles/useHasAccess', () => ({ __esModule: true, default: () => true }));
jest.mock('~/hooks/Nav/useDrawerViewport', () => ({ __esModule: true, default: () => false }));
jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({ __esModule: true, default: () => null }));

function mount() {
  const onOpen = jest.fn();
  const onLeave = jest.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <RecoilRoot>
        <ToastProvider>
          <MemoryRouter>
            <PromptPage promptId="new" onLeave={onLeave} onOpen={onOpen} />
          </MemoryRouter>
        </ToastProvider>
      </RecoilRoot>
    </QueryClientProvider>,
  );
  return { onOpen, onLeave, unmount, client };
}

const create = () => screen.getAllByRole('button', { name: 'Create' })[0];
const nameField = () => screen.getByLabelText(/^Name/);
const textField = () => screen.getByLabelText(/^Text/);

describe('PromptPage in create mode', () => {
  beforeEach(() => {
    mockCreate.mockReset();
  });

  it('opens on the empty form with the name focused and Create off', () => {
    mount();
    expect(nameField()).toHaveFocus();
    expect(nameField()).toHaveValue('');
    expect(create()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Back to Prompts' })).toBeInTheDocument();
    expect(screen.getByText('Settings')).toBeInTheDocument();
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
  });

  it('lists the variables found in the text as it is typed', async () => {
    mount();
    await userEvent.type(textField(), 'Hello {{{{who}}');
    expect(await screen.findByText('Variables')).toBeInTheDocument();
    expect(screen.getByText('who')).toBeInTheDocument();
  });

  it('creates the prompt with its group fields and opens it once it exists', async () => {
    mockCreate.mockResolvedValue({ prompt: { groupId: 'g9', _id: 'p1' }, group: { _id: 'g9' } });
    const { onOpen } = mount();
    await userEvent.type(nameField(), ' Standup ');
    await userEvent.type(screen.getByLabelText('Description'), 'Daily');
    await userEvent.type(textField(), 'Summarize');
    await userEvent.click(create());
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('g9'));
    expect(mockCreate).toHaveBeenCalledWith({
      prompt: { type: 'text', prompt: 'Summarize' },
      group: { name: 'Standup', category: '', oneliner: 'Daily' },
    });
  });

  it('locks the form while the prompt is created, so it cannot be sent twice', async () => {
    mockCreate.mockReturnValue(new Promise(() => undefined));
    mount();
    await userEvent.type(nameField(), 'Standup');
    await userEvent.type(textField(), 'Summarize');
    await userEvent.click(create());
    await waitFor(() => expect(create()).toHaveAttribute('aria-busy', 'true'));
    expect(nameField()).toBeDisabled();
    expect(textField()).toBeDisabled();
    expect(create()).toBeDisabled();
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('keeps the draft and offers a retry when the create fails', async () => {
    mockCreate.mockRejectedValueOnce(new Error('boom'));
    const { onOpen } = mount();
    await userEvent.type(nameField(), 'Standup');
    await userEvent.type(textField(), 'Summarize');
    await userEvent.click(create());
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(nameField()).toHaveValue('Standup');
    expect(onOpen).not.toHaveBeenCalled();
    mockCreate.mockResolvedValue({ prompt: { groupId: 'g9' }, group: { _id: 'g9' } });
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('g9'));
  });

  it('does not reopen the page for a prompt that lands after it was left', async () => {
    let finish: (value: unknown) => void = () => undefined;
    mockCreate.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const { onOpen, onLeave, unmount, client } = mount();
    /* The section drops the page when it is left. */
    onLeave.mockImplementation(unmount);
    await userEvent.type(nameField(), 'Standup');
    await userEvent.type(textField(), 'Summarize');
    await userEvent.click(create());
    await userEvent.click(screen.getByRole('button', { name: 'Back to Prompts' }));
    expect(onLeave).toHaveBeenCalledTimes(1);
    finish({ prompt: { groupId: 'g9' }, group: { _id: 'g9' } });
    /* The mutation outlives the page, so its success handling runs after the leave. */
    await waitFor(() =>
      expect(
        client
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state.status),
      ).toEqual(['success']),
    );
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('asks before dropping a draft', async () => {
    const { onLeave } = mount();
    await userEvent.type(nameField(), 'Standup');
    await userEvent.click(screen.getByRole('button', { name: 'Back to Prompts' }));
    expect(onLeave).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save and leave' })).toBeInTheDocument();
  });

  it('leaves straight away while nothing has been typed', async () => {
    const { onLeave } = mount();
    await userEvent.click(screen.getByRole('button', { name: 'Back to Prompts' }));
    expect(onLeave).toHaveBeenCalledTimes(1);
  });
});
