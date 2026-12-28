import type {
  TConversationTag,
  TConversationTagRequest,
  TConversationTagResponse,
  TConversationTagsResponse,
} from 'librechat-data-provider';

/** The bookmarks in the order people see them, each listed once. */
export const orderConversationTags = (tags: TConversationTag[]): TConversationTag[] => {
  const seen = new Set<string>();
  return tags
    .filter((tag) => {
      const duplicate = seen.has(tag._id);
      seen.add(tag._id);
      return !duplicate;
    })
    .sort((a, b) => a.position - b.position);
};

export const updateConversationTag = (
  queryCache: TConversationTagsResponse,
  request: TConversationTagRequest,
  response: TConversationTagResponse,
  tag?: string,
): TConversationTagsResponse => {
  if (queryCache.length === 0) {
    return [response];
  }
  const oldData = queryCache.find((t) => t.tag === tag);
  if (!oldData) {
    // When a new tag is added, it is positioned at the top of the list.
    return [queryCache[0], response, ...queryCache.slice(1)].map((t, index) => ({
      ...t,
      position: index,
    }));
  }

  const oldPosition = oldData.position;
  const newPosition = response.position;

  if (newPosition === undefined || oldPosition === newPosition) {
    // If the position hasn't changed, just replace the updated tag
    return queryCache.map((t) => (t.tag === tag ? response : t));
  }

  /* Positions can have gaps and need not start at zero, so they are shifted as the server shifts
     them: every bookmark between the old and the new position gives way by one. */
  return queryCache
    .map((t) => {
      if (t.tag === tag) {
        return response;
      }
      if (t.position > oldPosition && t.position <= newPosition) {
        return { ...t, position: t.position - 1 };
      }
      if (t.position < oldPosition && t.position >= newPosition) {
        return { ...t, position: t.position + 1 };
      }
      return t;
    })
    .sort((a, b) => a.position - b.position);
};
