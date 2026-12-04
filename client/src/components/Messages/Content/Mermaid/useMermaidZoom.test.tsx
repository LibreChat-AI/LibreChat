import React, { useRef } from 'react';
import { createPortal } from 'react-dom';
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
  touchPanMode = 'always',
  onRender,
}: {
  includeScaleInTransform?: boolean;
  wheelZoomMode?: 'modifier' | 'always';
  touchPanMode?: 'always' | 'zoomed';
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
    touchPanMode,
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
        <button type="button" data-testid="zoom-in" onClick={handleZoomIn}>
          <svg data-testid="zoom-in-icon" aria-hidden="true" />
        </button>
        <button type="button" data-testid="zoom-out" onClick={handleZoomOut} />
        <button type="button" data-testid="reset" onClick={handleResetZoom} />
      </div>
    </div>
  );
}

function dispatchPointer(
  target: EventTarget,
  type: string,
  init: {
    clientX?: number;
    clientY?: number;
    button?: number;
    pointerId?: number;
    pointerType?: string;
  },
) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, {
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    button: init.button ?? 0,
    pointerId: init.pointerId ?? 1,
    pointerType: init.pointerType ?? 'mouse',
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

  it('ignores interactive controls across window realms (undocked portal) while panning canvas', () => {
    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);
    const popupDoc = iframe.contentDocument!;
    const popupWin = iframe.contentWindow as Window & typeof globalThis;
    const mount = popupDoc.createElement('div');
    popupDoc.body.appendChild(mount);

    const popupFrames: FrameRequestCallback[] = [];
    jest.spyOn(popupWin, 'requestAnimationFrame').mockImplementation((cb) => {
      popupFrames.push(cb);
      return popupFrames.length;
    });
    jest.spyOn(popupWin, 'cancelAnimationFrame').mockImplementation(() => {
      popupFrames.length = 0;
    });

    try {
      const PortalHarness = () => createPortal(<ZoomHarness />, mount);
      render(<PortalHarness />);

      const canvas = mount.querySelector('[data-testid="canvas"]') as HTMLDivElement;
      const panLayer = mount.querySelector('[data-testid="pan-layer"]') as HTMLDivElement;
      const zoomIn = mount.querySelector('[data-testid="zoom-in"]') as HTMLButtonElement;
      const zoomInIcon = mount.querySelector('[data-testid="zoom-in-icon"]') as SVGSVGElement;

      /* Verify targets truly live in another realm where opener's instanceof Element is false. */
      expect(zoomIn instanceof window.Element).toBe(false);
      expect(zoomInIcon instanceof window.Element).toBe(false);

      const captureSpy = jest.fn();
      canvas.setPointerCapture = captureSpy;

      /* Pointer/mouse/keyboard on a portaled button or its SVG child must not capture or pan. */
      act(() => {
        const pointerDown = new popupWin.Event('pointerdown', { bubbles: true, cancelable: true });
        Object.assign(pointerDown, { clientX: 10, clientY: 10, button: 0, pointerId: 7 });
        zoomInIcon.dispatchEvent(pointerDown);

        const mouseDown = new popupWin.MouseEvent('mousedown', {
          bubbles: true,
          cancelable: true,
          button: 0,
        });
        zoomIn.dispatchEvent(mouseDown);

        const keyDown = new popupWin.KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: '+',
        });
        zoomIn.dispatchEvent(keyDown);
      });

      expect(canvas).toHaveAttribute('data-panning', 'false');
      expect(canvas).toHaveAttribute('data-zoom', '1');
      expect(captureSpy).not.toHaveBeenCalled();

      /* Clicking the button still triggers zoom cleanly in the portaled window. */
      fireEvent.click(zoomIn);
      expect(canvas).toHaveAttribute('data-zoom', '1.25');

      /* Dragging the canvas itself still pans through the portaled document and window. */
      act(() => {
        const down = new popupWin.Event('pointerdown', { bubbles: true, cancelable: true });
        Object.assign(down, { clientX: 20, clientY: 30, button: 0, pointerId: 8 });
        canvas.dispatchEvent(down);

        const move = new popupWin.Event('pointermove', { bubbles: true, cancelable: true });
        Object.assign(move, { clientX: 70, clientY: 55, pointerId: 8 });
        popupDoc.dispatchEvent(move);
      });
      expect(canvas).toHaveAttribute('data-panning', 'true');
      expect(captureSpy).toHaveBeenCalledWith(8);

      act(() => {
        popupFrames.splice(0).forEach((cb) => cb(16));
        const up = new popupWin.Event('pointerup', { bubbles: true, cancelable: true });
        Object.assign(up, { clientX: 70, clientY: 55, pointerId: 8 });
        popupDoc.dispatchEvent(up);
      });

      expect(canvas).toHaveAttribute('data-panning', 'false');
      expect(canvas).toHaveAttribute('data-pan', '50,25');
      expect(panLayer.style.transform).toBe('translate(50px, 25px) scale(1.25)');
    } finally {
      iframe.remove();
    }
  });

  it('defers inline touch panning until zoomed and reverts touch pan on pointercancel', () => {
    const queue = createFrameQueue();
    render(<ZoomHarness touchPanMode="zoomed" />);

    const canvas = screen.getByTestId('canvas');
    const panLayer = screen.getByTestId('pan-layer');

    /* At default zoom (touch-pan-y), touch swipe and follow-up compat mousedown do not pan. */
    act(() => {
      dispatchPointer(canvas, 'pointerdown', {
        clientX: 100,
        clientY: 100,
        pointerId: 5,
        pointerType: 'touch',
      });
      dispatchPointer(document, 'pointermove', {
        clientX: 100,
        clientY: 160,
        pointerId: 5,
        pointerType: 'touch',
      });
      dispatchPointer(document, 'pointercancel', {
        clientX: 100,
        clientY: 160,
        pointerId: 5,
        pointerType: 'touch',
      });
      fireEvent.mouseDown(canvas, { clientX: 100, clientY: 100, button: 0 });
    });
    expect(canvas).toHaveAttribute('data-panning', 'false');
    expect(canvas).toHaveAttribute('data-pan', '0,0');
    expect(panLayer.style.transform).toBe('translate(0px, 0px) scale(1)');

    /* Once zoomed in, touch panning works on pointerup... */
    fireEvent.click(screen.getByTestId('zoom-in'));
    expect(canvas).toHaveAttribute('data-zoom', '1.25');

    act(() => {
      dispatchPointer(canvas, 'pointerdown', {
        clientX: 100,
        clientY: 100,
        pointerId: 6,
        pointerType: 'touch',
      });
      dispatchPointer(document, 'pointermove', {
        clientX: 140,
        clientY: 120,
        pointerId: 6,
        pointerType: 'touch',
      });
      queue.flush();
      dispatchPointer(document, 'pointerup', {
        clientX: 140,
        clientY: 120,
        pointerId: 6,
        pointerType: 'touch',
      });
    });
    expect(canvas).toHaveAttribute('data-pan', '40,20');
    expect(panLayer.style.transform).toBe('translate(40px, 20px) scale(1.25)');

    /* ...and a browser-cancelled touch gesture reverts cleanly to (40, 20) with zero drift. */
    act(() => {
      dispatchPointer(canvas, 'pointerdown', {
        clientX: 140,
        clientY: 120,
        pointerId: 7,
        pointerType: 'touch',
      });
      dispatchPointer(document, 'pointermove', {
        clientX: 140,
        clientY: 200,
        pointerId: 7,
        pointerType: 'touch',
      });
      queue.flush();
      dispatchPointer(document, 'pointermove', {
        clientX: 140,
        clientY: 230,
        pointerId: 7,
        pointerType: 'touch',
      });
      dispatchPointer(document, 'pointercancel', {
        clientX: 140,
        clientY: 230,
        pointerId: 7,
        pointerType: 'touch',
      });
    });
    expect(canvas).toHaveAttribute('data-panning', 'false');
    expect(canvas).toHaveAttribute('data-pan', '40,20');
    expect(panLayer.style.transform).toBe('translate(40px, 20px) scale(1.25)');
  });

  it('ignores secondary pointers mid-drag and suppresses compat mousedown after long touch drags', () => {
    const queue = createFrameQueue();
    let now = 10_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    render(<ZoomHarness />);

    const canvas = screen.getByTestId('canvas');
    const panLayer = screen.getByTestId('pan-layer');

    /* Primary touch starts dragging. */
    act(() => {
      dispatchPointer(canvas, 'pointerdown', {
        clientX: 100,
        clientY: 100,
        pointerId: 10,
        pointerType: 'touch',
      });
      dispatchPointer(document, 'pointermove', {
        clientX: 130,
        clientY: 115,
        pointerId: 10,
        pointerType: 'touch',
      });
      queue.flush();
    });
    expect(canvas).toHaveAttribute('data-panning', 'true');
    expect(panLayer.style.transform).toBe('translate(30px, 15px) scale(1)');

    /* Second finger touching down and lifting must not steal ownership or end primary drag. */
    act(() => {
      dispatchPointer(canvas, 'pointerdown', {
        clientX: 250,
        clientY: 250,
        pointerId: 11,
        pointerType: 'touch',
      });
      dispatchPointer(document, 'pointermove', {
        clientX: 300,
        clientY: 300,
        pointerId: 11,
        pointerType: 'touch',
      });
      dispatchPointer(document, 'pointerup', {
        clientX: 300,
        clientY: 300,
        pointerId: 11,
        pointerType: 'touch',
      });
    });
    expect(canvas).toHaveAttribute('data-panning', 'true');
    expect(panLayer.style.transform).toBe('translate(30px, 15px) scale(1)');

    /* Primary finger continues dragging for >500ms, then finishes. */
    now += 800;
    act(() => {
      dispatchPointer(document, 'pointermove', {
        clientX: 160,
        clientY: 140,
        pointerId: 10,
        pointerType: 'touch',
      });
      queue.flush();
      dispatchPointer(document, 'pointerup', {
        clientX: 160,
        clientY: 140,
        pointerId: 10,
        pointerType: 'touch',
      });
    });
    expect(canvas).toHaveAttribute('data-panning', 'false');
    expect(canvas).toHaveAttribute('data-pan', '60,40');

    /* Browser compatibility mousedown right after a >500ms touch drag must not reset didDrag. */
    now += 20;
    fireEvent.mouseDown(canvas, { clientX: 160, clientY: 140, button: 0 });
    expect(canvas).toHaveAttribute('data-panning', 'false');
    fireEvent.click(canvas);
    expect(canvas.dataset.lastClickDragged).toBe('true');
  });
});
