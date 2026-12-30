import { useForm } from 'react-hook-form';
import { act, renderHook } from '@testing-library/react';
import useQueuedSave from '../queue';

type Values = { name: string };

const setup = () =>
  renderHook(() => {
    const methods = useForm<Values>({ defaultValues: { name: 'Draft' } });
    const queued = useQueuedSave(methods.watch);
    return { methods, queued };
  });

/** What a field's own change handler does, as opposed to a programmatic write. */
const typeInto = (methods: ReturnType<typeof useForm<Values>>, value: string) => {
  const field = methods.register('name');
  return field.onChange({ target: { name: 'name', value }, type: 'change' });
};

describe('useQueuedSave', () => {
  it('releases the history blocker after failure so another back can ask', () => {
    const { result } = setup();
    let state = 'blocked';
    const guard = result.current.queued;
    guard.queue(
      () => {
        state = 'left';
      },
      () => {
        state = 'editing';
      },
    );
    guard.drop();
    expect(state).toBe('editing');
    guard.queue(() => {
      state = 'left';
    });
    guard.run('agent_1');
    expect(state).toBe('left');
  });

  it('drops a late action when switching agents or closing the editor', () => {
    const { result, rerender, unmount } = renderHook(
      (id) => {
        const form = useForm<Values>();
        return useQueuedSave(form.watch, id);
      },
      { initialProps: 'first' },
    );
    const moves: string[] = [];
    result.current.queue((id) => moves.push(id));
    const abandoned = result.current.acquire();
    const request = { agent_id: 'first' };
    result.current.begin(request);
    rerender('second');
    const next = result.current.acquire();
    expect(next?.active()).toBe(true);
    abandoned?.release();
    expect(result.current.acquire()).toBeUndefined();
    expect(result.current.current(request)).toBe(false);
    rerender('first');
    expect(result.current.current(request)).toBe(false);
    result.current.run('first');
    result.current.queue((id) => moves.push(id));
    unmount();
    result.current.run('second');
    expect(moves).toEqual([]);
  });

  it('drops the queued action when the save ends without landing', () => {
    const { result } = setup();
    const action = jest.fn();
    const attempt = result.current.queued.acquire();
    act(() => result.current.queued.queue(action));
    act(() => attempt?.release());
    act(() => result.current.queued.run('agent_1'));
    expect(action).not.toHaveBeenCalled();
  });

  it('runs the queued action once the save lands', () => {
    const { result } = setup();
    const action = jest.fn();
    act(() => result.current.queued.queue(action));
    act(() => result.current.queued.run('agent_1'));
    expect(action).toHaveBeenCalledWith('agent_1');
  });

  it('skips the queued action when a field was edited while the save ran', async () => {
    const { result } = setup();
    const action = jest.fn();
    act(() => result.current.queued.queue(action));
    await act(async () => {
      await typeInto(result.current.methods, 'Draft 2');
    });
    act(() => result.current.queued.run('agent_1'));
    expect(action).not.toHaveBeenCalled();
  });

  it('does not count values the save writes back as an edit', () => {
    const { result } = setup();
    const action = jest.fn();
    act(() => result.current.queued.queue(action));
    act(() => {
      result.current.queued.land();
      result.current.methods.reset({ name: 'Stored' }, { keepDirtyValues: true });
      result.current.methods.setValue('name', 'Stored');
    });
    act(() => result.current.queued.run('agent_1'));
    expect(action).toHaveBeenCalledWith('agent_1');
  });

  it('counts a value a dialog writes while the save runs, such as a removed tool', () => {
    const { result } = setup();
    const action = jest.fn();
    act(() => result.current.queued.queue(action));
    act(() => {
      result.current.methods.setValue('name', 'Picked in a dialog', { shouldDirty: true });
    });
    act(() => result.current.queued.land());
    act(() => result.current.queued.run('agent_1'));
    expect(action).not.toHaveBeenCalled();
  });

  it('counts typing after the save landed, while an upload it waits on still runs', async () => {
    const { result } = setup();
    const action = jest.fn();
    act(() => result.current.queued.queue(action));
    act(() => result.current.queued.land());
    /* The tick the save lands in ends before anyone types or opens a dialog. */
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await typeInto(result.current.methods, 'Typed during the upload');
    });
    act(() => result.current.queued.run('agent_1'));
    expect(action).not.toHaveBeenCalled();
  });

  it('counts a dialog write after the save landed, but not the merge that follows a reset', async () => {
    const { result } = setup();
    const merged = jest.fn();
    act(() => result.current.queued.queue(merged));
    act(() => {
      result.current.queued.land();
      result.current.methods.reset({ name: 'Stored' }, { keepDirtyValues: true });
      result.current.methods.setValue('name', 'Merged', { shouldDirty: true });
      result.current.methods.setValue('avatar_action' as 'name', '', { shouldDirty: false });
    });
    act(() => result.current.queued.run('agent_1'));
    expect(merged).toHaveBeenCalledWith('agent_1');
    /* The reset's tick ends before anyone can open a dialog. */
    await act(async () => {
      await Promise.resolve();
    });

    const later = jest.fn();
    act(() => result.current.queued.queue(later));
    act(() => result.current.queued.land());
    /* The tick the save lands in ends before anyone types or opens a dialog. */
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      result.current.methods.setValue('name', 'Tool removed', { shouldDirty: true });
    });
    act(() => result.current.queued.run('agent_1'));
    expect(later).not.toHaveBeenCalled();
  });

  it('does not count what the save writes back in the tick it lands', () => {
    const { result } = setup();
    const action = jest.fn();
    act(() => result.current.queued.queue(action));
    act(() => {
      result.current.queued.land();
      result.current.methods.setValue('name', 'Stored starters', { shouldDirty: false });
    });
    act(() => result.current.queued.run('agent_1'));
    expect(action).toHaveBeenCalledWith('agent_1');
  });

  it('counts an avatar picked while the save waits on its upload', async () => {
    const { result } = setup();
    const action = jest.fn();
    act(() => result.current.queued.queue(action));
    act(() => result.current.queued.land());
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      result.current.methods.setValue('avatar_action' as 'name', 'upload', { shouldDirty: true });
    });
    act(() => result.current.queued.run('agent_1'));
    expect(action).not.toHaveBeenCalled();
  });

  it('runs nothing once dropped, and an edit before queuing does not block a later save', async () => {
    const { result } = setup();
    const first = jest.fn();
    act(() => result.current.queued.queue(first));
    act(() => result.current.queued.drop());
    act(() => result.current.queued.run('agent_1'));
    expect(first).not.toHaveBeenCalled();
    await act(async () => {
      await typeInto(result.current.methods, 'Draft 3');
    });
    const second = jest.fn();
    act(() => result.current.queued.queue(second));
    act(() => result.current.queued.run('agent_1'));
    expect(second).toHaveBeenCalledWith('agent_1');
  });
});
