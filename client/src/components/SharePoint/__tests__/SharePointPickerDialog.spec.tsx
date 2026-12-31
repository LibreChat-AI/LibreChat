import '@testing-library/jest-dom/extend-expect';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { OGDialog, OGDialogContent, OGDialogTitle } from '@librechat/client';
import type { SharePointFile } from '~/data-provider/Files/sharepoint';
import SharePointPickerDialog from '../SharePointPickerDialog';

/**
 * The picker used to render an overlay of its own, beside the one
 * `OGDialogContent` portals anyway, asking for a lighter black backdrop. Both
 * sat at the same depth, so the primitive's, mounted second, painted over it
 * and the requested color never reached the screen. The dialog itself is
 * opaque, so it needs no backdrop of its own: it scrims with the theme's
 * overlay role like every other OGDialog, and exactly once.
 */

const mockPicker = {
  status: 'loading' as string,
  retry: jest.fn(),
  onFilesSelected: undefined as ((files: SharePointFile[]) => void) | undefined,
};

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useSharePointPicker: ({
    onFilesSelected,
  }: {
    onFilesSelected?: (files: SharePointFile[]) => void;
  }) => {
    mockPicker.onFilesSelected = onFilesSelected;
    return {
      openSharePointPicker: jest.fn(),
      closeSharePointPicker: jest.fn(),
      cleanup: jest.fn(),
      retry: mockPicker.retry,
      status: mockPicker.status,
    };
  },
}));

jest.mock('~/Providers', () => ({
  useLiveAnnouncer: () => ({ announcePolite: jest.fn() }),
}));

beforeEach(() => {
  mockPicker.status = 'loading';
  mockPicker.retry = jest.fn();
});

/** The scrim is the only fixed full-bleed layer; the picker's own layers sit inside the dialog. */
const scrims = () => Array.from(document.querySelectorAll<HTMLElement>('div.fixed.inset-0'));

/** What any OGDialog scrims with, read from the primitive rather than pinned. */
const REFERENCE_TITLE = 'reference dialog';

function appScrim(): string {
  const { unmount } = render(
    <OGDialog open={true}>
      <OGDialogContent>
        <OGDialogTitle>{REFERENCE_TITLE}</OGDialogTitle>
      </OGDialogContent>
    </OGDialog>,
  );
  const [scrim, ...extra] = scrims();
  expect(extra).toEqual([]);
  const painted = scrim.className;
  unmount();
  return painted;
}

const file: SharePointFile = {
  id: 'item-1',
  name: 'Roadmap.docx',
  size: 1024,
  webUrl: 'https://contoso.sharepoint.example/Roadmap.docx',
  driveId: 'drive-1',
  itemId: 'item-1',
};

describe('SharePoint picker dialog', () => {
  it('paints the app scrim once, and none of its own', () => {
    const expected = appScrim();
    render(<SharePointPickerDialog isOpen={true} onOpenChange={jest.fn()} />);

    const [scrim, ...extra] = scrims();
    expect(extra).toEqual([]);
    expect(scrim.className).toBe(expected);
  });

  it('paints no backdrop while closed', () => {
    render(<SharePointPickerDialog isOpen={false} onOpenChange={jest.fn()} />);

    expect(scrims()).toEqual([]);
  });

  it('closes as soon as files are picked and hands them on', () => {
    const onOpenChange = jest.fn();
    const onFilesSelected = jest.fn();
    render(
      <SharePointPickerDialog
        isOpen={true}
        onOpenChange={onOpenChange}
        onFilesSelected={onFilesSelected}
      />,
    );

    act(() => mockPicker.onFilesSelected?.([file]));

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onFilesSelected).toHaveBeenCalledWith([file]);
  });

  it('offers a retry when the picker cannot open', () => {
    mockPicker.status = 'error';
    render(<SharePointPickerDialog isOpen={true} onOpenChange={jest.fn()} />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('com_files_sharepoint_error');
    expect(alert).toHaveTextContent('com_files_sharepoint_error_detail');
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));

    expect(mockPicker.retry).toHaveBeenCalledTimes(1);
  });

  it('asks for an administrator check without offering retry when token exchange is refused', () => {
    mockPicker.status = 'forbidden';
    render(<SharePointPickerDialog isOpen={true} onOpenChange={jest.fn()} />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('com_files_sharepoint_error');
    expect(alert).toHaveTextContent('com_files_sharepoint_error_permissions');
    expect(alert).not.toHaveTextContent('com_files_sharepoint_error_detail');
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
  });
});
