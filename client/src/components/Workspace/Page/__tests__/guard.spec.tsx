import { Provider, createStore } from 'jotai';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { act, render, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import {
  LeaveHistoryHost,
  leaveGuardAtom,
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
});
