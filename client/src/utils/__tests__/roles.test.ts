import { AccessRoleIds } from 'librechat-data-provider';
import { getRoleLocalizationKeys, RESOURCE_CONFIGS } from '~/utils';
import translation from '~/locales/en/translation.json';

const english: Record<string, string> = translation;

describe('getRoleLocalizationKeys', () => {
  /** Every role a share dialog can offer: the ones its resource types name, and all of theirs. */
  const shown = Object.keys(RESOURCE_CONFIGS).flatMap((type) =>
    Object.values(AccessRoleIds).filter((id) => id.startsWith(`${type}_`)),
  );

  it.each(shown)('names %s in English', (roleId) => {
    const { name, description } = getRoleLocalizationKeys(roleId);
    expect(name).not.toBe('com_ui_unknown');
    expect(english[name]).toEqual(expect.any(String));
    expect(english[description]).toEqual(expect.any(String));
  });

  it('names the artifact roles as the other types do, and describes them as artifacts', () => {
    const roles = [
      AccessRoleIds.ARTIFACT_VIEWER,
      AccessRoleIds.ARTIFACT_COMMENTER,
      AccessRoleIds.ARTIFACT_CONTRIBUTOR,
      AccessRoleIds.ARTIFACT_EDITOR,
      AccessRoleIds.ARTIFACT_OWNER,
    ].map(getRoleLocalizationKeys);
    expect(roles.map(({ name }) => english[name])).toEqual([
      'Viewer',
      'Commenter',
      'Contributor',
      'Editor',
      'Owner',
    ]);
    for (const { description } of roles) {
      expect(english[description]).toMatch(/artifact/);
    }
  });
});
