import React from 'react';
import { FilterInput } from '@librechat/client';
import { SystemRoles, PermissionTypes, Permissions } from 'librechat-data-provider';
import { AdminSettings, CreateSkillMenu } from '~/components/Skills/buttons';
import { useHasAccess, useLocalize, useAuthContext } from '~/hooks';
import { PanelHeader } from '~/components/ui';

/**
 * The skills panel head. Built on the shared `PanelHeader` so the title, the create
 * action and the filter sit where every other panel puts them.
 */
export default function FilterSkills({
  searchTerm,
  onSearchChange,
  resultCount,
  hasMoreResults,
  className = '',
}: {
  searchTerm: string;
  onSearchChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  resultCount?: number;
  hasMoreResults?: boolean;
  className?: string;
}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const hasCreateAccess = useHasAccess({
    permissionType: PermissionTypes.SKILLS,
    permission: Permissions.CREATE,
  });

  return (
    <PanelHeader
      className={className}
      title={localize('com_ui_skills')}
      action={hasCreateAccess && <CreateSkillMenu />}
      admin={user?.role === SystemRoles.ADMIN && <AdminSettings iconOnly />}
      search={
        <div role="search">
          <FilterInput
            inputId="skills-filter"
            label={localize('com_ui_filter_skills_name')}
            value={searchTerm}
            onChange={onSearchChange}
            resultCount={resultCount}
            hasMoreResults={hasMoreResults}
          />
        </div>
      }
    />
  );
}
