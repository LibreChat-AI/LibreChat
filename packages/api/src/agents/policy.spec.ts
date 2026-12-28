import type { AppConfig } from '@librechat/data-schemas';
import { createApiModelCallbacks } from './policy';

const appConfig = {
  filters: {
    messages: {
      pii: {
        fields: ['text'],
        starterPatterns: [],
        customPatterns: [{ id: 'private', label: 'private value', regex: 'PRIVATE-[A-Z]+' }],
      },
    },
  },
} satisfies Pick<AppConfig, 'filters'>;

function start(text: string, metadata?: Record<string, unknown>) {
  const onAllowed = jest.fn();
  const [policy] = createApiModelCallbacks({
    appConfig,
    onAllowed,
    onTraversalFailure: jest.fn(),
    storedMessages: [],
    resolvedFiles: [],
  });
  const call = () =>
    'handleChatModelStart' in policy &&
    policy.handleChatModelStart(
      {},
      [[{ role: 'user', content: text }]],
      'run',
      undefined,
      {},
      [],
      metadata,
    );
  return { call, onAllowed };
}

describe('a call that the API sends to a model', () => {
  it('is told of once the filters let it through', () => {
    const { call, onAllowed } = start('Hi');
    call();
    expect(onAllowed).toHaveBeenCalledTimes(1);
  });

  it('is not told of when the filters refuse it', () => {
    const { call, onAllowed } = start('PRIVATE-CODE');
    expect(call).toThrow();
    expect(onAllowed).not.toHaveBeenCalled();
  });

  it('is not told of when it summarizes earlier turns', () => {
    const { call, onAllowed } = start('Hi', { summarization: true });
    call();
    expect(onAllowed).not.toHaveBeenCalled();
  });
});
