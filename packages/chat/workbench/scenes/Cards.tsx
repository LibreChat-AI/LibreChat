import { ContentTypes } from 'librechat-data-provider';
import { ContentParts } from '@librechat/chat/components';
import type { StoredContentPart } from 'librechat-data-provider';
import { think, tool } from '../replay/parts';

const call = { name: 'run_select_query', args: { query: 'SELECT region FROM revenue' } };

/** A tool's card in each state a reply can leave it in, and the reasoning and error beside it. */
const states: Record<string, StoredContentPart> = {
  completed: tool({ ...call, id: 'cards-completed', output: '[{"region":"North"}]' }),
  failed: tool({
    ...call,
    id: 'cards-failed',
    output: 'Error: no such table',
    status: 'failed',
  }),
  cancelled: tool({ ...call, id: 'cards-cancelled', output: '', status: 'cancelled' }),
  reasoning: think('The two most recent quarters are enough for this comparison.'),
  error: { type: ContentTypes.ERROR, error: 'The model stopped before it could answer.' },
};

export function Cards() {
  return Object.entries(states).map(([state, part]) => (
    <section key={state} aria-label={state} style={{ marginBottom: 16 }}>
      <h3 className="text-text-secondary text-xs">{state}</h3>
      <ContentParts
        messageId={`cards-${state}`}
        content={[part]}
        isCreatedByUser={false}
        showThinking={false}
        isSubmitting={false}
        isLast={false}
      />
    </section>
  ));
}
