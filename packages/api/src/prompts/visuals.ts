import type { TCustomVisuals } from 'librechat-data-provider';
import type { AgentInputs } from '@librechat/agents';

/** The visuals that a model may draw: those the app has a drawing for, its own, or both. */
interface Visuals {
  kinds: boolean;
  custom?: Omit<TCustomVisuals, 'url' | 'silentMs'>;
}

const START = '# Visuals\nYou can draw one small visual in an answer';
/** The last words of each text. `withoutVisuals` finds the end of one by them. */
const END = { kinds: 'if(condition, a, b).', custom: 'Give every button and input a label.' };

const introduce = (
  uses: string,
  form: string,
): string => `${START} where it says more than words: ${uses}. Draw more only if asked, and none for a simple fact, a short list, code, or content to keep or edit.

Write a fenced code block with the language \`visual\` ${form} Use only numbers you know and mark estimates. Do not repeat the values in the text or mention the block. Always give \`title\` and \`summary\`, one sentence with the main point for people who cannot see the drawing.`;

const listKinds = (
  others: string,
): string => `- line, area, bar: {"v":1,"kind":"line","title":"","summary":"","unit":"$","x":["Jan","Feb"],"series":[{"name":"Sales","values":[1,2],"projectedFrom":1}]}. \`projectedFrom\`: index where estimates start, if any. Areas overlap and do not add up: use bars for parts of a whole.

${others} start with the same \`v\`, \`kind\`, \`title\`, \`summary\`:
- {"kind":"compare","options":[{"name":"A","note":"","recommended":true}],"rows":[{"label":"Price","values":["$10"]}]}: one value per option, true or false for yes or no.
- {"kind":"flow","nodes":[{"id":"a","label":"","detail":"","type":"start"}],"edges":[{"from":"a","to":"b","label":"yes"}]}: \`type\` is start, step, decision or end.
- {"kind":"timeline","events":[{"when":"Mar 3","title":"","detail":"","state":"done"}]}: \`state\` is done, now or next.
- {"kind":"calculator","inputs":[{"id":"n","label":"","min":0,"max":9,"step":1,"value":2,"unit":"$"}],"outputs":[{"label":"","formula":"n * 12","unit":"$","decimals":0}]}: formulas take ids, numbers, + - * / % ^ ( ), comparisons, min, max, round, floor, ceil, abs, sqrt, log, exp, ${END.kinds}`;

const describeCustom = ({
  maxCharacters,
  maxPerAnswer,
  maxHeight,
}: NonNullable<Visuals['custom']>) =>
  `one block of the line \`\`\`visual, the line {"v":1,"kind":"html","title":"","summary":""}, the drawing as an HTML fragment with its own <style> and <script>, and the line \`\`\`. It runs alone: no libraries, no addresses, no storage. For colors use only var(--text), var(--soft-text), var(--line), var(--soft), var(--accent) and var(--s1) to var(--s8); they fit light and dark. Set no font and no background: the page brings them. Draw for 340 px wide first and let it grow: let HTML wrap, and give an SVG a viewBox at most 360 wide, text of 14 or more and a max-width of 520px. Put each label next to what it names. Stay under ${maxHeight} px high and ${Math.floor(maxCharacters * 0.8)} characters, and at most ${maxPerAnswer} per answer. Move nothing that nobody started, and little under prefers-reduced-motion. ${END.custom}`;

/** How to write the `visual` block that `@librechat/chat` draws (`packages/data-provider/src/visual`).
 *  Every chat carries it, so each sentence has to earn its tokens. */
export const visualsPrompt: string = `${introduce(
  'a trend, a comparison, a process, dates, or a result with numbers to try',
  'holding one JSON object. The app styles it: give no colors or HTML.',
)}\n\n${listKinds('The others')}`;

const OTHERS = 'The others but `html`';

/** The instructions for what an agent may draw, or nothing. */
export function generateVisualsPrompt({ kinds, custom }: Visuals): string | undefined {
  if (!custom) {
    return kinds ? visualsPrompt : undefined;
  }
  if (!kinds) {
    const text = introduce(
      'a trend, a comparison, a process, or a mechanism to play with',
      'as described below.',
    );
    return `${text}\n\nWrite ${describeCustom(custom)}`;
  }
  const text = introduce(
    'a trend, a comparison, a process, dates, or a result with numbers to try',
    'holding one JSON object. The app styles every kind but `html`: give those no colors or HTML.',
  );
  return `${text}\n\n${listKinds(OTHERS)}\n- html, only for what the other kinds cannot draw, such as a mechanism to play with: write ${describeCustom(custom)}`;
}

const escape = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
const TEXT = `${escape(START)}[^]*?(?:${escape(END.custom)}|${escape(END.kinds)}(?!\n- html))`;
const PLACES = [`\n\n${TEXT}`, `${TEXT}\n\n`, TEXT].map((place) => new RegExp(place));

const remove = (text?: string): string | undefined => {
  const place = text && PLACES.find((pattern) => pattern.test(text));
  return place ? text.replace(place, '') : text;
};

/** The same inputs without these instructions, for a subagent: its answer goes to the agent that
 *  called it, and nobody sees a drawing there. Gives back the inputs that have none as they are. */
export function withoutVisuals(inputs: AgentInputs): AgentInputs {
  const { instructions, conversation_instructions, additional_instructions } = inputs;
  const told = [instructions, conversation_instructions, additional_instructions].some((text) =>
    text?.includes(START),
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
