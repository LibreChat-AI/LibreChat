import React, { useRef } from 'react';
import { act, render, screen, fireEvent } from '@testing-library/react';
import useMermaidZoom, { MAX_ZOOM, MIN_ZOOM, formatMermaidTransform } from './useMermaidZoom';

function createFrameQueue() {
  const frames: FrameRequestCallback[] = [];
  const raf = jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    frames.push(cb);
    return frames.length;
  });
  const caf = jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
    frames.length = 0;
  });
  const flush = (time = 16) => {
    const pending = frames.splice(0);
    pending.forEach((cb) => cb(time));
  };
  return { frames, raf, caf, flush };
}

function ZoomHarness({
  includeScaleInTransform = true,
  wheelZoomMode = 'modifier',
  onRender,
}: {
  includeScaleInTransform?: boolean;
  wheelZoomMode?: 'modifier' | 'always';
  onRender?: () => void;
}) {
  onRender?.();
  const containerRef = useRef<HTMLDivElement>(null);
  const panLayerRef = useRef<HTMLDivElement>(null);
  const {
    zoom,
    pan,
    isPanning,
    handleZoomIn,
    handleZoomOut,
    handleResetZoom,
    handleMouseDown,
    handlePointerDown,
    handleKeyDown,
    consumeDidDrag,
  } = useMermaidZoom({
    containerRef,
    panLayerRef,
    includeScaleInTransform,
    wheelZoomMode,
  });

  return (
    <div>
      <div
        ref={containerRef}
        data-testid="canvas"
        data-panning={String(isPanning)}
        data-pan={`${pan.x},${pan.y}`}
        data-zoom={String(zoom)}
        tabIndex={0}
        onPointerDown={handlePointerDown}
        onMouseDown={handleMouseDown}
        onKeyDown={handleKeyDown}
        onClick={(e) => {
          (e.currentTarget as HTMLDivElement).dataset.lastClickDragged = String(consumeDidDrag());
        }}
      >
        <div
          ref={panLayerRef}
          data-testid="pan-layer"
          style={{ transform: formatMermaidTransform(pan, zoom, includeScaleInTransform) }}
        />
        <button type="button" data-testid="zoom-in" onClick={handleZoomIn} />
        <button type="button" data-testid="zoom-out" onClick={handleZoomOut} />
        <button type="button" data-testid="reset" onClick={handleResetZoom} />
      </div>
    </div>
  );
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

describe('useMermaidZoom', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('coalesces pointer moves into rAF transform writes with zero mid-drag React renders', () => {
    const queue = createFrameQueue();
    const onRender = jest.fn();
    render(<ZoomHarness onRender={onRender} />);

    const canvas = screen.getByTestId('canvas');
    const panLayer = screen.getByTestId('pan-layer');
    onRender.mockClear();

    act(() => {
      dispatchPointer(canvas, 'pointerdown', { clientX: 100, clientY: 100, pointerId: 1 });
    });
    expect(canvas).toHaveAttribute('data-panning', 'true');
    expect(onRender).toHaveBeenCalledTimes(1);
    onRender.mockClear();

    /* Burst of pointer moves within one frame coalesces into a single rAF write. */
    act(() => {
      dispatchPointer(document, 'pointermove', { clientX: 120, clientY: 110, pointerId: 1 });
      dispatchPointer(document, 'pointermove', { clientX: 150, clientY: 130, pointerId: 1 });
      dispatchPointer(document, 'pointermove', { clientX: 190, clientY: 145, pointerId: 1 });
    });
    expect(queue.frames).toHaveLength(1);
    expect(onRender).not.toHaveBeenCalled();

    act(() => {
      queue.flush();
    });
    expect(panLayer.style.transform).toBe('translate(90px, 45px) scale(1)');
    expect(onRender).not.toHaveBeenCalled();
    /* React state stays deferred until pointerup. */
    expect(canvas).toHaveAttribute('data-pan', '0,0');

    /* Release before a second queued frame still flushes the final position and commits once. */
    act(() => {
      dispatchPointer(document, 'pointermove', { clientX: 210, clientY: 160, pointerId: 1 });
      dispatchPointer(document, 'pointerup', { clientX: 210, clientY: 160, pointerId: 1 });
    });
    expect(canvas).toHaveAttribute('data-panning', 'false');
    expect(canvas).toHaveAttribute('data-pan', '110,60');
    expect(panLayer.style.transform).toBe('translate(110px, 60px) scale(1)');
    expect(onRender).toHaveBeenCalledTimes(1);
  });

  it('survives pointercancel and re-grab without snapping back or leaking stray pointers', () => {
    const queue = createFrameQueue();
    render(<ZoomHarness />);

    const canvas = screen.getByTestId('canvas');
    const panLayer = screen.getByTestId('pan-layer');

    act(() => {
      dispatchPointer(canvas, 'pointerdown', { clientX: 50, clientY: 50, pointerId: 2 });
      /* Secondary pointer must be ignored while pointerId=2 owns the drag. */
      dispatchPointer(document, 'pointermove', { clientX: 400, clientY: 400, pointerId: 99 });
      dispatchPointer(document, 'pointermove', { clientX: 110, clientY: 80, pointerId: 2 });
      queue.flush();
      dispatchPointer(document, 'pointercancel', { clientX: 110, clientY: 80, pointerId: 2 });
    });

    expect(canvas).toHaveAttribute('data-panning', 'false');
    expect(canvas).toHaveAttribute('data-pan', '60,30');
    expect(panLayer.style.transform).toBe('translate(60px, 30px) scale(1)');

    /* Immediate re-grab starts from the committed (60, 30) offset. */
    act(() => {
      dispatchPointer(canvas, 'pointerdown', { clientX: 200, clientY: 200, pointerId: 3 });
      dispatchPointer(document, 'pointermove', { clientX: 230, clientY: 215, pointerId: 3 });
      queue.flush();
      dispatchPointer(document, 'pointerup', { clientX: 230, clientY: 215, pointerId: 3 });
    });

    expect(canvas).toHaveAttribute('data-pan', '90,45');
    expect(panLayer.style.transform).toBe('translate(90px, 45px) scale(1)');
  });

  it('preserves live pan during parallel Ctrl+wheel zoom mid-drag and resets cleanly', () => {
    const queue = createFrameQueue();
    render(<ZoomHarness />);

    const canvas = screen.getByTestId('canvas');
    const panLayer = screen.getByTestId('pan-layer');

    act(() => {
      dispatchPointer(canvas, 'pointerdown', { clientX: 100, clientY: 100, pointerId: 1 });
      dispatchPointer(document, 'pointermove', { clientX: 180, clientY: 140, pointerId: 1 });
    });

    /* Zoom mid-drag before rAF flushes: must flush pending pan and keep (80, 40) with new zoom. */
    act(() => {
      const wheel = new WheelEvent('wheel', {
        deltaY: -100,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      canvas.dispatchEvent(wheel);
    });
    expect(canvas).toHaveAttribute('data-zoom', '1.25');
    expect(canvas).toHaveAttribute('data-pan', '80,40');
    expect(panLayer.style.transform).toBe('translate(80px, 40px) scale(1.25)');
    expect(canvas).toHaveAttribute('data-panning', 'true');

    /* Continue dragging after parallel zoom. */
    act(() => {
      dispatchPointer(document, 'pointermove', { clientX: 200, clientY: 150, pointerId: 1 });
      queue.flush();
      dispatchPointer(document, 'pointerup', { clientX: 200, clientY: 150, pointerId: 1 });
    });
    expect(canvas).toHaveAttribute('data-pan', '100,50');
    expect(panLayer.style.transform).toBe('translate(100px, 50px) scale(1.25)');

    /* Reset restores (0, 0) and scale(1) on both state and DOM. */
    fireEvent.click(screen.getByTestId('reset'));
    expect(canvas).toHaveAttribute('data-zoom', '1');
    expect(canvas).toHaveAttribute('data-pan', '0,0');
    expect(panLayer.style.transform).toBe('translate(0px, 0px) scale(1)');
  });

  it('supports keyboard zoom, pan, and reset fallbacks and distinguishes taps from drags', () => {
    const queue = createFrameQueue();
    render(<ZoomHarness />);

    const canvas = screen.getByTestId('canvas');
    const panLayer = screen.getByTestId('pan-layer');

    /* Tap without movement: consumeDidDrag reports false. */
    act(() => {
      dispatchPointer(canvas, 'pointerdown', { clientX: 50, clientY: 50, pointerId: 1 });
      dispatchPointer(document, 'pointerup', { clientX: 50, clientY: 50, pointerId: 1 });
    });
    fireEvent.click(canvas);
    expect(canvas.dataset.lastClickDragged).toBe('false');

    /* Drag past threshold: consumeDidDrag reports true once. */
    act(() => {
      dispatchPointer(canvas, 'pointerdown', { clientX: 50, clientY: 50, pointerId: 1 });
      dispatchPointer(document, 'pointermove', { clientX: 80, clientY: 50, pointerId: 1 });
      queue.flush();
      dispatchPointer(document, 'pointerup', { clientX: 80, clientY: 50, pointerId: 1 });
    });
    fireEvent.click(canvas);
    expect(canvas.dataset.lastClickDragged).toBe('true');

    /* Keyboard zoom, arrow pan, and 0 reset. */
    fireEvent.keyDown(canvas, { key: '+' });
    expect(canvas).toHaveAttribute('data-zoom', '1.25');
    fireEvent.keyDown(canvas, { key: 'ArrowLeft' });
    fireEvent.keyDown(canvas, { key: 'ArrowUp' });
    expect(canvas).toHaveAttribute('data-pan', '70,40');
    expect(panLayer.style.transform).toBe('translate(70px, 40px) scale(1.25)');

    fireEvent.keyDown(canvas, { key: '0' });
    expect(canvas).toHaveAttribute('data-zoom', '1');
    expect(canvas).toHaveAttribute('data-pan', '0,0');

    /* Clamps zoom at MIN_ZOOM and MAX_ZOOM. */
    for (let i = 0; i < 20; i++) {
      fireEvent.keyDown(canvas, { key: '-' });
    }
    expect(canvas).toHaveAttribute('data-zoom', String(MIN_ZOOM));
    for (let i = 0; i < 30; i++) {
      fireEvent.keyDown(canvas, { key: '+' });
    }
    expect(canvas).toHaveAttribute('data-zoom', String(MAX_ZOOM));
  });

  it('supports dialog mode without scale in pan transform and zooms once on wheel', () => {
    const queue = createFrameQueue();
    render(<ZoomHarness includeScaleInTransform={false} wheelZoomMode="always" />);

    const canvas = screen.getByTestId('canvas');
    const panLayer = screen.getByTestId('pan-layer');

    act(() => {
      canvas.dispatchEvent(
        new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(canvas).toHaveAttribute('data-zoom', '1.25');

    act(() => {
      dispatchPointer(canvas, 'pointerdown', { clientX: 10, clientY: 20, pointerId: 1 });
      dispatchPointer(document, 'pointermove', { clientX: 60, clientY: 70, pointerId: 1 });
      queue.flush();
      dispatchPointer(document, 'pointerup', { clientX: 60, clientY: 70, pointerId: 1 });
    });
    expect(panLayer.style.transform).toBe('translate(50px, 50px)');
  });
});
