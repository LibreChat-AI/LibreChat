import { checkpointOwnerNamespacePrefix } from '../../stream/checkpoints';
import { createEventActorConfig } from './run';

describe('createEventActorConfig', () => {
  it('names the event, the owner and the checkpoint that the run goes on from', () => {
    expect(
      createEventActorConfig({
        user: 'user-1',
        tenantId: 'tenant-1',
        invocationId: 'event-2',
        checkpointId: 'checkpoint-1',
      }),
    ).toEqual({
      __librechat_event_actor_invocation_id: 'event-2',
      __librechat_checkpoint_owner: checkpointOwnerNamespacePrefix('user-1', 'tenant-1'),
      __librechat_legacy_checkpoint_id: 'checkpoint-1',
      event_actor_invocation_id: 'event-2',
      event_actor_depth: 1,
    });
  });

  it('adds nothing to the run of anything else', () => {
    expect(createEventActorConfig({ user: 'user-1' })).toEqual({});
  });
});
