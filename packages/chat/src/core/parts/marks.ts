import type { StoredContentPart, ToolRating } from 'librechat-data-provider';
import type { ToolMeta } from './outcome';

export type MarkKind = 'yes' | 'partly' | 'no' | 'failed' | 'unrated';

/** What a header shows for one call. */
export interface CallMark {
  key: string;
  title: string;
  kind: MarkKind;
  rating?: ToolRating;
}

/** Tells calls apart: a provider may repeat a call id, so the step is part of it. */
export function callKey(call: { id?: string; stepId?: string } | null | undefined): string {
  return `${call?.stepId ?? ''}:${call?.id ?? ''}`;
}

export function ratingOf(part: StoredContentPart): ToolRating | undefined {
  return part.type === 'tool_call' ? part.tool_call?.rating : undefined;
}

/** What the reader is told. The chance decides whether a call is in doubt, not the likeliest verdict. */
export function ratedKind({ verdict, accepted, probability }: ToolRating): 'yes' | 'partly' | 'no' {
  if (accepted) {
    return 'yes';
  }
  if (probability == null) {
    return verdict;
  }
  if (probability > 0.5) {
    return 'yes';
  }
  return verdict === 'partly' ? 'partly' : 'no';
}

/** How sure the check is of what the reader is told, from 0.5 to 1. The reader's own word needs none. */
export function certainty(rating: ToolRating | undefined): number | undefined {
  const chance = rating?.accepted ? undefined : rating?.probability;
  return chance == null ? undefined : Math.max(chance, 1 - chance);
}

/** Only from here on is the chance exact enough to be named. Below it, the reader is told "probably". */
const SURE = 0.9;

/** Also true without a chance, as there is nothing to hedge with. */
export function isSure(rating: ToolRating | undefined): boolean {
  return (certainty(rating) ?? 1) >= SURE;
}

/** Absent for a call that still runs: its mark appears with its result. */
export function markKind(
  { failed, cancelled, hasOutput }: Pick<ToolMeta, 'failed' | 'cancelled' | 'hasOutput'>,
  rating: ToolRating | undefined,
): MarkKind | undefined {
  if (failed) {
    return 'failed';
  }
  if (!hasOutput && !cancelled) {
    return undefined;
  }
  return rating == null ? 'unrated' : ratedKind(rating);
}
