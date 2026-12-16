import '@testing-library/jest-dom/extend-expect';
import { render, screen } from '@testing-library/react';
import { OGDialog, OGDialogContent, OGDialogTitle } from '@librechat/client';
import SharePointPickerDialog from '../SharePointPickerDialog';

/**
 * The picker used to render an overlay of its own, beside the one
 * `OGDialogContent` portals anyway, asking for a lighter black backdrop. Both
 * sat at the same depth, so the primitive's — mounted second — painted over it
 * and the requested color never reached the screen. The dialog itself is
 * opaque, so it needs no backdrop of its own: it scrims with the theme's
 * overlay role like every other OGDialog, and exactly once.
 */

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useSharePointPicker: () => ({
    openSharePointPicker: jest.fn(),
    closeSharePointPicker: jest.fn(),
    cleanup: jest.fn(),
  }),
}));

/** The overlay is the only full-bleed layer while no download is in flight. */
const scrims = () => Array.from(document.querySelectorAll<HTMLElement>('div.inset-0'));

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

  it('exposes determinate progressbar semantics, scaleX geometry, RTL origin, and reduced-motion guards', () => {
    render(
      <SharePointPickerDialog
        isOpen={true}
        onOpenChange={jest.fn()}
        isDownloading={true}
        downloadProgress={{
          completed: 2,
          total: 4,
          currentFile: 'report.pdf',
          failed: [],
        }}
      />,
    );

    const bar = screen.getByRole('progressbar', { name: 'com_files_downloading' });
    expect(bar).toHaveAttribute('aria-valuemin', '0');
    expect(bar).toHaveAttribute('aria-valuemax', '100');
    expect(bar).toHaveAttribute('aria-valuenow', '50');
    expect(bar).toHaveClass('overflow-hidden');

    const fill = bar.firstElementChild as HTMLElement;
    expect(fill.style.transform).toBe('scaleX(0.5)');
    expect(fill.style.width).toBe('');
    expect(fill).toHaveClass(
      'origin-left',
      'dir-rtl:origin-right',
      'transition-transform',
      'motion-reduce:transition-none',
    );
    expect(fill).not.toHaveClass('transition-all');
    expect(screen.getByText('com_files_download_percent_complete')).toBeInTheDocument();
  });

  it('clamps overflow progress to 100% and handles indeterminate zero-total progress without NaN', () => {
    const { rerender } = render(
      <SharePointPickerDialog
        isOpen={true}
        onOpenChange={jest.fn()}
        isDownloading={true}
        downloadProgress={{
          completed: 7,
          total: 4,
          failed: ['broken.pdf'],
        }}
      />,
    );

    const bar = screen.getByRole('progressbar');
    expect(bar).toHaveAttribute('aria-valuenow', '100');
    expect((bar.firstElementChild as HTMLElement).style.transform).toBe('scaleX(1)');
    expect(screen.getByText('com_files_download_failed')).toBeInTheDocument();

    rerender(
      <SharePointPickerDialog
        isOpen={true}
        onOpenChange={jest.fn()}
        isDownloading={true}
        downloadProgress={{
          completed: 0,
          total: 0,
          failed: [],
        }}
      />,
    );

    const indeterminateBar = screen.getByRole('progressbar');
    expect(indeterminateBar).not.toHaveAttribute('aria-valuenow');
    expect((indeterminateBar.firstElementChild as HTMLElement).style.transform).toBe('scaleX(0)');
    expect(screen.queryByText('com_files_download_percent_complete')).not.toBeInTheDocument();
  });

  it('shows preparing copy without a progressbar before batch progress arrives', () => {
    render(
      <SharePointPickerDialog
        isOpen={true}
        onOpenChange={jest.fn()}
        isDownloading={true}
        downloadProgress={null}
      />,
    );

    expect(screen.getByText('com_files_preparing_download')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });
});
