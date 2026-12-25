import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { useAtom } from 'jotai';
import { ListFilter, User, Share2 } from 'lucide-react';
import { Dropdown, FilterInput } from '@librechat/client';
import { SystemRoles, SystemCategories } from 'librechat-data-provider';
import type { AutoSend } from '../buttons/AutoSendPrompt';
import type { Option } from '~/common';
import { useLocalize, useCategories, useDebounce, useAuthContext } from '~/hooks';
import { useWorkspace } from '~/components/Workspace/presentation';
import { promptsCategoryAtom } from '~/components/Prompts/store';
import CreatePromptButton from '../buttons/CreatePromptButton';
import AutoSendPrompt from '../buttons/AutoSendPrompt';
import AdminSettings from '../buttons/AdminSettings';
import { usePromptGroupsContext } from '~/Providers';
import { PanelHeader } from '~/components/ui';
import { cn } from '~/utils';

export default function FilterPrompts({
  className = '',
  dropdownClassName = '',
  children,
  autoSend,
}: {
  className?: string;
  dropdownClassName?: string;
  /** The auto-send preference from the host; the toggle is left out without it. */
  autoSend?: AutoSend;
  /** Panel-specific controls that sit under the search, e.g. the auto-send toggle */
  children?: React.ReactNode;
}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const workspace = useWorkspace();
  const { name, setName, hasAccess, promptGroups, groupsQuery } = usePromptGroupsContext() ?? {};
  const { categories } = useCategories({ className: 'h-4 w-4', hasAccess });
  const [searchTerm, setSearchTerm] = useState(name || '');
  const [categoryFilter, setCategory] = useAtom(promptsCategoryAtom);
  const debouncedSearchTerm = useDebounce(searchTerm, 500);
  const prevNameRef = useRef(name);

  const filterOptions = useMemo(() => {
    const baseOptions: Option[] = [
      {
        value: SystemCategories.ALL,
        label: localize('com_ui_all_proper'),
        icon: <ListFilter className="text-text-primary h-4 w-4" />,
      },
      {
        value: SystemCategories.MY_PROMPTS,
        label: localize('com_ui_my_prompts'),
        icon: <User className="text-text-primary h-4 w-4" />,
      },
      {
        value: SystemCategories.SHARED_PROMPTS,
        label: localize('com_ui_shared_prompts'),
        icon: <Share2 className="text-text-primary h-4 w-4" />,
      },
      { divider: true, value: null },
    ];

    const categoryOptions = categories
      ? [...categories]
      : [
          {
            value: SystemCategories.NO_CATEGORY,
            label: localize('com_ui_no_category'),
          },
        ];

    return [...baseOptions, ...categoryOptions];
  }, [categories, localize]);

  const onSelect = useCallback(
    (value: string) => {
      if (value === SystemCategories.ALL) {
        setCategory('');
      } else {
        setCategory(value);
      }
    },
    [setCategory],
  );

  // Sync searchTerm with name prop when it changes externally
  useEffect(() => {
    if (prevNameRef.current !== name) {
      prevNameRef.current = name;
      setSearchTerm(name || '');
    }
  }, [name]);

  useEffect(() => {
    if (!setName) {
      return;
    }
    setName(debouncedSearchTerm);
  }, [debouncedSearchTerm, setName]);

  const handleSearchChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    setSearchTerm(e.target.value);
  }, []);

  const resultCount = promptGroups?.length ?? 0;
  /** A search that has no answer has no count to announce. */
  const unanswered = groupsQuery?.isLoading === true || groupsQuery?.isError === true;
  const searchResultsAnnouncement = useMemo(() => {
    if (!debouncedSearchTerm.trim() || unanswered) {
      return '';
    }
    return resultCount === 1
      ? localize('com_ui_search_result_count', { count: resultCount })
      : localize('com_ui_search_results_count', { count: resultCount });
  }, [debouncedSearchTerm, unanswered, resultCount, localize]);

  return (
    <PanelHeader
      className={className}
      title={localize('com_ui_prompts')}
      /* A page lines the header up as toggle, admin, create; the sidebar has no admin
         there, so the toggle sits beside create. */
      action={
        workspace ? (
          <CreatePromptButton />
        ) : (
          <div className="flex shrink-0 items-center gap-2">
            {autoSend && <AutoSendPrompt {...autoSend} />}
            <CreatePromptButton />
          </div>
        )
      }
      admin={
        workspace ? (
          <>
            {autoSend && <AutoSendPrompt {...autoSend} />}
            {user?.role === SystemRoles.ADMIN && <AdminSettings iconOnly />}
          </>
        ) : (
          user?.role === SystemRoles.ADMIN && <AdminSettings iconOnly />
        )
      }
      search={
        <div role="search" className="flex items-center gap-2">
          <div aria-live="polite" aria-atomic="true" className="sr-only">
            {searchResultsAnnouncement}
          </div>
          <Dropdown
            value={categoryFilter || SystemCategories.ALL}
            onChange={onSelect}
            options={filterOptions}
            className={cn('shrink-0 [&>button]:size-9', dropdownClassName)}
            shape="default"
            triggerClassName="bg-transparent"
            icon={<ListFilter className="h-4 w-4" />}
            label="Filter: "
            ariaLabel={localize('com_ui_filter_prompts')}
            iconOnly
          />
          <FilterInput
            inputId="prompts-filter"
            label={localize('com_ui_filter_prompts_name')}
            value={searchTerm}
            onChange={handleSearchChange}
            containerClassName="flex-1"
          />
        </div>
      }
    >
      {children}
    </PanelHeader>
  );
}
