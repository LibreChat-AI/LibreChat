import React from 'react';
import { act, render, screen } from '@testing-library/react';
import MermaidDialog from './MermaidDialog';

jest.mock('copy-to-clipboard', () => jest.fn());

jest.mock('~/hooks', () => ({
  useLocalize:
    () =>
    (key: string): string =>
      key,
}));

jest.mock(
  './Export',
  () =>
    function MockMermaidExport() {
      return null;
    },
);

jest.mock('@librechat/chat/components', () => {
  const ReactModule = jest.requireActual<typeof import('react')>('react');
  return {
    ...jest.requireActual('@librechat/chat/components'),
    CopyButton: ReactModule.forwardRef<HTMLButtonElement>(() => null),
  };
});

jest.mock('@librechat/client', () => {
  const { createMermaidViewMorphIconMock } = jest.requireActual('~/../test/mockMorphIcon');
  return {
    ...jest.requireActual('@librechat/client'),
    MorphIcon: createMermaidViewMorphIconMock(),
  };
});

describe('MermaidDialog', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('attaches wheel zoom and coalesced pan after deferred Radix portal mount and across reopen', () => {
    const frames: FrameRequestCallback[] = [];
    jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
      frames.length = 0;
    });

    const triggerRef = React.createRef<HTMLButtonElement>();
    const onOpenChange = jest.fn();
    const baseProps = {
      onOpenChange,
      triggerRef,
      blobUrl: 'blob:mermaid-test',
      codeContent: 'graph TD\nA-->B',
      exportSvg: '<svg />',
      exportDimensions: { width: 200, height: 120 },
      exportFilename: 'diagram',
    };

    /* Mount closed first so the Radix portal mounts on the open: false -> true transition. */
    const { rerender } = render(<MermaidDialog {...baseProps} open={false} />);
    expect(screen.queryByRole('group', { name: 'com_ui_mermaid_diagram' })).toBeNull();

    rerender(<MermaidDialog {...baseProps} open={true} />);

    const canvas = screen.getByRole('group', { name: 'com_ui_mermaid_diagram' });
    const img = screen.getByRole('img', { name: 'com_ui_mermaid_diagram' });
    const panLayer = img.parentElement as HTMLDivElement;

    /* Native non-passive wheel listener zooms once without requiring Ctrl/Meta. */
    const wheelIn = new WheelEvent('wheel', {
      deltaY: -100,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      canvas.dispatchEvent(wheelIn);
    });
    expect(wheelIn.defaultPrevented).toBe(true);
    expect(img.style.transform).toBe('scale(1.25)');

    /* Pointer pan translates panLayer without duplicating scale on the pan wrapper. */
    act(() => {
      const down = new Event('pointerdown', { bubbles: true, cancelable: true });
      Object.assign(down, { clientX: 50, clientY: 60, button: 0, pointerId: 1 });
      canvas.dispatchEvent(down);

      const move = new Event('pointermove', { bubbles: true, cancelable: true });
      Object.assign(move, { clientX: 95, clientY: 80, pointerId: 1 });
      document.dispatchEvent(move);

      frames.splice(0).forEach((cb) => cb(16));

      const up = new Event('pointerup', { bubbles: true, cancelable: true });
      Object.assign(up, { clientX: 95, clientY: 80, pointerId: 1 });
      document.dispatchEvent(up);
    });
    expect(panLayer.style.transform).toBe('translate(45px, 20px)');
    expect(img.style.transform).toBe('scale(1.25)');

    /* Closing and reopening resets zoom/pan and re-attaches the wheel listener on the new portal. */
    rerender(<MermaidDialog {...baseProps} open={false} />);
    rerender(<MermaidDialog {...baseProps} open={true} />);

    const reopenedCanvas = screen.getByRole('group', { name: 'com_ui_mermaid_diagram' });
    const reopenedImg = screen.getByRole('img', { name: 'com_ui_mermaid_diagram' });
    const reopenedPanLayer = reopenedImg.parentElement as HTMLDivElement;
    expect(reopenedImg.style.transform).toBe('scale(1)');
    expect(reopenedPanLayer.style.transform).toBe('translate(0px, 0px)');

    const wheelAgain = new WheelEvent('wheel', {
      deltaY: -100,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      reopenedCanvas.dispatchEvent(wheelAgain);
    });
    expect(wheelAgain.defaultPrevented).toBe(true);
    expect(reopenedImg.style.transform).toBe('scale(1.25)');
  });
});
