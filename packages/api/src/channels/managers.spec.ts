import { PrincipalType, ResourceType } from 'librechat-data-provider';
import type { PermissionAuditEntry } from '~/acl/audit';
import type { ServerRequest } from '~/types/http';
import { auditSlackManagers } from './managers';

const req = {
  user: { id: 'actor', name: 'Actor', tenantId: 'org-a' },
  headers: {},
  auditFailClosed: true,
} as ServerRequest;

function setup(down = false) {
  const events: PermissionAuditEntry[] = [];
  let saved: readonly string[] = ['old'];
  const audit = {
    logger: { error: jest.fn() },
    recordAuditEntry: async (entry: PermissionAuditEntry) => {
      if (down) throw new Error('audit unavailable');
      events.push(entry);
      return true;
    },
  };
  const run = (userIds: string[], save?: () => Promise<{ ok: true; revision: string }>) =>
    auditSlackManagers({
      req,
      resourceId: 'workspace',
      previous: saved,
      userIds,
      audit,
      save:
        save ??
        (async () => {
          saved = userIds;
          return { ok: true, revision: 'next' };
        }),
    });
  return { run, events, current: () => saved };
}

describe('individual Slack manager audit', () => {
  it('records grants and removals using the shared permission event contract', async () => {
    const { run, events, current } = setup();
    await expect(run(['new'])).resolves.toEqual({ ok: true, revision: 'next' });
    expect(current()).toEqual(['new']);
    expect(events.map(({ action, metadata, target }) => ({ action, metadata, target }))).toEqual([
      expect.objectContaining({
        action: 'acl.granted',
        metadata: expect.objectContaining({
          principalType: PrincipalType.USER,
          principalId: 'new',
        }),
        target: { type: ResourceType.SLACK_BOT, id: 'workspace' },
      }),
      expect.objectContaining({
        action: 'acl.revoked',
        metadata: expect.objectContaining({
          principalType: PrincipalType.USER,
          principalId: 'old',
        }),
      }),
    ]);
  });

  it('refuses widening before a save when audit is unavailable, but still removes access', async () => {
    const { run, current } = setup(true);
    await expect(run(['new'])).rejects.toMatchObject({ code: 'PERMISSION_AUDIT_UNAVAILABLE' });
    expect(current()).toEqual(['old']);
    await expect(run([])).resolves.toEqual({ ok: true, revision: 'next' });
    expect(current()).toEqual([]);
  });

  it('marks individual grants failed when the encompassing mixed save fails', async () => {
    const { run, events, current } = setup();
    await expect(
      run(['new'], async () => {
        throw new Error('group write failed');
      }),
    ).rejects.toThrow('group write failed');
    expect(current()).toEqual(['old']);
    expect(
      events
        .filter(({ metadata }) => metadata?.principalId === 'new')
        .map(({ outcome }) => outcome),
    ).toEqual(['success', 'failure']);
  });
});
