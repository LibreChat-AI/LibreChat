import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TChatProject } from 'librechat-data-provider';
import type * as ReactModule from 'react';
import type { ReactNode } from 'react';
import ProjectInstructionsDialog from './ProjectInstructionsDialog';

const mockMutate = jest.fn();
const mockInvalidateQueries = jest.fn();
const mockShowToast = jest.fn();

jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));

jest.mock('@librechat/client', () => {
  const React = jest.requireActual<typeof ReactModule>('react');
  return {
    cn: (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' '),
    Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
      React.createElement('button', props, children),
    Textarea: React.forwardRef<
      HTMLTextAreaElement,
      React.TextareaHTMLAttributes<HTMLTextAreaElement>
    >((props, ref) => React.createElement('textarea', { ...props, ref })),
    Spinner: () => React.createElement('span', { 'data-testid': 'spinner' }),
    InfoHoverCard: ({
      label,
      text,
      disabled,
    }: {
      label?: string;
      text?: string;
      disabled?: boolean;
    }) => React.createElement('button', { type: 'button', 'aria-label': label ?? text, disabled }),
    OGDialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? React.createElement(React.Fragment, null, children) : null,
    OGDialogContent: ({ children }: { children: ReactNode }) =>
      React.createElement('section', { role: 'dialog' }, children),
    OGDialogHeader: ({ children }: { children: ReactNode }) =>
      React.createElement('header', null, children),
    OGDialogTitle: ({ children }: { children: ReactNode }) =>
      React.createElement('h2', null, children),
    OGDialogFooter: ({ children }: { children: ReactNode }) =>
      React.createElement('footer', null, children),
    OGDialogClose: ({ children }: { children: ReactNode }) =>
      React.createElement(React.Fragment, null, children),
    useToastContext: () => ({ showToast: mockShowToast }),
  };
});

jest.mock('~/data-provider', () => {
  const React = jest.requireActual<typeof ReactModule>('react');
  return {
    useUpdateProjectMutation: () => {
      const [isLoading, setIsLoading] = React.useState(false);
      const mutate = (
        payload: unknown,
        callbacks: {
          onSuccess?: (...args: unknown[]) => void;
          onError?: (...args: unknown[]) => void;
        },
      ) => {
        setIsLoading(true);
        mockMutate(payload, {
          onSuccess: (...args: unknown[]) => {
            setIsLoading(false);
            callbacks.onSuccess?.(...args);
          },
          onError: (...args: unknown[]) => {
            setIsLoading(false);
            callbacks.onError?.(...args);
          },
        });
      };
      return { mutate, isLoading };
    },
    useGetStartupConfig: () => ({ data: undefined }),
  };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, options?: { name?: string | number }) => {
    const translations: Record<string, string> = {
      com_ui_project_instructions: 'Instructions',
      com_ui_project_instructions_label: 'Workspace instructions',
      com_ui_project_instructions_help: 'Additional context',
      com_ui_project_instructions_error: 'Could not save project instructions',
      com_ui_project_conflict_error: 'Project changed elsewhere',
      com_ui_save: 'Save',
      com_ui_saving: 'Saving',
      com_ui_cancel: 'Cancel',
    };
    return (translations[key] ?? key).replace('{{name}}', String(options?.name ?? ''));
  },
}));

const project = {
  _id: 'project-1',
  name: 'Writing project',
  instructions: 'Use a concise tone.',
  contextRevision: 3,
  conversationCount: 0,
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
} as TChatProject;

describe('ProjectInstructionsDialog', () => {
  beforeEach(() => jest.clearAllMocks());

  it('keeps a typed draft when the project is read again, and starts over when reopened', () => {
    const dialog = (open: boolean, instructions: string) => (
      <ProjectInstructionsDialog
        open={open}
        onOpenChange={jest.fn()}
        project={{ ...project, instructions }}
      />
    );
    const { rerender } = render(dialog(true, 'Use a concise tone.'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Not saved yet' } });

    rerender(dialog(true, 'Changed by the owner.'));
    expect(screen.getByRole('textbox')).toHaveValue('Not saved yet');

    rerender(dialog(false, 'Changed by the owner.'));
    rerender(dialog(true, 'Changed by the owner.'));
    expect(screen.getByRole('textbox')).toHaveValue('Changed by the owner.');
  });

  it('drops the draft when the open dialog moves to another project', () => {
    const dialog = (next: TChatProject) => (
      <ProjectInstructionsDialog open={true} onOpenChange={jest.fn()} project={next} />
    );
    const { rerender } = render(dialog(project));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Not saved yet' } });

    rerender(dialog({ ...project, _id: 'project-2', instructions: 'Another tone.' }));

    expect(screen.getByRole('textbox')).toHaveValue('Another tone.');
  });

  it('saves a draft against the text it started from, until the person has seen the conflict', async () => {
    mockMutate.mockImplementationOnce((_payload, callbacks) =>
      callbacks.onError({ response: { status: 409, data: { code: 'CHAT_PROJECT_CONFLICT' } } }),
    );
    const dialog = (instructions: string, contextRevision: number) => (
      <ProjectInstructionsDialog
        open={true}
        onOpenChange={jest.fn()}
        project={{ ...project, instructions, contextRevision }}
      />
    );
    const { rerender } = render(dialog('Use a concise tone.', 3));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Not saved yet' } });
    rerender(dialog('Changed by another editor.', 4));

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save' })));
    expect(mockMutate.mock.calls[0][0]).toMatchObject({ contextRevision: 3 });

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save' })));
    expect(mockMutate.mock.calls[1][0]).toMatchObject({ contextRevision: 4 });
  });

  it('keeps up with revisions that leave the text alone', async () => {
    const dialog = (contextRevision: number) => (
      <ProjectInstructionsDialog
        open={true}
        onOpenChange={jest.fn()}
        project={{ ...project, contextRevision }}
      />
    );
    const { rerender } = render(dialog(3));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Not saved yet' } });
    rerender(dialog(4));

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save' })));
    expect(mockMutate.mock.calls[0][0]).toMatchObject({ contextRevision: 4 });
  });

  it('shows a change made elsewhere when nothing has been typed', () => {
    const dialog = (instructions: string) => (
      <ProjectInstructionsDialog
        open={true}
        onOpenChange={jest.fn()}
        project={{ ...project, instructions }}
      />
    );
    const { rerender } = render(dialog('Use a concise tone.'));
    rerender(dialog('Changed by the owner.'));
    expect(screen.getByRole('textbox')).toHaveValue('Changed by the owner.');
  });

  it('keeps the edited draft after a failed save and closes only after success', async () => {
    function Editor() {
      const [open, setOpen] = useState(true);
      return <ProjectInstructionsDialog open={open} onOpenChange={setOpen} project={project} />;
    }
    mockMutate.mockImplementationOnce((_payload, callbacks) =>
      callbacks.onError(new Error('Save unavailable')),
    );
    render(<Editor />);
    const textarea = screen.getByRole('textbox', { name: 'Instructions' });
    fireEvent.change(textarea, { target: { value: 'Keep this unsaved draft.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(textarea).toHaveValue('Keep this unsaved draft.');

    mockMutate.mockImplementationOnce((_payload, callbacks) => callbacks.onSuccess(project));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('sends the project revision and keeps the draft when the save conflicts', async () => {
    const onOpenChange = jest.fn();
    mockMutate.mockImplementationOnce((_payload, callbacks) =>
      callbacks.onError({ response: { status: 409, data: { code: 'CHAT_PROJECT_CONFLICT' } } }),
    );
    render(<ProjectInstructionsDialog open onOpenChange={onOpenChange} project={project} />);
    const textarea = screen.getByRole('textbox', { name: 'Instructions' });
    fireEvent.change(textarea, { target: { value: 'Keep this unsaved draft.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(mockShowToast).toHaveBeenCalledTimes(1));
    expect(mockMutate.mock.calls[0][0]).toMatchObject({ contextRevision: 3 });
    expect(mockShowToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Project changed elsewhere' }),
    );
    expect(mockInvalidateQueries).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['project', 'project-1'] }),
    );
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(textarea).toHaveValue('Keep this unsaved draft.');
  });

  it('protects the draft and dismissal controls while a save is pending', async () => {
    let pendingCallbacks: { onSuccess: () => void; onError: (error: unknown) => void } | undefined;
    mockMutate.mockImplementationOnce((_payload, callbacks) => {
      pendingCallbacks = callbacks;
    });

    render(<ProjectInstructionsDialog open onOpenChange={jest.fn()} project={project} />);
    const textarea = screen.getByRole('textbox', { name: 'Instructions' });
    fireEvent.change(textarea, { target: { value: 'Draft A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(textarea).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();

    await act(async () => pendingCallbacks?.onError(new Error('Save unavailable')));
    await waitFor(() => expect(textarea).not.toHaveAttribute('readonly'));
    expect(screen.getByRole('button', { name: 'Cancel' })).not.toBeDisabled();
    expect(textarea).toHaveValue('Draft A');
  });

  it('does not close a newer editing session when an old save completes', async () => {
    let pendingCallbacks: { onSuccess: () => void; onError: (error: unknown) => void } | undefined;
    mockMutate.mockImplementationOnce((_payload, callbacks) => {
      pendingCallbacks = callbacks;
    });

    const onOpenChange = jest.fn();
    const dialog = (open: boolean) => (
      <ProjectInstructionsDialog open={open} onOpenChange={onOpenChange} project={project} />
    );
    const { rerender } = render(dialog(true));
    fireEvent.change(screen.getByRole('textbox', { name: 'Instructions' }), {
      target: { value: 'Draft A' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));

    rerender(dialog(false));
    rerender(dialog(true));
    await act(async () => pendingCallbacks?.onSuccess());

    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
