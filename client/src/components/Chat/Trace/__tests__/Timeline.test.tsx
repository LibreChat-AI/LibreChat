import React from 'react';
import { act, render, screen, fireEvent } from '@testing-library/react';
import type { TTraceRecord } from 'librechat-data-provider';
import type { TraceScale, TraceWindow } from '../model';
import { buildTraceModel } from '../model';
import Timeline from '../Timeline';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const BASE = Date.UTC(2026, 8, 12, 11, 30, 0);
const at = (ms: number) => new Date(BASE + ms).toISOString();

function makeModel() {
  const records: TTraceRecord[] = Array.from({ length: 10 }, (_, i) => ({
    id: `rec-${i}`,
    traceId: 'trace-1',
    messageId: 'msg-1',
    parentId: null,
    kind: i % 2 === 0 ? 'generation' : 'tool',
    name: `step-${i}`,
    startTime: at(i * 1000),
    endTime: at(i * 1000 + 800),
    status: 'ok',
  }));
  return buildTraceModel(records, 'simple', false);
}

function createFrameQueue() {
  const frames: FrameRequestCallback[] = [];
  jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    frames.push(cb);
    return frames.length;
  });
  jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
    frames.length = 0;
  });
  const flush = (time = 16) => {
    const pending = frames.splice(0);
    pending.forEach((cb) => cb(time));
  };
  return { frames, flush };
}

function dispatchPointer(
  target: EventTarget,
  type: string,
  init: { clientX?: number; clientY?: number; button?: number; pointerId?: number },
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, {
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    button: init.button ?? 0,
    pointerId: init.pointerId ?? 1,
  });
  target.dispatchEvent(event);
}

describe('Trace Timeline brush scrubbing', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('caches surface bounds on pointerdown, updates draft overlays via rAF transforms, and commits exact selection', () => {
    const queue = createFrameQueue();
    const model = makeModel();
    const onViewChange = jest.fn();
    render(<Timeline model={model} scale="sequence" view={null} onViewChange={onViewChange} />);

    const overview = screen.getByTestId('trace-overview');
    const getRect = jest.spyOn(overview, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      width: 500,
      top: 0,
      height: 60,
      right: 600,
      bottom: 60,
    } as DOMRect);

    act(() => {
      dispatchPointer(overview, 'pointerdown', { clientX: 200, pointerId: 1 });
    });
    expect(getRect).toHaveBeenCalledTimes(1);

    /* Multiple pointermove steps must NOT call getBoundingClientRect again. */
    act(() => {
      dispatchPointer(overview, 'pointermove', { clientX: 250, pointerId: 1 });
      dispatchPointer(overview, 'pointermove', { clientX: 350, pointerId: 1 });
      dispatchPointer(overview, 'pointermove', { clientX: 450, pointerId: 1 });
      queue.flush();
    });
    expect(getRect).toHaveBeenCalledTimes(1);

    const draftSelection = screen.getByTestId('trace-overview-selection');
    expect(draftSelection).toHaveAttribute('data-draft', 'true');
    const edges = Array.from(draftSelection.children) as HTMLElement[];
    expect(edges).toHaveLength(2);
    expect(edges[0].style.transform).toBe('translateX(100px)');
    expect(edges[1].style.transform).toBe('translateX(348px)');

    /* Commits exact [0.2, 0.7] -> [2, 7] over 10-record sequence even before next rAF. */
    act(() => {
      dispatchPointer(overview, 'pointermove', { clientX: 450, pointerId: 1 });
      dispatchPointer(overview, 'pointerup', { clientX: 450, pointerId: 1 });
    });
    expect(getRect).toHaveBeenCalledTimes(1);
    expect(onViewChange).toHaveBeenCalledTimes(1);
    expect(onViewChange).toHaveBeenCalledWith({ start: 2, end: 7 });
  });

  it('aborts draft on pointercancel without committing and restores prior committed view scrims', () => {
    const queue = createFrameQueue();
    const model = makeModel();
    const committedView: TraceWindow = { start: 1, end: 5 };
    const onViewChange = jest.fn();
    render(
      <Timeline model={model} scale="sequence" view={committedView} onViewChange={onViewChange} />,
    );

    const overview = screen.getByTestId('trace-overview');
    jest.spyOn(overview, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      width: 500,
      top: 0,
      height: 60,
      right: 500,
      bottom: 60,
    } as DOMRect);

    const [leftScrim, rightScrim] = Array.from(
      overview.querySelectorAll<HTMLDivElement>('.bg-presentation\\/60'),
    );
    expect(leftScrim.style.transform).toBe('scaleX(0.1)');
    expect(rightScrim.style.transform).toBe('scaleX(0.5)');

    act(() => {
      dispatchPointer(overview, 'pointerdown', { clientX: 250, pointerId: 1 });
      /* Stray second pointer does not disturb active drag. */
      dispatchPointer(overview, 'pointermove', { clientX: 50, pointerId: 2 });
      dispatchPointer(overview, 'pointercancel', { clientX: 50, pointerId: 2 });
      dispatchPointer(overview, 'pointermove', { clientX: 400, pointerId: 1 });
      queue.flush();
    });
    expect(screen.getByTestId('trace-overview-selection')).toHaveAttribute('data-draft', 'true');
    expect(leftScrim.style.transform).toBe('scaleX(0.5)');
    expect(rightScrim.style.transform).toBe('scaleX(0.2)');

    /* Cancel active pointer: does not call onViewChange and restores committed scrims. */
    act(() => {
      dispatchPointer(overview, 'pointercancel', { clientX: 400, pointerId: 1 });
    });
    expect(onViewChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('trace-overview-selection')).not.toHaveAttribute('data-draft');
    expect(leftScrim.style.transform).toBe('scaleX(0.1)');
    expect(rightScrim.style.transform).toBe('scaleX(0.5)');
  });

  it('drops an in-flight drag cleanly when scale changes mid-scrub and keeps keyboard navigation working', () => {
    const queue = createFrameQueue();
    const model = makeModel();
    const onViewChange = jest.fn();
    const { rerender } = render(
      <Timeline model={model} scale="sequence" view={null} onViewChange={onViewChange} />,
    );

    const overview = screen.getByTestId('trace-overview');
    jest.spyOn(overview, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      width: 400,
      top: 0,
      height: 60,
      right: 400,
      bottom: 60,
    } as DOMRect);

    act(() => {
      dispatchPointer(overview, 'pointerdown', { clientX: 80, pointerId: 1 });
      dispatchPointer(overview, 'pointermove', { clientX: 240, pointerId: 1 });
      queue.flush();
    });
    expect(screen.getByTestId('trace-overview-selection')).toHaveAttribute('data-draft', 'true');

    rerender(
      <Timeline
        model={model}
        scale={'time' as TraceScale}
        view={null}
        onViewChange={onViewChange}
      />,
    );
    expect(screen.queryByTestId('trace-overview-selection')).not.toBeInTheDocument();

    /* Releasing the stale pointer after scale flip must not commit stale coordinates. */
    act(() => {
      dispatchPointer(overview, 'pointerup', { clientX: 240, pointerId: 1 });
    });
    expect(onViewChange).not.toHaveBeenCalled();

    /* Keyboard fallback zooms in and Escape clears selection. */
    fireEvent.keyDown(overview, { key: '+' });
    expect(onViewChange).toHaveBeenCalledTimes(1);
  });
});
