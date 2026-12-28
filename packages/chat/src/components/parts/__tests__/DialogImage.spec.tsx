/**
 * @jest-environment jsdom
 */
import React from 'react';
import { Provider, createStore } from 'jotai';
import userEvent from '@testing-library/user-event';
import { ContentTypes } from 'librechat-data-provider';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { OGDialog, OGDialogContent, OGDialogTitle } from '@librechat/client';
import type { TAttachment, TMessage, TPublicImageWatermarkConfig } from 'librechat-data-provider';
import type { ImageArea } from '../../../react/area';
import { areaDraftKey, areaDraftsAtom, EMPTY_AREA_DRAFT } from '../../../react/area';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../../react/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import { MessageContext } from '../../../react/message';
import { readAreaTurn } from '../../../core/area';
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

describe('DialogImage watermark controls', () => {
  it('places the watermark controls in the image details panel', () => {
    render(
      <DialogImage
        isOpen
        onOpenChange={jest.fn()}
        src="/media.png"
        downloadImage={jest.fn()}
        showWatermarkControls
        canEditWatermark
        onWatermarkChange={jest.fn()}
        watermarkConfig={{
          enabled: true,
          userConfigurable: true,
          defaultEnabled: true,
          languages: ['en', 'nl'],
          text: { en: 'AI-generated', nl: 'Gemaakt met AI' },
          position: 'bottom-right',
          size: 'large',
          language: 'auto',
          color: 'blackTransparent',
          includeMcp: false,
        }}
      />,
    );

    const controls = screen.getByTestId('watermark-controls');
    expect(controls.closest('[data-side-panel]')).not.toBeNull();
    expect(screen.queryByTestId('watermark-controls-panel')).not.toBeInTheDocument();
  });

  it('opens the details panel when asked to show image settings', () => {
    render(
      <DialogImage
        isOpen
        onOpenChange={jest.fn()}
        src="/media.png"
        downloadImage={jest.fn()}
        showWatermarkControls
        canEditWatermark
        openDetails
        onWatermarkChange={jest.fn()}
        watermarkConfig={{
          enabled: true,
          userConfigurable: true,
          defaultEnabled: true,
          languages: ['en', 'nl'],
          text: { en: 'AI-generated', nl: 'Gemaakt met AI' },
          position: 'bottom-right',
          size: 'large',
          language: 'auto',
          color: 'blackTransparent',
          includeMcp: false,
        }}
      />,
    );

    expect(screen.getAllByRole('button', { name: 'Hide image details' }).length).toBeGreaterThan(0);
    expect(screen.getByTestId('watermark-controls').closest('[data-side-panel]')).toHaveClass(
      'translate-x-0',
    );
  });

  it('keeps the overlay and names the labeled image for assistive tech', () => {
    render(
      <DialogImage
        isOpen
        onOpenChange={jest.fn()}
        src="/media.png"
        downloadImage={jest.fn()}
        title="generated.png"
        showOverlay
        labelText="AI-generated"
      />,
    );

    expect(screen.getByTestId('watermark-badge')).toBeInTheDocument();
    expect(screen.getByRole('img')).toHaveAttribute('alt', 'generated.png, AI-generated');
  });

  const configurableWatermark: TPublicImageWatermarkConfig = {
    enabled: true,
    userConfigurable: true,
    defaultEnabled: true,
    languages: ['en', 'nl'],
    text: { en: 'AI-generated', nl: 'Gemaakt met AI' },
    position: 'bottom-right',
    size: 'large',
    language: 'auto',
    color: 'blackTransparent',
    includeMcp: false,
  };

  it('puts image settings above the prompt in the details panel', () => {
    render(
      <DialogImage
        isOpen
        onOpenChange={jest.fn()}
        src="/media.png"
        downloadImage={jest.fn()}
        showWatermarkControls
        canEditWatermark
        onWatermarkChange={jest.fn()}
        watermarkConfig={configurableWatermark}
      />,
    );

    const panel = screen.getByTestId('watermark-controls').closest('[data-side-panel]');
    const headings = [...(panel?.querySelectorAll('h4') ?? [])].map(
      (heading) => heading.textContent,
    );
    expect(headings.indexOf('Image settings')).toBeGreaterThanOrEqual(0);
    expect(headings.indexOf('Image settings')).toBeLessThan(headings.indexOf('Prompt'));
  });

  it('uses a switch for adding the AI label', () => {
    render(
      <DialogImage
        isOpen
        onOpenChange={jest.fn()}
        src="/media.png"
        downloadImage={jest.fn()}
        showWatermarkControls
        canEditWatermark
        onWatermarkChange={jest.fn()}
        watermarkConfig={configurableWatermark}
      />,
    );

    expect(screen.getByRole('switch', { name: 'Add AI label' })).toBeChecked();
    expect(screen.queryByRole('checkbox', { name: 'Add AI label' })).not.toBeInTheDocument();
  });

  it('picks AI label position with the visual corner grid', () => {
    render(
      <DialogImage
        isOpen
        onOpenChange={jest.fn()}
        src="/media.png"
        downloadImage={jest.fn()}
        showWatermarkControls
        canEditWatermark
        onWatermarkChange={jest.fn()}
        watermarkConfig={configurableWatermark}
      />,
    );

    const group = screen.getByRole('radiogroup', { name: 'AI label position' });
    expect(group.querySelectorAll('[role="radio"]')).toHaveLength(4);
    expect(screen.getByRole('radio', { name: 'Bottom right' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(document.querySelector('input[name="watermark-position"]')).not.toBeInTheDocument();
  });

  it('saves AI label position with the upstream position values', () => {
    const onWatermarkChange = jest.fn();
    render(
      <DialogImage
        isOpen
        onOpenChange={jest.fn()}
        src="/media.png"
        downloadImage={jest.fn()}
        showWatermarkControls
        canEditWatermark
        onWatermarkChange={onWatermarkChange}
        watermarkConfig={configurableWatermark}
      />,
    );

    fireEvent.click(screen.getByRole('radio', { name: 'Top left' }));
    expect(onWatermarkChange).toHaveBeenCalledWith(
      expect.objectContaining({ position: 'top-left' }),
    );
  });

  it('hides the label options when the AI label is off', () => {
    render(
      <DialogImage
        isOpen
        onOpenChange={jest.fn()}
        src="/media.png"
        downloadImage={jest.fn()}
        showWatermarkControls
        canEditWatermark
        onWatermarkChange={jest.fn()}
        watermark={{ enabled: false }}
        watermarkConfig={configurableWatermark}
      />,
    );

    expect(screen.getByRole('switch', { name: 'Add AI label' })).not.toBeChecked();
    expect(screen.queryByRole('radiogroup', { name: 'AI label position' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Top left' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Large' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Black' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'English' })).not.toBeInTheDocument();
  });

  it('groups the visible label options in one field', () => {
    render(
      <DialogImage
        isOpen
        onOpenChange={jest.fn()}
        src="/media.png"
        downloadImage={jest.fn()}
        showWatermarkControls
        canEditWatermark
        onWatermarkChange={jest.fn()}
        watermarkConfig={configurableWatermark}
      />,
    );

    const field = screen.getByTestId('watermark-options');
    expect(field).toContainElement(screen.getByRole('radiogroup', { name: 'AI label position' }));
    expect(field).toContainElement(screen.getByRole('radio', { name: 'Large' }));
    expect(field).not.toContainElement(screen.getByRole('switch', { name: 'Add AI label' }));
  });

  it('names label languages the same way as the language switcher', () => {
    render(
      <DialogImage
        isOpen
        onOpenChange={jest.fn()}
        src="/media.png"
        downloadImage={jest.fn()}
        showWatermarkControls
        canEditWatermark
        uiLanguage="nl-NL"
        onWatermarkChange={jest.fn()}
        watermarkConfig={configurableWatermark}
      />,
    );

    expect(screen.getByRole('radio', { name: 'English' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Nederlands' })).toBeChecked();
    expect(screen.queryByRole('radio', { name: 'EN' })).not.toBeInTheDocument();
  });
});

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

    const toggle = screen.getByRole('button', { name: 'Show image details' });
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

  it('preserves the pinch focal point and resumes single-finger pan when one touch lifts', async () => {
    render(
      <DialogImage
        isOpen
        onOpenChange={jest.fn()}
        src="/media.png"
        title="Pinch chart"
        downloadImage={jest.fn()}
      />,
    );

    const img = screen.getByRole('img', { name: 'Pinch chart' });
    const panLayer = img.parentElement as HTMLDivElement;
    const container = panLayer.parentElement as HTMLDivElement;

    Object.defineProperty(img, 'offsetWidth', { value: 600, configurable: true });
    Object.defineProperty(img, 'offsetHeight', { value: 400, configurable: true });
    container.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 600, height: 400, right: 600, bottom: 400 }) as DOMRect;
    container.setPointerCapture = jest.fn();
    container.hasPointerCapture = () => true;
    container.releasePointerCapture = jest.fn();

    // Two touches centered at (400, 200) (+100px off container center (300, 200)), distance = 100
    dispatchPointer(container, 'pointerdown', {
      pointerId: 10,
      pointerType: 'touch',
      clientX: 350,
      clientY: 200,
    });
    dispatchPointer(container, 'pointerdown', {
      pointerId: 11,
      pointerType: 'touch',
      clientX: 450,
      clientY: 200,
    });

    // Spread symmetrically around (400, 200) to distance = 200 (2x zoom, same midpoint)
    dispatchPointer(container, 'pointermove', {
      pointerId: 10,
      pointerType: 'touch',
      clientX: 300,
      clientY: 200,
    });
    dispatchPointer(container, 'pointermove', {
      pointerId: 11,
      pointerType: 'touch',
      clientX: 500,
      clientY: 200,
    });

    // Focal point (+100, 0) stays anchored under midpoint: panX = 0 - 100*(2-1) = -100
    await waitFor(() => {
      expect(panLayer.style.transform).toBe('translate3d(-100px, 0px, 0) scale(2)');
    });

    // Lift finger 11: finger 10 at (300, 200) hands off seamlessly into single-finger pan
    dispatchPointer(container, 'pointerup', {
      pointerId: 11,
      pointerType: 'touch',
      clientX: 500,
      clientY: 200,
    });
    expect(panLayer.style.transition).toBe('none');

    dispatchPointer(container, 'pointermove', {
      pointerId: 10,
      pointerType: 'touch',
      clientX: 340,
      clientY: 230,
    });
    await waitFor(() => {
      expect(panLayer.style.transform).toBe('translate3d(-60px, 30px, 0) scale(2)');
    });

    dispatchPointer(container, 'pointerup', {
      pointerId: 10,
      pointerType: 'touch',
      clientX: 340,
      clientY: 230,
    });
    expect(panLayer.style.transition).toBe('');
  });

  it('renders a semantic fallback when the full-size image fails and retries when reopened', () => {
    const { rerender } = render(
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
    expect(fallback).toHaveAttribute('aria-label', 'Missing render: Image unavailable');
    expect(fallback).toHaveTextContent('Missing render');
    expect(fallback).toHaveTextContent('Image unavailable');

    // Closing and reopening clears the failure state and mounts a fresh <img> retry
    rerender(
      <DialogImage
        isOpen={false}
        onOpenChange={jest.fn()}
        src="/missing.png"
        title="Missing render"
        downloadImage={jest.fn()}
      />,
    );
    rerender(
      <DialogImage
        isOpen
        onOpenChange={jest.fn()}
        src="/missing.png"
        title="Missing render"
        downloadImage={jest.fn()}
      />,
    );
    expect(screen.queryByTestId('dialog-image-error')).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Missing render' })).toHaveAttribute(
      'src',
      '/missing.png',
    );
  });

  it('routes Escape through the dialog coordinator when a lower OGDialog holds the top DismissableLayer', async () => {
    const outerClose = jest.fn();
    const lightboxClose = jest.fn();
    render(
      <>
        <style>{'.z-\\[250\\] { z-index: 250; }'}</style>
        <DialogImage
          isOpen
          onOpenChange={lightboxClose}
          src="/zoom.png"
          title="Zoomable render"
          downloadImage={jest.fn()}
        />
        <OGDialog open onOpenChange={outerClose}>
          <OGDialogContent>
            <OGDialogTitle>Background dialog</OGDialogTitle>
            <button type="button">Background button</button>
          </OGDialogContent>
        </OGDialog>
      </>,
    );

    // Zoom in first: Escape must reset zoom without closing either dialog.
    const img = document.querySelector('img[alt="Zoomable render"]') as HTMLImageElement;
    expect(img).not.toBeNull();
    const panLayer = img.parentElement as HTMLDivElement;
    const container = panLayer.parentElement as HTMLDivElement;
    fireEvent.doubleClick(container);
    expect(panLayer.style.transform).toContain('scale(2)');

    await userEvent.keyboard('{Escape}');
    expect(lightboxClose).not.toHaveBeenCalled();
    expect(outerClose).not.toHaveBeenCalled();
    expect(panLayer.style.transform).toContain('scale(1)');

    // At 1x zoom: Escape closes only DialogImage, leaving the lower OGDialog open.
    await userEvent.keyboard('{Escape}');
    expect(lightboxClose).toHaveBeenCalledTimes(1);
    expect(lightboxClose).toHaveBeenCalledWith(false);
    expect(outerClose).not.toHaveBeenCalled();
  });
});

describe('DialogImage closed while its area is being edited', () => {
  const originalStyle = window.getComputedStyle.bind(window);

  /* A dialog stays mounted while it fades out, which jsdom does only with an animation to wait for. */
  beforeEach(() => {
    jest.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      const style = originalStyle(element, pseudo);
      Object.defineProperty(style, 'animationName', {
        configurable: true,
        get: () => (element.getAttribute('data-state') === 'closed' ? 'exit' : 'enter'),
      });
      return style;
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it('opens as the picture again once the run was stopped meanwhile', () => {
    const store = createStore();
    store.set(areaDraftsAtom, {
      picture: {
        ...EMPTY_AREA_DRAFT,
        shapes: [{ type: 'rect', x: 0.1, y: 0.1, width: 0.5, height: 0.5 }],
        sentId: 'asked',
      },
    });
    let turn: ImageArea['turn'] = { status: 'working' };
    const host = createMessagePartsHost({
      useImageArea: (_fileId, sentId) => ({
        supported: true,
        running: false,
        turn: sentId == null ? null : turn,
        send: () => null,
        stop: () => undefined,
      }),
    });
    const window_ = (isOpen: boolean) => (
      <Provider store={store}>
        <MessagePartsHostProvider host={host}>
          <DialogImage
            isOpen={isOpen}
            onOpenChange={jest.fn()}
            src="/media.png"
            title="Lake"
            fileId="picture"
            downloadImage={jest.fn()}
          />
        </MessagePartsHostProvider>
      </Provider>
    );

    const { rerender } = render(window_(true));
    expect(screen.getByRole('application')).toBeInTheDocument();

    rerender(window_(false));
    turn = { status: 'stopped' };
    rerender(window_(true));

    expect(screen.queryByRole('application')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit area' })).toBeInTheDocument();
  });
});

describe('DialogImage focus while an area is edited', () => {
  it('lands on a switch or the field as the controls change, never on a button with a tooltip', () => {
    const store = createStore();
    let turn: ImageArea['turn'] = { status: 'working' };
    const host = createMessagePartsHost({
      useImageArea: (_fileId, sentId) => ({
        supported: true,
        running: false,
        turn: sentId == null ? null : turn,
        send: () => 'asked',
        stop: () => undefined,
      }),
    });
    const window_ = () => (
      <Provider store={store}>
        <MessagePartsHostProvider host={host}>
          <DialogImage
            isOpen={true}
            onOpenChange={jest.fn()}
            src="/media.png"
            title="Lake"
            fileId="picture"
            downloadImage={jest.fn()}
          />
        </MessagePartsHostProvider>
      </Provider>
    );
    const change = () => screen.getByRole('textbox', { name: 'Describe the change' });
    const send = () => {
      fireEvent.click(screen.getByRole('radio', { name: 'Rectangle' }));
      fireEvent.keyDown(screen.getByRole('application'), { key: 'Enter' });
      fireEvent.change(change(), { target: { value: 'Add a boat' } });
      fireEvent.submit(change().closest('form') as HTMLFormElement);
    };

    const { rerender } = render(window_());
    fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
    expect(screen.getByRole('radio', { name: 'Brush' })).toHaveFocus();

    send();
    fireEvent.click(screen.getByRole('button', { name: 'Stop generating' }));
    expect(change()).toHaveFocus();

    send();
    turn = { status: 'done', result: { fileId: 'made', path: '/made.png' } };
    rerender(window_());
    expect(screen.getByRole('radio', { name: 'New' })).toHaveFocus();
  });
});

describe('DialogImage area regressions (result edit target, draft scoping, broken result, thin image)', () => {
  const shape = { type: 'rect' as const, x: 0.1, y: 0.1, width: 0.5, height: 0.5 };

  it('opens whichever version (Original or New) is shown when clicking Edit area on Result', () => {
    const store = createStore();
    store.set(areaDraftsAtom, {
      'orig-1': { ...EMPTY_AREA_DRAFT, shapes: [shape], text: 'Add a boat', sentId: 'sent-1' },
    });
    let turn: ImageArea['turn'] = {
      status: 'done',
      result: { fileId: 'new-2', path: '/images/new-2.png', filename: 'new-2.png' },
    };
    const host = createMessagePartsHost({
      useImageArea: (_fileId, sentId) => ({
        supported: true,
        running: false,
        turn: sentId == null ? null : turn,
        send: () => 'sent-2',
        stop: () => undefined,
      }),
    });
    const ui = () => (
      <Provider store={store}>
        <MessagePartsHostProvider host={host}>
          <DialogImage
            isOpen={true}
            onOpenChange={jest.fn()}
            src="/images/orig-1.png"
            title="orig-1.png"
            fileId="orig-1"
            downloadImage={jest.fn()}
          />
        </MessagePartsHostProvider>
      </Provider>
    );

    const { rerender } = render(ui());
    /* Open editor while turn is already done (re-set draft since AreaButton clears done drafts). */
    store.set(areaDraftsAtom, {
      'orig-1': { ...EMPTY_AREA_DRAFT, shapes: [shape], text: 'Add a boat', sentId: 'sent-1' },
    });
    turn = { status: 'working' };
    rerender(ui());
    turn = {
      status: 'done',
      result: { fileId: 'new-2', path: '/images/new-2.png', filename: 'new-2.png' },
    };
    rerender(ui());

    /* Switch Result to Original and click Edit area -> opens editor on Original, not New. */
    fireEvent.click(screen.getByRole('radio', { name: 'Original' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
    const editedImg = screen.getByTestId('area-picture').querySelector('img');
    expect(editedImg).toHaveAttribute('src', '/images/orig-1.png');
  });

  it('isolates failed drafts by chat and message so stale errors never leak across chats or branches', () => {
    const store = createStore();
    const chat1Key = areaDraftKey('shared-pic', 'msg-1');
    store.set(areaDraftsAtom, {
      'failed-1': {
        ...EMPTY_AREA_DRAFT,
        picture: chat1Key,
        shapes: [shape],
        text: 'Stale chat 1 prompt',
        sentId: 'failed-1',
      },
    });
    const host = createMessagePartsHost({
      useImageArea: (_fileId, sentId) => ({
        supported: true,
        running: false,
        turn: sentId == null ? null : { status: 'failed' },
        send: () => null,
        stop: () => undefined,
      }),
    });

    render(
      <Provider store={store}>
        <MessagePartsHostProvider host={host}>
          <MessageContext.Provider
            value={{ conversationId: 'chat-2', messageId: 'msg-2', isExpanded: false }}
          >
            <DialogImage
              isOpen={true}
              onOpenChange={jest.fn()}
              src="/images/shared.png"
              title="shared.png"
              fileId="shared-pic"
              downloadImage={jest.fn()}
            />
          </MessageContext.Provider>
        </MessagePartsHostProvider>
      </Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue('');
  });

  it('shows an error fallback when the new Result image fails to load and keeps the marked area on close', () => {
    const originalStyle = window.getComputedStyle.bind(window);
    const styleSpy = jest
      .spyOn(window, 'getComputedStyle')
      .mockImplementation((element, pseudo) => {
        const style = originalStyle(element, pseudo);
        Object.defineProperty(style, 'animationName', {
          configurable: true,
          get: () => (element.getAttribute('data-state') === 'closed' ? 'exit' : 'enter'),
        });
        return style;
      });
    try {
      const store = createStore();
      let turn: ImageArea['turn'] = { status: 'working' };
      store.set(areaDraftsAtom, {
        'orig-1': { ...EMPTY_AREA_DRAFT, shapes: [shape], text: 'Add a cabin', sentId: 'sent-1' },
      });
      const host = createMessagePartsHost({
        useImageArea: (_fileId, sentId) => ({
          supported: true,
          running: false,
          turn: sentId == null ? null : turn,
          send: () => 'sent-1',
          stop: () => undefined,
        }),
      });
      const ui = (isOpen: boolean) => (
        <Provider store={store}>
          <MessagePartsHostProvider host={host}>
            <DialogImage
              isOpen={isOpen}
              onOpenChange={jest.fn()}
              src="/images/orig-1.png"
              title="orig-1.png"
              fileId="orig-1"
              downloadImage={jest.fn()}
            />
          </MessagePartsHostProvider>
        </Provider>
      );

      const { rerender } = render(ui(true));
      turn = {
        status: 'done',
        result: { fileId: 'new-2', path: '/images/broken-new.png', filename: 'broken-new.png' },
      };
      rerender(ui(true));

      const resultImg = screen.getByAltText('broken-new.png');
      fireEvent.error(resultImg);
      expect(screen.getByTestId('result-image-error')).toBeInTheDocument();
      expect(screen.getByText('Image unavailable')).toBeInTheDocument();

      /* Closing (even while Radix keeps the dialog mounted during its exit animation) keeps the
         marked area and prompt, and drops sentId so reopening stays ready. */
      rerender(ui(false));
      expect(store.get(areaDraftsAtom)['orig-1']).toMatchObject({
        shapes: [shape],
        text: 'Add a cabin',
        sentId: null,
      });
    } finally {
      styleSpy.mockRestore();
    }
  });

  it('keeps at least 1 px on the short side of a very flat picture so drawing still works', () => {
    const store = createStore();
    const host = createMessagePartsHost({
      useImageArea: () => ({
        supported: true,
        running: false,
        turn: null,
        send: () => null,
        stop: () => undefined,
      }),
    });
    const origW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    const origH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      value: 1000,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      value: 700,
    });
    try {
      render(
        <Provider store={store}>
          <MessagePartsHostProvider host={host}>
            <DialogImage
              isOpen={true}
              onOpenChange={jest.fn()}
              src="/images/flat.png"
              title="flat.png"
              fileId="flat-1"
              downloadImage={jest.fn()}
            />
          </MessagePartsHostProvider>
        </Provider>,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
      const picture = screen.getByTestId('area-picture');
      const img = picture.querySelector('img') as HTMLImageElement;
      Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 4000 });
      Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 1 });
      fireEvent.load(img);

      expect(picture).toHaveStyle({ width: '1000px', height: '1px' });
    } finally {
      if (origW) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origW);
      if (origH) Object.defineProperty(HTMLElement.prototype, 'clientHeight', origH);
    }
  });

  it('keeps a running edit and marks on a newly made picture when closed and reopened from its reply', () => {
    const store = createStore();
    const call = (ids: string[]) =>
      [
        {
          type: ContentTypes.TOOL_CALL,
          [ContentTypes.TOOL_CALL]: { id: 'call-1', args: JSON.stringify({ image_ids: ids }) },
        },
      ] as unknown as TMessage['content'];
    let messages: TMessage[] = [
      { messageId: 'msg-1', parentMessageId: null } as TMessage,
      { messageId: 'sent-1', parentMessageId: 'msg-1' } as TMessage,
      {
        messageId: 'reply-2',
        parentMessageId: 'sent-1',
        content: call(['orig-1']),
        attachments: [
          {
            file_id: 'new-2',
            filepath: '/images/new-2.png',
            filename: 'new-2.png',
            width: 64,
            toolCallId: 'call-1',
          } as unknown as TAttachment,
        ],
      } as TMessage,
    ];
    let latestId = 'reply-2';
    let liveSentId: string | null = null;

    const firstKey = areaDraftKey('orig-1', 'msg-1');
    store.set(areaDraftsAtom, {
      'sent-1': {
        ...EMPTY_AREA_DRAFT,
        picture: firstKey,
        shapes: [shape],
        text: 'First edit',
        sentId: 'sent-1',
      },
    });

    const host = createMessagePartsHost({
      useImageArea: (fileId, sentId) => {
        const turnOf = (id: string) =>
          readAreaTurn({ messages, sentId: id, source: fileId, liveSentId, latestId });
        return {
          supported: true,
          running: liveSentId != null,
          turn: sentId == null ? null : turnOf(sentId),
          turnOf,
          send: () => {
            messages = [
              ...messages,
              { messageId: 'sent-2', parentMessageId: 'reply-2' } as TMessage,
              { messageId: 'reply-3', parentMessageId: 'sent-2' } as TMessage,
            ];
            latestId = 'reply-3';
            liveSentId = 'sent-2';
            return 'sent-2';
          },
          stop: () => undefined,
        };
      },
    });

    const firstDialog = (isOpen: boolean) => (
      <Provider store={store}>
        <MessagePartsHostProvider host={host}>
          <MessageContext.Provider
            value={{ conversationId: 'chat-1', messageId: 'msg-1', isExpanded: false }}
          >
            <DialogImage
              isOpen={isOpen}
              onOpenChange={jest.fn()}
              src="/images/orig-1.png"
              title="orig-1.png"
              fileId="orig-1"
              downloadImage={jest.fn()}
            />
          </MessageContext.Provider>
        </MessagePartsHostProvider>
      </Provider>
    );

    /* Open the first picture while its edit is running, finish it, then continue on New. */
    liveSentId = 'sent-1';
    const saved = messages;
    messages = messages.slice(0, 2);
    latestId = 'sent-1';
    const { rerender, unmount } = render(firstDialog(true));
    expect(screen.getByRole('status')).toHaveTextContent('Editing');

    messages = saved;
    latestId = 'reply-2';
    liveSentId = null;
    rerender(firstDialog(true));

    fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Rectangle' }));
    fireEvent.keyDown(screen.getByRole('application'), { key: 'Enter' });
    const input = screen.getByRole('textbox', { name: 'Describe the change' });
    fireEvent.change(input, { target: { value: 'Second edit' } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    expect(screen.getByRole('status')).toHaveTextContent('Editing');

    /* Close while the second edit runs, then open the new picture from its own reply message. */
    rerender(firstDialog(false));
    unmount();

    render(
      <Provider store={store}>
        <MessagePartsHostProvider host={host}>
          <MessageContext.Provider
            value={{ conversationId: 'chat-1', messageId: 'reply-2', isExpanded: false }}
          >
            <DialogImage
              isOpen={true}
              onOpenChange={jest.fn()}
              src="/images/new-2.png"
              title="new-2.png"
              fileId="new-2"
              downloadImage={jest.fn()}
            />
          </MessageContext.Provider>
        </MessagePartsHostProvider>
      </Provider>,
    );

    expect(screen.getByRole('application')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Editing');
  });

  describe('two-entry draft rules (unsent by messageId:fileId, sent by sentId)', () => {
    const picture = areaDraftKey('pic-1', 'msg-1');
    const doneCall = [
      {
        type: ContentTypes.TOOL_CALL,
        [ContentTypes.TOOL_CALL]: { id: 'c1', args: JSON.stringify({ image_ids: ['pic-1'] }) },
      },
    ] as unknown as TMessage['content'];
    const doneAttachment = {
      file_id: 'made-1',
      filepath: '/images/made-1.png',
      width: 64,
      toolCallId: 'c1',
    } as unknown as TAttachment;

    const makeHarness = (
      initialMessages: TMessage[],
      initialDrafts: Record<string, typeof EMPTY_AREA_DRAFT>,
      state: { isSubmitting?: boolean; liveSentId?: string | null; conversationId?: string } = {},
    ) => {
      let messages = initialMessages;
      let latestId = initialMessages[initialMessages.length - 1]?.messageId ?? 'msg-1';
      let isSubmitting = state.isSubmitting ?? false;
      let liveSentId: string | null = state.liveSentId ?? null;
      let conversationId = state.conversationId ?? 'chat-1';
      const store = createStore();
      store.set(areaDraftsAtom, initialDrafts);

      const host = createMessagePartsHost({
        useImageArea: (fileId, sentId) => {
          const turnOf = (id: string) =>
            readAreaTurn({
              messages,
              sentId: id,
              source: fileId,
              liveSentId,
              latestId,
            });
          return {
            supported: true,
            running: isSubmitting,
            turn: sentId == null ? null : turnOf(sentId),
            turnOf,
            send: () => 'sent-retry',
            stop: () => {
              isSubmitting = false;
              liveSentId = null;
            },
          };
        },
      });

      const openOn = (nextLatest: string) => {
        latestId = nextLatest;
        return render(
          <Provider store={store}>
            <MessagePartsHostProvider host={host}>
              <MessageContext.Provider
                value={{ conversationId, messageId: 'msg-1', isExpanded: false }}
              >
                <DialogImage
                  isOpen={true}
                  onOpenChange={jest.fn()}
                  src="/images/pic-1.png"
                  title="pic-1.png"
                  fileId="pic-1"
                  downloadImage={jest.fn()}
                />
              </MessageContext.Provider>
            </MessagePartsHostProvider>
          </Provider>,
        );
      };

      return {
        store,
        openOn,
        setMessages: (next: TMessage[]) => {
          messages = next;
        },
        setRun: (submitting: boolean, sent: string | null) => {
          isSubmitting = submitting;
          liveSentId = sent;
        },
        setConversationId: (id: string) => {
          conversationId = id;
        },
      };
    };

    const twoBranches: TMessage[] = [
      { messageId: 'msg-1', parentMessageId: null } as TMessage,
      { messageId: 'sent-a', parentMessageId: 'msg-1' } as TMessage,
      { messageId: 'reply-a', parentMessageId: 'sent-a', error: true } as TMessage,
      { messageId: 'sent-b', parentMessageId: 'msg-1' } as TMessage,
      { messageId: 'reply-b', parentMessageId: 'sent-b' } as TMessage,
    ];

    it.each<[string, () => void]>([
      [
        'regenerated sibling opened keeps both sent and unsent entries intact',
        () => {
          const regenerated: TMessage[] = [
            ...twoBranches,
            { messageId: 'reply-a2', parentMessageId: 'sent-a', error: true } as TMessage,
          ];
          const h = makeHarness(regenerated, {
            [picture]: { ...EMPTY_AREA_DRAFT, shapes: [shape], text: 'Unsent on pic' },
            'sent-a': {
              ...EMPTY_AREA_DRAFT,
              picture,
              shapes: [shape],
              text: 'Failed on A',
              sentId: 'sent-a',
            },
          });
          const v = h.openOn('reply-a2');
          fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
          expect(screen.getByRole('alert')).toBeInTheDocument();
          expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue(
            'Failed on A',
          );
          v.unmount();
          /* A regenerated reply that succeeds removes only its own sent entry, keeping unsent. */
          h.setMessages([
            ...twoBranches,
            {
              messageId: 'reply-a3',
              parentMessageId: 'sent-a',
              content: doneCall,
              attachments: [doneAttachment],
            } as TMessage,
          ]);
          const doneView = h.openOn('reply-a3');
          expect(h.store.get(areaDraftsAtom)['sent-a']).toBeUndefined();
          expect(h.store.get(areaDraftsAtom)[picture]?.text).toBe('Unsent on pic');
          doneView.unmount();
        },
      ],
      [
        'last message deleted keeps unsent draft on the picture and hides removed sent draft',
        () => {
          const h = makeHarness(twoBranches, {
            [picture]: { ...EMPTY_AREA_DRAFT, shapes: [shape], text: 'Unsent on pic' },
            'sent-a': {
              ...EMPTY_AREA_DRAFT,
              picture,
              shapes: [shape],
              text: 'Failed on A',
              sentId: 'sent-a',
            },
          });
          h.setMessages(twoBranches.filter((m) => m.messageId !== 'reply-b'));
          const bView = h.openOn('sent-b');
          fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
          expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue(
            'Unsent on pic',
          );
          bView.unmount();
        },
      ],
      [
        'sibling deleted hides deleted sent draft without disturbing remaining branch or unsent',
        () => {
          const h = makeHarness(twoBranches, {
            [picture]: { ...EMPTY_AREA_DRAFT, shapes: [shape], text: 'Unsent on pic' },
            'sent-a': {
              ...EMPTY_AREA_DRAFT,
              picture,
              shapes: [shape],
              text: 'Failed on A',
              sentId: 'sent-a',
            },
          });
          h.setMessages(twoBranches.filter((m) => !m.messageId.endsWith('-a')));
          const bView = h.openOn('reply-b');
          fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
          expect(screen.queryByRole('alert')).not.toBeInTheDocument();
          expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue(
            'Unsent on pic',
          );
          bView.unmount();
        },
      ],
      [
        'turn starting on B after A was deleted never resurrects deleted A draft',
        () => {
          const h = makeHarness(twoBranches, {
            'sent-a': {
              ...EMPTY_AREA_DRAFT,
              picture,
              shapes: [shape],
              text: 'Deleted A edit',
              sentId: 'sent-a',
            },
          });
          h.setMessages([
            { messageId: 'msg-1', parentMessageId: null } as TMessage,
            { messageId: 'sent-b', parentMessageId: 'msg-1' } as TMessage,
            { messageId: 'reply-b', parentMessageId: 'sent-b' } as TMessage,
            { messageId: 'turn-b2', parentMessageId: 'reply-b' } as TMessage,
          ]);
          h.setRun(true, 'turn-b2');
          const bView = h.openOn('turn-b2');
          expect(screen.queryByRole('application')).not.toBeInTheDocument();
          fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
          expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue('');
          bView.unmount();
        },
      ],
      [
        'chat getting its server conversationId changes no draft key',
        () => {
          const h = makeHarness(
            [{ messageId: 'msg-1', parentMessageId: null } as TMessage],
            {},
            { conversationId: 'new' },
          );
          const before = h.openOn('msg-1');
          fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
          fireEvent.change(screen.getByRole('textbox', { name: 'Describe the change' }), {
            target: { value: 'Unsent before id' },
          });
          before.unmount();

          h.setConversationId('server-convo-42');
          const after = h.openOn('msg-1');
          fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
          expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue(
            'Unsent before id',
          );
          after.unmount();
        },
      ],
      [
        'A failed + unsent on picture: Back, Escape, and Close keep failed retry work on A and never overwrite unsent',
        () => {
          for (const leave of ['back', 'escape', 'close'] as const) {
            const h = makeHarness(twoBranches, {
              [picture]: { ...EMPTY_AREA_DRAFT, shapes: [shape], text: 'Unsent on pic' },
              'sent-a': {
                ...EMPTY_AREA_DRAFT,
                picture,
                shapes: [shape],
                text: 'Failed on A',
                sentId: 'sent-a',
              },
            });
            const aView = h.openOn('reply-a');
            fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
            expect(screen.getByRole('alert')).toBeInTheDocument();
            fireEvent.change(screen.getByRole('textbox', { name: 'Describe the change' }), {
              target: { value: 'Edited retry on A' },
            });
            if (leave === 'back') {
              fireEvent.click(screen.getByRole('button', { name: 'Back' }));
            } else if (leave === 'escape') {
              fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
            }
            aView.unmount();

            expect(h.store.get(areaDraftsAtom)[picture]?.text).toBe('Unsent on pic');
            expect(h.store.get(areaDraftsAtom)['sent-a']?.text).toBe('Failed on A');
            expect(h.store.get(areaDraftsAtom)['sent-a']?.changed?.text).toBe('Edited retry on A');
          }
        },
      ],
      [
        'A running + unsent on picture: Escape, Close, and Stop on A never overwrite unsent',
        () => {
          const runningMsgs: TMessage[] = [
            { messageId: 'msg-1', parentMessageId: null } as TMessage,
            { messageId: 'sent-a', parentMessageId: 'msg-1' } as TMessage,
            { messageId: 'reply-a', parentMessageId: 'sent-a' } as TMessage,
            { messageId: 'sent-b', parentMessageId: 'msg-1' } as TMessage,
            { messageId: 'reply-b', parentMessageId: 'sent-b' } as TMessage,
          ];
          for (const action of ['close', 'escape', 'stop'] as const) {
            const h = makeHarness(
              runningMsgs,
              {
                [picture]: { ...EMPTY_AREA_DRAFT, shapes: [shape], text: 'Unsent on pic' },
                'sent-a': {
                  ...EMPTY_AREA_DRAFT,
                  picture,
                  shapes: [shape],
                  text: 'Running on A',
                  sentId: 'sent-a',
                },
              },
              { isSubmitting: true, liveSentId: 'sent-a' },
            );
            const aView = h.openOn('reply-a');
            expect(screen.getByRole('status')).toHaveTextContent('Editing');
            if (action === 'escape') {
              fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
            } else if (action === 'stop') {
              fireEvent.click(screen.getByRole('button', { name: 'Stop generating' }));
            }
            aView.unmount();
            expect(h.store.get(areaDraftsAtom)[picture]?.text).toBe('Unsent on pic');
            if (action === 'stop') {
              expect(h.store.get(areaDraftsAtom)['sent-a']?.sentId).toBeNull();
              expect(h.store.get(areaDraftsAtom)['sent-a']?.changed?.text).toBe('Running on A');
            } else {
              expect(h.store.get(areaDraftsAtom)['sent-a']?.text).toBe('Running on A');
            }
          }
        },
      ],
      [
        'unsent on picture + B failed: Back, Escape, Close on B never touch unsent',
        () => {
          const bFailed: TMessage[] = [
            { messageId: 'msg-1', parentMessageId: null } as TMessage,
            { messageId: 'sent-a', parentMessageId: 'msg-1' } as TMessage,
            { messageId: 'reply-a', parentMessageId: 'sent-a' } as TMessage,
            { messageId: 'sent-b', parentMessageId: 'msg-1' } as TMessage,
            { messageId: 'reply-b', parentMessageId: 'sent-b', error: true } as TMessage,
          ];
          for (const leave of ['back', 'escape', 'close'] as const) {
            const h = makeHarness(bFailed, {
              [picture]: { ...EMPTY_AREA_DRAFT, shapes: [shape], text: 'Unsent on pic' },
              'sent-b': {
                ...EMPTY_AREA_DRAFT,
                picture,
                shapes: [shape],
                text: 'Failed on B',
                sentId: 'sent-b',
              },
            });
            const bView = h.openOn('reply-b');
            fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
            expect(screen.getByRole('alert')).toBeInTheDocument();
            if (leave === 'back') {
              fireEvent.click(screen.getByRole('button', { name: 'Back' }));
            } else if (leave === 'escape') {
              fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
            }
            bView.unmount();
            expect(h.store.get(areaDraftsAtom)[picture]?.text).toBe('Unsent on pic');
          }
        },
      ],
      [
        'both failed: Back, Escape, Close, and Retry on A leave B untouched; sending clears unsent',
        () => {
          const bothFailed: TMessage[] = [
            { messageId: 'msg-1', parentMessageId: null } as TMessage,
            { messageId: 'sent-a', parentMessageId: 'msg-1' } as TMessage,
            { messageId: 'reply-a', parentMessageId: 'sent-a', error: true } as TMessage,
            { messageId: 'sent-b', parentMessageId: 'msg-1' } as TMessage,
            { messageId: 'reply-b', parentMessageId: 'sent-b', error: true } as TMessage,
          ];
          for (const action of ['back', 'escape', 'close', 'retry'] as const) {
            const h = makeHarness(bothFailed, {
              'sent-a': {
                ...EMPTY_AREA_DRAFT,
                picture,
                shapes: [shape],
                text: 'Failed A',
                sentId: 'sent-a',
              },
              'sent-b': {
                ...EMPTY_AREA_DRAFT,
                picture,
                shapes: [shape],
                text: 'Failed B',
                sentId: 'sent-b',
              },
            });
            const aView = h.openOn('reply-a');
            fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
            if (action === 'back') {
              fireEvent.click(screen.getByRole('button', { name: 'Back' }));
            } else if (action === 'escape') {
              fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
            } else if (action === 'retry') {
              fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
            }
            aView.unmount();

            const bView = h.openOn('reply-b');
            fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
            expect(screen.getByRole('alert')).toBeInTheDocument();
            expect(screen.getByRole('textbox', { name: 'Describe the change' })).toHaveValue(
              'Failed B',
            );
            bView.unmount();
          }

          /* Sending from unsent moves unsent entry into the new sentId and leaves unsent empty. */
          const hSend = makeHarness([{ messageId: 'msg-1', parentMessageId: null } as TMessage], {
            [picture]: { ...EMPTY_AREA_DRAFT, shapes: [shape], text: 'Fresh edit' },
          });
          const sView = hSend.openOn('msg-1');
          fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
          fireEvent.submit(
            screen.getByRole('textbox', { name: 'Describe the change' }).closest('form')!,
          );
          expect(hSend.store.get(areaDraftsAtom)[picture]).toBeUndefined();
          expect(hSend.store.get(areaDraftsAtom)['sent-retry']).toMatchObject({
            picture,
            sentId: 'sent-retry',
            text: 'Fresh edit',
          });
          sView.unmount();
        },
      ],
    ])('%s', (_label, run) => {
      run();
    });
  });

  it('picks earlier rectangles by pointer and keyboard, prefers upper on overlap, ignores brush strokes, announces selection, and preserves undo/redo', () => {
    const store = createStore();
    const picture = 'msg-1:file-1';
    const area: ImageArea = {
      supported: true,
      running: false,
      turn: null,
      send: jest.fn(() => 'sent-1'),
      stop: jest.fn(),
    };
    const host = createMessagePartsHost({
      useImageArea: () => area,
    });

    const view = render(
      <Provider store={store}>
        <MessagePartsHostProvider host={host}>
          <MessageContext.Provider value={{ messageId: 'msg-1', isExpanded: false }}>
            <DialogImage
              isOpen
              onOpenChange={jest.fn()}
              src="/photo.png"
              title="Photo"
              fileId="file-1"
              downloadImage={jest.fn()}
            />
          </MessageContext.Provider>
        </MessagePartsHostProvider>
      </Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Edit area' }));
    const surface = screen.getByRole('application');
    const layer = screen.getByTestId('area-picture');
    const img = screen.getByRole('img', { name: 'Photo' });

    Object.defineProperty(surface, 'clientWidth', { value: 400, configurable: true });
    Object.defineProperty(surface, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(img, 'naturalWidth', { value: 400, configurable: true });
    Object.defineProperty(img, 'naturalHeight', { value: 400, configurable: true });
    fireEvent.load(img);
    layer.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400 }) as DOMRect;

    const drag = (x1: number, y1: number, x2: number, y2: number, pointerId = 1) => {
      dispatchPointer(surface, 'pointerdown', {
        pointerId,
        pointerType: 'mouse',
        button: 0,
        clientX: x1,
        clientY: y1,
      });
      dispatchPointer(surface, 'pointermove', {
        pointerId,
        pointerType: 'mouse',
        clientX: x2,
        clientY: y2,
      });
      dispatchPointer(surface, 'pointerup', {
        pointerId,
        pointerType: 'mouse',
        clientX: x2,
        clientY: y2,
      });
    };

    const live = () => surface.querySelector('[aria-live="polite"]') as HTMLElement;
    const shapes = () => store.get(areaDraftsAtom)[picture]?.shapes ?? [];

    /* Draw a brush stroke at top-right (340, 40) -> (360, 40). */
    drag(340, 40, 360, 40, 1);
    expect(shapes()).toHaveLength(1);
    expect(shapes()[0].type).toBe('brush');

    /* Switch to Rectangle and draw two disjoint rectangles: R1 (20..120) and R2 (240..340). */
    fireEvent.click(screen.getByRole('radio', { name: 'Rectangle' }));
    drag(20, 20, 120, 120, 2);
    expect(live()).toHaveTextContent('Rectangle 1 of 1 selected');
    drag(240, 240, 340, 340, 3);
    expect(live()).toHaveTextContent('Rectangle 2 of 2 selected');

    /* Clicking/dragging on the brush stroke does NOT pick it; dragging starts a new rect if big enough,
       and a plain click on it leaves the active rectangle unchanged. */
    drag(350, 40, 350, 40, 4);
    expect(shapes()).toHaveLength(3);
    expect(live()).toHaveTextContent('Rectangle 2 of 2 selected');

    /* Press and drag on the earlier rectangle R1 (center 70, 70 -> 110, 70): picks R1 and moves it
       in the same drag while leaving R2 untouched. */
    drag(70, 70, 110, 70, 5);
    expect(live()).toHaveTextContent('Rectangle 1 of 2 selected');
    const afterMove = shapes();
    expect(afterMove[1]).toMatchObject({ type: 'rect', x: 0.15, y: 0.05 });
    expect(afterMove[2]).toMatchObject({ type: 'rect', x: 0.6, y: 0.6 });

    /* Undo and Redo continue working across the active-rectangle switch. */
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(shapes()[1]).toMatchObject({ type: 'rect', x: 0.05, y: 0.05 });
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
    expect(shapes()[1]).toMatchObject({ type: 'rect', x: 0.15, y: 0.05 });

    /* Overlapping rectangles: start outside R1 (180, 140) and drag to (100, 60) so R3 overlaps R1.
       Pressing on R1's non-overlapping strip picks R1; pressing inside their overlap picks upper R3. */
    drag(180, 140, 100, 60, 6);
    expect(live()).toHaveTextContent('Rectangle 3 of 3 selected');
    /* First pick R1 on its non-overlapping top-left corner (75, 40). */
    drag(75, 40, 75, 40, 7);
    expect(live()).toHaveTextContent('Rectangle 1 of 3 selected');
    /* Now press inside overlap (120, 80): upper R3 wins. */
    drag(120, 80, 120, 80, 8);
    expect(live()).toHaveTextContent('Rectangle 3 of 3 selected');

    /* Keyboard '[' and ']' cycle through rectangles and announce each one. */
    fireEvent.keyDown(surface, { key: '[' });
    expect(live()).toHaveTextContent('Rectangle 2 of 3 selected');
    fireEvent.keyDown(surface, { key: '[' });
    expect(live()).toHaveTextContent('Rectangle 1 of 3 selected');
    fireEvent.keyDown(surface, { key: ']' });
    expect(live()).toHaveTextContent('Rectangle 2 of 3 selected');

    /* Delete removes only the currently selected rectangle (R2). */
    fireEvent.keyDown(surface, { key: 'Delete' });
    expect(shapes().filter((s) => s.type === 'rect')).toHaveLength(2);
    expect(shapes().some((s) => s.type === 'rect' && s.x === 0.6)).toBe(false);
    expect(live()).toHaveTextContent('Rectangle 2 of 2 selected');

    view.unmount();
  });
});
