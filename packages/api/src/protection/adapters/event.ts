import type { TextContentFragment } from '../types';
import { ContentTraversalLimitError, visitNestedStrings } from './nested';

interface EventContentInput {
  readonly input?: unknown;
  readonly event?: { readonly payload?: unknown } | null;
}

/**
 * The text of an event sent to the API: the input for the agent and every name and value in the
 * payload, which is stored with it. Both count as the text of a message, as in the run they start.
 */
export function extractEventContent(
  body: EventContentInput | null | undefined,
): readonly TextContentFragment[] {
  const fragments: TextContentFragment[] = [];
  const add = (id: string, path: TextContentFragment['path'], text: string): void => {
    fragments.push({
      id,
      path,
      text,
      source: 'message',
      field: 'text',
      format: 'plain',
      treatment: 'inspect_only',
      provenance: 'user',
    });
  };
  if (typeof body?.input === 'string') {
    add('event.input', '/input', body.input);
  }
  const complete = visitNestedStrings(
    body?.event?.payload,
    '/event/payload',
    (text, path) => add('event.payload', path, text),
    { includeKeys: true },
  );
  if (!complete) {
    throw new ContentTraversalLimitError(fragments, [{ source: 'message', fields: ['text'] }]);
  }
  return fragments;
}
