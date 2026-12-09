/* eslint-disable i18next/no-literal-string */
import userEvent from '@testing-library/user-event';
import { SettingsTabValues } from 'librechat-data-provider';
import { render, screen, waitFor } from 'test/layout-test-utils';
import SettingsDialog from '../Dialog';

jest.mock('../Content', () =>
  jest.fn(({ activeTab, query }: { activeTab: string; query: string; ctx: unknown }) =>
    query.trim() ? (
      <div aria-label="Search results" aria-live="polite" />
    ) : (
      <div>
        <h3 data-testid="active-tab-heading">{activeTab}</h3>
        <h3>Appearance</h3>
      </div>
    ),
  ),
);

/**
 * jsdom runs no CSS, so every `getAnimations()` call hands Headless UI one pending transition
 * that finishes only when the test drains it.
 */
function fakeTransitions() {
  const resolvers: Array<() => void> = [];
  const originalCSSTransition = (globalThis as Record<string, unknown>).CSSTransition;
  const originalGetAnimations = Element.prototype.getAnimations;
  class FakeCSSTransition {
    finished: Promise<void>;
    constructor() {
      this.finished = new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
    }
  }
  (globalThis as Record<string, unknown>).CSSTransition = FakeCSSTransition;
  Element.prototype.getAnimations = () => [new FakeCSSTransition() as unknown as Animation];
  return {
    drain: () => resolvers.splice(0).forEach((resolve) => resolve()),
    restore: () => {
      (globalThis as Record<string, unknown>).CSSTransition = originalCSSTransition;
      Element.prototype.getAnimations = originalGetAnimations;
    },
  };
}

describe('SettingsDialog', () => {
  it('renders the General tab by default with its sections', () => {
    render(<SettingsDialog open onOpenChange={jest.fn()} />);
    expect(screen.getByRole('heading', { name: /settings/i, level: 2 })).toBeInTheDocument();
    expect(screen.getByText('Appearance')).toBeInTheDocument();
  });

  it('renders the active panel as a tabpanel wired to its trigger', () => {
    render(<SettingsDialog open onOpenChange={jest.fn()} />);
    const panel = screen.getByRole('tabpanel');
    const trigger = screen.getByRole('tab', { selected: true });
    expect(trigger).toHaveAttribute('aria-controls', panel.id);
    expect(panel).toHaveAttribute('aria-labelledby', trigger.id);
  });

  it('switches to search results when typing a query', async () => {
    render(<SettingsDialog open onOpenChange={jest.fn()} />);
    await userEvent.type(screen.getByRole('textbox'), 'language');
    expect(await screen.findByLabelText('Search results')).toBeInTheDocument();
  });

  it('applies explicit, reduced-motion-safe enter and leave transitions on scrim and panel', async () => {
    const transitions = fakeTransitions();
    try {
      const onAfterLeave = jest.fn();
      const { rerender } = render(
        <SettingsDialog open onOpenChange={jest.fn()} onAfterLeave={onAfterLeave} />,
      );
      const dialog = screen.getByRole('dialog');
      const scrim = dialog.querySelector('[aria-hidden="true"]');
      const panel = dialog.querySelector('[id^="headlessui-dialog-panel-"]');
      const wrapper = panel?.parentElement;

      expect(scrim).not.toBeNull();
      expect(wrapper).not.toBeNull();

      // Headless UI applies enter/enterFrom classes synchronously on initial appear render.
      expect(scrim?.className).toContain('transition-opacity');
      expect(scrim?.className).toContain('duration-200');
      expect(scrim?.className).toContain('ease-[cubic-bezier(0.23,1,0.32,1)]');
      expect(scrim?.className).toContain('motion-reduce:transition-none');
      expect(scrim?.className).toContain('data-[leave]:pointer-events-none');
      expect(scrim?.className).not.toContain('ease-in');

      expect(wrapper?.className).toContain('transition-[opacity,scale]');
      expect(wrapper?.className).toContain('duration-200');
      expect(wrapper?.className).toContain('ease-[cubic-bezier(0.23,1,0.32,1)]');
      expect(wrapper?.className).toContain('motion-reduce:transition-none');
      expect(wrapper?.className).toContain('motion-safe:scale-95');
      expect(wrapper?.className).toContain('data-[leave]:pointer-events-none');
      expect(wrapper?.className).not.toContain('ease-in');

      // Drain all enter transitions (Transition root + scrim + wrapper) before starting leave.
      await waitFor(() => {
        transitions.drain();
        expect(scrim).not.toHaveAttribute('data-enter');
        expect(wrapper).not.toHaveAttribute('data-enter');
      });

      // Closing holds leave transitions in flight with data-leave before invoking onAfterLeave.
      rerender(
        <SettingsDialog open={false} onOpenChange={jest.fn()} onAfterLeave={onAfterLeave} />,
      );
      await waitFor(() => expect(scrim).toHaveAttribute('data-leave', ''));
      expect(wrapper).toHaveAttribute('data-leave', '');
      expect(scrim?.className).toContain('transition-opacity');
      expect(scrim?.className).toContain('duration-150');
      expect(scrim?.className).toContain('ease-[cubic-bezier(0.23,1,0.32,1)]');
      expect(scrim?.className).toContain('motion-reduce:transition-none');
      expect(wrapper?.className).toContain('transition-[opacity,scale]');
      expect(wrapper?.className).toContain('duration-150');
      expect(wrapper?.className).toContain('ease-[cubic-bezier(0.23,1,0.32,1)]');
      expect(wrapper?.className).toContain('motion-reduce:transition-none');
      await waitFor(() => {
        expect(scrim?.className).toContain('opacity-0');
        expect(wrapper?.className).toContain('opacity-0');
        expect(wrapper?.className).toContain('motion-safe:scale-95');
      });
      expect(scrim?.className).not.toContain('ease-in');
      expect(wrapper?.className).not.toContain('ease-in');
      expect(onAfterLeave).not.toHaveBeenCalled();

      await waitFor(() => {
        transitions.drain();
        expect(onAfterLeave).toHaveBeenCalledTimes(1);
      });
    } finally {
      transitions.restore();
    }
  });

  it('plays the rest of the enter and then the leave when closed mid-enter', async () => {
    const transitions = fakeTransitions();
    try {
      const onAfterLeave = jest.fn();
      const { rerender } = render(
        <SettingsDialog open onOpenChange={jest.fn()} onAfterLeave={onAfterLeave} />,
      );
      const scrim = screen.getByRole('dialog').querySelector('[aria-hidden="true"]');
      expect(scrim).toHaveAttribute('data-enter', '');

      rerender(
        <SettingsDialog open={false} onOpenChange={jest.fn()} onAfterLeave={onAfterLeave} />,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(scrim).toHaveAttribute('data-enter', '');
      expect(scrim).not.toHaveAttribute('data-leave');

      await waitFor(() => {
        transitions.drain();
        expect(scrim).toHaveAttribute('data-leave', '');
      });
      await waitFor(() => {
        transitions.drain();
        expect(onAfterLeave).toHaveBeenCalledTimes(1);
      });
    } finally {
      transitions.restore();
    }
  });

  it('plays the rest of the leave and then a fresh enter when reopened mid-leave', async () => {
    const transitions = fakeTransitions();
    try {
      const onAfterLeave = jest.fn();
      const { rerender } = render(
        <SettingsDialog open onOpenChange={jest.fn()} onAfterLeave={onAfterLeave} />,
      );
      const scrim = screen.getByRole('dialog').querySelector('[aria-hidden="true"]');
      await waitFor(() => {
        transitions.drain();
        expect(scrim).not.toHaveAttribute('data-transition');
      });

      rerender(
        <SettingsDialog open={false} onOpenChange={jest.fn()} onAfterLeave={onAfterLeave} />,
      );
      await waitFor(() => expect(scrim).toHaveAttribute('data-leave', ''));
      rerender(<SettingsDialog open onOpenChange={jest.fn()} onAfterLeave={onAfterLeave} />);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(scrim).toHaveAttribute('data-leave', '');
      expect(scrim).not.toHaveAttribute('data-enter');

      await waitFor(() => {
        transitions.drain();
        expect(onAfterLeave).toHaveBeenCalledTimes(1);
      });
      await waitFor(() => {
        transitions.drain();
        const reopened = screen.getByRole('dialog').querySelector('[aria-hidden="true"]');
        expect(reopened).not.toBeNull();
        expect(reopened).not.toHaveAttribute('data-transition');
      });
      expect(screen.getAllByRole('dialog')).toHaveLength(1);
    } finally {
      transitions.restore();
    }
  });

  describe('focus after the exit', () => {
    function Page({ open, restoreFocus }: { open: boolean; restoreFocus?: boolean }) {
      return (
        <>
          <button type="button">Opener</button>
          <button type="button">Elsewhere</button>
          <SettingsDialog open={open} restoreFocus={restoreFocus} onOpenChange={jest.fn()} />
        </>
      );
    }

    /** Opens Settings from a focused opener, then starts the exit once the enter has settled. */
    async function openThenClose(transitions: ReturnType<typeof fakeTransitions>) {
      const { rerender } = render(<Page open={false} />);
      const opener = screen.getByRole('button', { name: 'Opener' });
      opener.focus();
      rerender(<Page open />);
      const scrim = screen.getByRole('dialog').querySelector('[aria-hidden="true"]');
      await waitFor(() => {
        transitions.drain();
        expect(scrim).not.toHaveAttribute('data-transition');
      });
      expect(opener).not.toHaveFocus();
      rerender(<Page open={false} />);
      await waitFor(() => expect(scrim).toHaveAttribute('data-leave', ''));
      return { rerender, opener };
    }

    const drainUntilUnmounted = (transitions: ReturnType<typeof fakeTransitions>) =>
      waitFor(() => {
        transitions.drain();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

    it('returns focus to the opener once the exit finishes', async () => {
      const transitions = fakeTransitions();
      try {
        const { opener } = await openThenClose(transitions);
        await drainUntilUnmounted(transitions);
        expect(opener).toHaveFocus();
      } finally {
        transitions.restore();
      }
    });

    it('leaves focus on a control the user moved to during the exit', async () => {
      const transitions = fakeTransitions();
      try {
        const { rerender, opener } = await openThenClose(transitions);
        const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
        elsewhere.focus();
        rerender(<Page open={false} restoreFocus={false} />);
        await drainUntilUnmounted(transitions);
        expect(elsewhere).toHaveFocus();
        expect(opener).not.toHaveFocus();
      } finally {
        transitions.restore();
      }
    });
  });

  it('keeps current tab while closing and resets tab/search when reopened mid-exit', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<SettingsDialog open onOpenChange={jest.fn()} />);

    await user.click(screen.getByRole('tab', { name: /chat/i }));
    await user.type(screen.getByRole('textbox'), 'font');
    expect(await screen.findByLabelText('Search results')).toBeInTheDocument();

    // Begin closing: keep search/tab visible while fading out rather than snapping back to General.
    rerender(<SettingsDialog open={false} onOpenChange={jest.fn()} />);
    expect(screen.getByRole('textbox')).toHaveValue('font');

    // Reopen mid-exit with default target: resets tab to General and clears search.
    rerender(<SettingsDialog open onOpenChange={jest.fn()} />);
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(screen.getByTestId('active-tab-heading')).toHaveTextContent(SettingsTabValues.GENERAL);

    // Reopen mid-exit with an explicit Account target.
    rerender(<SettingsDialog open={false} onOpenChange={jest.fn()} />);
    rerender(
      <SettingsDialog
        open
        initialTab={SettingsTabValues.ACCOUNT}
        initialSection="billing"
        onOpenChange={jest.fn()}
      />,
    );
    expect(screen.getByTestId('active-tab-heading')).toHaveTextContent(SettingsTabValues.ACCOUNT);
  });

  it('notifies onAfterLeave immediately when mounted already closed', async () => {
    const onAfterLeave = jest.fn();
    render(<SettingsDialog open={false} onOpenChange={jest.fn()} onAfterLeave={onAfterLeave} />);
    await waitFor(() => expect(onAfterLeave).toHaveBeenCalledTimes(1));
  });

  it('prevents Escape from bubbling unhandled to document listeners while closing Settings', async () => {
    const onOpenChange = jest.fn();
    const docDefaultPrevented: boolean[] = [];
    const onDocKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        docDefaultPrevented.push(event.defaultPrevented);
      }
    };
    document.addEventListener('keydown', onDocKeyDown);
    try {
      const user = userEvent.setup();
      render(<SettingsDialog open onOpenChange={onOpenChange} />);
      await user.click(screen.getByRole('tab', { selected: true }));
      await user.keyboard('{Escape}');
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(docDefaultPrevented).toEqual([true]);

      // Also consume Escape before document listeners when focus is outside the panel and no nested overlay is open.
      onOpenChange.mockClear();
      docDefaultPrevented.length = 0;
      document.body.focus();
      await user.keyboard('{Escape}');
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(docDefaultPrevented).toEqual([true]);
    } finally {
      document.removeEventListener('keydown', onDocKeyDown);
    }
  });
});
