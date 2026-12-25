import React from 'react';
import { getDefaultStore } from 'jotai';
import { RecoilRoot, useRecoilValue } from 'recoil';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { undockedArtifacts } from './state';
import Artifacts from './Artifacts';
import store from '~/store';

const mockUseArtifacts = jest.fn();
let mockIsMobile = false;
let mockPrefersReducedMotion = false;

jest.mock('@librechat/chat/components', () => ({
  ...jest.requireActual('@librechat/chat/components'),
  CopyButton: () => null,
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useMediaQuery: (query: string) =>
    query === '(prefers-reduced-motion: reduce)' ? mockPrefersReducedMotion : mockIsMobile,
}));

let mockCanUndock = true;

jest.mock('~/Providers', () => ({
  useMutationState: () => ({ isMutating: false }),
  useShareContext: () => ({ isSharedConvo: false }),
  useArtifactsContext: () => ({ canUndock: mockCanUndock }),
}));

jest.mock('~/hooks', () => ({
  useLocalize:
    () =>
    (key: string): string =>
      key,
  useFocusTrap: (
    containerRef: React.RefObject<HTMLElement | null>,
    active: boolean,
    onEscape?: () => void,
  ) => {
    const ReactModule = jest.requireActual<typeof import('react')>('react');
    ReactModule.useEffect(() => {
      if (!active) {
        return;
      }
      const container = containerRef.current;
      const firstFocusable = container?.querySelector<HTMLElement>('button, [tabindex="0"]');
      firstFocusable?.focus();
      const handleKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          onEscape?.();
        }
      };
      container?.addEventListener('keydown', handleKeyDown);
      return () => container?.removeEventListener('keydown', handleKeyDown);
    }, [active, containerRef, onEscape]);
  },
}));

jest.mock('~/hooks/Artifacts/useArtifacts', () => ({
  __esModule: true,
  default: () => mockUseArtifacts(),
}));

jest.mock('./ArtifactTabs', () => ({
  __esModule: true,
  default: () => <div data-testid="artifact-content" />,
}));

jest.mock('./ArtifactVersion', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('./DownloadArtifact', () => ({
  __esModule: true,
  default: () => <div data-testid="download-artifact" />,
}));

jest.mock('./Mermaid/Export', () => ({
  __esModule: true,
  default: () => <div data-testid="mermaid-export" />,
}));

const ArtifactStateProbe = () => {
  const currentArtifactId = useRecoilValue(store.currentArtifactId);
  const isVisible = useRecoilValue(store.artifactsVisibility);
  return (
    <output
      data-testid="artifact-state"
      data-current-id={currentArtifactId ?? ''}
      data-visible={isVisible}
    />
  );
};

describe('Artifacts panel accessibility', () => {
  beforeEach(() => {
    mockIsMobile = false;
    mockPrefersReducedMotion = false;
    mockCanUndock = true;
    mockUseArtifacts.mockReturnValue({
      activeTab: 'code',
      setActiveTab: jest.fn(),
      currentIndex: 0,
      currentArtifact: {
        id: 'mermaid-artifact-1',
        type: 'application/vnd.mermaid',
        title: 'Diagram',
        content: 'graph TD\nA-->B',
        lastUpdateTime: 1,
      },
      orderedArtifactIds: ['mermaid-artifact-1'],
      setCurrentArtifactId: jest.fn(),
    });
  });

  it('hides the Sandpack refresh action for Mermaid previews', async () => {
    mockUseArtifacts.mockReturnValue({
      activeTab: 'preview',
      setActiveTab: jest.fn(),
      currentIndex: 0,
      currentArtifact: {
        id: 'mermaid-artifact-1',
        type: 'application/vnd.mermaid',
        title: 'Diagram',
        content: 'graph TD\nA-->B',
        lastUpdateTime: 1,
      },
      orderedArtifactIds: ['mermaid-artifact-1'],
      setCurrentArtifactId: jest.fn(),
    });

    render(
      <RecoilRoot>
        <Artifacts />
      </RecoilRoot>,
    );

    await screen.findByRole('region', { name: 'Diagram' });
    expect(screen.queryByRole('button', { name: 'com_ui_refresh' })).not.toBeInTheDocument();
    expect(screen.getByTestId('mermaid-export')).toBeInTheDocument();
    /* The export menu owns SVG, PNG and the source, so a second download
     * control beside it would be a fourth, unlabelled way to save the same
     * diagram. */
    expect(screen.queryByTestId('download-artifact')).not.toBeInTheDocument();
  });

  it('opens a preview-capable artifact on its preview tab after a code-only one', async () => {
    /* A code-only artifact forces the Code tab. That constraint used to be
     * written back into the panel's shared `activeTab`, so the next HTML or
     * diagram row opened on Code while announcing a rendered preview. */
    const setActiveTab = jest.fn();
    const codeOnly = {
      activeTab: 'code',
      setActiveTab,
      currentIndex: 0,
      currentArtifact: {
        id: 'code-artifact-1',
        type: 'application/vnd.code',
        title: 'ingest.py',
        content: 'print(1)',
        lastUpdateTime: 1,
      },
      orderedArtifactIds: ['code-artifact-1', 'html-artifact-1'],
      setCurrentArtifactId: jest.fn(),
    };
    mockUseArtifacts.mockReturnValue(codeOnly);

    const { rerender } = render(
      <RecoilRoot>
        <Artifacts />
      </RecoilRoot>,
    );
    await screen.findByRole('region', { name: 'ingest.py' });
    /* Nothing to reset while the constrained artifact is the open one. */
    expect(setActiveTab).not.toHaveBeenCalledWith('preview');

    mockUseArtifacts.mockReturnValue({
      ...codeOnly,
      currentIndex: 1,
      currentArtifact: {
        id: 'html-artifact-1',
        type: 'text/html',
        title: 'dashboard.html',
        content: '<h1>hi</h1>',
        lastUpdateTime: 2,
      },
    });
    rerender(
      <RecoilRoot>
        <Artifacts />
      </RecoilRoot>,
    );

    await waitFor(() => expect(setActiveTab).toHaveBeenCalledWith('preview'));
  });

  it('keeps the Mermaid export action on the code tab', async () => {
    render(
      <RecoilRoot>
        <Artifacts />
      </RecoilRoot>,
    );

    await screen.findByRole('region', { name: 'Diagram' });
    /* Saving the source never needed a rendered preview, and a download
     * control that disappears when the user switches tabs reads as a bug. */
    expect(screen.getByTestId('mermaid-export')).toBeInTheDocument();
    expect(screen.queryByTestId('download-artifact')).not.toBeInTheDocument();
  });

  it('keeps the generic download control for non-Mermaid artifacts', async () => {
    mockUseArtifacts.mockReturnValue({
      activeTab: 'preview',
      setActiveTab: jest.fn(),
      currentIndex: 0,
      currentArtifact: {
        id: 'html-artifact-1',
        type: 'text/html',
        title: 'Page',
        content: '<h1>Hi</h1>',
        lastUpdateTime: 1,
      },
      orderedArtifactIds: ['html-artifact-1'],
      setCurrentArtifactId: jest.fn(),
    });

    render(
      <RecoilRoot>
        <Artifacts />
      </RecoilRoot>,
    );

    await screen.findByRole('region', { name: 'Page' });
    expect(screen.getByTestId('download-artifact')).toBeInTheDocument();
    expect(screen.queryByTestId('mermaid-export')).not.toBeInTheDocument();
  });

  it('keeps the refresh action for sandboxed previews', async () => {
    mockUseArtifacts.mockReturnValue({
      activeTab: 'preview',
      setActiveTab: jest.fn(),
      currentIndex: 0,
      currentArtifact: {
        id: 'html-artifact-1',
        type: 'text/html',
        title: 'Page',
        content: '<h1>Hi</h1>',
        lastUpdateTime: 1,
      },
      orderedArtifactIds: ['html-artifact-1'],
      setCurrentArtifactId: jest.fn(),
    });

    render(
      <RecoilRoot>
        <Artifacts />
      </RecoilRoot>,
    );

    await screen.findByRole('region', { name: 'Page' });
    expect(screen.getByRole('button', { name: 'com_ui_refresh' })).toBeInTheDocument();
  });

  it('keeps the resizable layout ID distinct from the controlled Artifact region', async () => {
    const { container } = render(
      <RecoilRoot>
        <div id="artifacts-panel">
          <Artifacts />
        </div>
      </RecoilRoot>,
    );

    await screen.findByRole('region', { name: 'Diagram' });

    expect(container.querySelectorAll('#artifacts-panel')).toHaveLength(1);
    expect(container.querySelectorAll('#artifact-viewer')).toHaveLength(1);
  });

  it('supports keyboard resizing and restores focus after the mobile sheet closes', async () => {
    mockIsMobile = true;
    const opener = document.createElement('button');
    opener.textContent = 'Open artifact';
    document.body.appendChild(opener);
    opener.focus();

    render(
      <RecoilRoot>
        <Artifacts />
      </RecoilRoot>,
    );

    const dialog = await screen.findByRole('dialog', { name: 'Diagram' });
    const separator = screen.getByRole('separator', { name: 'com_ui_resize_artifact_panel' });
    await waitFor(() => expect(separator).toHaveFocus());

    fireEvent.keyDown(separator, { key: 'ArrowDown' });
    expect(separator).toHaveAttribute('aria-valuenow', '80');
    expect(dialog).toHaveStyle({ height: '80%' });

    fireEvent.keyDown(separator, { key: 'Home' });
    expect(separator).toHaveAttribute('aria-valuenow', '10');
    expect(dialog).toHaveStyle({ height: '10%' });

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_close' }));
    expect(opener).not.toHaveFocus();
    await waitFor(() => expect(opener).toHaveFocus());

    opener.remove();
  });

  it('closes without the animation delay when reduced motion is preferred', async () => {
    mockIsMobile = true;
    mockPrefersReducedMotion = true;
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();

    render(
      <RecoilRoot
        initializeState={({ set }) => {
          set(store.currentArtifactId, 'mermaid-artifact-1');
          set(store.artifactsVisibility, true);
        }}
      >
        <ArtifactStateProbe />
        <Artifacts />
      </RecoilRoot>,
    );

    const separator = await screen.findByRole('separator', {
      name: 'com_ui_resize_artifact_panel',
    });
    await waitFor(() => expect(separator).toHaveFocus());

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_close' }));

    expect(screen.getByTestId('artifact-state')).toHaveAttribute('data-current-id', '');
    expect(screen.getByTestId('artifact-state')).toHaveAttribute('data-visible', 'false');
    await waitFor(() => expect(opener).toHaveFocus());

    opener.remove();
  });

  describe('mobile sheet gesture and dismissal', () => {
    const VIEWPORT_HEIGHT = 800;
    let originalInnerHeight: PropertyDescriptor | undefined;
    let rafSpy: jest.SpyInstance<number, [FrameRequestCallback]>;

    const renderSheet = (withProbe = false, unmountOnClose = false) => {
      const Host = () => {
        const isVisible = useRecoilValue(store.artifactsVisibility);
        return unmountOnClose && !isVisible ? null : <Artifacts />;
      };
      return render(
        <RecoilRoot
          initializeState={({ set }) => {
            set(store.currentArtifactId, 'mermaid-artifact-1');
            set(store.artifactsVisibility, true);
          }}
        >
          {withProbe && <ArtifactStateProbe />}
          <Host />
        </RecoilRoot>,
      );
    };

    const dispatchPointer = (
      target: HTMLElement,
      type: string,
      opts: {
        clientY: number;
        pointerId?: number;
        isPrimary?: boolean;
        pointerType?: string;
        button?: number;
        timeStamp?: number;
      },
    ) => {
      const event = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
      Object.defineProperties(event, {
        clientY: { value: opts.clientY },
        pointerId: { value: opts.pointerId ?? 1 },
        isPrimary: { value: opts.isPrimary ?? true },
        pointerType: { value: opts.pointerType ?? 'touch' },
        button: { value: opts.button ?? 0 },
        timeStamp: { value: opts.timeStamp ?? 100 },
      });
      fireEvent(target, event);
    };

    beforeEach(() => {
      mockIsMobile = true;
      mockPrefersReducedMotion = false;
      originalInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: VIEWPORT_HEIGHT });
      rafSpy = jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        cb(0);
        return 1;
      });
      HTMLElement.prototype.setPointerCapture = jest.fn();
      HTMLElement.prototype.releasePointerCapture = jest.fn();
      HTMLElement.prototype.hasPointerCapture = jest.fn(() => true);
    });

    afterEach(() => {
      rafSpy.mockRestore();
      jest.useRealTimers();
      if (originalInnerHeight) {
        Object.defineProperty(window, 'innerHeight', originalInnerHeight);
      }
    });

    it('tracks drag with compositor transform without React height commits until settle', () => {
      jest.useFakeTimers();
      renderSheet();
      act(() => jest.advanceTimersByTime(60));

      const dialog = screen.getByRole('dialog', { name: 'Diagram' });
      const separator = screen.getByRole('separator', { name: 'com_ui_resize_artifact_panel' });
      expect(dialog.className).not.toContain('transition-all');
      expect(dialog).toHaveAttribute('data-artifact-sheet', '');

      dispatchPointer(separator, 'pointerdown', { clientY: 80, timeStamp: 100 });
      dispatchPointer(separator, 'pointermove', { clientY: 240, timeStamp: 200 });
      dispatchPointer(separator, 'pointermove', { clientY: 400, timeStamp: 350 });
      act(() => jest.advanceTimersByTime(16));

      expect(dialog.style.transform).toBe('translate3d(0, 400px, 0)');
      expect(dialog).toHaveAttribute('data-dragging', '');
      expect(separator).toHaveAttribute('aria-valuenow', '90');

      dispatchPointer(separator, 'pointerup', { clientY: 400, timeStamp: 500 });
      act(() => jest.advanceTimersByTime(400));

      expect(separator).toHaveAttribute('aria-valuenow', '50');
      expect(dialog).toHaveStyle({ height: '50%' });
      expect(dialog).not.toHaveAttribute('data-dragging');
      expect(dialog.style.transform).toBe('');
      expect(dialog.style.willChange).toBe('');
    });

    it('dismisses on a fast downward flick and restores focus to the opener', () => {
      jest.useFakeTimers();
      const opener = document.createElement('button');
      document.body.appendChild(opener);
      opener.focus();

      renderSheet(true, true);
      act(() => jest.advanceTimersByTime(60));

      const dialog = screen.getByRole('dialog', { name: 'Diagram' });
      const separator = screen.getByRole('separator', { name: 'com_ui_resize_artifact_panel' });
      dispatchPointer(separator, 'pointerdown', { clientY: 80, timeStamp: 100 });
      dispatchPointer(separator, 'pointermove', { clientY: 160, timeStamp: 140 });
      dispatchPointer(separator, 'pointerup', { clientY: 160, timeStamp: 145 });

      /* Inline translate neutralizes Tailwind translate-y-full during gesture dismissal,
       * and pressing an arrow key mid-dismissal must not cancel or wedge the close timer. */
      expect(dialog.style.translate).toBe('none');
      fireEvent.keyDown(separator, { key: 'ArrowUp' });

      act(() => jest.advanceTimersByTime(300));
      /* Flush focus-restoration rAF after Artifacts unmounts (Presentation host behavior). */
      act(() => jest.advanceTimersByTime(16));

      expect(screen.queryByRole('dialog', { name: 'Diagram' })).not.toBeInTheDocument();
      expect(screen.getByTestId('artifact-state')).toHaveAttribute('data-current-id', '');
      expect(screen.getByTestId('artifact-state')).toHaveAttribute('data-visible', 'false');
      expect(opener).toHaveFocus();
      opener.remove();
    });

    it('restores the starting detent on pointercancel instead of dismissing', () => {
      jest.useFakeTimers();
      renderSheet(true);
      act(() => jest.advanceTimersByTime(60));

      const dialog = screen.getByRole('dialog', { name: 'Diagram' });
      const separator = screen.getByRole('separator', { name: 'com_ui_resize_artifact_panel' });

      dispatchPointer(separator, 'pointerdown', { clientY: 80, timeStamp: 100 });
      dispatchPointer(separator, 'pointermove', { clientY: 700, timeStamp: 200 });
      dispatchPointer(separator, 'pointercancel', { clientY: 700, timeStamp: 220 });
      act(() => jest.advanceTimersByTime(400));

      expect(screen.getByTestId('artifact-state')).toHaveAttribute('data-visible', 'true');
      expect(separator).toHaveAttribute('aria-valuenow', '90');
      expect(dialog).toHaveStyle({ height: '90%' });
    });

    it('ignores secondary multi-touch pointers and non-primary mouse buttons', () => {
      jest.useFakeTimers();
      renderSheet();
      act(() => jest.advanceTimersByTime(60));

      const dialog = screen.getByRole('dialog', { name: 'Diagram' });
      const separator = screen.getByRole('separator', { name: 'com_ui_resize_artifact_panel' });

      dispatchPointer(separator, 'pointerdown', { clientY: 80, pointerType: 'mouse', button: 2 });
      dispatchPointer(separator, 'pointermove', { clientY: 400, pointerType: 'mouse', button: 2 });
      expect(dialog.style.transform).toBe('');

      dispatchPointer(separator, 'pointerdown', { clientY: 80, pointerId: 1, timeStamp: 200 });
      dispatchPointer(separator, 'pointermove', { clientY: 240, pointerId: 1, timeStamp: 250 });
      dispatchPointer(separator, 'pointerdown', { clientY: 80, pointerId: 2, isPrimary: false });
      dispatchPointer(separator, 'pointermove', { clientY: 700, pointerId: 2, isPrimary: false });
      dispatchPointer(separator, 'pointerup', { clientY: 700, pointerId: 2, isPrimary: false });
      act(() => jest.advanceTimersByTime(16));

      expect(dialog.style.transform).toBe('translate3d(0, 240px, 0)');
    });

    it('cancels an in-flight close when re-grabbed and isolates native ancestor touchstart', () => {
      jest.useFakeTimers();
      const parentTouchStart = jest.fn();
      const parentRef = React.createRef<HTMLDivElement>();
      render(
        <RecoilRoot
          initializeState={({ set }) => {
            set(store.currentArtifactId, 'mermaid-artifact-1');
            set(store.artifactsVisibility, true);
          }}
        >
          <div ref={parentRef}>
            <ArtifactStateProbe />
            <Artifacts />
          </div>
        </RecoilRoot>,
      );
      act(() => jest.advanceTimersByTime(60));
      parentRef.current?.addEventListener('touchstart', parentTouchStart);

      const dialog = screen.getByRole('dialog', { name: 'Diagram' });
      const separator = screen.getByRole('separator', { name: 'com_ui_resize_artifact_panel' });
      dialog.dispatchEvent(new Event('touchstart', { bubbles: true }));
      expect(parentTouchStart).not.toHaveBeenCalled();
      parentRef.current?.removeEventListener('touchstart', parentTouchStart);

      fireEvent.click(screen.getByRole('button', { name: 'com_ui_close' }));
      act(() => jest.advanceTimersByTime(100));
      dispatchPointer(separator, 'pointerdown', { clientY: 400, timeStamp: 200 });
      dispatchPointer(separator, 'pointermove', { clientY: 120, timeStamp: 300 });
      dispatchPointer(separator, 'pointerup', { clientY: 120, timeStamp: 420 });
      act(() => jest.advanceTimersByTime(500));

      expect(screen.getByTestId('artifact-state')).toHaveAttribute('data-visible', 'true');
      expect(screen.getByRole('dialog', { name: 'Diagram' })).toBeInTheDocument();
    });

    it('clears drag styles on viewport resize and snaps immediately under reduced motion', () => {
      jest.useFakeTimers();
      renderSheet();
      act(() => jest.advanceTimersByTime(60));

      const dialog = screen.getByRole('dialog', { name: 'Diagram' });
      const separator = screen.getByRole('separator', { name: 'com_ui_resize_artifact_panel' });

      dispatchPointer(separator, 'pointerdown', { clientY: 80, timeStamp: 100 });
      dispatchPointer(separator, 'pointermove', { clientY: 320, timeStamp: 200 });
      act(() => jest.advanceTimersByTime(16));
      expect(dialog.style.transform).toBe('translate3d(0, 320px, 0)');

      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(dialog.style.transform).toBe('');
      expect(dialog).toHaveStyle({ height: '90%' });

      mockPrefersReducedMotion = true;
      renderSheet();
      const reducedDialog = screen.getAllByRole('dialog', { name: 'Diagram' })[1];
      const reducedSep = screen.getAllByRole('separator', {
        name: 'com_ui_resize_artifact_panel',
      })[1];

      dispatchPointer(reducedSep, 'pointerdown', { clientY: 80, timeStamp: 100 });
      dispatchPointer(reducedSep, 'pointermove', { clientY: 400, timeStamp: 250 });
      dispatchPointer(reducedSep, 'pointerup', { clientY: 400, timeStamp: 400 });

      expect(reducedSep).toHaveAttribute('aria-valuenow', '50');
      expect(reducedDialog).toHaveStyle({ height: '50%' });
    });
  });

  describe('undocking', () => {
    const jotaiStore = getDefaultStore();
    let openSpy: jest.SpyInstance<Window | null>;

    beforeEach(() => {
      act(() => jotaiStore.set(undockedArtifacts, null));
      openSpy = jest.spyOn(window, 'open');
    });

    afterEach(() => {
      openSpy.mockRestore();
      act(() => jotaiStore.set(undockedArtifacts, null));
    });

    it('opens a window from the click and offers to dock back', async () => {
      const detached = {
        focus: jest.fn(),
        closed: false,
        document: document.implementation.createHTMLDocument(''),
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        close: jest.fn(),
      } as unknown as Window;
      openSpy.mockReturnValue(detached);

      render(
        <RecoilRoot>
          <Artifacts />
        </RecoilRoot>,
      );

      fireEvent.click(await screen.findByRole('button', { name: 'com_ui_undock_artifacts' }));

      expect(openSpy).toHaveBeenCalledWith(
        '',
        expect.stringContaining('librechat-artifacts'),
        expect.any(String),
      );
      expect(jotaiStore.get(undockedArtifacts)?.window).toBe(detached);
      expect(
        await screen.findByRole('button', { name: 'com_ui_dock_artifacts' }),
      ).toBeInTheDocument();
    });

    /* A blocked popup must leave the pane where it is, not hide it in a window
     * that never opened. */
    it('stays docked when the browser blocks the window', async () => {
      openSpy.mockReturnValue(null);

      render(
        <RecoilRoot>
          <Artifacts />
        </RecoilRoot>,
      );

      fireEvent.click(await screen.findByRole('button', { name: 'com_ui_undock_artifacts' }));

      expect(jotaiStore.get(undockedArtifacts)).toBeNull();
      expect(screen.getByRole('button', { name: 'com_ui_undock_artifacts' })).toBeInTheDocument();
    });

    it('has no undock action on the mobile sheet', async () => {
      mockIsMobile = true;

      render(
        <RecoilRoot>
          <Artifacts />
        </RecoilRoot>,
      );

      await screen.findByRole('dialog', { name: 'Diagram' });
      expect(
        screen.queryByRole('button', { name: 'com_ui_undock_artifacts' }),
      ).not.toBeInTheDocument();
    });

    it('offers no undock action where the deployment turned it off', async () => {
      mockCanUndock = false;

      render(
        <RecoilRoot>
          <Artifacts />
        </RecoilRoot>,
      );

      await screen.findByTestId('artifact-content');
      expect(
        screen.queryByRole('button', { name: 'com_ui_undock_artifacts' }),
      ).not.toBeInTheDocument();
    });

    /* Losing the capability while the pane is out there must not strand it in
     * a window with no way back. */
    it('keeps the dock action when the capability goes away while undocked', async () => {
      const detached = {
        focus: jest.fn(),
        closed: false,
        document: document.implementation.createHTMLDocument(''),
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        close: jest.fn(),
      } as unknown as Window;
      act(() =>
        jotaiStore.set(undockedArtifacts, {
          window: detached,
          root: document.createElement('div'),
        }),
      );
      mockCanUndock = false;

      render(
        <RecoilRoot>
          <Artifacts />
        </RecoilRoot>,
      );

      expect(
        await screen.findByRole('button', { name: 'com_ui_dock_artifacts' }),
      ).toBeInTheDocument();
    });
  });
});
