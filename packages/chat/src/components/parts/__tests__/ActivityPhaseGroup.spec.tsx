/**
 * @jest-environment jsdom
 */
import { useContext } from 'react';
import { createStore, Provider } from 'jotai';
import { Constants, ContentTypes, Tools } from 'librechat-data-provider';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { TAttachment, TMessageContentParts } from 'librechat-data-provider';
import type { ActivityPhaseGroupProps } from '../ActivityPhaseGroup';
import type { ToolProgress } from '../../../core/parts/progress';
import { MessagePartsHostProvider, setDefaultMessagePartsHost } from '../../../react/host';
import { GeneratedToolLabelContext } from '../../../react/parts/disclosure';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessageSurfaceContext } from '../../../react/messages/surface';
import { toolProgressFamily } from '../../../react/stream/progress';
import PackageActivityPhaseGroup from '../ActivityPhaseGroup';
import { ROW_GLYPH_SLOT, TOOL_ROW_CLASSES } from '../rows';
import { initEnglish } from '../../../__fixtures__/i18n';
import { ptcTraceKey } from '../../../react/stream/ptc';
import { FOLD_EASING } from '../PhaseLabel';
import { useFailedReveal } from '../reveal';
import { foldHolds } from '../fold';

const mockUseSmoothStreaming = jest.fn(() => true);
const mockScheduleLayoutReconcile = jest.fn((_target: HTMLElement | null) => jest.fn());

beforeAll(initEnglish);

jest.mock('../../../react/messages/messageLayout', () => ({
  ...jest.requireActual('../../../react/messages/messageLayout'),
  scheduleMessageContentLayoutReconcile: (target: HTMLElement | null) =>
    mockScheduleLayoutReconcile(target),
}));

/** The host a phase reads its smoothing setting, MCP catalog and sandbox state from. */
setDefaultMessagePartsHost(
  createMessagePartsHost({ useSmoothStreaming: () => mockUseSmoothStreaming() }),
);

/** What the LibreChat app passes: one frame per embedded MCP app among the attachments. */
const renderAppViews = (attachments: TAttachment[]): React.ReactNode => (
  <>
    {attachments
      .filter((item) => item.type === 'ui_resources')
      .flatMap((item) => item.ui_resources ?? [])
      .map((resource: { resourceId: string; toolName?: string }, index) => (
        <iframe key={`${resource.resourceId}:${index}`} title={`MCP App: ${resource.toolName}`} />
      ))}
  </>
);

function ActivityPhaseGroup(
  props: Omit<ActivityPhaseGroupProps, 'renderAppViews'>,
): React.ReactElement {
  return <PackageActivityPhaseGroup {...props} renderAppViews={renderAppViews} />;
}

const LABEL = 'Compared both release paths';
const NEXT_LABEL = 'Confirmed the rollback path is clean';

const makeLabelPart = (
  text: string,
): Extract<TMessageContentParts, { type: ContentTypes.ACTIVITY_LABEL }> => ({
  type: ContentTypes.ACTIVITY_LABEL,
  activity_label: text,
  activity_label_type: 'phase',
  activity_start_index: 0,
  pending: false,
});

const labelPart = makeLabelPart(LABEL);
const nextLabelPart = makeLabelPart(NEXT_LABEL);

/** A completed web search inside the phase: `AttachmentGroup` discards the
 *  `web_search` type, so only `SearchVerticals` can surface these. */
const searchAttachment = {
  type: Tools.web_search,
  [Tools.web_search]: {
    images: [
      {
        title: 'A pictured result',
        imageUrl: 'https://example.com/pic.png',
        thumbnailUrl: 'https://example.com/thumb.png',
        link: 'https://example.com/page',
      },
    ],
  },
} as unknown as TAttachment;

describe('ActivityPhaseGroup', () => {
  let frames: Array<FrameRequestCallback | undefined>;
  const originalRequestAnimationFrame = window.requestAnimationFrame;
  const originalCancelAnimationFrame = window.cancelAnimationFrame;

  /** The fold waits for a painted start value, so it spans more than one
   *  frame. Drain the queue the way a real compositor would. */
  const flushFrames = () =>
    act(() => {
      for (let index = 0; index < frames.length; index += 1) {
        const frame = frames[index];
        frames[index] = undefined;
        frame?.(index);
      }
    });

  const pendingFrames = () => frames.filter((frame) => frame != null).length;

  beforeEach(() => {
    frames = [];
    mockUseSmoothStreaming.mockReturnValue(true);
    mockScheduleLayoutReconcile.mockClear();
    Object.defineProperty(window, 'requestAnimationFrame', {
      configurable: true,
      writable: true,
      value: jest.fn((callback: FrameRequestCallback) => frames.push(callback)),
    });
    Object.defineProperty(window, 'cancelAnimationFrame', {
      configurable: true,
      writable: true,
      value: jest.fn((handle: number) => {
        frames[handle - 1] = undefined;
      }),
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalRequestAnimationFrame == null) {
      Reflect.deleteProperty(window, 'requestAnimationFrame');
    } else {
      window.requestAnimationFrame = originalRequestAnimationFrame;
    }
    if (originalCancelAnimationFrame == null) {
      Reflect.deleteProperty(window, 'cancelAnimationFrame');
    } else {
      window.cancelAnimationFrame = originalCancelAnimationFrame;
    }
  });

  test('renders a streaming cursor after an active tail phase', () => {
    const { container } = render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent showCursor>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    expect(container.querySelector('.result-thinking')).toBeInTheDocument();
  });

  test('the cursor occupies exactly a tool row box', () => {
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent showCursor>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    /** The cursor and the next call's row trade places under the card for the
     *  rest of the run. Any difference between their boxes moves everything
     *  beneath the card on every swap. */
    const cursor = screen.getByTestId('activity-phase-cursor');
    for (const token of TOOL_ROW_CLASSES.split(' ')) {
      expect(cursor).toHaveClass(token);
    }
    /** The dot rides the same glyph slot as every row's icon, in flow, so the
     *  slot centers it on the avatar's axis instead of a text baseline. */
    const slot = cursor.firstElementChild;
    for (const token of ROW_GLYPH_SLOT.split(' ')) {
      expect(slot).toHaveClass(token);
    }
    expect(slot).toHaveClass('submitting');
    expect(cursor.querySelector('.result-thinking')).toHaveClass('after:!static');
  });

  test('opens the summary on the same glyph rail as the rows it replaces', () => {
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    const trigger = screen.getByRole('button', { name: LABEL });
    expect(trigger).toHaveClass('justify-start', 'gap-2', 'p-0');
    /** Leading glyph plus the chevron, in the slot every row shares: a
     *  summary without it sits left of the rows it replaces. */
    expect(trigger.querySelectorAll('svg')).toHaveLength(2);
    for (const token of ROW_GLYPH_SLOT.split(' ')) {
      expect(trigger.firstElementChild).toHaveClass(token);
    }
    expect(screen.getByText(LABEL).parentElement).toHaveClass('flex-1', 'text-start');
  });

  test.each([
    ['create_file', '', 'lucide-file-plus-2'],
    ['edit_file', '', 'lucide-file-pen-line'],
    ['create_file', 'Created skills/demo/SKILL.md', 'lucide-file-plus-2'],
    ['create_file', 'Updated AGENTS.md with safe diagnostic guidance', 'lucide-file-pen-line'],
    ['edit_file', 'Edited AGENTS.md', 'lucide-file-pen-line'],
  ])(
    'shows the file-row glyph on settled and live phase headers for %s: %s',
    (name, output, glyph) => {
      const part = {
        type: ContentTypes.TOOL_CALL,
        [ContentTypes.TOOL_CALL]: {
          id: 'file-1',
          name,
          args: '{"path":"AGENTS.md"}',
          output,
          type: 'tool_call',
        },
      } as unknown as TMessageContentParts;
      const { rerender } = render(
        <ActivityPhaseGroup labelPart={labelPart} hasContent spanParts={[part]}>
          <div data-testid="phase-content" />
        </ActivityPhaseGroup>,
      );

      expect(screen.getByRole('button', { name: LABEL }).querySelector(`.${glyph}`)).not.toBeNull();
      expect(
        screen.getByRole('button', { name: LABEL }).querySelector('.lucide-wrench'),
      ).toBeNull();

      rerender(
        <ActivityPhaseGroup labelPart={labelPart} hasContent liveParts={[part]}>
          <div data-testid="phase-content" />
        </ActivityPhaseGroup>,
      );
      expect(screen.getByRole('button').querySelector(`.${glyph}`)).not.toBeNull();
    },
  );

  test('keeps the focus ring inside the clipped header', () => {
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    const trigger = screen.getByRole('button', { name: LABEL });
    /** The header's wrapper clips permanently — the 0fr/1fr grid needs it — so
     *  an outset ring would be drawn outside the border box and clipped away. */
    expect(trigger.parentElement).toHaveClass('overflow-hidden');
    expect(trigger).toHaveClass('focus-visible:ring-inset', 'focus-visible:ring-2');
  });

  test('mounts in the pre-marker shape, then folds the activity into the summary', () => {
    const { container } = render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent animateEntrance>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    const card = screen.getByTestId('activity-phase-card');
    const trigger = screen.getByRole('button', { name: LABEL });
    const header = trigger.parentElement?.parentElement as HTMLElement;
    const panel = screen.getByTestId('activity-phase-panel');

    /** Frame zero must be indistinguishable from the layout the marker
     *  replaced: no header height, activity still open. */
    expect(header.style.getPropertyValue('--tool-expand-rows')).toBe('0fr');
    expect(header.style.getPropertyValue('--tool-expand-opacity')).toBe('0');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(panel).toHaveAttribute('aria-hidden', 'false');

    flushFrames();

    expect(header.style.getPropertyValue('--tool-expand-rows')).toBe('1fr');
    expect(header.style.getPropertyValue('--tool-expand-opacity')).toBe('1');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(panel).toHaveAttribute('aria-hidden', 'true');
    expect(mockScheduleLayoutReconcile).toHaveBeenCalledTimes(1);
    /** The two grid rows are the whole entrance. Chrome that materializes on
     *  the same curve is what made the fold read as four movements, and its
     *  inset is what stepped every folded row sideways. */
    expect(card.className).not.toMatch(/border|bg-surface|rounded|px-/);
    expect(container.querySelector('[style*="padding"]')).toBeNull();
  });

  test('tickers the header when the phase absorbs another finished block', () => {
    const { rerender } = render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    expect(screen.queryByText(NEXT_LABEL)).not.toBeInTheDocument();

    rerender(
      <ActivityPhaseGroup labelPart={nextLabelPart} hasContent>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    /** The retired summary stays on screen, clipped, and rises out while the
     *  new one comes up from below — the absorbed block is the thing that
     *  moved, so it has to be visible while it moves. */
    const retired = screen.getByText(LABEL);
    for (const easingClass of FOLD_EASING.split(' ')) {
      expect(retired).toHaveClass(easingClass);
    }
    expect(retired).toHaveClass('animate-out', 'slide-out-to-top-5');
    expect(retired).toHaveAttribute('aria-hidden', 'true');
    expect(
      within(screen.getByRole('button', { name: NEXT_LABEL })).getByText(NEXT_LABEL),
    ).toHaveClass('animate-in', 'slide-in-from-bottom-5');

    /** Retiring the outgoing line must not strip the incoming one's animation
     *  class: both run for the same 300ms, so removing it on the partner's
     *  `animationend` would snap a slide that is still in flight. */
    fireEvent.animationEnd(retired);
    expect(screen.queryByText(LABEL)).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('button', { name: NEXT_LABEL })).getByText(NEXT_LABEL),
    ).toHaveClass('animate-in', 'slide-in-from-bottom-5');
  });

  test('swaps the header outright when smooth streaming is off', () => {
    mockUseSmoothStreaming.mockReturnValue(false);

    const { rerender } = render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    rerender(
      <ActivityPhaseGroup labelPart={nextLabelPart} hasContent>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    expect(screen.queryByText(LABEL)).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('button', { name: NEXT_LABEL })).getByText(NEXT_LABEL),
    ).not.toHaveClass('animate-in');
  });

  test('keeps historical phases closed without replaying the entrance', () => {
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    const trigger = screen.getByRole('button', { name: LABEL });
    const header = trigger.parentElement?.parentElement as HTMLElement;
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(header.getAttribute('style')).toBeNull();
    expect(pendingFrames()).toBe(0);

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
  });

  test('honors the smooth-streaming preference', () => {
    mockUseSmoothStreaming.mockReturnValue(false);

    const { container } = render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent animateEntrance>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    const trigger = screen.getByRole('button', { name: LABEL });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(container.querySelector('[style*="grid-template-rows"]')).toBe(
      screen.getByTestId('activity-phase-panel'),
    );
    expect(pendingFrames()).toBe(0);
  });

  test('a click during the entrance wins over the scheduled fold', () => {
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent animateEntrance>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    const trigger = screen.getByRole('button', { name: LABEL });
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    flushFrames();

    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  test('a phase without activity renders a label-only header', () => {
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent={false} animateEntrance>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByText(LABEL)).toHaveClass('text-start');
    for (const easingClass of FOLD_EASING.split(' ')) {
      expect(screen.getByTestId('activity-phase-card')).toHaveClass(easingClass);
    }
    expect(pendingFrames()).toBe(0);
  });

  test('keeps a collapsed history phase body unmounted until expanded', () => {
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    expect(screen.queryByTestId('phase-content')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: LABEL }));
    expect(screen.getByTestId('phase-content')).toBeInTheDocument();
  });

  test('releases the body only after the collapse transition completes', () => {
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    const trigger = screen.getByRole('button', { name: LABEL });
    fireEvent.click(trigger);
    expect(screen.getByTestId('phase-content')).toBeInTheDocument();

    fireEvent.click(trigger);
    expect(screen.getByTestId('phase-content')).toBeInTheDocument();

    fireEvent.transitionEnd(screen.getByTestId('activity-phase-panel'));
    expect(screen.queryByTestId('phase-content')).not.toBeInTheDocument();
  });

  test('a pending approval retains the collapsed body until it resolves', () => {
    const { rerender } = render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent hasPendingApproval>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    const trigger = screen.getByRole('button', { name: LABEL });
    fireEvent.click(trigger);
    const rail = screen.getByTestId('fold-rail');
    fireEvent.mouseEnter(rail);
    expect(screen.getByTestId('fold-rail-knob')).toBeInTheDocument();
    fireEvent.click(trigger);
    expect(screen.queryByTestId('fold-rail-knob')).toBeNull();
    expect(rail).toBeDisabled();
    fireEvent.mouseEnter(rail);
    expect(screen.queryByTestId('fold-rail-knob')).toBeNull();
    fireEvent.transitionEnd(screen.getByTestId('activity-phase-panel'));
    expect(screen.getByTestId('phase-content')).toBeInTheDocument();

    rerender(
      <ActivityPhaseGroup labelPart={labelPart} hasContent hasPendingApproval={false}>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );
    expect(screen.queryByTestId('phase-content')).not.toBeInTheDocument();
  });

  test('the entrance fold keeps the body mounted, then releases it after settling', () => {
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent animateEntrance>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    expect(screen.getByTestId('phase-content')).toBeInTheDocument();

    flushFrames();
    flushFrames();

    fireEvent.transitionEnd(screen.getByTestId('activity-phase-panel'));
    expect(screen.queryByTestId('phase-content')).not.toBeInTheDocument();
  });

  test('hoists a folded search call verticals out of the card', () => {
    /** The nested segment renders with `hideAttachments`, standing its own
     *  `WebSearch` verticals down for this hoist, and `AttachmentGroup` drops
     *  `web_search` attachments outright — so the card is the only surface
     *  left for a folded search's images, products and places. */
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent attachments={[searchAttachment]}>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    const image = screen.getByRole('link', { name: 'A pictured result' });
    expect(image).toHaveAttribute('href', 'https://example.com/page');
    /** Outside the fold: collapsing the card must not take the media with it. */
    expect(screen.getByTestId('activity-phase-panel')).not.toContainElement(image);
  });

  test('keeps correlated App views outside the phase panel across disclosure toggles', () => {
    const appAttachment = {
      type: Tools.ui_resources,
      [Tools.ui_resources]: [
        { resourceId: 'alpha', toolName: 'alpha' },
        { resourceId: 'beta', toolName: 'beta' },
      ],
    } as unknown as TAttachment;
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent attachments={[appAttachment]}>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );

    const frames = screen.getAllByTitle(/MCP App:/);
    expect(frames).toHaveLength(2);
    expect(screen.getByTestId('activity-phase-panel')).not.toContainElement(frames[0]);
    const firstFrame = frames[0];

    const toggle = screen.getByRole('button', { name: LABEL });
    fireEvent.click(toggle);
    fireEvent.click(toggle);

    expect(screen.getAllByTitle(/MCP App:/)).toHaveLength(2);
    expect(screen.getAllByTitle(/MCP App:/)[0]).toBe(firstFrame);
  });
});

describe('ActivityPhaseGroup failure fast path', () => {
  const toPart = (call: Record<string, unknown>, id: string): TMessageContentParts =>
    ({
      type: ContentTypes.TOOL_CALL,
      [ContentTypes.TOOL_CALL]: { id, args: '{}', type: 'tool_call', progress: 1, ...call },
    }) as unknown as TMessageContentParts;
  const okCall = toPart({ name: 'lookup', output: 'rows' }, 'ok');
  const failedCall = toPart(
    { name: 'fetch_page', output: 'Error: tool call failed: HTTP 429\nretry after 60' },
    'f1',
  );
  const RevealProbe = ({ onReveal }: { onReveal: () => void }) => {
    useFailedReveal(true, onReveal);
    return <div data-testid="phase-content" />;
  };

  test('says beside the title how many calls came back empty', () => {
    const emptyCall = toPart(
      { name: 'lookup', output: '[]', runStepStatus: 'completed', cause: 'empty' },
      'e1',
    );
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent spanParts={[okCall, emptyCall]}>
        <div />
      </ActivityPhaseGroup>,
    );
    expect(screen.getByRole('button', { name: `${LABEL}, 1 empty` })).toHaveTextContent(
      '· 1 empty',
    );
    expect(screen.queryByTestId('failed-reveal-pill')).not.toBeInTheDocument();
  });

  test('says beside the title how many calls the reviewer kept from running', () => {
    const rejected = toPart(
      {
        name: 'lookup',
        output: 'Blocked: no',
        runStepStatus: 'completed',
        approval: { decision: 'reject' },
      },
      'r1',
    );
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent spanParts={[okCall, rejected]}>
        <div />
      </ActivityPhaseGroup>,
    );
    expect(screen.getByRole('button', { name: `${LABEL}, 1 not run` })).toHaveTextContent(
      '· 1 not run',
    );
    expect(screen.queryByTestId('failed-reveal-pill')).not.toBeInTheDocument();
  });

  test.each([1, 2])(
    'says beside the title that %i calls were stopped, before the rest',
    (count) => {
      const stopped = Array.from({ length: count }, (_, i) =>
        toPart({ name: 'lookup', output: '', runStepStatus: 'cancelled' }, `s${i}`),
      );
      const emptyCall = toPart(
        { name: 'lookup', output: '[]', runStepStatus: 'completed', cause: 'empty' },
        'e1',
      );
      render(
        <ActivityPhaseGroup
          labelPart={labelPart}
          hasContent
          spanParts={[okCall, emptyCall, ...stopped]}
        >
          <div />
        </ActivityPhaseGroup>,
      );
      expect(
        screen.getByRole('button', { name: `${LABEL}, ${count} cancelled, 1 empty` }),
      ).toHaveTextContent(`· ${count} cancelled· 1 empty`);
    },
  );

  test('counts only tool calls in the phase, not reasoning, labels or missing stream slots', () => {
    const thought = {
      type: ContentTypes.THINK,
      think: 'Checking a source',
    } as TMessageContentParts;
    render(
      <ActivityPhaseGroup
        labelPart={labelPart}
        hasContent
        spanParts={[okCall, undefined, thought, failedCall, okCall]}
      >
        <div />
      </ActivityPhaseGroup>,
    );

    expect(screen.getByTestId('failed-reveal-pill')).toHaveTextContent('1 failed');
    expect(
      screen.getByRole('button', { name: 'Show 1 failed call out of 3 calls' }),
    ).toBeInTheDocument();
  });

  /** A closed card has drawn none of its rows, so the document cannot say which calls are in
   *  it. The card answers for its span, and its header is marked as the way in. */
  test('answers for the calls in its span and marks its header as the way in', () => {
    const { container } = render(
      <ActivityPhaseGroup
        labelPart={labelPart}
        hasContent
        spanParts={[okCall, undefined, failedCall]}
      >
        <div />
      </ActivityPhaseGroup>,
    );
    const root = container.querySelector('[data-fold-root]') as HTMLElement;
    expect(foldHolds(root, 'ok')).toBe(true);
    expect(foldHolds(root, 'f1')).toBe(true);
    expect(foldHolds(root, 'elsewhere')).toBe(false);
    const toggle = root.querySelector('[data-fold-toggle]');
    expect(toggle).toBe(screen.getByRole('button', { name: LABEL }));
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  test('marks a generated phase with one call as the tool title', () => {
    function Probe() {
      return (
        <div data-testid="generated-phase">{String(useContext(GeneratedToolLabelContext))}</div>
      );
    }
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent spanParts={[okCall]}>
        <Probe />
      </ActivityPhaseGroup>,
    );
    fireEvent.click(screen.getByRole('button', { name: LABEL }));
    expect(screen.getByTestId('generated-phase')).toHaveTextContent('true');
  });

  test('does not show a separate failed-call preview beneath a collapsed phase', () => {
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent spanParts={[okCall, failedCall]}>
        <div />
      </ActivityPhaseGroup>,
    );
    expect(screen.queryByTestId('activity-phase-failed-peek')).not.toBeInTheDocument();
  });

  test('puts the failure action before the disclosure chevron', () => {
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent spanParts={[failedCall]}>
        <div />
      </ActivityPhaseGroup>,
    );
    const pill = screen.getByTestId('failed-reveal-pill');
    expect(pill.parentElement).toHaveClass('relative', 'pe-6');
    expect(pill.previousElementSibling?.querySelector('.lucide-chevron-down')).toHaveClass(
      'absolute',
      'end-0',
    );
  });

  test('the pill beside the header does the same on an open card', () => {
    const onReveal = jest.fn();
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent spanParts={[failedCall, failedCall]}>
        <RevealProbe onReveal={onReveal} />
      </ActivityPhaseGroup>,
    );
    fireEvent.click(screen.getByRole('button', { name: LABEL }));
    const pill = screen.getByRole('button', { name: 'Show 2 failed calls out of 2 calls' });
    expect(pill).toHaveTextContent('2 failed');
    fireEvent.click(pill);
    expect(onReveal).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: LABEL })).toHaveAttribute('aria-expanded', 'true');
  });

  test('announces the same failed-over-total count while later calls are still running', () => {
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent liveParts={[failedCall, okCall]}>
        <div />
      </ActivityPhaseGroup>,
    );
    expect(screen.getByTestId('failed-reveal-pill')).toHaveTextContent('1 failed');
    expect(screen.getByTestId('live-phase-outcome')).toHaveTextContent('1/2 failed');
  });

  test('does not tint the title of a partially failed phase', () => {
    render(
      <ActivityPhaseGroup
        labelPart={{ ...labelPart, status: 'partial' }}
        hasContent
        spanParts={[okCall, failedCall]}
      >
        <div />
      </ActivityPhaseGroup>,
    );
    expect(screen.getByText(LABEL)).not.toHaveClass('text-text-warning');
  });

  test('keeps the pill quiet when the phase contains both successful and failed calls', () => {
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent spanParts={[okCall, failedCall]}>
        <div />
      </ActivityPhaseGroup>,
    );
    expect(screen.getByTestId('failed-reveal-pill').querySelector('span')).toHaveClass(
      'text-text-secondary',
    );
  });

  test('a card with no failure shows neither pill nor peek', () => {
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent spanParts={[okCall]}>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );
    expect(screen.queryByTestId('failed-reveal-pill')).not.toBeInTheDocument();
    expect(screen.queryByTestId('activity-phase-failed-peek')).not.toBeInTheDocument();
  });
});

describe('ActivityPhaseGroup open header', () => {
  const runningCall = {
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id: 'r1',
      name: 'lookup',
      args: '{"intent":"Checking the rollback path"}',
      type: 'tool_call',
      progress: 0.5,
      output: '',
    },
  } as unknown as TMessageContentParts;

  test('titles an open card by its label instead of the live line', () => {
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent liveParts={[runningCall]}>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );
    const live = screen.getByRole('button');
    expect(live).toHaveAttribute('aria-labelledby');
    expect(live).toHaveTextContent('Checking the rollback path');

    fireEvent.click(live);

    const open = screen.getByRole('button', { name: LABEL });
    expect(open).not.toHaveAttribute('aria-labelledby');
    expect(open).toHaveClass('font-semibold');
    expect(open).not.toHaveClass('text-text-primary');
    expect(open).not.toHaveTextContent('Checking the rollback path');
  });

  test('keeps the live line open when the span has no label yet', () => {
    render(
      <ActivityPhaseGroup labelPart={makeLabelPart('')} hasContent liveParts={[runningCall]}>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByRole('button')).toHaveTextContent('Checking the rollback path');
  });

  test.each(['bg-surface-dialog', 'bg-surface-secondary'] as const)(
    'paints the sticky header from its hosting %s canvas',
    (surface) => {
      render(
        <MessageSurfaceContext.Provider value={surface}>
          <ActivityPhaseGroup labelPart={labelPart} hasContent>
            <div data-testid="phase-content" />
          </ActivityPhaseGroup>
        </MessageSurfaceContext.Provider>,
      );
      const header = screen.getByRole('button', { name: LABEL });
      fireEvent.click(header);
      const pinned = header.parentElement?.parentElement;
      expect(pinned).toHaveClass('sticky', surface);
      expect(pinned).not.toHaveClass('bg-surface-primary-alt', 'bg-presentation');
    },
  );

  test('pins the open header and rails the rows under it', () => {
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );
    const header = screen.getByRole('button', { name: LABEL });
    const pinned = header.parentElement?.parentElement;
    expect(pinned).not.toHaveClass('sticky');
    fireEvent.click(header);
    expect(pinned).toHaveClass('sticky', 'top-0', 'bg-surface-primary-alt');
    expect(pinned).not.toHaveClass('bg-presentation');
    expect(screen.getByTestId('activity-phase-panel').firstElementChild).toHaveClass('ps-6');
  });

  test('collapses from its rail, showing the knob on its header while the rail is hovered', () => {
    render(
      <ActivityPhaseGroup labelPart={labelPart} hasContent>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );
    const header = screen.getByRole('button', { name: LABEL });
    fireEvent.click(header);
    const rail = screen.getByTestId('fold-rail');
    expect(rail).toHaveAttribute('aria-hidden', 'true');
    fireEvent.mouseEnter(rail);
    expect(header).toContainElement(screen.getByTestId('fold-rail-knob'));
    fireEvent.mouseLeave(rail);
    expect(screen.queryByTestId('fold-rail-knob')).toBeNull();
    fireEvent.click(rail);
    expect(header).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(rail);
    expect(header).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('ActivityPhaseGroup open live header', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });
  /** A thought's line holds for a second; the retired line lingers in the
   *  ticker, so the current line is read from its own title. */
  const settle = () => act(() => jest.advanceTimersByTime(1000));
  const thought = (reasoning_label?: string): TMessageContentParts =>
    ({
      type: ContentTypes.THINK,
      think: 'The refs share a commit. Next I check the ordering.',
      ...(reasoning_label == null ? {} : { reasoning_label }),
    }) as unknown as TMessageContentParts;

  test('previews the newest finished sentence while collapsed until a label lands', () => {
    const view = render(
      <ActivityPhaseGroup labelPart={makeLabelPart('')} hasContent liveParts={[thought()]}>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );
    expect(screen.getByRole('button')).toHaveTextContent('Next I check the ordering.');

    /** The label is the summary the deployment asked for, and the thought's
     *  own row is titled by it: once it lands, a sentence no longer wins. */
    view.rerender(
      <ActivityPhaseGroup
        labelPart={makeLabelPart('')}
        hasContent
        liveParts={[thought('Comparing refs')]}
      >
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );
    settle();
    const header = screen.getByRole('button');
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(within(header).getByTitle('Comparing refs')).toBeInTheDocument();
    expect(within(header).queryByTitle('Next I check the ordering.')).toBeNull();
  });

  test("titles an open card by the thought's label instead of repeating its text", () => {
    render(
      <ActivityPhaseGroup
        labelPart={makeLabelPart('')}
        hasContent
        liveParts={[thought('Comparing refs')]}
      >
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );
    fireEvent.click(screen.getByRole('button'));
    settle();
    const header = screen.getByRole('button');
    expect(within(header).getByTitle('Comparing refs')).toBeInTheDocument();
    expect(within(header).queryByTitle('Next I check the ordering.')).toBeNull();
  });

  test('falls back to a running line no row uses when no label has landed', () => {
    render(
      <ActivityPhaseGroup labelPart={makeLabelPart('')} hasContent liveParts={[thought()]}>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );
    fireEvent.click(screen.getByRole('button'));
    settle();
    const header = screen.getByRole('button');
    expect(within(header).getByTitle('Running...')).toBeInTheDocument();
    expect(within(header).queryByTitle('Thinking...')).toBeNull();
  });

  const runningCall = (intent: string): TMessageContentParts =>
    ({
      type: ContentTypes.TOOL_CALL,
      [ContentTypes.TOOL_CALL]: {
        id: 'r1',
        name: 'list_documents',
        args: JSON.stringify({ intent }),
        type: 'tool_call',
        progress: 0.5,
        output: '',
      },
    }) as unknown as TMessageContentParts;
  const batchLabel = (text: string): TMessageContentParts =>
    ({
      type: ContentTypes.ACTIVITY_LABEL,
      activity_label: text,
      activity_label_type: 'batch',
      pending: false,
    }) as unknown as TMessageContentParts;

  test('says how far the running call is while its row is folded away', () => {
    const store = createStore();
    const intent = 'Reading the roadmap card';
    render(
      <Provider store={store}>
        <MessagePartsHostProvider
          host={createMessagePartsHost({ useMessage: () => ({ messageId: 'reply' }) })}
        >
          <ActivityPhaseGroup
            labelPart={makeLabelPart('')}
            hasContent
            liveParts={[runningCall(intent)]}
          >
            <div />
          </ActivityPhaseGroup>
        </MessagePartsHostProvider>
      </Provider>,
    );
    const report = (value: ToolProgress | null) => {
      act(() => store.set(toolProgressFamily(ptcTraceKey('reply', 'r1')), value));
      settle();
    };
    expect(screen.queryByTestId('live-phase-progress')).toBeNull();

    report({ progress: 5, total: 12, message: 'Reading sales.csv' });
    const text = '5 of 12 · Reading sales.csv';
    expect(screen.getByTestId('live-phase-progress')).toHaveTextContent(text);
    expect(screen.getByRole('button')).toHaveAccessibleName(`${intent} ${text}`);

    report(null);
    expect(screen.queryByTestId('live-phase-progress')).toBeNull();

    report({ progress: 6, total: 12 });
    fireEvent.click(screen.getByRole('button'));
    settle();
    expect(screen.queryByTestId('live-phase-progress')).toBeNull();
  });

  test("does not repeat the newest call's intent, which is its own row", () => {
    const intent = 'Reading the roadmap card so edits preserve project choices';
    render(
      <ActivityPhaseGroup
        labelPart={makeLabelPart('')}
        hasContent
        liveParts={[runningCall(intent)]}
      >
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );
    fireEvent.click(screen.getByRole('button'));
    settle();
    const header = screen.getByRole('button');
    expect(within(header).queryByTitle(intent)).toBeNull();
    expect(within(header).getByTitle('Running...')).toBeInTheDocument();
  });

  test('titles an open card by the newest batch label behind a running call', () => {
    render(
      <ActivityPhaseGroup
        labelPart={makeLabelPart('')}
        hasContent
        liveParts={[batchLabel('Found the recap'), runningCall('Reading the roadmap card')]}
      >
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );
    fireEvent.click(screen.getByRole('button'));
    settle();
    expect(within(screen.getByRole('button')).getByTitle('Found the recap')).toBeInTheDocument();
  });

  test.each<[string, boolean]>([
    ['read_file', false],
    [String(Constants.CHECK_BACKGROUND_TASK), true],
  ])('passes the formatted repeated %s count to the real package header', (name, background) => {
    const call = {
      type: ContentTypes.TOOL_CALL,
      tool_call: { id: 'first', name, args: '{}', type: 'tool_call', progress: 0.5, output: '' },
    } satisfies TMessageContentParts;
    const next = { ...call, tool_call: { ...call.tool_call, id: 'next' } };
    render(
      <ActivityPhaseGroup labelPart={makeLabelPart('')} hasContent liveParts={[call, next]}>
        <div />
      </ActivityPhaseGroup>,
    );

    const count = screen.getByTestId('live-phase-combo');
    expect(count).toHaveTextContent(background ? '2 checks' : '×2');
    expect(count).toHaveClass(background ? 'text-text-secondary' : 'sr-only');
    const header = screen.getByRole('button');
    expect(header.getAttribute('aria-labelledby')?.split(' ')).toContain(count.id);
  });

  test('announces a completed live line and then the settled summary through the same region', () => {
    const { rerender } = render(
      <ActivityPhaseGroup labelPart={makeLabelPart('')} hasContent liveParts={[thought()]}>
        <div />
      </ActivityPhaseGroup>,
    );
    const announcer = screen.getByTestId('activity-phase-announcer');
    expect(announcer).toBeEmptyDOMElement();

    rerender(
      <ActivityPhaseGroup
        labelPart={makeLabelPart('')}
        hasContent
        liveParts={[thought(), thought()]}
      >
        <div />
      </ActivityPhaseGroup>,
    );
    settle();
    expect(announcer).toHaveTextContent('Next I check the ordering.');

    rerender(
      <ActivityPhaseGroup labelPart={labelPart} hasContent>
        <div />
      </ActivityPhaseGroup>,
    );
    expect(screen.getByTestId('activity-phase-announcer')).toBe(announcer);
    expect(announcer).toHaveTextContent(LABEL);
  });
});

test('retains a warning when a partial phase has no child rows', () => {
  render(
    <ActivityPhaseGroup labelPart={{ ...labelPart, status: 'partial' }} hasContent={false}>
      <div />
    </ActivityPhaseGroup>,
  );
  expect(
    screen.getByTestId('activity-phase-card').querySelector('.lucide-triangle-alert'),
  ).not.toBeNull();
});

test.each([
  { type: ContentTypes.THINK, think: 'Remaining reasoning' },
  { type: ContentTypes.TEXT, text: 'Remaining text' },
  makeLabelPart('Remaining child summary'),
])('retains partial status with only a $type row remaining', (part) => {
  render(
    <ActivityPhaseGroup
      labelPart={{ ...labelPart, status: 'partial' }}
      hasContent
      spanParts={[part as TMessageContentParts]}
    >
      <div />
    </ActivityPhaseGroup>,
  );
  expect(
    screen.getByRole('button', { name: LABEL }).querySelector('.lucide-triangle-alert'),
  ).not.toBeNull();
});

test('honors the partial marker when only failed tool rows survive', () => {
  const part: TMessageContentParts = {
    type: ContentTypes.TOOL_CALL,
    tool_call: {
      id: 'remaining',
      name: 'read_file',
      args: '{}',
      output: 'Error processing tool: unavailable',
      progress: 1,
      runStepStatus: 'failed',
    },
  } as TMessageContentParts;
  render(
    <ActivityPhaseGroup
      labelPart={{ ...labelPart, status: 'partial' }}
      hasContent
      spanParts={[part]}
    >
      <div />
    </ActivityPhaseGroup>,
  );
  expect(
    screen.getByRole('button', { name: LABEL }).querySelector('.lucide-triangle-alert'),
  ).not.toBeNull();
});

test('retains partial status when only successful tool rows survive', () => {
  const part = {
    type: ContentTypes.TOOL_CALL,
    tool_call: {
      id: 'success',
      name: 'read_file',
      args: '{}',
      output: 'done',
      progress: 1,
      runStepStatus: 'completed',
    },
  } as TMessageContentParts;
  render(
    <ActivityPhaseGroup
      labelPart={{ ...labelPart, status: 'partial' }}
      hasContent
      spanParts={[part]}
    >
      <div />
    </ActivityPhaseGroup>,
  );
  expect(
    screen.getByRole('button', { name: LABEL }).querySelector('.lucide-triangle-alert'),
  ).not.toBeNull();
});

describe('ActivityPhaseGroup streaming thought peek', () => {
  const thought: TMessageContentParts = {
    type: ContentTypes.THINK,
    think: '<think>The refs share a commit. Next I check the ordering. Then the tags.',
  } as unknown as TMessageContentParts;
  const call: TMessageContentParts = {
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id: 'c1',
      name: 'lookup',
      args: '{}',
      type: 'tool_call',
      output: '',
    },
  } as unknown as TMessageContentParts;

  test('hides the streaming thought when its Thoughts header is inside a collapsed phase', () => {
    render(
      <ActivityPhaseGroup labelPart={makeLabelPart('')} hasContent liveParts={[thought]} showCursor>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );
    expect(screen.queryByTestId('streaming-thought-peek')).not.toBeInTheDocument();
  });

  test('gives way to the rows once the card is open', () => {
    render(
      <ActivityPhaseGroup labelPart={makeLabelPart('')} hasContent liveParts={[thought]}>
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(screen.queryByTestId('streaming-thought-peek')).toBeNull();
  });

  test('keeps the cursor when a call, not a thought, is at the tail', () => {
    render(
      <ActivityPhaseGroup
        labelPart={makeLabelPart('')}
        hasContent
        liveParts={[thought, call]}
        showCursor
      >
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );
    expect(screen.queryByTestId('streaming-thought-peek')).toBeNull();
    expect(screen.getByTestId('activity-phase-cursor')).toBeInTheDocument();
  });

  test('hides the thought when it streams after tool calls in the same card', () => {
    render(
      <ActivityPhaseGroup
        labelPart={makeLabelPart('')}
        hasContent
        liveParts={[call, thought]}
        showCursor
      >
        <div data-testid="phase-content" />
      </ActivityPhaseGroup>,
    );
    expect(screen.queryByTestId('streaming-thought-peek')).toBeNull();
    expect(screen.getByTestId('activity-phase-cursor')).toBeInTheDocument();
  });
});
