import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';

type TooltipAnchorMockProps = {
  description: string;
  side?: string;
  showOnHover?: boolean | ((event: React.MouseEvent) => boolean);
  onFocusVisible?: (event: React.FocusEvent) => void;
  render?: React.ReactElement;
};

let latestTooltipProps: TooltipAnchorMockProps | null = null;

jest.mock('@librechat/client', () => ({
  TooltipAnchor: (props: TooltipAnchorMockProps) => {
    latestTooltipProps = props;
    return props.render ?? null;
  },
}));

import ConvoLink from '../ConvoLink';

const mockLocalize = (key: string, options?: Record<string, unknown>) => {
  if (key === 'com_ui_untitled') {
    return 'Untitled';
  }
  if (key === 'com_ui_conversation_label') {
    return `${options?.title} conversation`;
  }
  if (key === 'com_ui_conversation_label_shared') {
    return `${options?.title} shared conversation`;
  }
  return key;
};

const baseProps = {
  isActiveConvo: false,
  isPopoverActive: false,
  isHovered: false,
  isSharedBadgeVisible: false,
  isUnseen: false,
  isGenerating: false,
  href: '/c/convo-1',
  title: 'Example title',
  onRename: jest.fn(),
  isSmallScreen: false,
  localize: mockLocalize as unknown as React.ComponentProps<typeof ConvoLink>['localize'],
};

const mockMatchMedia = (reduced: boolean) => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: jest.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion') ? reduced : false,
      media: query,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      addListener: jest.fn(),
      removeListener: jest.fn(),
    })),
  });
};

function stubTitleWidths(viewportWidth: number, textWidth: number) {
  return jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const isText = this.classList.contains('inline-block');
    const isViewport = this.classList.contains('whitespace-nowrap');
    let width = 0;
    if (isText) {
      width = textWidth;
    } else if (isViewport) {
      width = viewportWidth;
    }
    return {
      width,
      height: 20,
      top: 0,
      left: 0,
      right: width,
      bottom: 20,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  });
}

describe('ConvoLink', () => {
  beforeEach(() => {
    latestTooltipProps = null;
    mockMatchMedia(false);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['null', null],
    ['empty string', ''],
    ['spaces only', '   '],
    ['tabs and newlines', '\t \n '],
  ])('falls back to Untitled for %s in text, aria-label, and tooltip', (_label, title) => {
    render(
      <ConvoLink {...baseProps} title={title}>
        <span data-testid="icon" />
      </ConvoLink>,
    );

    const link = screen.getByRole('link', { name: 'Untitled conversation' });
    expect(link).toHaveTextContent('Untitled');
    expect(latestTooltipProps?.description).toBe('Untitled');
  });

  it('animates overflowing hovered titles via synced WAAPI transform and fade opacity with zero rAF loop or dataset mutations', () => {
    const rectSpy = stubTitleWidths(120, 260);
    const rafSpy = jest.spyOn(window, 'requestAnimationFrame');
    const cancelText = jest.fn();
    const cancelFade = jest.fn();
    const animateCalls: Array<{
      el: HTMLElement;
      keyframes: Keyframe[];
      options: KeyframeAnimationOptions;
    }> = [];

    const originalAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = jest.fn(function (
      this: HTMLElement,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
      options?: number | KeyframeAnimationOptions,
    ) {
      const isText = this.classList.contains('inline-block');
      animateCalls.push({
        el: this,
        keyframes: (keyframes as Keyframe[]) ?? [],
        options: (options as KeyframeAnimationOptions) ?? {},
      });
      return { cancel: isText ? cancelText : cancelFade } as unknown as Animation;
    }) as typeof HTMLElement.prototype.animate;

    try {
      const { rerender, unmount } = render(
        <ConvoLink {...baseProps} isHovered={true} title="A very long overflowing title">
          <span />
        </ConvoLink>,
      );

      expect(animateCalls).toHaveLength(2);
      expect(animateCalls[0].el.classList.contains('inline-block')).toBe(true);
      expect(animateCalls[0].keyframes[1]).toEqual(
        expect.objectContaining({ transform: 'translateX(-140px)' }),
      );
      expect(animateCalls[1].el.getAttribute('aria-hidden')).toBe('true');
      expect(animateCalls[1].keyframes[0]).toEqual({ opacity: 1, offset: 0 });
      expect(animateCalls[1].keyframes.some((frame) => frame.opacity === 0)).toBe(true);
      expect(animateCalls[1].options).toEqual(animateCalls[0].options);

      // No rAF polling loop and no data-title-revealed DOM attribute writes.
      expect(rafSpy).not.toHaveBeenCalled();
      const viewport = animateCalls[0].el.parentElement as HTMLElement;
      expect(viewport.dataset.titleRevealed).toBeUndefined();

      rerender(
        <ConvoLink {...baseProps} isHovered={false} title="A very long overflowing title">
          <span />
        </ConvoLink>,
      );
      expect(cancelText).toHaveBeenCalled();
      expect(cancelFade).toHaveBeenCalled();

      unmount();
    } finally {
      HTMLElement.prototype.animate = originalAnimate;
      rectSpy.mockRestore();
    }
  });

  it('enables TooltipAnchor hover and keyboard focus only when the title actually overflows', () => {
    const rectSpy = stubTitleWidths(200, 120);
    const { rerender } = render(
      <ConvoLink {...baseProps} title="Short title">
        <span />
      </ConvoLink>,
    );

    const showOnHover = latestTooltipProps?.showOnHover as (e: React.MouseEvent) => boolean;
    expect(showOnHover({} as React.MouseEvent)).toBe(false);
    const nonOverflowFocus = { preventDefault: jest.fn() } as unknown as React.FocusEvent;
    latestTooltipProps?.onFocusVisible?.(nonOverflowFocus);
    expect(nonOverflowFocus.preventDefault).toHaveBeenCalledTimes(1);

    rectSpy.mockRestore();
    const overflowSpy = stubTitleWidths(120, 260);
    rerender(
      <ConvoLink {...baseProps} title="Extremely long overflowing title">
        <span />
      </ConvoLink>,
    );

    const overflowHover = latestTooltipProps?.showOnHover as (e: React.MouseEvent) => boolean;
    expect(overflowHover({} as React.MouseEvent)).toBe(true);
    const overflowFocus = { preventDefault: jest.fn() } as unknown as React.FocusEvent;
    latestTooltipProps?.onFocusVisible?.(overflowFocus);
    expect(overflowFocus.preventDefault).not.toHaveBeenCalled();
    overflowSpy.mockRestore();
  });

  it('skips marquee animation under prefers-reduced-motion while still offering overflow tooltip', () => {
    mockMatchMedia(true);
    const rectSpy = stubTitleWidths(120, 260);
    const animateMock = jest.fn();
    const originalAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = animateMock as unknown as typeof HTMLElement.prototype.animate;

    try {
      render(
        <ConvoLink {...baseProps} isHovered={true} title="Long title under reduced motion">
          <span />
        </ConvoLink>,
      );

      expect(animateMock).not.toHaveBeenCalled();
      const showOnHover = latestTooltipProps?.showOnHover as (e: React.MouseEvent) => boolean;
      expect(showOnHover({} as React.MouseEvent)).toBe(true);
    } finally {
      HTMLElement.prototype.animate = originalAnimate;
      rectSpy.mockRestore();
    }
  });

  it('triggers rename on desktop double-click without bubbling', () => {
    const onRename = jest.fn();
    render(
      <ConvoLink {...baseProps} onRename={onRename} title="Double click me">
        <span />
      </ConvoLink>,
    );
    const titleText = screen.getByText('Double click me');
    fireEvent.doubleClick(titleText.parentElement as HTMLElement);
    expect(onRename).toHaveBeenCalledTimes(1);
  });

  it('leaves a new-tab click to the browser and any other to the row, shift held or not', () => {
    const onRowClick = jest.fn();
    render(
      <div onClick={onRowClick}>
        <ConvoLink {...baseProps}>
          <span />
        </ConvoLink>
      </div>,
    );
    const link = screen.getByRole('link', { name: 'Example title conversation' });

    for (const modifier of ['ctrlKey', 'metaKey']) {
      expect(fireEvent.click(link, { [modifier]: true })).toBe(true);
    }
    expect(onRowClick).not.toHaveBeenCalled();

    for (const shiftKey of [false, true]) {
      onRowClick.mockClear();
      expect(fireEvent.click(link, { shiftKey })).toBe(false);
      expect(onRowClick).toHaveBeenCalled();
    }
  });
});
