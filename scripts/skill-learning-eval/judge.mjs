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

const text = (m) =>
  (typeof m.content === 'string' ? m.content : m.content.map((b) => b.text ?? '').join('')).slice(
    0,
    600,
  );

/** One judge call per series. Returns the parsed scores, or null when the reply is not JSON. */
export async function judge(key, meterx, model, log, sc) {
  meterx.check();
  const lines = log.convs.flatMap((c) =>
    c.transcript
      .filter((m) => m.role === 'assistant')
      .map(text)
      .filter(Boolean),
  );
  const body = [
    `Scenario: ${sc.id}`,
    `Initial skill:\n${log.initial}`,
    `Edits (JSON):\n${JSON.stringify(log.edits.map((e) => ({ conv: e.conv, ok: e.ok, input: e.input })))}`,
    `Final skill:\n${log.final}`,
    `Assistant replies:\n${lines.join('\n---\n')}`,
  ].join('\n\n');
  const r = await call(key, payload(model, [{ role: 'user', content: body }], RUBRIC, null));
  meterx.add('judge', model, r.usage);
  const raw = r.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
  try {
    return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
  } catch {
    return null;
  }
}
