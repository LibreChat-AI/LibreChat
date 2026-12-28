import { isPausedForApproval } from './paused';

describe('isPausedForApproval', () => {
  it.each([
    ['its approval is published', { pendingApproval: { actionId: 'action-1' } }, true],
    [
      'the approval of an event agent is staged',
      { pendingApproval: null, readEventActorSuspension: () => ({ actionId: 'action-1' }) },
      true,
    ],
    [
      'nothing is asked',
      { pendingApproval: null, readEventActorSuspension: () => undefined },
      false,
    ],
    ['its client knows no pauses', {}, false],
    ['its client is gone', null, false],
  ])('when %s', (_, client, paused) => {
    expect(isPausedForApproval(client)).toBe(paused);
  });
});
