import { createRoot } from 'react-dom/client';
import type { View } from './view.mts';
import { installReplay } from './replay/wire';
import { parseView } from './view.mts';
import { catalog } from './scenarios';
import { Compose } from './Compose';
import { Gallery } from './Gallery';
import { History } from './History';
import { Host } from './Host';
import '@librechat/chat/standalone.css';
import './host.css';

const asked = parseView(location.search, Object.keys(catalog));
const view: View = __LIVE__ ? asked : { ...asked, backend: 'replay' };
document.body.dataset.mode = view.mode;

/* The first statement to name two layers sorts them, so this stands for either load order. */
const order = document.createElement('style');
order.textContent = view.layer === 'before' ? '@layer host, librechat;' : '@layer librechat, host;';
document.head.prepend(order);

if (view.backend === 'replay') installReplay();

/* What `npm run measure -- --hang` asks for, to show that a page stuck for good ends its view. */
if (new URLSearchParams(location.search).has('hang')) {
  setTimeout(() => {
    for (;;);
  }, 300);
}

const entries = Object.entries(catalog).map(([name, scenario]) => ({
  name,
  looks: scenario.looks === true,
  composed: 'composed' in scenario && scenario.composed === true,
}));
const scenario = catalog[view.scenario];
if ('draw' in scenario) {
  window.bench.start({ entries, saved: [], content: '[data-bench-scene] > *' });
} else {
  const saved = scenario.messages.map(({ messageId }) => messageId);
  const content = saved.length > 0 ? '.message-render' : 'textarea';
  window.bench.start({ entries, saved, content });
}

const pages: Record<string, typeof Host> = {
  '/gallery': Gallery,
  '/compose': Compose,
  '/history': History,
};
const Page = pages[location.pathname] ?? Host;
const root = document.getElementById('root');
if (root) createRoot(root).render(<Page view={view} />);
