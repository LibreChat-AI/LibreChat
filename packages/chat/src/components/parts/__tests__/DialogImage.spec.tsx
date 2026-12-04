/**
 * @jest-environment jsdom
 */
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { initEnglish } from '../../../__fixtures__/i18n';
import DialogImage from '../DialogImage';

let mockDetailsFitBeside = false;

jest.mock('@librechat/client', () => {
  const actual = jest.requireActual<typeof import('@librechat/client')>('@librechat/client');
  return {
    ...actual,
    useRemScale: () => 1,
    useMediaQuery: () => mockDetailsFitBeside,
  };
});

beforeAll(initEnglish);

/** The lightbox is a raw Radix dialog at z-250, not an OGDialog, so a tooltip left on the
 *  stylesheet default (150) would paint behind its overlay. */
const LIGHTBOX_Z_INDEX = 250;

describe('DialogImage tooltips', () => {
  it('layers the close tooltip above the lightbox', async () => {
    render(
      <DialogImage isOpen onOpenChange={jest.fn()} src="/media.png" downloadImage={jest.fn()} />,
    );

    const close = screen.getByRole('button', { name: 'Close' });
    fireEvent.mouseEnter(close);
    fireEvent.mouseMove(close);

    const tooltip = await screen.findByRole('tooltip', undefined, { timeout: 3000 });
    expect(Number(tooltip.style.zIndex)).toBeGreaterThan(LIGHTBOX_Z_INDEX);
  });

  it('layers the download tooltip above the lightbox', async () => {
    render(
      <DialogImage isOpen onOpenChange={jest.fn()} src="/media.png" downloadImage={jest.fn()} />,
    );

    const download = screen.getByRole('button', { name: 'Download' });
    fireEvent.mouseEnter(download);
    fireEvent.mouseMove(download);

    const tooltip = await screen.findByRole('tooltip', undefined, { timeout: 3000 });
    expect(Number(tooltip.style.zIndex)).toBeGreaterThan(LIGHTBOX_Z_INDEX);
  });
});

function dispatchPointer(
  el: HTMLElement,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  init: {
    pointerId: number;
    pointerType: string;
    button?: number;
    clientX: number;
    clientY: number;
  },
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    clientX: init.clientX,
    clientY: init.clientY,
  });
  Object.defineProperty(event, 'pointerId', { value: init.pointerId });
  Object.defineProperty(event, 'pointerType', { value: init.pointerType });
  fireEvent(el, event);
}

describe('DialogImage scroll lock, pan/zoom, details, and error fallback', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    mockDetailsFitBeside = false;
    document.body.style.overflow = '';
    global.fetch = jest.fn(() => new Promise(() => undefined)) as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('does not manually mutate document.body.style.overflow across open/close lifecycle', () => {
    document.body.style.overflow = 'clip';
    const { rerender, unmount } = render(
      <DialogImage
        isOpen
        onOpenChange={jest.fn()}
        src="/media.png"
        title="Generated chart"
        downloadImage={jest.fn()}
      />,
    );
    expect(screen.getByRole('dialog', { name: 'Generated chart' })).toBeInTheDocument();
    expect(document.body.style.overflow).toBe('clip');

    rerender(
      <DialogImage
        isOpen={false}
        onOpenChange={jest.fn()}
        src="/media.png"
        title="Generated chart"
        downloadImage={jest.fn()}
      />,
    );
    expect(document.body.style.overflow).toBe('clip');
    unmount();
    expect(document.body.style.overflow).toBe('clip');
  });

  it('pans imperatively without competing CSS transitions, clamps bounds, and releases on pointercancel', async () => {
    render(
      <DialogImage
        isOpen
        onOpenChange={jest.fn()}
        src="/media.png"
        title="Pannable chart"
        downloadImage={jest.fn()}
      />,
    );

    const img = screen.getByRole('img', { name: 'Pannable chart' });
    const panLayer = img.parentElement as HTMLDivElement;
    const container = panLayer.parentElement as HTMLDivElement;

    Object.defineProperty(img, 'offsetWidth', { value: 600, configurable: true });
    Object.defineProperty(img, 'offsetHeight', { value: 400, configurable: true });
    container.getBoundingClientRect = () =>
      ({ left: 100, top: 100, width: 600, height: 400, right: 700, bottom: 500 }) as DOMRect;
    const setPointerCapture = jest.fn();
    const releasePointerCapture = jest.fn();
    container.setPointerCapture = setPointerCapture;
    container.hasPointerCapture = () => true;
    container.releasePointerCapture = releasePointerCapture;

    // Double-click at center zooms to 2x
    fireEvent.doubleClick(container, { clientX: 400, clientY: 300 });
    expect(panLayer.style.transform).toContain('scale(2)');

    // Pointer drag disables transition during drag and clamps extreme deltas within image bounds
    dispatchPointer(container, 'pointerdown', {
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      clientX: 400,
      clientY: 300,
    });
    expect(setPointerCapture).toHaveBeenCalledWith(1);
    expect(panLayer.style.transition).toBe('none');

    dispatchPointer(container, 'pointermove', {
      pointerId: 1,
      pointerType: 'mouse',
      clientX: 2400,
      clientY: 2300,
    });
    await waitFor(() => {
      expect(panLayer.style.transform).toBe('translate3d(300px, 200px, 0) scale(2)');
    });

    dispatchPointer(container, 'pointercancel', {
      pointerId: 1,
      pointerType: 'mouse',
      clientX: 2400,
      clientY: 2300,
    });
    expect(releasePointerCapture).toHaveBeenCalledWith(1);
    expect(panLayer.style.transition).toBe('');
  });

  it('resets zoom on first Escape before closing on second Escape and supports keyboard shortcuts', () => {
    const onOpenChange = jest.fn();
    render(
      <DialogImage
        isOpen
        onOpenChange={onOpenChange}
        src="/media.png"
        title="Keyboard chart"
        downloadImage={jest.fn()}
      />,
    );

    const dialog = screen.getByRole('dialog');
    const img = screen.getByRole('img', { name: 'Keyboard chart' });
    const panLayer = img.parentElement as HTMLDivElement;
    Object.defineProperty(img, 'offsetWidth', { value: 600, configurable: true });
    Object.defineProperty(img, 'offsetHeight', { value: 400, configurable: true });

    // Keyboard '+' zooms in, arrows pan, '0' resets
    fireEvent.keyDown(dialog, { key: '+' });
    expect(panLayer.style.transform).toContain('scale(1.25)');

    fireEvent.keyDown(dialog, { key: 'ArrowLeft' });
    expect(panLayer.style.transform).toContain('translate3d(60px, 0px, 0)');

    fireEvent.keyDown(dialog, { key: '0' });
    expect(panLayer.style.transform).toBe('translate3d(0px, 0px, 0) scale(1)');

    // Zoom in again; first Escape resets zoom without closing, second closes
    fireEvent.keyDown(dialog, { key: '+' });
    expect(panLayer.style.transform).toContain('scale(1.25)');

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(panLayer.style.transform).toBe('translate3d(0px, 0px, 0) scale(1)');

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('uses compositor transform transitions with RTL and reduced-motion support for Details panel', () => {
    mockDetailsFitBeside = true;
    render(
      <DialogImage
        isOpen
        onOpenChange={jest.fn()}
        src="/media.png"
        title="Details chart"
        downloadImage={jest.fn()}
      />,
    );

    const toggle = screen.getByRole('button', { name: 'Show Image Details' });
    fireEvent.click(toggle);

    const dialog = screen.getByRole('dialog');
    const panel = dialog.querySelector('[data-side-panel]') as HTMLElement;
    const actionBar = toggle.closest('.top-4.z-20.flex') as HTMLElement;
    const imgWrap = screen.getByRole('img', { name: 'Details chart' }).closest('.relative')
      ?.parentElement as HTMLElement;

    expect(panel).toHaveClass(
      'transition-transform',
      'motion-reduce:transition-none',
      'translate-x-0',
    );
    expect(actionBar).toHaveClass(
      'transition-transform',
      'motion-reduce:transition-none',
      '-translate-x-80',
      'rtl:translate-x-80',
    );
    expect(actionBar.className).not.toContain('transition-all');
    expect(imgWrap).toHaveClass(
      'transition-transform',
      'motion-reduce:transition-none',
      '-translate-x-40',
      'rtl:translate-x-40',
    );
    expect(imgWrap.className).not.toContain('transition-all');
    expect(imgWrap.className).not.toContain('me-80');
  });

  it('renders a semantic fallback when the full-size image fails to load', () => {
    render(
      <DialogImage
        isOpen
        onOpenChange={jest.fn()}
        src="/missing.png"
        title="Missing render"
        downloadImage={jest.fn()}
      />,
    );

    fireEvent.error(screen.getByRole('img', { name: 'Missing render' }));
    const fallback = screen.getByTestId('dialog-image-error');
    expect(fallback).toHaveAttribute('role', 'img');
    expect(fallback).toHaveAttribute('aria-label', 'Missing render — Image unavailable');
    expect(fallback).toHaveTextContent('Missing render');
    expect(fallback).toHaveTextContent('Image unavailable');
  });
});
