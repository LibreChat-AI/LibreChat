import { Provider, createStore } from 'jotai';
import { request } from 'librechat-data-provider';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { act, render, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import {
  LeaveHistoryHost,
  leaveGuardAtom,
  useUnloadGuard,
  useAskBeforeLeaving,
  useRegisterLeaveGuard,
  useRegisterRouterBlocker,
} from '../guard';

function run(guard: ((go: () => void) => void) | null) {
  const store = createStore();
  store.set(leaveGuardAtom, () => guard);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  return renderHook(() => useAskBeforeLeaving(), { wrapper }).result.current;
}

describe('useAskBeforeLeaving', () => {
  it('moves at once when nothing is unsaved', () => {
    const go = jest.fn();
    run(null)(go);
    expect(go).toHaveBeenCalledTimes(1);
  });

  it('hands the move to the open editor and waits for its answer', () => {
    const asked: Array<() => void> = [];
    const go = jest.fn();
    run((next) => asked.push(next))(go);
    expect(go).not.toHaveBeenCalled();
    asked[0]();
    expect(go).toHaveBeenCalledTimes(1);
  });

  it('composes router blockers and leave guards inside a single LeaveHistoryHost on POP', async () => {
    const order: string[] = [];
    const pending: {
      leave?: { go: () => void; cancel?: () => void };
      blocker?: { go: () => void; cancel?: () => void };
    } = {};

    function Page() {
      useRegisterLeaveGuard(true, (go, cancel) => {
        order.push('leave');
        pending.leave = { go, cancel };
      });
      useRegisterRouterBlocker(
        true,
        ({ currentLocation, nextLocation }) => currentLocation.pathname !== nextLocation.pathname,
        (go, cancel) => {
          order.push('blocker');
          pending.blocker = { go, cancel };
        },
      );
      return (
        <>
          <LeaveHistoryHost />
          <div data-testid="current" />
        </>
      );
    }

    const store = createStore();
    const router = createMemoryRouter(
      [
        { path: '/start', element: <div data-testid="start" /> },
        { path: '/chat', element: <Page /> },
        { path: '/other', element: <div data-testid="other" /> },
      ],
      { initialEntries: ['/start', '/chat'], initialIndex: 1 },
    );

    render(
      <Provider store={store}>
        <RouterProvider router={router} />
      </Provider>,
    );

    act(() => {
      void router.navigate(-1);
    });

    await waitFor(() => expect(order).toEqual(['leave']));
    expect(router.state.location.pathname).toBe('/chat');

    act(() => {
      pending.leave?.go();
    });
    expect(order).toEqual(['leave', 'blocker']);
    expect(router.state.location.pathname).toBe('/chat');

    act(() => {
      pending.blocker?.cancel?.();
    });
    expect(router.state.location.pathname).toBe('/chat');

    order.length = 0;
    pending.leave = undefined;
    pending.blocker = undefined;

    act(() => {
      void router.navigate(-1);
    });
    await waitFor(() => expect(order).toEqual(['leave']));
    act(() => {
      pending.leave?.go();
    });
    act(() => {
      pending.blocker?.go();
    });
    await waitFor(() => expect(router.state.location.pathname).toBe('/start'));
  });

  it('re-prompts on subsequent POP transitions when a guard drops a failed save without calling cancel', async () => {
    const invocations: Array<{ go: () => void; cancel?: () => void }> = [];

    function LegacyEditor() {
      useRegisterLeaveGuard(true, (go, cancel) => {
        invocations.push({ go, cancel });
      });
      return (
        <>
          <LeaveHistoryHost />
          <div data-testid="editor" />
        </>
      );
    }

    const store = createStore();
    const router = createMemoryRouter(
      [
        { path: '/list', element: <div data-testid="list" /> },
        { path: '/editor', element: <LegacyEditor /> },
      ],
      { initialEntries: ['/list', '/editor'], initialIndex: 1 },
    );

    render(
      <Provider store={store}>
        <RouterProvider router={router} />
      </Provider>,
    );

    // First browser Back: consumer drops the save without invoking cancel
    act(() => {
      void router.navigate(-1);
    });
    await waitFor(() => expect(invocations).toHaveLength(1));
    expect(router.state.location.pathname).toBe('/editor');

    // Second browser Back must re-prompt instead of remaining wedged in blocked state
    act(() => {
      void router.navigate(-1);
    });
    await waitFor(() => expect(invocations).toHaveLength(2));
    expect(router.state.location.pathname).toBe('/editor');

    // Stale continuation from the first blocked transition must not bypass the second prompt
    act(() => {
      invocations[0].go();
    });
    expect(router.state.location.pathname).toBe('/editor');

    // Proceeding the current blocked transition completes navigation
    act(() => {
      invocations[1].go();
    });
    await waitFor(() => expect(router.state.location.pathname).toBe('/list'));
  });
});

describe('useUnloadGuard', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('prevents unload normally when active, but yields during an auth redirect', () => {
    const spy = jest.spyOn(request, 'isAuthRedirectInProgress').mockReturnValue(false);
    const { unmount } = renderHook(() => useUnloadGuard(true));

    const normalEvent = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(normalEvent);
    expect(normalEvent.defaultPrevented).toBe(true);

    spy.mockReturnValue(true);
    const redirectEvent = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(redirectEvent);
    expect(redirectEvent.defaultPrevented).toBe(false);

    unmount();
  });
});
