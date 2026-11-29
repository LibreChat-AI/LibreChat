// Tabler Icons (MIT, https://tabler.io/icons), outline set, bundled offline through the
// `@tabler/icons` npm package. Storyboards name icons in kebab-case (e.g. `solar-panel`); the
// worker resolves each name to its SVG nodes and sends only the used icons to the composition.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { iconKey, phosphorNodes, splitIconName } from './iconSets.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NODES_FILE = path.join(
  __dirname,
  '..',
  'node_modules',
  '@tabler',
  'icons',
  'tabler-nodes-outline.json',
);

const MODULES = path.join(__dirname, '..', 'node_modules');
const LUCIDE_FILE = path.join(MODULES, 'lucide-static', 'icon-nodes.json');
const PHOSPHOR_DIR = path.join(MODULES, '@phosphor-icons', 'core', 'assets', 'regular');

export const FALLBACK_ICON = 'sparkles';

/** Common synonyms the model uses that Tabler names differently. */
const ALIASES = {
  energy: 'bolt',
  electricity: 'bolt',
  lightning: 'bolt',
  solar: 'solar-panel',
  'solar-energy': 'solar-panel',
  'wind-turbine': 'windmill',
  'wind-power': 'windmill',
  idea: 'bulb',
  lightbulb: 'bulb',
  'light-bulb': 'bulb',
  money: 'coin',
  dollar: 'currency-dollar',
  globe: 'world',
  earth: 'world',
  people: 'users',
  team: 'users',
  user: 'user',
  location: 'map-pin',
  pin: 'map-pin',
  growth: 'trending-up',
  decline: 'trending-down',
  water: 'droplet',
  fire: 'flame',
  ai: 'brain',
  security: 'shield-check',
  time: 'clock',
  date: 'calendar',
  chart: 'chart-bar',
  check: 'check',
  ok: 'circle-check',
  warning: 'alert-triangle',
  factory: 'building-factory',
  nuclear: 'atom',
  battery: 'battery-charging',
};

let cache = null;
let lucide = null;

/** Lucide (ISC) icons: name -> nodes, loaded once and only when a storyboard names one. */
function lucideNodes() {
  if (!lucide) {
    lucide = existsSync(LUCIDE_FILE) ? JSON.parse(readFileSync(LUCIDE_FILE, 'utf8')) : {};
  }
  return lucide;
}

/** Phosphor (MIT) regular weight icon by kebab-case name, or null. */
function phosphor(name) {
  if (!name) {
    return null;
  }
  const file = path.join(PHOSPHOR_DIR, `${name}.svg`);
  return existsSync(file) ? phosphorNodes(readFileSync(file, 'utf8')) : null;
}

/** The nodes of an icon key from {@link resolveIcon}: a Tabler name, `lucide:name` or `ph:name`. */
export function iconNodesFor(key) {
  const { set, name } = splitIconName(key);
  if (set === 'lucide') {
    return lucideNodes()[name] ?? null;
  }
  if (set === 'ph') {
    return phosphor(name);
  }
  return iconNodes()[key] ?? null;
}

/** All outline icons: name -> [[tag, attrs], ...]. Loaded once, lazily. */
export function iconNodes() {
  if (!cache) {
    cache = JSON.parse(readFileSync(NODES_FILE, 'utf8'));
  }
  return cache;
}

export function iconCount() {
  return Object.keys(iconNodes()).length;
}

const normalize = (name) =>
  String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/^(ti|icon|tabler)[-_ ]/, '')
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '');

/**
 * Resolve a storyboard icon name. Unknown names fall back to {@link FALLBACK_ICON} with a
 * warning; this never throws.
 * @returns {{ name: string, known: boolean }}
 */
export function resolveIcon(raw) {
  const nodes = iconNodes();
  const key = normalize(raw);
  if (key && nodes[key]) {
    return { name: key, known: true };
  }
  const alias = ALIASES[key];
  if (alias && nodes[alias]) {
    return { name: alias, known: true };
  }
  /** Tabler had nothing: an explicit `lucide:` or `ph:` name, or any Lucide then Phosphor match. */
  const { set, name } = splitIconName(raw);
  if (set !== 'ph' && name && lucideNodes()[name]) {
    return { name: iconKey('lucide', name), known: true };
  }
  if (set !== 'lucide' && phosphor(name)) {
    return { name: iconKey('ph', name), known: true };
  }
  return { name: FALLBACK_ICON, known: false };
}
