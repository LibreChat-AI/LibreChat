import { useState } from 'react';
import { useStore } from 'jotai';
import type { LayerProps } from './Layer';
import { bookAtom } from '../unsent';
import { useKey } from './useBook';
import Layer from './Layer';
import Kept from './Kept';

export interface MarkupProps extends Omit<LayerProps, 'onKept'> {
  /** There are notes on the artifact. */
  isNoted: boolean;
  /** Notes can be kept, and this person may do so. */
  canKeep: boolean;
  onVersion: (version: number, select: () => void) => void;
}

/** The notes on the artifact, if there are some, and the drawing of new ones. */
export default function Markup({ isNoted, canKeep, onVersion, ...props }: MarkupProps) {
  const store = useStore();
  const key = useKey(props.artifactId, props.version);
  /** Whoever was drawing when the page went away goes on with that. */
  const [isDrawing, setDrawing] = useState(() => !isNoted || store.get(bookAtom)?.key === key);
  if (isDrawing) {
    return <Layer {...props} onKept={canKeep ? () => setDrawing(false) : undefined} />;
  }
  return (
    <Kept
      {...props}
      canKeep={canKeep}
      onVersion={onVersion}
      onMark={canKeep || props.onAsk ? () => setDrawing(true) : undefined}
    />
  );
}
