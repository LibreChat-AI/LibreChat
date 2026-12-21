import { useMemo } from 'react';
import { ArrowUpDown } from 'lucide-react';
import { Dropdown } from '@librechat/client';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export type ProjectSort = 'name' | 'createdAt' | 'lastConversationAt';

/** How the projects list is ordered: the bordered icon `Dropdown` the Prompts filter draws,
 *  sitting beside the search it narrows. */
export default function ProjectsSortMenu({
  sortBy,
  onSortChange,
}: {
  sortBy: ProjectSort;
  onSortChange: (sortBy: ProjectSort) => void;
}) {
  const localize = useLocalize();
  /* A page's bar sets it beside default-size buttons, so it takes their height there. */
  const workspace = useWorkspace();
  const options = useMemo(
    () => [
      { value: 'lastConversationAt', label: localize('com_ui_latest_activity') },
      { value: 'createdAt', label: localize('com_ui_sort_created') },
      { value: 'name', label: localize('com_ui_name') },
    ],
    [localize],
  );
  return (
    <Dropdown
      value={sortBy}
      onChange={(value) => onSortChange(value as ProjectSort)}
      options={options}
      className={cn('shrink-0', workspace ? '[&>button]:size-10' : '[&>button]:size-9')}
      shape="default"
      icon={<ArrowUpDown className="h-4 w-4" />}
      ariaLabel={localize('com_ui_sort_projects_by')}
      iconOnly
    />
  );
}
