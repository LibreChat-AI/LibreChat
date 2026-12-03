import { reconcileAgentWorkspaceDefault } from './workspace';
import { agentUpdateSchema } from './validation';

describe('agent workspace default', () => {
  it('retains a default and an explicit reset through update validation', () => {
    expect(agentUpdateSchema.parse({ code_workspace_id: 'primary' }).code_workspace_id).toBe(
      'primary',
    );
    expect(agentUpdateSchema.parse({ code_workspace_id: '' }).code_workspace_id).toBe('');
    expect(agentUpdateSchema.parse({}).code_workspace_id).toBeUndefined();
  });

  it('rejects malformed or non-string defaults', () => {
    expect(agentUpdateSchema.safeParse({ code_workspace_id: 'x'.repeat(129) }).success).toBe(false);
    expect(agentUpdateSchema.safeParse({ code_workspace_id: 'bad workspace' }).success).toBe(false);
    expect(agentUpdateSchema.safeParse({ code_workspace_id: '../escape' }).success).toBe(false);
    expect(agentUpdateSchema.safeParse({ code_workspace_id: {} }).success).toBe(false);
  });
});

describe('additional workspace defaults', () => {
  it('accepts a bounded list of workspace IDs and an explicit reset', () => {
    for (const ids of [['librechat'], []]) {
      expect(agentUpdateSchema.parse({ code_additional_workspace_ids: ids })).toEqual({
        code_additional_workspace_ids: ids,
      });
    }
    for (const ids of [
      ['../outside'],
      ['librechat', 'librechat'],
      Array.from({ length: 9 }, (_, i) => `repo-${i}`),
    ]) {
      expect(agentUpdateSchema.safeParse({ code_additional_workspace_ids: ids }).success).toBe(
        false,
      );
    }
  });

  it('clears defaults from the old machine when only the default machine is updated', () => {
    expect(
      reconcileAgentWorkspaceDefault({
        request: { code_environment_id: 'new-machine' },
        update: { code_environment_id: 'new-machine' },
        currentEnvironmentId: 'old-machine',
        currentAdditionalWorkspaceIds: ['librechat'],
      }),
    ).toEqual({
      code_environment_id: 'new-machine',
      code_workspace_id: '',
      code_additional_workspace_ids: [],
    });
  });
});
