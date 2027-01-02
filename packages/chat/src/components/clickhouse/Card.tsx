import { lazy, Suspense, useCallback, useMemo } from 'react';
import { useLocalize } from '@librechat/client';
import type { ComponentType, LazyExoticComponent, ReactElement } from 'react';
import type { ClickHouseToolInfoOptions } from './types';
import type { LazyImport } from '../../react/lazy';
import type { ToolInfoProps } from '../partTypes';
import type { ContentProps } from './Content';
import { useMessagePartsHost } from '../../react/host';
import { useLazyImport } from '../../react/lazy';
import ToolCallInfo from '../parts/ToolCallInfo';
import { QueryActions } from './Actions';
import { Boundary } from './Boundary';
import { parseInput } from './input';

export type ClickHouseToolCardProps = ToolInfoProps & ClickHouseToolInfoOptions;

type LazyContent = LazyExoticComponent<ComponentType<ContentProps>>;

let content: LazyContent | null = null;

/** The card with Click UI, loaded by the first one drawn. A load that failed is tried again by
 *  the next. */
function loadContent(run: LazyImport): LazyContent {
  content ??= lazy(() =>
    run(() => import('./Content')).catch((error: unknown) => {
      content = null;
      throw error;
    }),
  );
  return content;
}

/**
 * A ClickHouse tool's result inside the package's tool card. While the card loads it says so, and
 * if it cannot load or draw, the parameters and output are shown as for any other tool. A host may
 * draw it inside a body of its own.
 */
export function ClickHouseToolCard({
  name,
  args,
  output,
  functionName = name,
  failed,
  chart,
  queryActions,
}: ClickHouseToolCardProps): ReactElement {
  const localize = useLocalize();
  const Body = loadContent(useLazyImport());
  const { onBoundaryError } = useMessagePartsHost();
  const input = useMemo(() => parseInput(args), [args]);
  const report = useCallback(
    (error: Error) => onBoundaryError?.('clickhouse', error),
    [onBoundaryError],
  );
  const actions = useMemo(
    () =>
      input.query && queryActions ? (
        <QueryActions render={queryActions} query={input.query} params={input.params} />
      ) : undefined,
    [input, queryActions],
  );
  return (
    <Boundary
      resetKey={output ?? ''}
      onError={report}
      fallback={
        <>
          {actions && <div className="flex justify-end px-3 pt-3">{actions}</div>}
          <ToolCallInfo input={args} output={output} />
        </>
      }
    >
      <Suspense
        fallback={
          <div className="text-text-secondary p-3 text-xs">{localize('com_ui_loading')}</div>
        }
      >
        <Body
          args={args}
          input={input}
          output={output}
          functionName={functionName}
          failed={failed}
          chart={chart}
          actions={actions}
        />
      </Suspense>
    </Boundary>
  );
}
