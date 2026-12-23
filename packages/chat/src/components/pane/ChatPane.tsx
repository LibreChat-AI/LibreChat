import { Suspense, useRef } from 'react';
import { useAtomValue } from 'jotai';
import { cn, Spinner } from '@librechat/client';
import type { ReactElement, ReactNode, RefObject } from 'react';
import type { ChatPaneColumn, ChatPaneView } from './view';
import { composerLiftFamily } from '../../react/lift';

export type ChatPaneProps = {
  /** The pane's index among the open panes; scopes pane-local state such as the composer lift. */
  index?: number;
  /** The layout and the column to show; `getChatPaneView` derives both from the session. */
  view: ChatPaneView;
  /** The page's visually hidden heading: the conversation title or the new-chat label. */
  heading: string;
  /** The pane's header bar. */
  header?: ReactNode;
  /** A strip pinned above the message column, such as the conversation's project. The column
   *  leaves room for it below the header. */
  badge?: ReactNode;
  /** The message list, shown when the column is `messages`. */
  messages?: ReactNode;
  /** The welcome screen, shown when the column is `landing`. */
  landing?: ReactNode;
  /** Wraps whichever column is showing, so a provider it needs stays mounted across views. */
  renderColumn?: (column: ReactNode, view: { isLanding: boolean }) => ReactNode;
  /** Shown above the composer on the welcome screen, such as conversation starters. */
  starters?: ReactNode;
  /** The composer. */
  composer?: ReactNode;
  /** Replaces the composer with a note, for a conversation the reader cannot continue. */
  readOnlyNote?: string;
  /** Directly under the composer, in the flow of the band. */
  composerFooter?: ReactNode;
  /** A bar in the composer band's clearance, positioned by the footer itself. */
  bandFooter?: ReactNode;
  /** Below the whole column. */
  footer?: ReactNode;
  /** Rendered beside the composer band, given the band to position against. */
  renderMascot?: (bandRef: RefObject<HTMLDivElement>) => ReactNode;
};

export function LoadingSpinner(): ReactElement {
  return (
    <div className="relative flex-1 overflow-hidden overflow-y-auto">
      <div className="text-text-primary relative flex h-full items-center justify-center">
        <Spinner />
      </div>
    </div>
  );
}

const columns: Record<ChatPaneColumn, (props: ChatPaneProps) => ReactNode> = {
  loading: () => <LoadingSpinner />,
  landing: ({ landing }) => landing,
  /* The message list loads on demand, so the column shows the spinner until it arrives. */
  messages: ({ messages }) => <Suspense fallback={<LoadingSpinner />}>{messages}</Suspense>,
};

type PaneFrameProps = Pick<ChatPaneProps, 'index' | 'heading' | 'header' | 'badge' | 'footer'> & {
  isLanding: boolean;
  /** The landing page shrinks into a short pane, so what it holds can scroll there. */
  shrinks?: boolean;
  /** The welcome screen spaces itself from the header, and the pane matches that below. */
  balanced?: boolean;
  children: ReactNode;
};

/** Draws the pane's heading and header, above the column that holds its messages and composer.
 *  `ChatPane` renders on every frame of a reply, so it calls this and `drawBand` rather than mount
 *  a component for each. */
function drawFrame(
  {
    index = 0,
    isLanding,
    shrinks,
    balanced,
    heading,
    header,
    badge,
    footer,
    children,
  }: PaneFrameProps,
  composerLift: number,
): ReactElement {
  return (
    <>
      <h1 className="sr-only">{heading}</h1>
      {/* Marks the header's controls as this pane's, so a pane-scoped shortcut pressed from
          them acts here, not on the first pane. */}
      <div data-chat-pane-portal={index} className="contents">
        {header}
      </div>
      {!isLanding && badge}
      <div
        data-chat-pane={index}
        style={
          isLanding && composerLift > 0
            ? { transform: `translateY(-${composerLift}px)` }
            : undefined
        }
        className={cn(
          'flex flex-col',
          isLanding && 'relative',
          isLanding && shrinks && 'min-h-0',
          isLanding
            ? /* The gutter is reserved once per state, wherever the centring happens. A
                 conversation centres the composer inside the band below, against a message
                 column that holds the scrollbar band back; the landing page centres this whole
                 column instead, greeting and composer together, so it holds the same band back
                 here. Without it the composer lands 4px right of where a conversation puts it
                 and slides sideways on the way in. */
              'scrollbar-gutter-spacer flex-1 items-center justify-end sm:justify-center'
            : 'h-full overflow-y-auto',
          /* A window too short for the welcome screen, or text enlarged past it, scrolls. It fills
             from the top: centred, what does not fit would overflow upwards, out of reach. */
          balanced &&
            "justify-start overflow-y-auto sm:justify-start sm:after:flex-1 sm:after:content-['']",
          !isLanding && badge != null && 'pt-9',
        )}
      >
        {children}
      </div>
      {footer}
    </>
  );
}

/** The frame as a component, for a pane whose messages and composer are parts of their own. */
export function PaneFrame(props: PaneFrameProps): ReactElement {
  return drawFrame(props, useAtomValue(composerLiftFamily(props.index ?? 0)));
}

type PaneBandProps = {
  isLanding: boolean;
  bandRef?: RefObject<HTMLDivElement>;
  children: ReactNode;
};

/**
 * Draws the band the composer sits in. The named, opaque band belongs to a conversation: the name
 * is what the ask_user_question popover and chat-card morph into, and the background keeps the
 * travelling card from showing through below the composer. The named surface is a
 * stacking context; keep it above positioned tool glyphs so they cannot paint through
 * the approval preview. The welcome screen has neither interaction, and leaving the
 * name on a transparent band there let the first reply's Markdown lose its paragraphs
 * through the transition. So it takes neither, and whatever sits behind the column,
 * a welcome backdrop or the plain page surface, shows through.
 */
function drawBand({ isLanding, bandRef, children }: PaneBandProps): ReactElement {
  return (
    <div
      ref={bandRef}
      data-composer-band=""
      className={cn(
        'relative z-10 w-full',
        isLanding
          ? 'bg-transparent'
          : 'bg-surface-canvas scrollbar-gutter-spacer [view-transition-name:chat-form]',
        isLanding && 'max-w-3xl xl:max-w-4xl',
      )}
    >
      {children}
    </div>
  );
}

/** The band as a component, as `PaneFrame` is. */
export function PaneBand(props: PaneBandProps): ReactElement {
  return drawBand(props);
}

/**
 * A chat pane's layout: the hidden page heading, the header, and a column holding the
 * messages (or the welcome screen) above the composer band. Every surface arrives as a slot,
 * so the app decides what fills it and the pane owns only how they sit together.
 */
export default function ChatPane(props: ChatPaneProps): ReactElement {
  const {
    index = 0,
    view,
    heading,
    header,
    badge,
    renderColumn,
    starters,
    composer,
    readOnlyNote,
    composerFooter,
    bandFooter,
    footer,
    renderMascot,
  } = props;
  const { isLanding } = view;
  const bandRef = useRef<HTMLDivElement>(null);
  /** Room an open composer popover needs below the composer; see the atom. */
  const composerLift = useAtomValue(composerLiftFamily(index));
  const column = columns[view.column](props);
  const band = drawBand({
    isLanding,
    bandRef,
    children: (
      <>
        {isLanding && starters}
        {readOnlyNote != null ? (
          <div
            className="text-text-secondary mx-auto w-full max-w-3xl px-4 py-3 text-center text-sm xl:max-w-4xl"
            role="note"
          >
            {readOnlyNote}
          </div>
        ) : (
          composer
        )}
        {composerFooter}
        {bandFooter}
      </>
    ),
  });
  const children = (
    <>
      {renderColumn ? renderColumn(column, { isLanding }) : column}
      {band}
      {renderMascot?.(bandRef)}
    </>
  );
  const balanced = view.column === 'landing';
  return drawFrame(
    { index, isLanding, balanced, heading, header, badge, footer, children },
    composerLift,
  );
}
