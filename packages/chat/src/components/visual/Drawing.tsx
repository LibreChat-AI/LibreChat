import { Suspense, lazy } from 'react';
import type { ComponentType, LazyExoticComponent, ReactElement } from 'react';
import type { Visual, VisualWords } from 'librechat-data-provider';
import type { LazyImport } from '../../react/lazy';
import type { FlowProps } from './Flow';
import { useLazyImport } from '../../react/lazy';
import { Calculator } from './Calculator';
import { Timeline } from './Timeline';
import { Compare } from './Compare';
import { Lines } from './Lines';
import { Bars } from './Bars';

export interface DrawingProps {
  visual: Visual;
  /** False while more of it is still being written. */
  whole: boolean;
  words: VisualWords;
}

type LazyFlow = LazyExoticComponent<ComponentType<FlowProps>>;

let flow: LazyFlow | null = null;

/** A flow needs a layout library that weighs more than all the other drawings together. */
function loadFlow(run: LazyImport): LazyFlow {
  flow ??= lazy(() =>
    run(() => import('./Flow')).catch((error: unknown) => {
      flow = null;
      throw error;
    }),
  );
  return flow;
}

/** Draws one visual with the component of its kind. */
export default function Drawing({ visual, whole, words }: DrawingProps): ReactElement {
  const run = useLazyImport();
  switch (visual.kind) {
    case 'line':
    case 'area':
      return <Lines visual={visual} whole={whole} words={words} />;
    case 'bar':
      return <Bars visual={visual} words={words} />;
    case 'compare':
      return <Compare visual={visual} words={words} />;
    case 'timeline':
      return <Timeline visual={visual} words={words} />;
    case 'calculator':
      return <Calculator visual={visual} />;
    case 'flow': {
      const Flow = loadFlow(run);
      return (
        <Suspense fallback={<div className="h-20" />}>
          <Flow visual={visual} />
        </Suspense>
      );
    }
  }
}
