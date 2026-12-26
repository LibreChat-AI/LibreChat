import type { ToolRating } from 'librechat-data-provider';

/** Whether the reader is asked to look. The chance decides that, not the likeliest verdict, and the
 *  reader's own word ends it. */
export function isDoubtful({ verdict, accepted, probability }: ToolRating): boolean {
  if (accepted) {
    return false;
  }
  return probability == null ? verdict !== 'yes' : probability <= 0.5;
}

/** Only from here on is the chance exact enough to be named. Below it, the reader is told "probably". */
const SURE = 0.9;

/** How sure the check is of what the reader is told. Absent without a chance, or when it is the
 *  reader's own word. */
export function certainty({ accepted, probability }: ToolRating): 'sure' | 'probable' | undefined {
  if (accepted || probability == null) {
    return undefined;
  }
  return Math.max(probability, 1 - probability) >= SURE ? 'sure' : 'probable';
}
