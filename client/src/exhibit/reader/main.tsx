import { createRoot } from 'react-dom/client';
import { loadPlugins } from './plugins';
import { followTheme } from './theme';
import Document from './Document';
import Diagram from './Diagram';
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
    root.render(<Diagram source={source} />);
    return;
  }
  const plugins = await loadPlugins(source);
  root.render(<Document source={source} url={src} filesUrl={files} plugins={plugins} />);
}

const container = document.getElementById('reader');
if (container) {
  void start(container);
}
