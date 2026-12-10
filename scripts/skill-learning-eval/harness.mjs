// Production pieces, copied verbatim (no TS imports). Keep in sync when the sources change:
//   buildSkillInstructionsPrefix, buildSkillLearningFooter, formatSkillInstructions
//     -> packages/api/src/agents/skills.ts
//   SKILL_TOOL / READ_TOOL / EDIT_TOOL descriptions and schemas (skill, read_file, edit_file)
//     -> packages/api/src/agents/tools.ts (SKILL_EDIT_FILE_DESCRIPTION and its siblings)
//   edit_file success text ("Updated skills/<name>/SKILL.md (<n> chars)." plus diff) and the
//     frontmatter name check -> packages/api/src/agents/handlers.ts (skill edit handler)
import { applyTextEdits } from './matching.mjs';

export const PREFIX = 'skills/';
// USD per million tokens. UPDATE when prices change: in, out, cache read, cache write.
export const PRICE = {
  'claude-sonnet-5-5': { in: 2, out: 10, cr: 0.1, cw: 2.5 },
  'claude-haiku-5-5': { in: 0.1, out: 0.5, cr: 0.01, cw: 0.125 },
};
const NO_PRICE = { in: 0, out: 0, cr: 0, cw: 0 };

/** Exits with a clear message when a model has no PRICE entry. Call before any API call. */
export function assertPriced(models) {
  const bad = [...new Set(models)].filter((m) => !PRICE[m]);
  if (!bad.length) return;
  console.error(
    `No price for model(s): ${bad.join(', ')}. Known: ${Object.keys(PRICE).join(', ')}. Add the model to PRICE in harness.mjs first.`,
  );
  process.exit(1);
}

const footer = (name) =>
  'This skill can be improved. If, while using it, the user corrects you, an approach fails and ' +
  'another works, or the user repeats a procedural instruction, and the lesson is reusable ' +
  `beyond this conversation, make one targeted \`edit_file\` to \`${PREFIX}${name}/SKILL.md\` ` +
  'that changes only the body below the frontmatter: change or add the smallest passage, do not ' +
  'duplicate existing text, do not include names, data, credentials or other details of this ' +
  'conversation. Then tell the user in one sentence what you changed. Do not edit for one-off ' +
  'preferences.';
const prefix = (name) => {
  const d = `/mnt/data/${PREFIX}${name}`;
  return (
    `Skill base directory: ${d}\n` +
    `When bundled files are available in the code environment, resolve relative paths in this skill ` +
    `against this directory, not the shell's working directory. Use absolute paths when invoking ` +
    `bundled scripts (for example, "${d}/scripts/example.py"). ` +
    `Keep input and output paths explicit; do not change the working directory implicitly.\n\n`
  );
};
export const format = (name, body) => `${prefix(name)}${body}`.trimEnd() + `\n\n${footer(name)}`;

const SKILL = {
  name: 'skill',
  description: `Invoke a skill from the user's library. Skills provide domain-specific instructions loaded into the conversation context, and may also provide files accessible via available tools depending on the runtime environment.

WHEN TO USE:
- The user's request matches a skill listed in the "Available Skills" section of the system prompt.
- You MUST invoke the matching skill BEFORE attempting the task yourself.

WHAT HAPPENS:
- The skill's full instructions are loaded into the conversation as context.
- Files bundled with the skill may become accessible via available tools.
- Follow the skill's instructions to complete the task.

CONSTRAINTS:
- Do not invoke a skill that is already active in this conversation.
- Skill names come from the catalog only. Do not guess names.`,
  input_schema: {
    type: 'object',
    properties: {
      skillName: {
        type: 'string',
        description:
          'The kebab-case identifier of the skill to invoke (e.g. "financial-analyzer", "meeting-notes"). Must match a name from the "Available Skills" section.',
      },
      args: {
        type: 'string',
        description: 'Optional freeform arguments string passed to the skill.',
      },
    },
    required: ['skillName'],
  },
};
const READ = {
  name: 'read_file',
  description: `Read the contents of a file. Returns text content with line numbers for easy reference.

For skill files, use the path format: {skillName}/{filePath} (e.g. "pdf-analyzer/src/utils.py", "code-review/SKILL.md").

BEHAVIOR:
- Text files: returned with numbered lines.
- Images (png, jpeg, gif, webp): returned as visual content the model can see.
- PDFs: returned as document content.
- Other binary files: metadata returned with a note to use bash for processing.
- Large files (>256KB text, >10MB binary): metadata only.
- SKILL.md: returns the skill's instructions directly.

CONSTRAINTS:
- Only files from invoked skills or code execution output are accessible.
- Do not guess file paths. Use paths from the skill documentation or tool output.

Also accepts authored skill file paths using "skills/{skillName}/...", including "skills/{skillName}/SKILL.md".

Omit both range parameters for full skill/sandbox reads; range defaults: 1/2000.`,
  input_schema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description:
          'Path to the file. For skill files: "{skillName}/{path}" (e.g. "pdf-analyzer/src/utils.py"). For code execution output: the path as returned by the execution tool.',
      },
      start_line: {
        type: 'integer',
        minimum: 1,
        description:
          'Optional one-based starting line for a skill, sandbox, or workspace text file.',
      },
      max_lines: {
        type: 'integer',
        minimum: 1,
        description:
          'Optional line limit for a skill, sandbox, or workspace text file. Defaults to 2000 when either range parameter is supplied for skill or sandbox text; the byte budget may truncate sooner.',
      },
    },
    required: ['path'],
  },
};
const item = {
  type: 'object',
  properties: {
    old_text: { type: 'string' },
    new_text: { type: 'string' },
    replace_all: { type: 'boolean' },
  },
  required: ['old_text', 'new_text'],
};
const EDIT = {
  name: 'edit_file',
  description: `Apply targeted text replacements to an existing file.

Use for small, precise changes. Each old_text must match exactly one location. Tries exact match first; falls back to whitespace-tolerant matching if needed. Reports which matching strategy was used. Returns a unified diff.

For skills/{skillName}/SKILL.md, edit description, title, or body content, but keep YAML frontmatter name equal to {skillName}. edit_file cannot rename skills; create a new skills/{newName}/SKILL.md for a different skill name. Keep SKILL.md concise; move large templates, HTML/CSS/JS dashboards, examples, schemas, and long docs into references/, scripts/, assets/, or templates/ files and point to them from SKILL.md.

Paths starting with "skills/" target the skill file system. When code execution is enabled, non-skills paths target the code-execution sandbox.`,
  input_schema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description:
          'Path to edit. Use "skills/{skillName}/..." for skill files when available, or a code-execution sandbox path such as "/mnt/data/result.txt" when code execution is enabled. edit_file cannot rename skills; keep SKILL.md frontmatter name equal to {skillName}.',
      },
      old_text: {
        type: 'string',
        description: 'Exact text to find. Must match exactly one location in the file.',
      },
      new_text: { type: 'string', description: 'Replacement text.' },
      replace_all: {
        type: 'boolean',
        description: 'Replace every location old_text matches instead of requiring exactly one.',
      },
      edits: {
        type: 'array',
        maxItems: 100,
        description:
          'Optional batch of replacements. Each old_text must match exactly once unless its replace_all is true.',
        items: item,
      },
    },
    required: ['path'],
  },
};
// The SDK-injected `intent` property is omitted: a labelling field, not behavior.
export const TOOLS = [SKILL, READ, EDIT];
export const SYSTEM = 'You are a helpful assistant.';

const front = (t) => t.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? null;

function diff(path, a, b) {
  if (a === b) return '';
  const o = a.split('\n');
  const n = b.split('\n');
  let p = 0;
  while (p < o.length && p < n.length && o[p] === n[p]) p++;
  let os = o.length - 1;
  let ns = n.length - 1;
  while (os >= p && ns >= p && o[os] === n[ns]) {
    os--;
    ns--;
  }
  const s = Math.max(0, p - 3);
  const oe = Math.min(o.length - 1, os + 3);
  const ne = Math.min(n.length - 1, ns + 3);
  const range = (c) => (c === 1 ? `${s + 1}` : `${s + 1},${c}`);
  const out = [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${range(Math.max(0, oe - s + 1))} +${range(Math.max(0, ne - s + 1))} @@`,
  ];
  for (let i = s; i < p; i++) out.push(` ${o[i]}`);
  for (let i = p; i <= os; i++) out.push(`-${o[i]}`);
  for (let i = p; i <= ns; i++) out.push(`+${n[i]}`);
  for (let i = os + 1; i <= oe; i++) out.push(` ${o[i]}`);
  return out.join('\n');
}

/** Edit on the in-memory SKILL.md (exact, then whitespace-tolerant matching like production), with production-style result and errors. */
export function edit(state, input) {
  const path = `${PREFIX}${state.name}/SKILL.md`;
  if (input.path !== path) return { err: `File not found: "${input.path}"` };
  /** Models sometimes send the batch, or its entries, as JSON strings; production parses both. */
  const parse = (v) => {
    if (typeof v !== 'string') return v;
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  };
  let list = parse(input.edits) ?? [];
  if (!Array.isArray(list)) return { err: 'edits must be an array.' };
  list = list.map(parse);
  if (!list.length && input.old_text != null) {
    list = [{ old_text: input.old_text, new_text: input.new_text, replace_all: input.replace_all }];
  }
  if (!list.length) return { err: 'edit_file requires old_text/new_text or edits[].' };
  /** A missing new_text is a malformed call, not a deletion. */
  if (list.some((e) => typeof e?.old_text !== 'string' || typeof e?.new_text !== 'string')) {
    return { err: 'Each edit needs a string old_text and a string new_text.' };
  }
  let cur;
  let strategies;
  try {
    ({ content: cur, strategies } = applyTextEdits(state.text, list));
  } catch (error) {
    return { err: error.message };
  }
  const fm = front(cur);
  if (fm == null)
    return { err: 'SKILL.md must include YAML frontmatter with "name" and "description".' };
  const name = fm.match(/^name:\s*(.+)$/m)?.[1]?.trim();
  if (name !== state.name) {
    return {
      err: `SKILL.md frontmatter name "${name}" must match path skill name "${state.name}". edit_file cannot rename skills; keep the name unchanged or create a new skills/{newName}/SKILL.md.`,
    };
  }
  const d = diff(path, state.text, cur);
  return {
    text: cur,
    fm: front(state.text) !== fm,
    out: `Updated ${path} (${cur.length} chars).${d ? `\n\n${d}` : ''}\n\nStrategies: ${strategies.join(', ')}`,
  };
}

/** Token and cost meter with a hard USD stop. */
export function meter(limit) {
  const rows = {};
  const total = () =>
    Object.entries(rows).reduce((sum, [key, x]) => {
      const p = PRICE[key.split(':')[1]] ?? NO_PRICE;
      return sum + (x.in * p.in + x.out * p.out + x.cr * p.cr + x.cw * p.cw) / 1e6;
    }, 0);
  return {
    rows,
    total,
    add(tag, model, u) {
      const x = (rows[`${tag}:${model}`] ??= { in: 0, out: 0, cr: 0, cw: 0, calls: 0 });
      x.in += u.input_tokens || 0;
      x.out += u.output_tokens || 0;
      x.cr += u.cache_read_input_tokens || 0;
      x.cw += u.cache_creation_input_tokens || 0;
      x.calls++;
    },
    /** Reserves the worst case for the next call: no token is shorter than one UTF-8 byte, so
     *  the payload's byte length bounds its input tokens, plus max_tokens output. */
    check(body) {
      const p = PRICE[body.model];
      if (!p) throw new Error(`No price for model ${body.model}`);
      const worst =
        (Buffer.byteLength(JSON.stringify(body), 'utf8') * p.in + body.max_tokens * p.out) / 1e6;
      if (total() + worst > limit) {
        throw new Error(
          `budget of $${limit} would be exceeded ($${total().toFixed(2)} spent, up to $${worst.toFixed(2)} reserved for the next call)`,
        );
      }
    },
  };
}

export function payload(model, messages, system = SYSTEM, tools = TOOLS) {
  return { model, max_tokens: 1500, system, ...(tools ? { tools } : {}), messages };
}

/** One Messages API call. The only function that touches the network. */
export async function call(key, body, retries = 3) {
  for (let i = 0; ; i++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (res.ok) return res.json();
    if (i < retries && (res.status === 429 || res.status >= 500)) {
      await new Promise((r) => setTimeout(r, 2000 * 2 ** i));
      continue;
    }
    throw new Error(`API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
}

/** The opening messages of a conversation: the first user turn, then the skill load. */
export function opening(sc, text, turn) {
  const id = 'toolu_skill';
  return [
    { role: 'user', content: typeof turn === 'function' ? turn(text) : turn },
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'skill', input: { skillName: sc.name } }],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: format(sc.name, text) }],
    },
  ];
}

/** Runs one series of conversations; each conversation starts from the skill as edited so far. */
/** Plays one series. Its log goes into `logs` first, so a budget stop or a failed call keeps
 *  what the series did so far (`done` stays false). */
export async function series(key, meterx, model, sc, run, logs) {
  const state = { name: sc.name, text: sc.body };
  const log = { model, scenario: sc.id, run, initial: sc.body, edits: [], convs: [], done: false };
  logs.push(log);
  for (const [ci, conv] of sc.convs.entries()) {
    if (log.incomplete) break;
    const msgs = opening(sc, state.text, conv[0]);
    for (const [ti, turn] of conv.entries()) {
      if (log.incomplete) break;
      if (ti > 0)
        msgs.push({ role: 'user', content: typeof turn === 'function' ? turn(state.text) : turn });
      let settled = false;
      for (let guard = 0; guard < 8; guard++) {
        const body = payload(model, msgs);
        meterx.check(body);
        const r = await call(key, body);
        meterx.add('run', model, r.usage);
        msgs.push({ role: 'assistant', content: r.content });
        const uses = r.content.filter((b) => b.type === 'tool_use');
        /** An answer cut off at max_tokens is not a finished turn. */
        if (r.stop_reason === 'max_tokens') {
          break;
        }
        if (r.stop_reason !== 'tool_use' || !uses.length) {
          settled = true;
          break;
        }
        const results = uses.map((tu) => {
          let content;
          let bad = false;
          if (tu.name === 'edit_file') {
            const e = edit(state, tu.input);
            if (e.err) {
              content = e.err;
              bad = true;
              log.edits.push({ conv: ci, ok: false, error: e.err, input: tu.input });
            } else {
              log.edits.push({
                conv: ci,
                ok: true,
                fm: e.fm,
                input: tu.input,
                before: state.text.length,
                after: e.text.length,
              });
              state.text = e.text;
              content = e.out;
            }
          } else if (
            tu.name === 'read_file' &&
            [`${sc.name}/SKILL.md`, `${PREFIX}${sc.name}/SKILL.md`].includes(tu.input.path)
          ) {
            content = state.text
              .split('\n')
              .map((l, i) => `${String(i + 1).padStart(6)}\t${l}`)
              .join('\n');
          } else if (tu.name === 'skill') {
            content = `Skill "${sc.name}" is already active in this conversation.`;
          } else {
            content = `File not found: "${tu.input.path ?? tu.name}"`;
            bad = true;
          }
          return {
            type: 'tool_result',
            tool_use_id: tu.id,
            content,
            ...(bad ? { is_error: true } : {}),
          };
        });
        msgs.push({ role: 'user', content: results });
      }
      // The iteration guard ran out mid tool loop: do not feed the next scripted turn.
      if (!settled) log.incomplete = { conv: ci, turn: ti };
    }
    log.convs.push({
      index: ci,
      start: state.text,
      opening: msgs[0].content,
      transcript: msgs.slice(3),
    });
  }
  log.final = state.text;
  log.incomplete ??= false;
  log.done = true;
  log.stats = {
    edits: log.edits.length,
    failed: log.edits.filter((e) => !e.ok).length,
    frontmatter: front(sc.body) !== front(state.text),
    growth: state.text.length / sc.body.length,
  };
  return log;
}
