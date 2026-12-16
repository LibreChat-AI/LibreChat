/**
 * @jest-environment jsdom
 */
import { useState, useSyncExternalStore } from 'react';
import * as Ariakit from '@ariakit/react';
import { ForkOptions } from 'librechat-data-provider';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { ForkConversation, ForkPreferences } from '../../../react/messages/host';
import { createMessagesHost } from '../../../__fixtures__/messagesHost';
import { MessagesHostProvider } from '../../../react/messages/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import Fork from '../Fork';

const mockShowToast = jest.fn();

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

beforeAll(initEnglish);

type Defaults = Pick<ForkPreferences, 'option' | 'splitAtTarget' | 'rememberOption'>;

function ForkHost({
  defaults,
  forkConversation,
  children,
}: {
  defaults?: Partial<Defaults>;
  forkConversation: ForkConversation | null;
  children: ReactNode;
}) {
  const [option, setOption] = useState(defaults?.option ?? '');
  const [splitAtTarget, setSplitAtTarget] = useState(defaults?.splitAtTarget ?? false);
  const [rememberOption, setRememberOption] = useState(defaults?.rememberOption ?? false);
  const preferences: ForkPreferences = {
    option,
    setOption,
    splitAtTarget,
    setSplitAtTarget,
    rememberOption,
    setRememberOption,
  };
  const [host] = useState(() => ({ current: preferences }));
  host.current = preferences;
  const [messagesHost] = useState(() =>
    createMessagesHost({
      useForkPreferences: () => host.current,
      useForkConversation: () => forkConversation,
    }),
  );
  return <MessagesHostProvider host={messagesHost}>{children}</MessagesHostProvider>;
}

/** The row lives in the message menu: its panel opens beside it. */
function InMenu({ children }: { children: ReactNode }) {
  const store = Ariakit.useMenuStore({ defaultOpen: true });
  return (
    <Ariakit.MenuProvider store={store}>
      <Ariakit.Menu aria-label="More options" portal={false}>
        {children}
      </Ariakit.Menu>
    </Ariakit.MenuProvider>
  );
}

const panel = async () => within(await screen.findByRole('menu', { name: 'Fork' }));

const openMenu = () => fireEvent.click(screen.getByRole('menuitem', { name: 'Fork' }));

const openFork = async () => {
  openMenu();
  await screen.findByRole('menu', { name: 'Fork' });
};

describe('Fork', () => {
  const forkConversation = jest.fn<ReturnType<ForkConversation>, Parameters<ForkConversation>>();

  beforeEach(() => {
    forkConversation.mockReset();
    mockShowToast.mockReset();
  });

  /** The row holding this button does not re-render when the tail moves, so the
   *  split target is read when the fork starts rather than captured at render. */
  it('sends the tail current at click time as the split target', () => {
    let latestMessageId = 'assistant-2';
    render(
      <ForkHost
        forkConversation={forkConversation}
        defaults={{ rememberOption: true, option: ForkOptions.TARGET_LEVEL, splitAtTarget: true }}
      >
        <InMenu>
          <Fork
            messageId="user-1"
            conversationId="convo-1"
            forkingSupported={true}
            getLatestMessageId={() => latestMessageId}
          />
        </InMenu>
      </ForkHost>,
    );

    latestMessageId = 'assistant-3';
    openMenu();

    expect(forkConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'user-1',
        splitAtTarget: true,
        latestMessageId: 'assistant-3',
      }),
      expect.anything(),
    );
  });

  it('copies without files only when that box is checked for this fork', async () => {
    render(
      <ForkHost forkConversation={forkConversation}>
        <InMenu>
          <Fork messageId="assistant-1" conversationId="convo-1" forkingSupported={true} />
        </InMenu>
      </ForkHost>,
    );

    await openFork();
    fireEvent.click(await (await panel()).findByRole('button', { name: 'More options' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Leave out files' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Visible' }));
    fireEvent.click((await panel()).getByRole('button', { name: 'Fork' }));

    expect(forkConversation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        messageId: 'assistant-1',
        option: ForkOptions.DIRECT_PATH,
        excludeFiles: true,
      }),
      expect.anything(),
    );
  });

  it('shows and sends the "From here on" scope when it is the stored preference', async () => {
    render(
      <ForkHost forkConversation={forkConversation} defaults={{ splitAtTarget: true }}>
        <InMenu>
          <Fork
            messageId="assistant-1"
            conversationId="convo-1"
            forkingSupported={true}
            getLatestMessageId={() => 'assistant-9'}
          />
        </InMenu>
      </ForkHost>,
    );

    await openFork();
    const after = await screen.findByRole('radio', { name: 'From here on' });
    expect(after).toHaveAttribute('aria-checked', 'true');
    fireEvent.click((await panel()).getByRole('button', { name: 'Fork' }));

    expect(forkConversation).toHaveBeenLastCalledWith(
      expect.objectContaining({ splitAtTarget: true, latestMessageId: 'assistant-9' }),
      expect.anything(),
    );
  });

  it('keeps the advanced options collapsed until asked for', async () => {
    render(
      <ForkHost forkConversation={forkConversation}>
        <InMenu>
          <Fork messageId="assistant-1" conversationId="convo-1" forkingSupported={true} />
        </InMenu>
      </ForkHost>,
    );

    await openFork();
    const toggle = await (await panel()).findByRole('button', { name: 'More options' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('checkbox', { name: 'Leave out files' })).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
  });

  it('opens the extra options on a collapsing region, turning the chevron with it', async () => {
    render(
      <ForkHost forkConversation={forkConversation}>
        <InMenu>
          <Fork messageId="assistant-1" conversationId="convo-1" forkingSupported={true} />
        </InMenu>
      </ForkHost>,
    );

    await openFork();
    const toggle = await (await panel()).findByRole('button', { name: 'More options' });
    const chevron = toggle.querySelector('svg');
    const region = document.getElementById(toggle.getAttribute('aria-controls') ?? '');

    expect(region).toHaveAttribute('aria-hidden', 'true');
    expect(region).toHaveAttribute('inert');
    expect(region).toHaveClass('grid-rows-[0fr]');
    expect(chevron).not.toHaveClass('rotate-180');

    fireEvent.click(toggle);
    expect(region).not.toHaveAttribute('aria-hidden');
    expect(region).not.toHaveAttribute('inert');
    expect(region).toHaveClass('grid-rows-[1fr]');
    expect(chevron).toHaveClass('rotate-180');
  });

  /** The default mode lives in a store the Settings dialog also writes, so it can change while the
   *  message toolbar stays mounted. */
  it('follows the stored default mode when it changes while the toolbar stays mounted', async () => {
    let stored: string = ForkOptions.INCLUDE_BRANCHES;
    const listeners = new Set<() => void>();
    const setStored = (next: string) => {
      stored = next;
      listeners.forEach((listener) => listener());
    };
    const preferences = {
      setOption: setStored,
      splitAtTarget: false,
      setSplitAtTarget: () => {},
      rememberOption: false,
      setRememberOption: () => {},
    };
    const host = createMessagesHost({
      useForkPreferences: () => ({
        ...preferences,
        option: useSyncExternalStore(
          (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          () => stored,
        ),
      }),
      useForkConversation: () => forkConversation,
    });
    render(
      <MessagesHostProvider host={host}>
        <InMenu>
          <Fork messageId="assistant-1" conversationId="convo-1" forkingSupported={true} />
        </InMenu>
      </MessagesHostProvider>,
    );

    act(() => setStored(ForkOptions.DIRECT_PATH));
    await openFork();
    fireEvent.click(await (await panel()).findByRole('button', { name: 'More options' }));
    expect(screen.getByRole('radio', { name: 'Visible' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click((await panel()).getByRole('button', { name: 'Fork' }));

    expect(forkConversation).toHaveBeenLastCalledWith(
      expect.objectContaining({ option: ForkOptions.DIRECT_PATH }),
      expect.anything(),
    );
  });

  it('keeps files by default', async () => {
    render(
      <ForkHost forkConversation={forkConversation}>
        <InMenu>
          <Fork messageId="assistant-1" conversationId="convo-1" forkingSupported={true} />
        </InMenu>
      </ForkHost>,
    );

    await openFork();
    fireEvent.click(await (await panel()).findByRole('button', { name: 'Fork' }));

    const calls = forkConversation.mock.calls;
    expect(calls[calls.length - 1]?.[0]).not.toHaveProperty('excludeFiles');
  });

  it('reports progress, success and a rate-limited failure through toasts', async () => {
    render(
      <ForkHost forkConversation={forkConversation}>
        <InMenu>
          <Fork messageId="assistant-1" conversationId="convo-1" forkingSupported={true} />
        </InMenu>
      </ForkHost>,
    );

    await openFork();
    fireEvent.click(await (await panel()).findByRole('button', { name: 'Fork' }));
    expect(mockShowToast).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: 'Forking conversation...' }),
    );

    const [, events] = forkConversation.mock.calls[0];
    events.onSuccess();
    expect(mockShowToast).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: 'Successfully forked conversation', status: 'success' }),
    );
    events.onError({ response: { status: 429 } });
    expect(mockShowToast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: 'Too many fork requests. Please try again later',
        status: 'error',
      }),
    );
    events.onError(new Error('boom'));
    expect(mockShowToast).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: 'There was an error forking the conversation',
        status: 'error',
      }),
    );
  });

  it('renders nothing where the host cannot fork', () => {
    render(
      <ForkHost forkConversation={null}>
        <InMenu>
          <Fork messageId="assistant-1" conversationId="convo-1" forkingSupported={true} />
        </InMenu>
      </ForkHost>,
    );
    expect(screen.queryByRole('menuitem', { name: 'Fork' })).toBeNull();
  });

  it('uses the shared menu surface and keeps collapsed checkbox inputs clipped inside the reveal', async () => {
    render(
      <ForkHost forkConversation={forkConversation}>
        <InMenu>
          <Fork messageId="assistant-1" conversationId="convo-1" forkingSupported={true} />
        </InMenu>
      </ForkHost>,
    );

    await openFork();
    const forkPanel = await screen.findByRole('menu', { name: 'Fork' });
    expect(forkPanel).toHaveClass('popover-ui', 'pointer-events-auto');
    expect(forkPanel).not.toHaveClass('rounded-theme-popover');

    const moreToggle = within(forkPanel).getByRole('button', { name: 'More options' });
    const moreRegion = document.getElementById(moreToggle.getAttribute('aria-controls') ?? '');
    expect(moreRegion).toHaveClass('transition-grid-rows');
    expect(moreRegion).not.toHaveClass('transition-all');
    expect(moreRegion?.firstElementChild).toHaveClass('relative', 'min-h-0', 'overflow-hidden');
  });
});
