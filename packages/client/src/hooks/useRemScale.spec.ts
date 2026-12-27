import { StrictMode } from 'react';
import { act, renderHook } from '@testing-library/react';
import useRemScale from './useRemScale';

describe('useRemScale', () => {
  const root = document.documentElement;

  afterEach(() => {
    root.style.removeProperty('font-size');
  });

  it('keeps remaining subscribers current through rapid changes and Strict Mode cleanup', async () => {
    root.style.fontSize = '16px';
    const first = renderHook(useRemScale, { wrapper: StrictMode });
    const second = renderHook(useRemScale, { wrapper: StrictMode });

    await act(async () => {
      root.style.fontSize = '18px';
      root.style.fontSize = '20px';
    });
    expect(first.result.current).toBe(1.25);
    expect(second.result.current).toBe(1.25);

    first.unmount();
    await act(async () => {
      root.style.fontSize = '12px';
    });
    expect(second.result.current).toBe(0.75);
    second.unmount();

    root.style.fontSize = '22px';
    const next = renderHook(useRemScale);
    expect(next.result.current).toBe(1.375);
    next.unmount();
  });
});
