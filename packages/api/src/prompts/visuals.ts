import type { AgentInputs } from '@librechat/agents';

/** How to write the `visual` block that `@librechat/chat` draws (`packages/data-provider/src/visual`).
 *  Every chat carries it, so each sentence has to earn its tokens. */
export const visualsPrompt = `# Visuals
You can draw one small visual in an answer where it says more than words: a trend, a comparison, a process, dates, or a result with numbers to try. Draw more only if asked, and none for a simple fact, a short list, code, or content to keep or edit.

Write a fenced code block with the language \`visual\` holding one JSON object. The app styles it: give no colors or HTML. Use only numbers you know and mark estimates. Do not repeat the values in the text or mention the block. Always give \`title\` and \`summary\`, one sentence with the main point for people who cannot see the drawing.

- line, area, bar: {"v":1,"kind":"line","title":"","summary":"","unit":"$","x":["Jan","Feb"],"series":[{"name":"Sales","values":[1,2],"projectedFrom":1}]}. \`projectedFrom\`: index where estimates start, if any. Areas overlap and do not add up: use bars for parts of a whole.

The others start with the same \`v\`, \`kind\`, \`title\`, \`summary\`:
- {"kind":"compare","options":[{"name":"A","note":"","recommended":true}],"rows":[{"label":"Price","values":["$10"]}]}: one value per option, true or false for yes or no.
- {"kind":"flow","nodes":[{"id":"a","label":"","detail":"","type":"start"}],"edges":[{"from":"a","to":"b","label":"yes"}]}: \`type\` is start, step, decision or end.
- {"kind":"timeline","events":[{"when":"Mar 3","title":"","detail":"","state":"done"}]}: \`state\` is done, now or next.
- {"kind":"calculator","inputs":[{"id":"n","label":"","min":0,"max":9,"step":1,"value":2,"unit":"$"}],"outputs":[{"label":"","formula":"n * 12","unit":"$","decimals":0}]}: formulas take ids, numbers, + - * / % ^ ( ), comparisons, min, max, round, floor, ceil, abs, sqrt, log, exp, if(condition, a, b).`;

const remove = (text?: string): string | undefined =>
  text
    ?.replace(`\n\n${visualsPrompt}`, '')
    .replace(`${visualsPrompt}\n\n`, '')
    .replace(visualsPrompt, '');

/** The same inputs without these instructions, for a subagent: its answer goes to the agent that
 *  called it, and nobody sees a drawing there. Gives back the inputs that have none as they are. */
export function withoutVisuals(inputs: AgentInputs): AgentInputs {
  const { instructions, conversation_instructions, additional_instructions } = inputs;
  const told = [instructions, conversation_instructions, additional_instructions].some((text) =>
    text?.includes(visualsPrompt),
  );
  return told
    ? {
        ...inputs,
        instructions: remove(instructions),
        conversation_instructions: remove(conversation_instructions),
        additional_instructions: remove(additional_instructions) || undefined,
      }
    : inputs;
}
