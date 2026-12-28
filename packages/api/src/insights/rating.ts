import { ContentTypes } from 'librechat-data-provider';
import type { StoredContentPart, ToolRatingEvent } from 'librechat-data-provider';

interface RatedContent {
  contentParts?: Array<StoredContentPart | undefined>;
  stepMap?: ReadonlyMap<string, { index: number } | undefined>;
}

/** Keeps a rating on the stored part of its call. */
export function stampToolRating(
  { contentParts, stepMap }: RatedContent,
  { id, rating }: ToolRatingEvent,
): void {
  const index = stepMap?.get(id)?.index;
  const part = index == null ? undefined : contentParts?.[index];
  if (part?.type === ContentTypes.TOOL_CALL && part.tool_call) part.tool_call.rating = rating;
}
