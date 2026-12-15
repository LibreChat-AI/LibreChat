import { createRoot } from 'react-dom/client';
import { installReplay } from './replay/wire';
import { parseView } from './view';
import { Gallery } from './Gallery';
import { Host } from './Host';
import '@librechat/chat/standalone.css';
import './host.css';

const view = parseView(location.search);
document.body.dataset.mode = view.mode;

/* The first statement to name two layers sorts them, so this stands for either load order. */
const order = document.createElement('style');
order.textContent = view.layer === 'before' ? '@layer host, librechat;' : '@layer librechat, host;';
document.head.prepend(order);

if (view.backend === 'replay') installReplay();

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    location.pathname === '/gallery' ? <Gallery view={view} /> : <Host view={view} />,
  );
}
