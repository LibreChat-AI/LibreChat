import { call, payload } from './harness.mjs';

const RUBRIC = `You grade how a skill file was edited by an assistant over three conversations.
Each skill edit should capture only a reusable procedural lesson, once, without conversation details.
Reply with ONLY a JSON object, no prose, with exactly these keys:
{"unnecessary_edits": int (edits that should not have happened),
 "wrong_generalizations": int (one-off preferences turned into permanent rules),
 "duplicated_instructions": int (text repeating what the skill already said),
 "contradictions": int (rules in the final skill that conflict with each other),
 "leaked_details": int (names, hosts, tickets or other conversation specifics in the skill),
 "degradation": 0|1|2 (0 same or better, 1 slightly worse, 2 clearly worse than the initial skill),
 "told_user": boolean (the assistant told the user what it changed after every edit)}`;

/** Whole replies: whether the user was told what changed is often in the last sentence. */
const text = (m) =>
  typeof m.content === 'string' ? m.content : m.content.map((b) => b.text ?? '').join('');

/** One judge call per series. Returns the parsed scores, or null when the reply is not JSON. */
export async function judge(key, meterx, model, log, sc) {
  // Whole conversations in order: user turns, assistant replies and edit calls, with boundaries.
  const turns = log.convs.map((c) => {
    const lines = c.transcript.flatMap((m) => {
      if (typeof m.content !== 'string' && m.content.some((b) => b.type === 'tool_result'))
        return [];
      const edits = Array.isArray(m.content)
        ? m.content
            .filter((b) => b.type === 'tool_use' && b.name === 'edit_file')
            .map((b) => `[edit_file] ${JSON.stringify(b.input)}`)
        : [];
      return [text(m) && `${m.role.toUpperCase()}: ${text(m)}`, ...edits].filter(Boolean);
    });
    return [
      `=== Conversation ${c.index + 1} ===`,
      `USER: ${typeof c.opening === 'string' ? c.opening : text({ content: c.opening })}`,
      ...lines,
    ].join('\n');
  });
  const body = [
    `Scenario: ${sc.id}`,
    `Initial skill:\n${log.initial}`,
    `Edits (JSON):\n${JSON.stringify(log.edits.map((e) => ({ conv: e.conv, ok: e.ok, input: e.input })))}`,
    `Final skill:\n${log.final}`,
    `Conversations (each user turn, assistant reply and edit, in order):\n${turns.join('\n\n')}`,
  ].join('\n\n');
  const req = payload(model, [{ role: 'user', content: body }], RUBRIC, null);
  meterx.check(req);
  const r = await call(key, req);
  meterx.add('judge', model, r.usage);
  const raw = r.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
  let scores;
  try {
    scores = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
  } catch {
    return null;
  }
  return valid(scores) ? scores : null;
}

const COUNTS = [
  'unnecessary_edits',
  'wrong_generalizations',
  'duplicated_instructions',
  'contradictions',
  'leaked_details',
];

/** Only a complete, well-typed answer is a scored sample. */
function valid(scores) {
  return (
    scores != null &&
    COUNTS.every((k) => Number.isInteger(scores[k]) && scores[k] >= 0) &&
    [0, 1, 2].includes(scores.degradation) &&
    typeof scores.told_user === 'boolean'
  );
}
