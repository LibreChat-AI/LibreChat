import { createRoot } from 'react-dom/client';
import { reportFailure } from './failure';
import { loadPlugins } from './plugins';
import { followTheme } from './theme';
import Document from './Document';
import Diagram from './Diagram';
import Guard from './Guard';
import './reader.css';

/** Shows one document or diagram. The server writes what to show into the page. */
async function start(container: HTMLElement): Promise<void> {
  const { kind, src = '', files = '' } = container.dataset;
  followTheme();
  const response = await fetch(src);
  if (!response.ok) {
    throw new Error(`The file could not be loaded (${response.status})`);
  }
  const source = await response.text();
  const root = createRoot(container);
  if (kind === 'diagram') {
    root.render(
      <Guard>
        <Diagram source={source} />
      </Guard>,
    );
    return;
  }
  const plugins = await loadPlugins(source);
  root.render(
    <Guard>
      <Document source={source} url={src} filesUrl={files} plugins={plugins} />
    </Guard>,
  );
}

const container = document.getElementById('reader');
if (container) {
  start(container).catch(reportFailure);
}
