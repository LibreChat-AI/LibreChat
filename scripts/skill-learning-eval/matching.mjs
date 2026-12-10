// Port of applyTextEdits in packages/api/src/agents/files/matching.ts (what production's
// edit_file runs through applyHostTextEdits): exact, line-trimmed, whitespace-normalized, then
// indentation-flexible matching, with the same error strings. The processing, occurrence and size
// budgets are left out (the eval's skill files are small); the line-trimmed search compares line
// windows directly instead of KMP, which finds the same overlapping matches. Keep in sync.
const MAX = 10_000;

const exact = (content, needle) => {
  const hits = [];
  for (let s = 0; s <= content.length && hits.length <= MAX; ) {
    const i = content.indexOf(needle, s);
    if (i === -1) break;
    hits.push({ index: i, length: needle.length });
    s = i + Math.max(1, needle.length);
  }
  return hits;
};

const lineStarts = (content) => {
  const starts = [0];
  for (let i = 0; i < content.length; i++) if (content[i] === '\n') starts.push(i + 1);
  return starts;
};

const stripIndent = (text) => {
  const lines = text.split('\n');
  const indents = lines.filter((l) => l.trim()).map((l) => /^(\s*)/.exec(l)[1].length);
  const indent = indents.length ? Math.min(...indents) : 0;
  return indent === 0 ? text : lines.map((l) => l.slice(Math.min(indent, l.length))).join('\n');
};

const windows = (content, needle, strategy) => {
  const cl = content.split('\n');
  const nl = needle.split('\n');
  if (nl.length > cl.length) return [];
  const starts = lineStarts(content);
  const range = (line) => {
    const end = line + nl.length;
    const stop = end < starts.length ? starts[end] - 1 : content.length;
    return { index: starts[line], length: stop - starts[line] };
  };
  const hits = [];
  if (strategy === 'line-trimmed') {
    const want = nl.map((l) => l.trimEnd());
    for (let i = 0; i + nl.length <= cl.length && hits.length <= MAX; i++) {
      if (want.every((l, j) => cl[i + j].trimEnd() === l)) hits.push(range(i));
    }
    return hits;
  }
  // Only a single nonblank needle line can reach this fallback (see matching.ts).
  const anchors = nl.map((l, i) => (l.trim() ? i : -1)).filter((i) => i >= 0);
  if (anchors.length !== 1) return [];
  const anchor = anchors[0];
  const norm = stripIndent(needle).split('\n');
  for (let i = anchor; i < cl.length && hits.length <= MAX; i++) {
    if (!cl[i].trim()) continue;
    const start = i - anchor;
    if (start + nl.length > cl.length) break;
    if (cl.slice(start, start + nl.length).filter((l) => l.trim()).length !== 1) continue;
    const indent = cl[i].length - cl[i].trimStart().length;
    if (norm.every((l, j) => cl[start + j].slice(indent) === l)) hits.push(range(start));
  }
  return hits;
};

const normalized = (content, needle) => {
  const tokens = needle.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return [];
  const regex = new RegExp(
    tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'),
    'g',
  );
  const hits = [];
  let m;
  while (hits.length <= MAX && (m = regex.exec(content)) != null) {
    hits.push({ index: m.index, length: m[0].length });
    if (m[0].length === 0) regex.lastIndex += 1;
  }
  return hits;
};

const find = (content, needle) => {
  const tries = [
    ['exact', () => exact(content, needle)],
    ['line-trimmed', () => windows(content, needle, 'line-trimmed')],
    ['whitespace-normalized', () => normalized(content, needle)],
    ['indentation-flexible', () => windows(content, needle, 'indentation-flexible')],
  ];
  for (const [strategy, run] of tries) {
    const hits = run();
    if (hits.length) return { strategy, hits };
  }
  return null;
};

/** Returns { content, strategies }; throws Error with production's messages. */
export function applyTextEdits(content, edits) {
  let working = content;
  const strategies = [];
  for (const e of edits) {
    const found = find(working, e.old_text);
    if (!found) throw new Error('old_text did not match the file content.');
    const { strategy, hits } = found;
    if (hits.length > 1 && e.replace_all !== true) {
      const n = hits.length > MAX ? `more than ${MAX}` : hits.length;
      throw new Error(
        `old_text matched ${n} locations with ${strategy}; make it unique or set replace_all before retrying.`,
      );
    }
    if (hits.length > MAX) {
      throw new Error(
        `replace_all with whitespace-tolerant matching is limited to ${MAX} locations, and old_text matched more; copy the exact text or narrow old_text before retrying.`,
      );
    }
    const kept = [];
    let end = -1;
    for (const h of [...hits].sort((a, b) => a.index - b.index)) {
      if (h.index < end) continue;
      kept.push(h);
      end = h.index + h.length;
    }
    let out = '';
    let cursor = 0;
    for (const h of kept) {
      out += working.slice(cursor, h.index) + e.new_text;
      cursor = h.index + h.length;
    }
    working = out + working.slice(cursor);
    strategies.push(kept.length > 1 ? `${strategy} x${kept.length}` : strategy);
  }
  return { content: working, strategies };
}
