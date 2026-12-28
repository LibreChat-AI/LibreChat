import { act, renderHook } from '@testing-library/react';
import type { TArtifactLive } from 'librechat-data-provider';
import useMembers from '../useMembers';

const live: TArtifactLive = {
  calls: { rows: { server: 'warehouse', tool: 'read', arguments: {}, params: {} } },
};
const inner = { artifactId: 'inner', version: 1, title: 'Stock', live };
const page = { artifactId: 'one', version: 2, title: 'Shop' };
const show = (first: Parameters<typeof useMembers>[0]) =>
  renderHook((props: Parameters<typeof useMembers>[0]) => useMembers(props), {
    initialProps: first,
  });
const idsOf = ({ members }: ReturnType<typeof useMembers>) =>
  members.map(({ artifactId, isInside }) => [artifactId, isInside]);

it('has nobody on a page that is not live, and answers nothing inside it', () => {
  const { result } = show(page);
  expect(result.current).toEqual({ members: [], take: undefined });
});

it('has an artifact once, however often the page shows it', () => {
  const { result } = show({ ...page, live });
  const { serve } = result.current;
  act(() => {
    expect(serve?.(inner)).toBe(serve?.(inner));
  });
  expect(idsOf(result.current)).toEqual([
    ['one', false],
    ['inner', true],
  ]);
  /** The frame is loaded again for another function. */
  expect(result.current.serve).toBe(serve);
});

it('answers a page that shows itself with what the page has', () => {
  const { result } = show({ ...page, live });
  act(() => {
    expect(result.current.serve?.({ ...page, live })).toBe(result.current.take);
  });
  expect(result.current.members).toHaveLength(1);
});

it('leaves out a live page without calls of its own', () => {
  const { result } = show({ ...page, live: { calls: {} } });
  expect(result.current.take).toBeUndefined();
  act(() => void result.current.serve?.(inner));
  expect(idsOf(result.current)).toEqual([['inner', true]]);
});

it('starts anew with another version', () => {
  const { result, rerender } = show({ ...page, live });
  act(() => void result.current.serve?.(inner));
  rerender({ ...page, version: 3, live });
  expect(idsOf(result.current)).toEqual([['one', false]]);
});
