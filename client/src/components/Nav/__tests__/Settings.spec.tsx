import { useRef } from 'react';
import { createStore, Provider, useSetAtom } from 'jotai';
import { SettingsTabValues } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Settings, { openSettingsAtom, settingsOpenAtom } from '../Settings';

const CLOSE_LABEL = 'close';
const OPEN_PLAIN_LABEL = 'open-plain';
const OPEN_BILLING_LABEL = 'open-billing';
const CLOSE_EXTERNAL_LABEL = 'close-external';
const OUTSIDE_LABEL = 'outside-control';

let latestDialogProps: {
  open: boolean;
  restoreFocus?: boolean;
  initialTab?: string;
  initialSection?: string;
  onOpenChange: (next: boolean) => void;
  onAfterLeave?: () => void;
} | null = null;

jest.mock('../Settings/Dialog', () => ({
  __esModule: true,
  default: function MockSettingsDialog(props: {
    open: boolean;
    restoreFocus?: boolean;
    initialTab?: string;
    initialSection?: string;
    onOpenChange: (next: boolean) => void;
    onAfterLeave?: () => void;
  }) {
    latestDialogProps = props;
    return (
      <div
        data-headlessui-portal=""
        data-testid="mock-settings-dialog"
        data-open={String(props.open)}
        data-tab={props.initialTab ?? ''}
        data-section={props.initialSection ?? ''}
      >
        <button type="button" onClick={() => props.onOpenChange(false)}>
          {CLOSE_LABEL}
        </button>
      </div>
    );
  },
}));

function Harness() {
  const setOpen = useSetAtom(settingsOpenAtom);
  const openSettings = useSetAtom(openSettingsAtom);
  const triggerRef = useRef<HTMLButtonElement>(null);

  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        {OPEN_PLAIN_LABEL}
      </button>
      <button type="button" onClick={() => setOpen(false)}>
        {CLOSE_EXTERNAL_LABEL}
      </button>
      <button
        ref={triggerRef}
        type="button"
        onClick={() =>
          openSettings({
            tab: SettingsTabValues.ACCOUNT,
            section: 'billing',
            trigger: triggerRef.current,
          })
        }
      >
        {OPEN_BILLING_LABEL}
      </button>
      <button type="button">{OUTSIDE_LABEL}</button>
      <Settings />
    </>
  );
}

describe('Settings host lifecycle', () => {
  beforeEach(() => {
    latestDialogProps = null;
  });

  it('keeps SettingsDialog mounted during exit until onAfterLeave and restores trigger focus', async () => {
    const jotaiStore = createStore();
    render(
      <Provider store={jotaiStore}>
        <Harness />
      </Provider>,
    );

    expect(screen.queryByTestId('mock-settings-dialog')).not.toBeInTheDocument();

    const trigger = screen.getByRole('button', { name: OPEN_BILLING_LABEL });
    fireEvent.click(trigger);

    const dialog = await screen.findByTestId('mock-settings-dialog');
    expect(dialog).toHaveAttribute('data-open', 'true');
    expect(dialog).toHaveAttribute('data-tab', SettingsTabValues.ACCOUNT);
    expect(dialog).toHaveAttribute('data-section', 'billing');

    fireEvent.click(screen.getByRole('button', { name: CLOSE_LABEL }));

    // Still mounted while exit transition runs (open flips false without synchronous unmount).
    expect(screen.getByTestId('mock-settings-dialog')).toHaveAttribute('data-open', 'false');

    act(() => {
      latestDialogProps?.onAfterLeave?.();
    });

    expect(screen.queryByTestId('mock-settings-dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('restores trigger focus when closed via settingsOpenAtom externally', async () => {
    const jotaiStore = createStore();
    render(
      <Provider store={jotaiStore}>
        <Harness />
      </Provider>,
    );

    const trigger = screen.getByRole('button', { name: OPEN_BILLING_LABEL });
    fireEvent.click(trigger);
    await screen.findByTestId('mock-settings-dialog');

    fireEvent.click(screen.getByRole('button', { name: CLOSE_EXTERNAL_LABEL }));
    expect(screen.getByTestId('mock-settings-dialog')).toHaveAttribute('data-open', 'false');

    act(() => {
      latestDialogProps?.onAfterLeave?.();
    });

    expect(screen.queryByTestId('mock-settings-dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('keeps one mounted dialog and ignores stale onAfterLeave when reopened mid-exit', async () => {
    const jotaiStore = createStore();
    render(
      <Provider store={jotaiStore}>
        <Harness />
      </Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: OPEN_BILLING_LABEL }));
    await screen.findByTestId('mock-settings-dialog');

    fireEvent.click(screen.getByRole('button', { name: CLOSE_LABEL }));
    expect(screen.getByTestId('mock-settings-dialog')).toHaveAttribute('data-open', 'false');

    // Reopen before onAfterLeave finishes.
    fireEvent.click(screen.getByRole('button', { name: OPEN_PLAIN_LABEL }));
    expect(screen.getAllByTestId('mock-settings-dialog')).toHaveLength(1);
    expect(screen.getByTestId('mock-settings-dialog')).toHaveAttribute('data-open', 'true');
    expect(screen.getByTestId('mock-settings-dialog')).toHaveAttribute('data-tab', '');

    // A stale onAfterLeave callback must not unmount the reopened dialog.
    act(() => {
      latestDialogProps?.onAfterLeave?.();
    });
    expect(screen.getByTestId('mock-settings-dialog')).toBeInTheDocument();
  });

  it('does not steal focus back to the opener if the user clicked another control during exit', async () => {
    const jotaiStore = createStore();
    render(
      <Provider store={jotaiStore}>
        <Harness />
      </Provider>,
    );

    const trigger = screen.getByRole('button', { name: OPEN_BILLING_LABEL });
    const outside = screen.getByRole('button', { name: OUTSIDE_LABEL });

    fireEvent.click(trigger);
    await screen.findByTestId('mock-settings-dialog');
    fireEvent.click(screen.getByRole('button', { name: CLOSE_LABEL }));

    expect(latestDialogProps?.restoreFocus).toBe(true);
    fireEvent.pointerDown(outside);
    outside.focus();
    expect(outside).toHaveFocus();
    expect(latestDialogProps?.restoreFocus).toBe(false);

    act(() => {
      latestDialogProps?.onAfterLeave?.();
    });

    await waitFor(() =>
      expect(screen.queryByTestId('mock-settings-dialog')).not.toBeInTheDocument(),
    );
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(outside).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: OPEN_PLAIN_LABEL }));
    await screen.findByTestId('mock-settings-dialog');
    expect(latestDialogProps?.restoreFocus).toBe(true);
  });
});
