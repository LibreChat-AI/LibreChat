import { OGDialogHeader, OGDialogTitle, OGDialogDescription } from '@librechat/client';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { AgentItem } from '../items/types';
import { ItemIcon } from '../../Builder/Row';
import { useLocalize } from '~/hooks';

const KIND_LABEL_KEYS: Record<AgentItem['kind'], TranslationKeys> = {
  builtin: 'com_ui_tools_kind_official',
  tool: 'com_ui_tools_kind_tools',
  skill: 'com_ui_tools_kind_skills',
  mcp: 'com_ui_tools_kind_mcp',
  action: 'com_ui_tools_kind_actions',
};

/** The item's tile and name, as its row in the builder shows them. The kind stays the
 *  dialog's description for assistive tech, which the tile alone does not convey. */
export default function ItemDialogHeader({ item }: { item: AgentItem }) {
  const localize = useLocalize();
  const displayName = item.kind === 'builtin' ? localize(item.name as TranslationKeys) : item.name;

  return (
    <OGDialogHeader className="flex flex-row items-center gap-3 space-y-0 px-6 pe-14 pt-6 pb-4 text-start">
      <ItemIcon item={item} />
      <OGDialogTitle className="min-w-0 truncate text-lg font-semibold">
        {displayName}
      </OGDialogTitle>
      <OGDialogDescription className="sr-only">
        {localize(KIND_LABEL_KEYS[item.kind])}
      </OGDialogDescription>
    </OGDialogHeader>
  );
}
