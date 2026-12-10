import '@testing-library/jest-dom';
import React from 'react';
import { ResourceCarousel } from '@librechat/chat/components';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { UIResource } from 'librechat-data-provider';
import UIResourceRenderer, { isSupportedUIResource } from '~/components/MCPUIResource/Renderer';

function UIResourceCarousel({ uiResources }: { uiResources: UIResource[] }) {
  return mockLegacyHtmlEnabled ? (
    <ResourceCarousel
      resources={uiResources.filter(isSupportedUIResource)}
      renderResource={(resource) => <UIResourceRenderer resource={resource} onSubmit={mockAsk} />}
    />
  ) : null;
}

let mockReducedMotion = false;
let mockLegacyHtmlEnabled = true;

jest.mock('@librechat/client', () => {
  const actual = jest.requireActual('@librechat/client');
  return {
    ...actual,
    useLocalize: () => (key: string) => {
      if (key === 'com_ui_scroll_left') return 'Scroll left';
      if (key === 'com_ui_scroll_right') return 'Scroll right';
      return key;
    },
    useMediaQuery: (query: string) =>
      query === '(prefers-reduced-motion: reduce)' ? mockReducedMotion : false,
  };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => {
    if (key === 'com_ui_scroll_left') return 'Scroll left';
    if (key === 'com_ui_scroll_right') return 'Scroll right';
    return key;
  },
}));

jest.mock('~/Providers/MCPAppsPolicyContext', () => ({
  useMCPAppsPolicy: () => ({ enabled: true, legacyHtmlEnabled: mockLegacyHtmlEnabled }),
}));

// Mock the UIResourceRenderer component
jest.mock('@mcp-ui/client', () => ({
  UIResourceRenderer: ({ resource, onUIAction }: any) => (
    <div
      data-testid="ui-resource-renderer"
      onClick={() => onUIAction?.({ type: 'prompt', payload: { prompt: resource.text } })}
    >
      {resource.text || 'UI Resource'}
    </div>
  ),
}));

// Mock useOptionalMessagesOperations hook
const mockAsk = jest.fn();
jest.mock('~/Providers', () => ({
  useOptionalMessagesOperations: () => ({
    ask: mockAsk,
  }),
}));

jest.mock('~/utils', () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
}));

jest.mock('~/Providers/MessagesViewContext', () => ({
  useIsMessagesViewReadOnly: () => false,
  useOptionalMessagesConversation: () => ({ conversationId: 'conversation-1' }),
}));

const mockScrollTo = jest.fn();
Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
  configurable: true,
  value: mockScrollTo,
});

describe('UIResourceCarousel', () => {
  const mockUIResources: UIResource[] = [
    { resourceId: 'resource1', uri: 'resource1', mimeType: 'text/html', text: 'Resource 1' },
    { resourceId: 'resource2', uri: 'resource2', mimeType: 'text/html', text: 'Resource 2' },
    { resourceId: 'resource3', uri: 'resource3', mimeType: 'text/html', text: 'Resource 3' },
    { resourceId: 'resource4', uri: 'resource4', mimeType: 'text/html', text: 'Resource 4' },
    { resourceId: 'resource5', uri: 'resource5', mimeType: 'text/html', text: 'Resource 5' },
  ];

  let resizeCallback: ResizeObserverCallback | null = null;
  let mockDisconnect: jest.Mock;
  let mockObserve: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockAsk.mockClear();
    mockReducedMotion = false;
    mockLegacyHtmlEnabled = true;
    resizeCallback = null;
    mockObserve = jest.fn();
    mockDisconnect = jest.fn();

    global.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }

      observe = mockObserve;
      unobserve = jest.fn();
      disconnect = mockDisconnect;
    };

    Object.defineProperty(HTMLElement.prototype, 'scrollLeft', {
      configurable: true,
      writable: true,
      value: 0,
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
      configurable: true,
      value: 1000,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      value: 500,
    });
  });

  it('renders nothing when no resources provided', () => {
    const { container } = render(<UIResourceCarousel uiResources={[]} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing when legacy HTML rendering is disabled by policy', () => {
    mockLegacyHtmlEnabled = false;
    const { container } = render(<UIResourceCarousel uiResources={mockUIResources} />);
    expect(container.firstChild).toBeNull();
  });

  it('filters blocked resources before choosing a single-resource layout', async () => {
    const { container } = render(
      <UIResourceCarousel
        uiResources={[
          {
            resourceId: 'blocked-resource',
            uri: 'ui://blocked',
            mimeType: 'application/vnd.mcp-ui.remote-dom+javascript',
            text: 'malicious script',
          },
          mockUIResources[0],
        ]}
      />,
    );

    expect(await screen.findAllByTestId('ui-resource-renderer')).toHaveLength(1);
    expect(screen.getByText('Resource 1')).toBeInTheDocument();
    expect(container.querySelector('.hide-scrollbar')).not.toBeInTheDocument();
  });

  it('renders nothing when every resource is blocked', () => {
    const { container } = render(
      <UIResourceCarousel
        uiResources={[
          {
            resourceId: 'blocked-resource',
            uri: 'ui://blocked',
            mimeType: 'text/uri-list',
            text: 'https://example.com',
          },
        ]}
      />,
    );

    expect(container.firstChild).toBeNull();
  });

  it('renders all UI resources immediately without staggered entrance delays or transition-all', async () => {
    const manyResources: UIResource[] = Array.from({ length: 12 }, (_, i) => ({
      resourceId: `resource-${i + 1}`,
      uri: `ui://card/${i + 1}`,
      mimeType: 'text/html',
      text: `Resource ${i + 1}`,
    }));

    render(<UIResourceCarousel uiResources={manyResources} />);
    const renderers = await screen.findAllByTestId('ui-resource-renderer');
    expect(renderers).toHaveLength(12);
    expect(screen.getByText('Resource 1')).toBeInTheDocument();
    expect(screen.getByText('Resource 12')).toBeInTheDocument();

    renderers.forEach((renderer) => {
      const card = renderer.parentElement?.parentElement;
      expect(card).toHaveStyle({ width: '230px', minHeight: '360px' });
      expect(card?.style.animationDelay).toBe('');
      expect(card).not.toHaveClass(
        'animate-in',
        'slide-in-from-bottom-5',
        'transition-all',
        'transform-gpu',
      );
    });
  });

  it('keeps navigation buttons accessible on touch and focus with gated hover scale and reduced-motion guards', () => {
    render(<UIResourceCarousel uiResources={mockUIResources} />);

    expect(screen.queryByLabelText('Scroll left')).not.toBeInTheDocument();
    const rightArrow = screen.getByLabelText('Scroll right');

    expect(rightArrow).toHaveAttribute('type', 'button');
    expect(rightArrow).toHaveClass(
      'opacity-100',
      'focus-visible:opacity-100',
      'no-touch:group-hover/carousel:opacity-100',
      'no-touch:group-focus-within/carousel:opacity-100',
      'motion-safe:no-touch:hover:scale-[1.03]',
      'motion-safe:active:scale-[0.97]',
      'motion-reduce:transition-none',
      'duration-theme-fast',
    );
    expect(rightArrow).not.toHaveClass('transition-all', 'hover:scale-110', 'pointer-events-none');
  });

  it('handles scroll navigation with smooth behavior by default and auto under reduced motion', async () => {
    const { container, rerender } = render(<UIResourceCarousel uiResources={mockUIResources} />);
    const scrollContainer = container.querySelector('.hide-scrollbar');
    expect(scrollContainer).toHaveClass('motion-safe:scroll-smooth');
    expect(scrollContainer).not.toHaveClass('scroll-smooth');

    Object.defineProperty(scrollContainer, 'scrollLeft', {
      configurable: true,
      value: 200,
    });
    fireEvent.scroll(scrollContainer!);

    await waitFor(() => {
      expect(screen.getByLabelText('Scroll left')).toBeInTheDocument();
      expect(screen.getByLabelText('Scroll right')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByLabelText('Scroll right'));
    expect(mockScrollTo).toHaveBeenCalledWith({
      left: 650,
      behavior: 'smooth',
    });

    fireEvent.click(screen.getByLabelText('Scroll left'));
    expect(mockScrollTo).toHaveBeenCalledWith({
      left: -250,
      behavior: 'smooth',
    });

    mockReducedMotion = true;
    rerender(<UIResourceCarousel uiResources={[...mockUIResources]} />);

    fireEvent.click(screen.getByLabelText('Scroll right'));
    expect(mockScrollTo).toHaveBeenLastCalledWith({
      left: 650,
      behavior: 'auto',
    });
  });

  it('binds scrolling when a singleton becomes a carousel', async () => {
    const { container, rerender } = render(
      <UIResourceCarousel uiResources={mockUIResources.slice(0, 1)} />,
    );
    expect(container.querySelector('.hide-scrollbar')).not.toBeInTheDocument();

    rerender(<UIResourceCarousel uiResources={mockUIResources.slice(0, 2)} />);
    const scrollContainer = container.querySelector('.hide-scrollbar');
    Object.defineProperty(scrollContainer, 'scrollLeft', {
      configurable: true,
      value: 200,
    });

    fireEvent.scroll(scrollContainer!);

    await waitFor(() => {
      expect(screen.getByLabelText('Scroll left')).toBeInTheDocument();
    });
  });

  it('hides right arrow and transfers active focus to left arrow when scrolled to end', async () => {
    const { container } = render(<UIResourceCarousel uiResources={mockUIResources} />);
    const scrollContainer = container.querySelector('.hide-scrollbar');

    const rightArrow = screen.getByLabelText('Scroll right');
    rightArrow.focus();
    expect(rightArrow).toHaveFocus();

    Object.defineProperty(scrollContainer, 'scrollLeft', {
      configurable: true,
      value: 490,
    });
    fireEvent.scroll(scrollContainer!);

    await waitFor(() => {
      expect(screen.queryByLabelText('Scroll right')).not.toBeInTheDocument();
      expect(screen.getByLabelText('Scroll left')).toHaveFocus();
    });
  });

  it('recomputes overflow controls when resized or zoomed via ResizeObserver', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
      configurable: true,
      value: 500,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      value: 500,
    });

    const { container } = render(<UIResourceCarousel uiResources={mockUIResources.slice(0, 2)} />);
    const scrollContainer = container.querySelector<HTMLElement>('.hide-scrollbar')!;

    expect(screen.queryByLabelText('Scroll left')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Scroll right')).not.toBeInTheDocument();
    expect(scrollContainer).toHaveAttribute('tabindex', '-1');
    expect(mockObserve).toHaveBeenCalledWith(scrollContainer);

    Object.defineProperty(scrollContainer, 'clientWidth', {
      configurable: true,
      value: 320,
    });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });

    await waitFor(() => {
      expect(screen.getByLabelText('Scroll right')).toBeInTheDocument();
      expect(scrollContainer).toHaveAttribute('tabindex', '0');
    });

    const rightArrow = screen.getByLabelText('Scroll right');
    rightArrow.focus();
    expect(rightArrow).toHaveFocus();

    Object.defineProperty(scrollContainer, 'clientWidth', {
      configurable: true,
      value: 500,
    });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });

    await waitFor(() => {
      expect(screen.queryByLabelText('Scroll right')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Scroll left')).not.toBeInTheDocument();
      expect(scrollContainer).toHaveAttribute('tabindex', '-1');
      expect(scrollContainer).toHaveFocus();
    });
  });

  it('normalizes negative and subpixel-zoomed scrollLeft in RTL', async () => {
    const { container } = render(<UIResourceCarousel uiResources={mockUIResources} />);
    const scrollContainer = container.querySelector<HTMLElement>('.hide-scrollbar')!;

    scrollContainer.style.direction = 'rtl';
    Object.defineProperty(scrollContainer, 'scrollLeft', { configurable: true, value: 0 });
    Object.defineProperty(scrollContainer, 'scrollWidth', { configurable: true, value: 1000 });
    fireEvent.scroll(scrollContainer);
    await waitFor(() => {
      expect(screen.getByLabelText('Scroll left')).toBeInTheDocument();
      expect(screen.queryByLabelText('Scroll right')).not.toBeInTheDocument();
    });

    // Subpixel fractional scrollLeft at physical left edge under 125% zoom
    Object.defineProperty(scrollContainer, 'scrollLeft', { configurable: true, value: -499.4 });
    fireEvent.scroll(scrollContainer);
    await waitFor(() => {
      expect(screen.queryByLabelText('Scroll left')).not.toBeInTheDocument();
      expect(screen.getByLabelText('Scroll right')).toBeInTheDocument();
    });

    // Mid-scroll positive fallback in RTL does not overflow maxScroll
    Object.defineProperty(scrollContainer, 'scrollLeft', { configurable: true, value: 200 });
    fireEvent.scroll(scrollContainer);
    await waitFor(() => {
      expect(screen.getByLabelText('Scroll left')).toBeInTheDocument();
      expect(screen.getByLabelText('Scroll right')).toBeInTheDocument();
    });
  });

  it.each([1, 3])('requires confirmation with %i legacy resources', async (count) => {
    render(<UIResourceCarousel uiResources={mockUIResources.slice(0, count)} />);
    const renderers = await screen.findAllByTestId('ui-resource-renderer');
    fireEvent.click(renderers[count - 1]);
    expect(mockAsk).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_cancel' }));
    expect(mockAsk).not.toHaveBeenCalled();
    fireEvent.click(renderers[count - 1]);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_send_as_new' }));
    expect(mockAsk).toHaveBeenCalledTimes(1);
    expect(mockAsk).toHaveBeenCalledWith({ text: `Resource ${count}` });
  });

  it('shows fast, reduced-motion-safe gradient overlays with aria-hidden', () => {
    const { container } = render(<UIResourceCarousel uiResources={mockUIResources} />);

    const leftGradient = container.querySelector('.bg-gradient-to-r');
    const rightGradient = container.querySelector('.bg-gradient-to-l');

    expect(leftGradient).toHaveClass(
      'opacity-0',
      'duration-theme-fast',
      'motion-reduce:transition-none',
    );
    expect(rightGradient).toHaveClass(
      'opacity-100',
      'duration-theme-fast',
      'motion-reduce:transition-none',
    );
    expect(leftGradient).not.toHaveClass('duration-500');
    expect(rightGradient).not.toHaveClass('duration-500');
    expect(leftGradient).toHaveAttribute('aria-hidden', 'true');
    expect(rightGradient).toHaveAttribute('aria-hidden', 'true');
  });

  it('cleans up scroll listener and ResizeObserver on unmount', () => {
    const { container, unmount } = render(<UIResourceCarousel uiResources={mockUIResources} />);
    const scrollContainer = container.querySelector('.hide-scrollbar');

    const removeEventListenerSpy = jest.spyOn(scrollContainer!, 'removeEventListener');

    unmount();

    expect(removeEventListenerSpy).toHaveBeenCalledWith('scroll', expect.any(Function));
    expect(mockDisconnect).toHaveBeenCalledTimes(1);
  });

  it('memoizes component properly', async () => {
    const { rerender } = render(<UIResourceCarousel uiResources={mockUIResources} />);
    const firstRender = await screen.findAllByTestId('ui-resource-renderer');

    rerender(<UIResourceCarousel uiResources={mockUIResources} />);
    const secondRender = screen.getAllByTestId('ui-resource-renderer');

    expect(firstRender.length).toBe(secondRender.length);
  });
});
