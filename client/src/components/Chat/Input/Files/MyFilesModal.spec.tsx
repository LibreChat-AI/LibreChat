import { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import { MyFilesModal } from './MyFilesModal';

const mockGetFiles = jest.fn((): { data?: never[]; isError?: boolean; refetch?: () => void } => ({
  data: [],
}));

jest.mock('~/data-provider', () => ({
  useGetFiles: () => mockGetFiles(),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/hooks/Files/useFileTrash', () => () => ({ reset: jest.fn() }));

jest.mock('./Table', () => ({
  columns: [],
  DataTable: () => <div data-testid="files-table" />,
}));

function Harness({ trigger }: { trigger: HTMLElement }) {
  const [open, setOpen] = useState(true);
  return <MyFilesModal open={open} onOpenChange={setOpen} triggerRef={{ current: trigger }} />;
}

describe('MyFilesModal focus restoration', () => {
  it('returns focus to the shortcut invoker instead of the account button', async () => {
    const user = userEvent.setup();
    const invoker = document.createElement('button');
    const inertSidebar = document.createElement('div');
    const accountButton = document.createElement('button');
    inertSidebar.setAttribute('inert', '');
    inertSidebar.append(accountButton);
    document.body.append(invoker, inertSidebar);
    invoker.focus();

    render(<Harness trigger={accountButton} />);
    await user.click(await screen.findByRole('button', { name: 'Close' }));

    await waitFor(() => expect(invoker).toHaveFocus());
  });

  it('falls back to the account button when the dialog opens from its menu', async () => {
    const user = userEvent.setup();
    const menu = document.createElement('div');
    const menuItem = document.createElement('button');
    const accountButton = document.createElement('button');
    menu.setAttribute('role', 'menu');
    menu.append(menuItem);
    document.body.append(menu, accountButton);
    menuItem.focus();

    render(<Harness trigger={accountButton} />);
    await user.click(await screen.findByRole('button', { name: 'Close' }));

    await waitFor(() => expect(accountButton).toHaveFocus());
  });
});

describe('MyFilesModal query states', () => {
  it('shows loading before the first file list arrives', () => {
    mockGetFiles.mockReturnValue({});
    render(<MyFilesModal open onOpenChange={jest.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_loading');
    expect(screen.queryByTestId('files-table')).toBeNull();
  });

  it('offers a retry after an initial error', async () => {
    const refetch = jest.fn();
    mockGetFiles.mockReturnValue({ isError: true, refetch });
    render(<MyFilesModal open onOpenChange={jest.fn()} />);
    expect(screen.getByRole('alert')).toHaveTextContent('com_files_load_error');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});
