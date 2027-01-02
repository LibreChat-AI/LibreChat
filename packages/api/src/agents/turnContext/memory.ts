import { memoryInstructions } from '../memory';

/** One entry of the formatted memory text, without its list number. */
interface MemoryEntry {
  /** The memory key when the text carries one, else the entry text itself. */
  id: string;
  text: string;
}

interface MemoryDiff {
  added: string[];
  changed: string[];
  removed: string[];
}

const MEMORY_HEADING = '# Existing memory about the user:\n';
const MEMORY_ENTRY_START = /\n\n(?=\d+\. \[)/;
const NUMBERED_ENTRY = /^\d+\. \[/;
const MEMORY_KEY = /\["key": "((?:[^"\\]|\\.)*)"\]/;

const memoryEntry = (text: string): MemoryEntry => ({
  id: MEMORY_KEY.exec(text)?.[1] ?? text,
  text,
});

function parseMemoryEntries(formatted: string | null): MemoryEntry[] {
  if (formatted == null) {
    return [];
  }
  const start = formatted.indexOf(MEMORY_HEADING);
  const body =
    start >= 0
      ? formatted.slice(start + MEMORY_HEADING.length)
      : formatted.replace(memoryInstructions, '');
  /** Memory is a numbered list; any other text counts a line as an entry. */
  const chunks = NUMBERED_ENTRY.test(body) ? body.split(MEMORY_ENTRY_START) : body.split('\n');
  return chunks
    .map((entry) => entry.replace(/^\d+\. /, '').trim())
    .filter(Boolean)
    .map(memoryEntry);
}

/**
 * The update a memory change stores: the entries added, changed and removed (by memory key),
 * not the whole memory. `undefined` when nothing changed.
 */
export function diffMemory(
  previous: string | null,
  live: string | null,
): string | null | undefined {
  if (live == null) {
    return null;
  }
  const before = new Map(parseMemoryEntries(previous).map(({ id, text }) => [id, text]));
  const now = parseMemoryEntries(live);
  const diff: MemoryDiff = { added: [], changed: [], removed: [] };
  for (const { id, text } of now) {
    if (!before.has(id)) {
      diff.added.push(text);
    } else if (before.get(id) !== text) {
      diff.changed.push(text);
    }
  }
  const liveIds = new Set(now.map(({ id }) => id));
  for (const [id, text] of before) {
    if (!liveIds.has(id)) {
      diff.removed.push(text);
    }
  }
  const unchanged = diff.added.length + diff.changed.length + diff.removed.length === 0;
  return previous != null && unchanged ? undefined : JSON.stringify(diff);
}

function readMemoryDiff(stored: string): MemoryDiff {
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  try {
    const parsed = JSON.parse(stored) as Partial<Record<keyof MemoryDiff, unknown>>;
    return {
      added: strings(parsed.added),
      changed: strings(parsed.changed),
      removed: strings(parsed.removed),
    };
  } catch {
    return { added: [], changed: [], removed: [] };
  }
}

/** Whether an update takes back something the model was told: an entry removed or changed. */
export function retractsMemory(stored: string | null | undefined): boolean {
  const { changed, removed } = readMemoryDiff(stored ?? '{}');
  return changed.length + removed.length > 0;
}

/** The memory after a stored update. */
export function applyMemoryDiff(previous: string | null, stored: string): string {
  const { added, changed, removed } = readMemoryDiff(stored);
  const entries = parseMemoryEntries(previous).filter(({ text }) => !removed.includes(text));
  for (const text of changed) {
    const entry = memoryEntry(text);
    const index = entries.findIndex(({ id }) => id === entry.id);
    if (index < 0) {
      entries.push(entry);
    } else {
      entries[index] = entry;
    }
  }
  entries.push(...added.map(memoryEntry));
  const list = entries.map(({ text }, index) => `${index + 1}. ${text}`).join('\n\n');
  return list ? `${memoryInstructions}\n\n${MEMORY_HEADING}${list}` : memoryInstructions;
}

/**
 * The update lines of a memory change; the whole memory when the model knew none. It only ever
 * adds: a changed or removed entry starts the prompt over (`retractsMemory`).
 */
export function renderMemoryUpdate(
  _key: string,
  value: string | null,
  previous: string | null,
): string {
  if (value == null) {
    return 'Memory about the user no longer applies.';
  }
  if (previous == null) {
    return `Memory about the user:\n${applyMemoryDiff(null, value)}`;
  }
  return `Memory about the user changed:\nAdded:\n${readMemoryDiff(value).added.join('\n\n')}`;
}
