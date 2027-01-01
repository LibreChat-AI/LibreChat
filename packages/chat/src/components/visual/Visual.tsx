import {
  Children,
  Suspense,
  isValidElement,
  lazy,
  useCallback,
  useContext,
  useId,
  useMemo,
} from 'react';
import { cn, useLocalize } from '@librechat/client';
import type { ComponentType, LazyExoticComponent, ReactElement, ReactNode } from 'react';
import type { VisualKind } from '../../core/visual';
import type { LazyImport } from '../../react/lazy';
import type { DrawingProps } from './Drawing';
import { VISUAL_LANGUAGE, describeVisual, readVisual, visualWords } from '../../core/visual';
import { announceLate } from '../../react/messages/late';
import { useMessagePartsHost } from '../../react/host';
import { Boundary } from '../clickhouse/Boundary';
import { useLazyImport } from '../../react/lazy';
import CodeBlock from '../parts/CodeBlock';
import { ReplyContext } from './reply';
import { VisualText } from './Text';

type LazyDrawing = LazyExoticComponent<ComponentType<DrawingProps>>;

let drawing: LazyDrawing | null = null;

/** The drawings, loaded by the first visual on the page. A load that failed is tried again by the next. */
function loadDrawing(run: LazyImport): LazyDrawing {
  drawing ??= lazy(() =>
    run(() => import('./Drawing')).catch((error: unknown) => {
      drawing = null;
      throw error;
    }),
  );
  return drawing;
}

/** The code of a fence. Streamed words are wrapped in elements, so this looks inside them. */
function sourceOf(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) => {
      if (isValidElement<{ children?: ReactNode }>(child)) {
        return sourceOf(child.props.children);
      }
      return typeof child === 'string' || typeof child === 'number' ? String(child) : '';
    })
    .join('');
}

/** These say what they hold themselves; the others are pictures, and need the text beside them. */
const READABLE: ReadonlySet<VisualKind> = new Set<VisualKind>([
  'compare',
  'timeline',
  'calculator',
]);

/**
 * Holds the place of a drawing that is still being written or loaded. Only the height of a line or
 * area chart is known before its values, so the others start low: what follows moves down, never up.
 */
function Placeholder({ kind }: { kind?: VisualKind }) {
  const localize = useLocalize();
  return (
    <div
      role="status"
      aria-label={localize('com_ui_visual_drawing')}
      className={cn(
        'bg-surface-tertiary animate-pulse rounded-xl motion-reduce:animate-none',
        kind === 'line' || kind === 'area' ? 'h-64' : 'h-20',
      )}
    />
  );
}

/**
 * A `visual` block of a reply: a small drawing described in JSON and drawn here, in the chat's own
 * font and colors, as part of the text around it. Nothing in it is run or fetched here: one that is a
 * page of its own goes to the host, which may have a place for it. What cannot be drawn is shown in
 * words, and what holds no words stays the code it is.
 */
export default function Visual({ children }: { children: ReactNode }): ReactElement {
  const localize = useLocalize();
  const titleId = useId();
  const isReply = useContext(ReplyContext);
  const { useMessage, onBoundaryError, renderVisual } = useMessagePartsHost();
  const { isSubmitting = false, isLatestMessage = true } = useMessage();
  const Drawing = loadDrawing(useLazyImport());
  const source = sourceOf(children);
  const reading = useMemo(() => readVisual(source), [source]);
  const words = useMemo(() => visualWords(localize), [localize]);
  const text = useMemo(() => describeVisual(reading, words), [reading, words]);
  const report = useCallback(
    (error: Error) => onBoundaryError?.('visual', error),
    [onBoundaryError],
  );

  const { visual, whole, drawable, title, html } = reading;
  const isAnswering = isSubmitting && isLatestMessage;
  /** Nothing in a page tells that it is finished, so it waits for the end of the reply. */
  const writing = isAnswering && (!whole || html !== undefined);
  const drawn = visual && drawable && (whole || writing) ? visual : null;
  if (!drawn && !writing && !text) {
    return <CodeBlock lang={VISUAL_LANGUAGE} codeChildren={source} allowExecution={false} />;
  }

  let body: ReactNode = null;
  if (drawn) {
    body = (
      <Boundary
        resetKey={source}
        onError={report}
        fallback={text && <VisualText {...text} title={undefined} />}
      >
        <Suspense fallback={<Placeholder kind={drawn.kind} />}>
          <Drawing visual={drawn} whole={whole} words={words} />
        </Suspense>
        {text && (
          <VisualText
            {...text}
            title={undefined}
            rows={READABLE.has(drawn.kind) ? [] : text.rows}
            hidden
          />
        )}
      </Boundary>
    );
  } else if (writing) {
    body = <Placeholder kind={visual?.kind} />;
  } else if (html && whole && isReply && renderVisual) {
    const describe = (hidden: boolean) =>
      text && <VisualText {...text} title={undefined} hidden={hidden} />;
    body = (
      <Boundary resetKey={source} onError={report} fallback={describe(false)}>
        {renderVisual({ html, title, size: source.length, describe, onSize: announceLate })}
      </Boundary>
    );
  } else if (text) {
    body = <VisualText {...text} title={undefined} />;
  }
  return (
    <div
      role="figure"
      aria-labelledby={title ? titleId : undefined}
      data-visual={drawn?.kind ?? (writing ? 'writing' : 'text')}
      className="not-prose text-text-primary font-theme-ui my-2 text-sm whitespace-normal print:break-inside-avoid"
    >
      {title && (
        <div id={titleId} dir="auto" className="mb-2 text-base font-medium">
          {title}
        </div>
      )}
      {body}
    </div>
  );
}
