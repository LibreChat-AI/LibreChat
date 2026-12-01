import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import Files from '../Files';

const mockRemove = jest.fn();
const mockUpload = jest.fn().mockResolvedValue({});

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
}));
let mockFilesFailed = false;
const mockRefetch = jest.fn();

jest.mock('~/data-provider', () => ({
  useListSkillFilesQuery: () =>
    mockFilesFailed
      ? { data: undefined, isError: true, refetch: mockRefetch }
      : {
          data: {
            files: [
              { relativePath: 'references/guide.md' },
              { relativePath: 'scripts/run.sh' },
              { relativePath: 'LICENSE.txt' },
            ],
          },
          isError: false,
          refetch: mockRefetch,
        },
  useUploadSkillFileMutation: () => ({ mutateAsync: mockUpload, isLoading: false }),
  useDeleteSkillFileMutation: () => ({ mutate: mockRemove }),
}));

function mount(props: Partial<React.ComponentProps<typeof Files>> = {}) {
  const onOpen = jest.fn();
  render(<Files skillId="s1" active={null} editable={true} onOpen={onOpen} {...props} />);
  return onOpen;
}

describe('Files', () => {
  beforeEach(() => {
    mockRemove.mockClear();
    mockUpload.mockClear();
  });

  it('offers a retry when the file list could not be read', async () => {
    mockFilesFailed = true;
    try {
      mount();
      expect(screen.getByText('com_ui_skill_files_load_error')).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
      expect(mockRefetch).toHaveBeenCalled();
    } finally {
      mockFilesFailed = false;
    }
  });

  it('lists SKILL.md first as the instructions and marks the open one', () => {
    mount({ active: 'LICENSE.txt' });
    const rows = screen.getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('SKILL.md');
    expect(screen.getByRole('button', { name: 'LICENSE.txt' })).toHaveAttribute(
      'aria-current',
      'true',
    );
    expect(screen.getByRole('button', { name: 'SKILL.md' })).not.toHaveAttribute('aria-current');
  });

  it('opens a file, and SKILL.md returns to the instructions', async () => {
    const onOpen = mount({ active: 'LICENSE.txt' });
    await userEvent.click(screen.getByRole('button', { name: 'LICENSE.txt' }));
    expect(onOpen).toHaveBeenLastCalledWith('LICENSE.txt');
    await userEvent.click(screen.getByRole('button', { name: 'SKILL.md' }));
    expect(onOpen).toHaveBeenLastCalledWith(null);
  });

  it('expands a folder to reach the files in it', async () => {
    const onOpen = mount();
    expect(screen.queryByRole('button', { name: 'guide.md' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'references' }));
    await userEvent.click(screen.getByRole('button', { name: 'guide.md' }));
    expect(onOpen).toHaveBeenLastCalledWith('references/guide.md');
  });

  it('deletes a file only after confirming, and never offers it for SKILL.md', async () => {
    mount();
    expect(screen.queryByRole('button', { name: /com_ui_skill_file_delete:SKILL.md/ })).toBeNull();
    await userEvent.click(
      screen.getByRole('button', { name: 'com_ui_skill_file_delete:LICENSE.txt' }),
    );
    expect(mockRemove).not.toHaveBeenCalled();
    expect(screen.getByText('com_ui_skill_file_delete_confirm:LICENSE.txt')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_delete' }));
    expect(mockRemove).toHaveBeenCalledWith({ skillId: 's1', relativePath: 'LICENSE.txt' });
  });

  it('uploads picked files to the skill', async () => {
    mount();
    const file = new File(['hi'], 'notes.md', { type: 'text/markdown' });
    await userEvent.upload(document.querySelector('input[type=file]') as HTMLInputElement, file);
    expect(mockUpload).toHaveBeenCalledTimes(1);
    const { skillId, formData } = mockUpload.mock.calls[0][0];
    expect(skillId).toBe('s1');
    expect(formData.get('relativePath')).toBe('notes.md');
  });

  it('is read only when the skill cannot be edited: no add and no delete', () => {
    mount({ editable: false });
    expect(screen.queryByRole('button', { name: 'com_ui_skill_upload_file' })).toBeNull();
    expect(screen.queryByRole('button', { name: /com_ui_skill_file_delete/ })).toBeNull();
  });
});
