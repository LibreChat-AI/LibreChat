import { Provider, createStore } from 'jotai';
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { leaveGuardAtom, useAskBeforeLeaving } from '../guard';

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
});
