import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { UIResource } from 'librechat-data-provider';
import type { ComponentProps } from 'react';
import UIResourceCarousel from '~/components/Chat/Messages/Content/UIResourceCarousel';

jest.mock(
  '@librechat/client',
  () => ({
    Button: ({
      variant: _variant,
      size: _size,
      ...props
    }: ComponentProps<'button'> & { variant?: string; size?: string }) => <button {...props} />,
  }),
  { virtual: true },
);

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => {
    if (key === 'com_ui_scroll_left') return 'Scroll left';
    if (key === 'com_ui_scroll_right') return 'Scroll right';
    return key;
  },
}));

jest.mock('~/Providers/MCPAppsPolicyContext', () => ({
  useMCPAppsPolicy: () => ({ enabled: true, legacyHtmlEnabled: true }),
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

// Mock scrollTo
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

  beforeEach(() => {
    jest.clearAllMocks();
    mockAsk.mockClear();
    // Reset scroll properties
    Object.defineProperty(HTMLElement.prototype, 'scrollLeft', {
      configurable: true,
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

  it('renders all UI resources', async () => {
    render(<UIResourceCarousel uiResources={mockUIResources} />);
    const renderers = await screen.findAllByTestId('ui-resource-renderer');
    expect(renderers).toHaveLength(5);
    expect(screen.getByText('Resource 1')).toBeInTheDocument();
    expect(screen.getByText('Resource 5')).toBeInTheDocument();
  });

  it('shows/hides navigation arrows on hover', async () => {
    const { container } = render(<UIResourceCarousel uiResources={mockUIResources} />);
    const carouselContainer = container.querySelector('.relative.mb-4.pt-3');

    // Initially arrows should be hidden (opacity-0)
    const leftArrow = screen.queryByLabelText('Scroll left');
    const rightArrow = screen.queryByLabelText('Scroll right');

    // Right arrow should exist but left should not (at start)
    expect(leftArrow).not.toBeInTheDocument();
    expect(rightArrow).toBeInTheDocument();
    expect(rightArrow).toHaveClass('opacity-0');

    // Hover over container
    fireEvent.mouseEnter(carouselContainer!);
    await waitFor(() => {
      expect(rightArrow).toHaveClass('opacity-100');
    });

    // Leave hover
    fireEvent.mouseLeave(carouselContainer!);
    await waitFor(() => {
      expect(rightArrow).toHaveClass('opacity-0');
    });
  });

  it('handles scroll navigation', async () => {
    const { container } = render(<UIResourceCarousel uiResources={mockUIResources} />);
    const scrollContainer = container.querySelector('.hide-scrollbar');

    // Simulate being scrolled to show left arrow
    Object.defineProperty(scrollContainer, 'scrollLeft', {
      configurable: true,
      value: 200,
    });

    // Trigger scroll event
    fireEvent.scroll(scrollContainer!);

    // Both arrows should now be visible
    await waitFor(() => {
      expect(screen.getByLabelText('Scroll left')).toBeInTheDocument();
      expect(screen.getByLabelText('Scroll right')).toBeInTheDocument();
    });

    // Hover to make arrows interactive
    const carouselContainer = container.querySelector('.relative.mb-4.pt-3');
    fireEvent.mouseEnter(carouselContainer!);

    // Click right arrow
    fireEvent.click(screen.getByLabelText('Scroll right'));
    expect(mockScrollTo).toHaveBeenCalledWith({
      left: 650, // 200 + (500 * 0.9)
      behavior: 'smooth',
    });

    // Click left arrow
    fireEvent.click(screen.getByLabelText('Scroll left'));
    expect(mockScrollTo).toHaveBeenCalledWith({
      left: -250, // 200 - (500 * 0.9)
      behavior: 'smooth',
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

  it('hides right arrow when scrolled to end', async () => {
    const { container } = render(<UIResourceCarousel uiResources={mockUIResources} />);
    const scrollContainer = container.querySelector('.hide-scrollbar');

    // Simulate scrolled to end
    Object.defineProperty(scrollContainer, 'scrollLeft', {
      configurable: true,
      value: 490, // scrollWidth - clientWidth - 10
    });

    fireEvent.scroll(scrollContainer!);

    await waitFor(() => {
      expect(screen.getByLabelText('Scroll left')).toBeInTheDocument();
      expect(screen.queryByLabelText('Scroll right')).not.toBeInTheDocument();
    });
  });

  it('normalizes negative scrollLeft in RTL', async () => {
    const { container } = render(<UIResourceCarousel uiResources={mockUIResources} />);
    const scrollContainer = container.querySelector<HTMLElement>('.hide-scrollbar');

    scrollContainer!.style.direction = 'rtl';
    // RTL at its start edge: scrollLeft 0 is the physical right end
    Object.defineProperty(scrollContainer, 'scrollLeft', { configurable: true, value: 0 });
    Object.defineProperty(scrollContainer, 'scrollWidth', { configurable: true, value: 1000 });
    fireEvent.scroll(scrollContainer!);
    await waitFor(() => {
      expect(screen.getByLabelText('Scroll left')).toBeInTheDocument();
    });

    // RTL scrolled to the physical left end: scrollLeft is -(scrollWidth - clientWidth)
    Object.defineProperty(scrollContainer, 'scrollLeft', { configurable: true, value: -500 });
    fireEvent.scroll(scrollContainer!);
    await waitFor(() => {
      expect(screen.queryByLabelText('Scroll left')).not.toBeInTheDocument();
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

  it('applies correct dimensions to resource containers', async () => {
    render(<UIResourceCarousel uiResources={mockUIResources.slice(0, 2)} />);
    const containers = (await screen.findAllByTestId('ui-resource-renderer')).map(
      (el) => el.parentElement?.parentElement,
    );

    containers.forEach((container, index) => {
      expect(container).toHaveStyle({
        width: '230px',
        minHeight: '360px',
        animationDelay: `${index * 100}ms`,
      });
    });
  });

  it('shows correct gradient overlays based on scroll position', () => {
    const { container } = render(<UIResourceCarousel uiResources={mockUIResources} />);

    // At start, left gradient should be hidden, right should be visible
    const leftGradient = container.querySelector('.bg-gradient-to-r');
    const rightGradient = container.querySelector('.bg-gradient-to-l');

    expect(leftGradient).toHaveClass('opacity-0');
    expect(rightGradient).toHaveClass('opacity-100');
  });

  it('cleans up event listeners on unmount', () => {
    const { container, unmount } = render(<UIResourceCarousel uiResources={mockUIResources} />);
    const scrollContainer = container.querySelector('.hide-scrollbar');

    const removeEventListenerSpy = jest.spyOn(scrollContainer!, 'removeEventListener');

    unmount();

    expect(removeEventListenerSpy).toHaveBeenCalledWith('scroll', expect.any(Function));
  });

  it('renders with animation delays for each resource', async () => {
    render(<UIResourceCarousel uiResources={mockUIResources.slice(0, 3)} />);
    const resourceContainers = (await screen.findAllByTestId('ui-resource-renderer')).map(
      (el) => el.parentElement?.parentElement,
    );

    resourceContainers.forEach((container, index) => {
      expect(container).toHaveStyle({
        animationDelay: `${index * 100}ms`,
      });
    });
  });

  it('memoizes component properly', async () => {
    const { rerender } = render(<UIResourceCarousel uiResources={mockUIResources} />);
    const firstRender = await screen.findAllByTestId('ui-resource-renderer');

    // Re-render with same props
    rerender(<UIResourceCarousel uiResources={mockUIResources} />);
    const secondRender = screen.getAllByTestId('ui-resource-renderer');

    // Component should not re-render with same props (React.memo)
    expect(firstRender.length).toBe(secondRender.length);
  });
});
