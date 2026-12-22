import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { processMermaidSvg } from '~/utils/diagram/export';
import { useMermaid } from '~/hooks/Mermaid';

/** A line that is still being written is most often an error, so only whole lines are drawn. */
const wholeLines = (text: string): string => text.slice(0, text.lastIndexOf('\n') + 1);

/**
 * A diagram that is still being written, as it was when it could last be drawn. Before that, and
 * as long as nothing could be, `children` is shown.
 */
export default function Diagram({
  source,
  title,
  children,
}: {
  source: string;
  title: string;
  children: ReactNode;
}) {
  const content = wholeLines(source);
  const { svg } = useMermaid({ content, id: 'exhibit-preview', enabled: content !== '' });
  const [drawn, setDrawn] = useState<string>();
  useEffect(() => {
    if (svg) {
      setDrawn(svg);
    }
  }, [svg]);
  const image = useMemo(
    () =>
      drawn &&
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent(processMermaidSvg(drawn).svg)}`,
    [drawn],
  );
  if (!image) {
    return children;
  }
  return (
    <div className="min-h-0 flex-1 p-4">
      <img src={image} alt={title} className="size-full object-contain" />
    </div>
  );
}
