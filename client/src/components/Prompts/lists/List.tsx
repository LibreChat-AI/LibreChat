import { useAtom } from 'jotai';
import { EarthIcon } from 'lucide-react';
import { ResourceType } from 'librechat-data-provider';
import { EmptyState, SectionIcons } from '@librechat/client';
import { useGetAllEffectivePermissionsQuery } from 'librechat-data-provider/react-query';
import type { TPromptGroup } from 'librechat-data-provider';
import { useWorkspace } from '~/components/Workspace/presentation';
import { promptsCategoryAtom } from '~/components/Prompts/store';
import { TileGrid, Tile } from '~/components/Workspace/Tile';
import { NoMatches, VirtualGrid } from '~/components/ui';
import { usePromptGroupsContext } from '~/Providers';
import { promptHref } from '../utils/links';
import ChatGroupItem from './ChatGroupItem';
import { useLocalize } from '~/hooks';

export default function List({
  groups = [],
  isChatRoute,
}: {
  groups?: TPromptGroup[];
  isChatRoute?: boolean;
}) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const { name, setName } = usePromptGroupsContext() ?? {};
  const [category, setCategory] = useAtom(promptsCategoryAtom);
  const filtered = (name ?? '') !== '' || (category ?? '') !== '';
  const { data: permissionsMap } = useGetAllEffectivePermissionsQuery(ResourceType.PROMPTGROUP, {
    enabled: groups.length > 0,
  });

  const renderContent = () => {
    if (groups.length === 0 && filtered) {
      return (
        <NoMatches
          icon={SectionIcons.prompts}
          message={localize('com_ui_no_prompts_match')}
          onClear={() => {
            setName?.('');
            setCategory('');
          }}
          clearLabel={localize('com_ui_clear_filters')}
        />
      );
    }
    if (groups.length === 0) {
      return (
        <EmptyState
          icon={SectionIcons.prompts}
          title={localize('com_ui_no_prompts_title')}
          description={localize('com_ui_add_first_prompt')}
          className="my-2"
        />
      );
    }

    /* A page lists prompts as tiles that open the prompt's own page; the row's menu lives on
       that page. */
    if (workspace) {
      return (
        <TileGrid label={localize('com_ui_prompt_groups')}>
          {groups.map((group) => (
            <Tile
              key={group._id}
              icon={SectionIcons.prompts}
              title={group.name}
              description={group.oneliner || group.productionPrompt?.prompt || ''}
              to={promptHref(true, group._id ?? '')}
              badge={
                group.isPublic === true ? (
                  <EarthIcon
                    className="text-accent-primary mt-0.5 size-4 shrink-0"
                    aria-label={localize('com_ui_sr_global_prompt')}
                  />
                ) : undefined
              }
            />
          ))}
        </TileGrid>
      );
    }

    return (
      <VirtualGrid label={localize('com_ui_prompt_groups')} gap={2} estimateSize={48}>
        {groups.map((group) => (
          <ChatGroupItem
            key={group._id}
            group={group}
            isChatRoute={isChatRoute}
            permissionBits={group._id ? permissionsMap?.[group._id] : 0}
          />
        ))}
      </VirtualGrid>
    );
  };

  return (
    <section className="grow" aria-label={localize('com_ui_prompt_groups')}>
      <div>{renderContent()}</div>
    </section>
  );
}
