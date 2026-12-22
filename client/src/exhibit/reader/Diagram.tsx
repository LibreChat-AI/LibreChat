import { useEffect, useId, useState } from 'react';
import type { MermaidConfig } from 'mermaid';
import { reportFailure, reportProblem, reportReady } from './report';
import { useDarkTheme } from './theme';

const MAX_TEXT = 50_000;
const MAX_EDGES = 500;

const settings = (dark: boolean): MermaidConfig => ({
  startOnLoad: false,
  theme: dark ? 'dark' : 'neutral',
  securityLevel: 'strict',
  suppressErrorRendering: true,
  maxTextSize: MAX_TEXT,
  maxEdges: MAX_EDGES,
  flowchart: { htmlLabels: false },
});

type Drawing = { svg: string } | { message: string };

/** Mermaid keeps its settings globally, so drawings of one page take turns. */
let queue: Promise<unknown> = Promise.resolve();

function draw(id: string, source: string, dark: boolean): Promise<Drawing> {
  const drawing = queue.then(async (): Promise<Drawing> => {
    const { default: mermaid } = await import('mermaid');
    try {
      mermaid.initialize(settings(dark));
      const { svg } = await mermaid.render(id, source);
      return { svg };
    } catch (error) {
      return { message: error instanceof Error ? error.message : String(error) };
    } finally {
      /** Left behind by a drawing that failed halfway. */
      document.getElementById(`d${id}`)?.remove();
    }
  });
  queue = drawing.catch(() => undefined);
  return drawing;
}

export default function Diagram({ source }: { source: string }) {
  const id = `diagram${useId().replace(/\W/g, '')}`;
  const dark = useDarkTheme();
  const [drawing, setDrawing] = useState<Drawing>();

  useEffect(() => {
    let current = true;
    draw(id, source, dark).then((next) => {
      if (current) {
        setDrawing(next);
      }
    }, reportFailure);
    return () => {
      current = false;
    };
  }, [id, source, dark]);

  useEffect(() => {
    if (!drawing) {
      return;
    }
    if ('message' in drawing) {
      reportProblem(drawing.message);
    }
    reportReady();
  }, [drawing]);

  if (!drawing) {
    return <div data-part="diagram" aria-busy="true" />;
  }
  if ('svg' in drawing) {
    return <div data-part="diagram" dangerouslySetInnerHTML={{ __html: drawing.svg }} />;
  }
  return (
    <div data-part="failure">
      <pre role="alert">{drawing.message}</pre>
      <pre>
        <code>{source}</code>
      </pre>
    </div>
  );
}
